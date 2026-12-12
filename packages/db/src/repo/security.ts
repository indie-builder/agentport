import { fail } from '@agentport/core';
import type * as SH from '@agentport/shared';
import { and, asc, desc, eq, gt, isNotNull, isNull, lte, or, type SQL, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';

const { agentRuns: ar, contentPolicies: cp, conversations: cv, policyApprovals: pa, policyEvents: pe } = S;
const { toolApprovalPolicies: tap, violationCases: vc } = S;
const [cpC, peC, paC] = [C.entityCrud(cp), C.entityCrud(pe), C.entityCrud(pa)];
const [vcC, tapC] = [C.entityCrud(vc), C.entityCrud(tap)];

export type ContentPolicyRow = typeof cp.$inferSelect;
export type PolicyEventRow = typeof pe.$inferSelect;
export type ToolApprovalPolicyRow = typeof tap.$inferSelect;
export const POLICY_APPROVAL_STALE_MESSAGE = '审批已失效，请重新发起';

const approvalWhere = (s: SH.PolicyApprovalStatus) =>
  s === 'expired'
    ? or(eq(pa.status, 'expired'), and(eq(pa.status, 'pending'), lte(pa.expiresAt, sql`now()`)))
    : and(eq(pa.status, s), s === 'pending' ? gt(pa.expiresAt, sql`now()`) : undefined);
const paValid = (s: 'approved' | 'pending') => [eq(pa.status, s), gt(pa.expiresAt, new Date())] as const;
const MATCH_COLS = ['requestedBy', 'payloadHash', 'destination', 'policyId', 'policyVersion'] as const;

export const listContentPolicies = (db: DbHandle) => cpC.list(db, { orderBy: [cp.priority, cp.id] });
export const deleteContentPolicy = cpC.del;
export const getPolicyApproval = paC.get;
export const countViolationCasesByStatus = (db: DbHandle, s: SH.ViolationCaseStatus) =>
  C.countWhere(db, vc, eq(vc.status, s));
export const countPolicyApprovalsByStatus = (db: DbHandle, s: SH.PolicyApprovalStatus) =>
  C.countWhere(db, pa, approvalWhere(s));
export const updateViolationCase = (db: Database, id: string, patch: SH.ViolationCaseUpdate) =>
  vcC.update(db, id, C.patchFields(patch, { updatedAt: new Date() }));
export const listViolationCases = (
  db: Database,
  i: { status?: SH.ViolationCaseStatus; limit: number; cursor?: string },
) => vcC.page(db, { cursor: i.cursor, limit: i.limit, where: [C.optEq(vc.status, i.status)] });

function validatePolicy(p: Pick<SH.ContentPolicyCreate, 'direction' | 'action' | 'matchType' | 'pattern'>) {
  if (p.direction === 'outbound' && p.action === 'require_approval')
    fail('INVALID_INPUT', '出站策略只支持拦截或脱敏', { path: '/body/action' });
  if (p.matchType !== 'regex') return;
  try {
    new RegExp(p.pattern);
  } catch {
    fail('INVALID_INPUT', '正则表达式无效', { path: '/body/pattern' });
  }
}

export function createContentPolicy(db: Database, input: SH.ContentPolicyCreate, createdBy: string) {
  validatePolicy(input);
  return cpC.insert(db, { id: newId('contentPolicy'), ...input, createdBy });
}

export const updateContentPolicy = (db: Database, id: string, patch: SH.ContentPolicyUpdate) =>
  db.transaction(async (tx) => {
    const cur = await cpC.lock(tx, id);
    if (!cur) return null;
    validatePolicy({ ...C.pickCols(cur, 'direction', 'action', 'matchType', 'pattern'), ...C.patchFields(patch) });
    return cpC.update(tx, id, { ...patch, version: sql`${cp.version} + 1`, updatedAt: new Date() });
  });

export const listEnabledContentPolicies = (db: DbHandle, agentId: string | null) =>
  cpC.list(db, {
    where: [eq(cp.enabled, true), C.nullOrEq(cp.agentId, agentId)],
    orderBy: [desc(cp.direction), cp.priority, cp.id],
  });
export const createPolicyEvent = (db: DbHandle, input: Omit<typeof pe.$inferInsert, 'id' | 'createdAt'>) =>
  peC.insert(db, { id: newId('policyEvent'), ...input });
export const linkPolicyEventToRun = async (db: DbHandle, id: string, runId: string) => {
  await db.update(pe).set({ runId }).where(eq(pe.id, id));
};
export const listPolicyEvents = (
  db: Database,
  i: { limit: number; cursor?: string; sourceKind?: SH.PolicySourceKind; action?: SH.ContentPolicyAction },
) =>
  peC.page(db, {
    cursor: i.cursor,
    limit: i.limit,
    where: [C.optEq(pe.sourceKind, i.sourceKind), C.optEq(pe.action, i.action)],
  });

export async function listPolicyApprovals(
  db: Database,
  i: { status: SH.PolicyApprovalStatus; limit: number; cursor?: string },
) {
  const page = await paC.page(db, {
    cursor: i.cursor,
    limit: i.limit,
    column: pa.requestedAt,
    where: [approvalWhere(i.status)],
  });
  return page && i.status === 'expired'
    ? { items: page.items.map((r) => ({ ...r, status: 'expired' as const })), nextCursor: page.nextCursor }
    : page;
}

export async function linkPolicyApprovalToRun(tx: Transaction, approvalId: string, runId: string) {
  const convId = await C.val(tx, ar, ar.conversationId, eq(ar.id, runId));
  const prev = convId ? await getApprovedPolicyApprovalForConversation(tx, convId) : null;
  const dest = (await paC.update(tx, approvalId, { runId }))?.destination;
  if (!convId || !dest) return;
  const mismatch = prev?.destination != null && prev.destination !== dest;
  const ok =
    !mismatch &&
    (await C.updateExists(
      tx,
      cv,
      { providerDestination: dest },
      eq(cv.id, convId),
      or(isNull(cv.providerDestination), eq(cv.providerDestination, dest)),
    ));
  if (!ok) fail('CONTENT_APPROVAL_REQUIRED', '审批目标与当前会话不一致，请重新发起');
}

export const getApprovedPolicyApprovalForRun = async (db: DbHandle, runId: string) => {
  const where = [eq(pa.runId, runId), eq(pa.status, 'approved'), isNotNull(pa.consumedAt)];
  return C.first(await paC.list(db, { where, orderBy: C.orderPair(pa.consumedAt, pa.id), limit: 1 }));
};

export async function getApprovedPolicyApprovalForConversation(db: DbHandle, convId: string) {
  const destination = await C.val(db, cv, cv.providerDestination, eq(cv.id, convId));
  if (destination != null) return { destination };
  return C.first(
    await db
      .select({ destination: pa.destination })
      .from(pa)
      .innerJoin(ar, eq(ar.id, pa.runId))
      .where(and(eq(ar.conversationId, convId), eq(pa.status, 'approved'), isNotNull(pa.consumedAt)))
      .orderBy(...C.orderPair(pa.consumedAt, pa.id))
      .limit(1),
  );
}

export async function findOrCreatePolicyApproval(
  tx: Transaction,
  i: Omit<
    typeof pa.$inferInsert,
    'id' | 'status' | 'requestedAt' | 'decidedBy' | 'decidedAt' | 'note' | 'consumedAt'
  > & { policyId: string; destination: string },
) {
  await C.lockPolicyApproval(tx, i.requestedBy, i.payloadHash, i.destination);
  const [row] = await paC.list(tx, {
    where: [
      or(eq(pa.status, 'approved'), eq(pa.status, 'pending')),
      isNull(pa.consumedAt),
      gt(pa.expiresAt, new Date()),
      ...MATCH_COLS.map((k) => eq(pa[k], i[k])),
    ],
    orderBy: [sql`${pa.decidedAt} desc nulls last`, desc(pa.requestedAt)],
    limit: 1,
  });
  return row
    ? { approval: row, created: false }
    : { approval: await paC.insert(tx, { id: newId('policyApproval'), ...i }), created: true };
}

export const consumePolicyApproval = (db: DbHandle, id: string, dest?: string) =>
  paC.update(
    db,
    id,
    { consumedAt: new Date() },
    ...paValid('approved'),
    isNull(pa.consumedAt),
    C.optEq(pa.destination, dest),
  );
export const decidePolicyApproval = (
  db: DbHandle,
  i: { id: string; decision: 'approve' | 'reject'; decidedBy: string; note?: string },
) => {
  const set = {
    status: i.decision === 'approve' ? ('approved' as const) : ('rejected' as const),
    decidedBy: i.decidedBy,
    decidedAt: new Date(),
    note: i.note ?? null,
  };
  return paC.update(db, i.id, set, ...paValid('pending'));
};

export async function createViolationCase(
  db: DbHandle,
  input: Omit<typeof vc.$inferInsert, 'id' | 'status' | 'createdAt' | 'updatedAt'>,
) {
  const row = await vcC.insert(db, { id: newId('violationCase'), ...input });
  const notif = {
    kind: 'policy_violation' as const,
    title: '内容策略违规',
    body: `策略「${row.policyName}」已生成违规工单，请在安全运营中处理`,
    link: '/security?tab=violations',
    sourceId: `policy-violation:${row.id}`,
  };
  await Promise.all(
    (await C.listAlertRecipientBusinessIds(db)).map((businessId) => C.createNotification(db, { businessId, ...notif })),
  );
  return row;
}

// ── Tool approval policies ────────────────────────────────────────────────────

export const listToolApprovalPolicies = (db: Database) =>
  tapC.list(db, { orderBy: C.orderPair(tap.createdAt, tap.id, 'asc') });
export const createToolApprovalPolicy = (db: Database, input: SH.ToolApprovalPolicyCreate, actor: string) =>
  tapC.insert(db, { id: newId('toolApprovalPolicy'), ...input, createdBy: actor, updatedBy: actor });
export const deleteToolApprovalPolicy = (db: Database, id: string) => C.deleteOne(db, tap, eq(tap.id, id));
export const toolApprovalPolicies = { create: createToolApprovalPolicy, delete: deleteToolApprovalPolicy };

const listEnabledTap = (db: DbHandle, serverId: string, agentId: string | null, extra: (SQL | undefined)[]) =>
  tapC.list(db, {
    where: [eq(tap.enabled, true), C.nullOrEq(tap.serverId, serverId), C.nullOrEq(tap.agentId, agentId), ...extra],
    orderBy: [asc(tap.id)],
  });
export const listEnabledToolPoliciesForTool = (
  db: DbHandle,
  i: { serverId: string; agentId: string | null; toolId: string; method: SH.ToolApprovalMethod; pathTemplate: string },
) =>
  listEnabledTap(db, i.serverId, i.agentId, [
    C.nullOrEq(tap.toolId, i.toolId),
    C.nullOrEq(tap.httpMethod, i.method),
    C.nullOrEq(tap.pathTemplate, i.pathTemplate),
  ]);
export const listEnabledToolPoliciesForServer = (db: DbHandle, i: { serverId: string; agentId: string | null }) =>
  listEnabledTap(db, i.serverId, i.agentId, [isNull(tap.toolId), isNull(tap.httpMethod), isNull(tap.pathTemplate)]);

export const updateToolApprovalPolicy = (
  db: Database,
  id: string,
  patch: SH.ToolApprovalPolicyUpdate,
  actor: string,
  validate?: (cur: ToolApprovalPolicyRow) => Promise<void>,
) =>
  db.transaction(async (tx) => {
    const previous = await tapC.lock(tx, id);
    if (!previous) return null;
    await validate?.(previous);
    const updated = await tapC.update(tx, id, {
      ...patch,
      updatedBy: actor,
      version: sql`${tap.version} + 1`,
      updatedAt: new Date(),
    });
    return updated && { previous, updated };
  });

export * from './integrations.js';
