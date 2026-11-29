import { fail } from '@agentport/core';
import type {
  ContentPolicyAction,
  ContentPolicyCreate,
  ContentPolicyUpdate,
  PolicyApprovalStatus,
  PolicySourceKind,
  ViolationCaseStatus,
  ViolationCaseUpdate,
} from '@agentport/shared';
import { and, desc, eq, gt, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import {
  agentRuns,
  contentPolicies,
  conversations,
  policyApprovals,
  policyEvents,
  violationCases,
} from '../schema.js';
import {
  countWhere,
  deleteById,
  eqIf,
  firstOrNull,
  getById,
  insertNew,
  lockById,
  pickVal,
  touchPatch,
  updateById,
  updateOne,
} from './crud.js';
import { listAlertRecipientBusinessIds } from './governance/org.js';
import { lockPolicyApproval } from './locks.js';
import { keysetQueryPage } from './pagination.js';
import { createNotification } from './platform-misc.js';

export const POLICY_APPROVAL_STALE_MESSAGE = '审批已失效，请重新发起';

export const listContentPolicies = (db: DbHandle) =>
  db.select().from(contentPolicies).orderBy(contentPolicies.priority, contentPolicies.id);

function validatePolicyFields({
  direction,
  action,
  matchType,
  pattern,
}: Pick<ContentPolicyCreate, 'direction' | 'action' | 'matchType' | 'pattern'>) {
  if (direction === 'outbound' && action === 'require_approval')
    fail('INVALID_INPUT', '出站策略只支持拦截或脱敏', { path: '/body/action' });
  if (matchType !== 'regex') return;
  try {
    new RegExp(pattern);
  } catch {
    fail('INVALID_INPUT', '正则表达式无效', { path: '/body/pattern' });
  }
}

export function createContentPolicy(db: Database, input: ContentPolicyCreate, createdBy: string) {
  validatePolicyFields(input);
  return insertNew(db, contentPolicies, 'contentPolicy', { ...input, createdBy });
}

export function updateContentPolicy(db: Database, id: string, patch: ContentPolicyUpdate) {
  return db.transaction(async (tx) => {
    const current = await lockById(tx, contentPolicies, id);
    if (current === null) return null;
    validatePolicyFields({
      direction: patch.direction ?? current.direction,
      action: patch.action ?? current.action,
      matchType: patch.matchType ?? current.matchType,
      pattern: patch.pattern ?? current.pattern,
    });
    return updateById(tx, contentPolicies, id, {
      ...touchPatch(patch),
      version: sql`${contentPolicies.version} + 1`,
    });
  });
}

export const deleteContentPolicy = (db: Database, id: string) =>
  deleteById(db, contentPolicies, id);

export const listEnabledContentPolicies = (db: DbHandle, agentId: string | null) =>
  db
    .select()
    .from(contentPolicies)
    .where(
      and(
        eq(contentPolicies.enabled, true),
        agentId === null
          ? isNull(contentPolicies.agentId)
          : or(isNull(contentPolicies.agentId), eq(contentPolicies.agentId, agentId)),
      ),
    )
    .orderBy(desc(contentPolicies.direction), contentPolicies.priority, contentPolicies.id);

export const createPolicyEvent = (
  db: DbHandle,
  input: Omit<typeof policyEvents.$inferInsert, 'id' | 'createdAt'>,
) => insertNew(db, policyEvents, 'policyEvent', input);

export async function linkPolicyEventToRun(db: DbHandle, id: string, runId: string) {
  await db.update(policyEvents).set({ runId }).where(eq(policyEvents.id, id));
}

export const listPolicyEvents = (
  db: Database,
  input: {
    limit: number;
    cursor?: string;
    sourceKind?: PolicySourceKind;
    action?: ContentPolicyAction;
  },
) =>
  keysetQueryPage(db, {
    table: policyEvents,
    cursor: input.cursor,
    limit: input.limit,
    where: [
      eqIf(policyEvents.sourceKind, input.sourceKind),
      eqIf(policyEvents.action, input.action),
    ],
  });

function approvalStatusFilter(status: PolicyApprovalStatus) {
  if (status === 'expired') {
    return or(
      eq(policyApprovals.status, 'expired'),
      and(eq(policyApprovals.status, 'pending'), lte(policyApprovals.expiresAt, sql`now()`)),
    );
  }
  return and(
    eq(policyApprovals.status, status),
    status === 'pending' ? gt(policyApprovals.expiresAt, sql`now()`) : undefined,
  );
}

export async function listPolicyApprovals(
  db: Database,
  input: { status: PolicyApprovalStatus; limit: number; cursor?: string },
) {
  const page = await keysetQueryPage(db, {
    table: policyApprovals,
    cursor: input.cursor,
    limit: input.limit,
    column: policyApprovals.requestedAt,
    where: [approvalStatusFilter(input.status)],
  });
  return page && input.status === 'expired'
    ? {
        items: page.items.map((row) => ({ ...row, status: 'expired' as const })),
        nextCursor: page.nextCursor,
      }
    : page;
}

export const getPolicyApproval = (db: DbHandle, id: string) => getById(db, policyApprovals, id);

export async function linkPolicyApprovalToRun(tx: Transaction, approvalId: string, runId: string) {
  const conversationId = await pickVal(
    tx,
    agentRuns,
    agentRuns.conversationId,
    eq(agentRuns.id, runId),
  );
  const previous =
    conversationId !== null
      ? await getApprovedPolicyApprovalForConversation(tx, conversationId)
      : null;
  const approval = await updateById(tx, policyApprovals, approvalId, { runId });
  if (conversationId === null || !approval?.destination) return;
  if (previous?.destination != null && previous.destination !== approval.destination) {
    fail('CONTENT_APPROVAL_REQUIRED', '审批目标与当前会话不一致，请重新发起');
  }
  const locked = await updateOne(
    tx,
    conversations,
    and(
      eq(conversations.id, conversationId),
      or(
        isNull(conversations.providerDestination),
        eq(conversations.providerDestination, approval.destination),
      ),
    ),
    { providerDestination: approval.destination },
  );
  if (locked === null) fail('CONTENT_APPROVAL_REQUIRED', '审批目标与当前会话不一致，请重新发起');
}

export async function getApprovedPolicyApprovalForRun(db: DbHandle, runId: string) {
  return firstOrNull(
    await db
      .select()
      .from(policyApprovals)
      .where(
        and(
          eq(policyApprovals.runId, runId),
          eq(policyApprovals.status, 'approved'),
          isNotNull(policyApprovals.consumedAt),
        ),
      )
      .orderBy(desc(policyApprovals.consumedAt), desc(policyApprovals.id))
      .limit(1),
  );
}

export async function getApprovedPolicyApprovalForConversation(
  db: DbHandle,
  conversationId: string,
) {
  const destination = await pickVal(
    db,
    conversations,
    conversations.providerDestination,
    eq(conversations.id, conversationId),
  );
  if (destination !== null) return { destination };
  return firstOrNull(
    await db
      .select({ destination: policyApprovals.destination })
      .from(policyApprovals)
      .innerJoin(agentRuns, eq(agentRuns.id, policyApprovals.runId))
      .where(
        and(
          eq(agentRuns.conversationId, conversationId),
          eq(policyApprovals.status, 'approved'),
          isNotNull(policyApprovals.consumedAt),
        ),
      )
      .orderBy(desc(policyApprovals.consumedAt), desc(policyApprovals.id))
      .limit(1),
  );
}

export async function findOrCreatePolicyApproval(
  tx: Transaction,
  input: Omit<
    typeof policyApprovals.$inferInsert,
    'id' | 'status' | 'requestedAt' | 'decidedBy' | 'decidedAt' | 'note' | 'consumedAt'
  > & { policyId: string; destination: string },
) {
  await lockPolicyApproval(tx, input.requestedBy, input.payloadHash, input.destination);
  const [existing] = await tx
    .select()
    .from(policyApprovals)
    .where(
      and(
        or(eq(policyApprovals.status, 'approved'), eq(policyApprovals.status, 'pending')),
        isNull(policyApprovals.consumedAt),
        gt(policyApprovals.expiresAt, new Date()),
        eq(policyApprovals.requestedBy, input.requestedBy),
        eq(policyApprovals.payloadHash, input.payloadHash),
        eq(policyApprovals.destination, input.destination),
        eq(policyApprovals.policyId, input.policyId),
        eq(policyApprovals.policyVersion, input.policyVersion),
      ),
    )
    .orderBy(sql`${policyApprovals.decidedAt} desc nulls last`, desc(policyApprovals.requestedAt))
    .limit(1);
  if (existing !== undefined) return { approval: existing, created: false };
  return { approval: await insertNew(tx, policyApprovals, 'policyApproval', input), created: true };
}

export const consumePolicyApproval = (db: DbHandle, id: string, expectedDestination?: string) =>
  updateOne(
    db,
    policyApprovals,
    and(
      eq(policyApprovals.id, id),
      eq(policyApprovals.status, 'approved'),
      isNull(policyApprovals.consumedAt),
      gt(policyApprovals.expiresAt, new Date()),
      eqIf(policyApprovals.destination, expectedDestination),
    ),
    { consumedAt: new Date() },
  );

export const decidePolicyApproval = (
  db: DbHandle,
  input: { id: string; decision: 'approve' | 'reject'; decidedBy: string; note?: string },
) =>
  updateOne(
    db,
    policyApprovals,
    and(
      eq(policyApprovals.id, input.id),
      eq(policyApprovals.status, 'pending'),
      gt(policyApprovals.expiresAt, new Date()),
    ),
    {
      status: input.decision === 'approve' ? 'approved' : 'rejected',
      decidedBy: input.decidedBy,
      decidedAt: new Date(),
      note: input.note ?? null,
    },
  );

export async function createViolationCase(
  db: DbHandle,
  input: Omit<typeof violationCases.$inferInsert, 'id' | 'status' | 'createdAt' | 'updatedAt'>,
) {
  const row = await insertNew(db, violationCases, 'violationCase', input);
  const recipients = await listAlertRecipientBusinessIds(db);
  await Promise.all(
    recipients.map((businessId) =>
      createNotification(db, {
        businessId,
        kind: 'policy_violation',
        title: '内容策略违规',
        body: `策略「${row.policyName}」已生成违规工单，请在安全运营中处理`,
        link: '/security?tab=violations',
        sourceId: `policy-violation:${row.id}`,
      }),
    ),
  );
  return row;
}

export const listViolationCases = (
  db: Database,
  input: { status?: ViolationCaseStatus; limit: number; cursor?: string },
) =>
  keysetQueryPage(db, {
    table: violationCases,
    cursor: input.cursor,
    limit: input.limit,
    where: [eqIf(violationCases.status, input.status)],
  });

export const countViolationCasesByStatus = (db: DbHandle, status: ViolationCaseStatus) =>
  countWhere(db, violationCases, eq(violationCases.status, status));
export const countPolicyApprovalsByStatus = (db: DbHandle, status: PolicyApprovalStatus) =>
  countWhere(db, policyApprovals, approvalStatusFilter(status));
export const updateViolationCase = (db: Database, id: string, patch: ViolationCaseUpdate) =>
  updateById(db, violationCases, id, touchPatch(patch));
