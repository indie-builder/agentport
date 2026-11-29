import { fail } from '@agentport/core';
import type {
  PolicyApprovalStatus,
  ViolationCaseStatus,
  ViolationCaseUpdate,
} from '@agentport/shared';
import { and, count, desc, eq, gt, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import { agentRuns, conversations, policyApprovals, violationCases } from '../../schema.js';
import { firstOrNull, getById, insertOne } from '../crud.js';
import { listAlertRecipientBusinessIds } from '../governance/reporting.js';
import { lockPolicyApproval } from '../locks.js';
import { createNotification } from '../notifications.js';
import { keysetQueryPage } from '../pagination.js';
import { definedPatch, eqIf } from '../query-helpers.js';

export type PolicyApprovalRow = typeof policyApprovals.$inferSelect;
export type ViolationCaseRow = typeof violationCases.$inferSelect;

export type PolicyApprovalInput = Omit<
  typeof policyApprovals.$inferInsert,
  'id' | 'status' | 'requestedAt' | 'decidedBy' | 'decidedAt' | 'note' | 'consumedAt'
>;
export type ViolationCaseInput = Omit<
  typeof violationCases.$inferInsert,
  'id' | 'status' | 'createdAt' | 'updatedAt'
>;

export const POLICY_APPROVAL_STALE_MESSAGE = '审批已失效，请重新发起';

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
  if (page === null || input.status !== 'expired') return page;
  return {
    items: page.items.map((row) => ({ ...row, status: 'expired' as const })),
    nextCursor: page.nextCursor,
  };
}

export function getPolicyApproval(db: DbHandle, id: string) {
  return getById(db, policyApprovals, id);
}

export async function linkPolicyApprovalToRun(tx: Transaction, approvalId: string, runId: string) {
  const [run] = await tx
    .select({ conversationId: agentRuns.conversationId })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId));
  const previous = run && (await getApprovedPolicyApprovalForConversation(tx, run.conversationId));
  const [approval] = await tx
    .update(policyApprovals)
    .set({ runId })
    .where(eq(policyApprovals.id, approvalId))
    .returning({ destination: policyApprovals.destination });
  if (!run || !approval?.destination) return;
  if (previous?.destination != null && previous.destination !== approval.destination) {
    fail('CONTENT_APPROVAL_REQUIRED', '审批目标与当前会话不一致，请重新发起');
  }
  const [locked] = await tx
    .update(conversations)
    .set({ providerDestination: approval.destination })
    .where(
      and(
        eq(conversations.id, run.conversationId),
        or(
          isNull(conversations.providerDestination),
          eq(conversations.providerDestination, approval.destination),
        ),
      ),
    )
    .returning({ id: conversations.id });
  if (locked === undefined)
    fail('CONTENT_APPROVAL_REQUIRED', '审批目标与当前会话不一致，请重新发起');
}

export async function getApprovedPolicyApprovalForRun(db: DbHandle, runId: string) {
  const rows = await db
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
    .limit(1);
  return firstOrNull(rows);
}

export async function getApprovedPolicyApprovalForConversation(
  db: DbHandle,
  conversationId: string,
) {
  const [conversation] = await db
    .select({ destination: conversations.providerDestination })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (conversation?.destination != null) return conversation;
  const rows = await db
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
    .limit(1);
  return firstOrNull(rows);
}

export async function findOrCreatePolicyApproval(
  tx: Transaction,
  input: PolicyApprovalInput & { policyId: string; destination: string },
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
  const rows = await tx
    .insert(policyApprovals)
    .values({ id: newId('policyApproval'), ...input })
    .returning();
  return { approval: insertOne(rows, 'policy approval'), created: true };
}

export async function consumePolicyApproval(
  db: DbHandle,
  id: string,
  expectedDestination?: string,
) {
  const rows = await db
    .update(policyApprovals)
    .set({ consumedAt: new Date() })
    .where(
      and(
        eq(policyApprovals.id, id),
        eq(policyApprovals.status, 'approved'),
        isNull(policyApprovals.consumedAt),
        gt(policyApprovals.expiresAt, new Date()),
        eqIf(policyApprovals.destination, expectedDestination),
      ),
    )
    .returning();
  return firstOrNull(rows);
}

export async function decidePolicyApproval(
  db: DbHandle,
  input: { id: string; decision: 'approve' | 'reject'; decidedBy: string; note?: string },
) {
  const rows = await db
    .update(policyApprovals)
    .set({
      status: input.decision === 'approve' ? 'approved' : 'rejected',
      decidedBy: input.decidedBy,
      decidedAt: new Date(),
      note: input.note ?? null,
    })
    .where(
      and(
        eq(policyApprovals.id, input.id),
        eq(policyApprovals.status, 'pending'),
        gt(policyApprovals.expiresAt, new Date()),
      ),
    )
    .returning();
  return firstOrNull(rows);
}

export async function createViolationCase(db: DbHandle, input: ViolationCaseInput) {
  const rows = await db
    .insert(violationCases)
    .values({ id: newId('violationCase'), ...input })
    .returning();
  const row = insertOne(rows, 'violation case');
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

export function listViolationCases(
  db: Database,
  input: { status?: ViolationCaseStatus; limit: number; cursor?: string },
) {
  return keysetQueryPage(db, {
    table: violationCases,
    cursor: input.cursor,
    limit: input.limit,
    where: [eqIf(violationCases.status, input.status)],
  });
}

export async function countViolationCasesByStatus(
  db: DbHandle,
  status: ViolationCaseStatus,
): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(violationCases)
    .where(eq(violationCases.status, status));
  return row?.total ?? 0;
}

export async function countPolicyApprovalsByStatus(
  db: DbHandle,
  status: PolicyApprovalStatus,
): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(policyApprovals)
    .where(approvalStatusFilter(status));
  return row?.total ?? 0;
}

export async function updateViolationCase(db: Database, id: string, patch: ViolationCaseUpdate) {
  const rows = await db
    .update(violationCases)
    .set({ ...definedPatch(patch), updatedAt: new Date() })
    .where(eq(violationCases.id, id))
    .returning();
  return firstOrNull(rows);
}
