import { fail } from '@agentport/core';
import {
  type ContentPolicyAction,
  type ContentPolicyCreate,
  type ContentPolicyUpdate,
  type IntegrationScope,
  type PolicyApprovalStatus,
  type PolicySourceKind,
  runWebhookSourceId,
  type ToolApprovalMethod,
  type ToolApprovalPolicyCreate,
  type ToolApprovalPolicyUpdate,
  type ViolationCaseStatus,
  type ViolationCaseUpdate,
  type WebhookDeliveryStatus,
  type WebhookEndpointUpdateInput,
  type WebhookEventType,
} from '@agentport/shared';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { lockAdminMutation } from './access.js';
import * as C from './crud.js';
import { createNotification, keysetPage, listAlertRecipientBusinessIds, lockPolicyApproval } from './crud.js';

const {
  agentRuns: ar,
  agents: ag,
  apiTokens: tok,
  authUsers: usr,
  contentPolicies: cp,
  conversations: cv,
  policyApprovals: pa,
  policyEvents: pe,
  toolApprovalPolicies: tap,
  violationCases: vc,
  webhookDeliveries: wd,
  webhookEndpoints: we,
} = S;

export type ContentPolicyRow = typeof cp.$inferSelect;
export type PolicyEventRow = typeof pe.$inferSelect;
export type PolicyApprovalRow = typeof pa.$inferSelect;
export type ViolationCaseRow = typeof vc.$inferSelect;
export type ToolApprovalPolicyRow = typeof tap.$inferSelect;
export const POLICY_APPROVAL_STALE_MESSAGE = '审批已失效，请重新发起';

export const listContentPolicies = (db: DbHandle) => C.listRows(db, cp, { orderBy: [cp.priority, cp.id] });

function validatePolicy(p: Pick<ContentPolicyCreate, 'direction' | 'action' | 'matchType' | 'pattern'>) {
  if (p.direction === 'outbound' && p.action === 'require_approval')
    fail('INVALID_INPUT', '出站策略只支持拦截或脱敏', { path: '/body/action' });
  if (p.matchType !== 'regex') return;
  try {
    new RegExp(p.pattern);
  } catch {
    fail('INVALID_INPUT', '正则表达式无效', { path: '/body/pattern' });
  }
}

export function createContentPolicy(db: Database, input: ContentPolicyCreate, createdBy: string) {
  validatePolicy(input);
  return C.insertOne(db, cp, { id: newId('contentPolicy'), ...input, createdBy });
}

export const updateContentPolicy = (db: Database, id: string, patch: ContentPolicyUpdate) =>
  db.transaction(async (tx) => {
    const cur = await C.forUpd(tx, cp, eq(cp.id, id));
    if (!cur) return null;
    validatePolicy({
      direction: patch.direction ?? cur.direction,
      action: patch.action ?? cur.action,
      matchType: patch.matchType ?? cur.matchType,
      pattern: patch.pattern ?? cur.pattern,
    });
    return C.updateById(tx, cp, id, {
      ...patch,
      version: sql`${cp.version} + 1`,
      updatedAt: new Date(),
    });
  });

export const deleteContentPolicy = (db: Database, id: string) => C.deleteById(db, cp, id);

export const listEnabledContentPolicies = (db: DbHandle, agentId: string | null) =>
  C.listRows(db, cp, {
    where: [eq(cp.enabled, true), C.nullOrEq(cp.agentId, agentId)],
    orderBy: [desc(cp.direction), cp.priority, cp.id],
  });

export const createPolicyEvent = (db: DbHandle, input: Omit<typeof pe.$inferInsert, 'id' | 'createdAt'>) =>
  C.insertOne(db, pe, { id: newId('policyEvent'), ...input });

export const linkPolicyEventToRun = async (db: DbHandle, id: string, runId: string) => {
  await db.update(pe).set({ runId }).where(eq(pe.id, id));
};

export const listPolicyEvents = (
  db: Database,
  i: {
    limit: number;
    cursor?: string;
    sourceKind?: PolicySourceKind;
    action?: ContentPolicyAction;
  },
) =>
  C.listKeyset(db, pe, {
    cursor: i.cursor,
    limit: i.limit,
    where: [C.optEq(pe.sourceKind, i.sourceKind), C.optEq(pe.action, i.action)],
  });

const approvalStatusWhere = (s: PolicyApprovalStatus) =>
  s === 'expired'
    ? or(eq(pa.status, 'expired'), and(eq(pa.status, 'pending'), lte(pa.expiresAt, sql`now()`)))
    : and(eq(pa.status, s), s === 'pending' ? gt(pa.expiresAt, sql`now()`) : undefined);

export async function listPolicyApprovals(
  db: Database,
  i: { status: PolicyApprovalStatus; limit: number; cursor?: string },
) {
  const page = await C.listKeyset(db, pa, {
    cursor: i.cursor,
    limit: i.limit,
    column: pa.requestedAt,
    where: [approvalStatusWhere(i.status)],
  });
  return page && i.status === 'expired'
    ? {
        items: page.items.map((r) => ({ ...r, status: 'expired' as const })),
        nextCursor: page.nextCursor,
      }
    : page;
}

export const getPolicyApproval = (db: DbHandle, id: string) => C.getById(db, pa, id);

export async function linkPolicyApprovalToRun(tx: Transaction, approvalId: string, runId: string) {
  const [run] = await tx.select({ conversationId: ar.conversationId }).from(ar).where(eq(ar.id, runId));
  const prev = run && (await getApprovedPolicyApprovalForConversation(tx, run.conversationId));
  const [appr] = await tx
    .update(pa)
    .set({ runId })
    .where(eq(pa.id, approvalId))
    .returning({ destination: pa.destination });
  if (!run || !appr?.destination) return;
  if (prev?.destination != null && prev.destination !== appr.destination)
    fail('CONTENT_APPROVAL_REQUIRED', '审批目标与当前会话不一致，请重新发起');
  const ok = await C.updateExists(
    tx,
    cv,
    { providerDestination: appr.destination },
    eq(cv.id, run.conversationId),
    or(isNull(cv.providerDestination), eq(cv.providerDestination, appr.destination)),
  );
  if (!ok) fail('CONTENT_APPROVAL_REQUIRED', '审批目标与当前会话不一致，请重新发起');
}

export const getApprovedPolicyApprovalForRun = async (db: DbHandle, runId: string) =>
  C.first(
    await C.listRows(db, pa, {
      where: [eq(pa.runId, runId), eq(pa.status, 'approved'), isNotNull(pa.consumedAt)],
      orderBy: [desc(pa.consumedAt), desc(pa.id)],
      limit: 1,
    }),
  );

export async function getApprovedPolicyApprovalForConversation(db: DbHandle, conversationId: string) {
  const [c] = await db
    .select({ destination: cv.providerDestination })
    .from(cv)
    .where(eq(cv.id, conversationId))
    .limit(1);
  if (c?.destination != null) return c;
  return C.first(
    await db
      .select({ destination: pa.destination })
      .from(pa)
      .innerJoin(ar, eq(ar.id, pa.runId))
      .where(and(eq(ar.conversationId, conversationId), eq(pa.status, 'approved'), isNotNull(pa.consumedAt)))
      .orderBy(desc(pa.consumedAt), desc(pa.id))
      .limit(1),
  );
}

export async function findOrCreatePolicyApproval(
  tx: Transaction,
  i: Omit<
    typeof pa.$inferInsert,
    'id' | 'status' | 'requestedAt' | 'decidedBy' | 'decidedAt' | 'note' | 'consumedAt'
  > & {
    policyId: string;
    destination: string;
  },
) {
  await lockPolicyApproval(tx, i.requestedBy, i.payloadHash, i.destination);
  const [row] = await C.listRows(tx, pa, {
    where: [
      or(eq(pa.status, 'approved'), eq(pa.status, 'pending')),
      isNull(pa.consumedAt),
      gt(pa.expiresAt, new Date()),
      eq(pa.requestedBy, i.requestedBy),
      eq(pa.payloadHash, i.payloadHash),
      eq(pa.destination, i.destination),
      eq(pa.policyId, i.policyId),
      eq(pa.policyVersion, i.policyVersion),
    ],
    orderBy: [sql`${pa.decidedAt} desc nulls last`, desc(pa.requestedAt)],
    limit: 1,
  });
  return row
    ? { approval: row, created: false }
    : { approval: await C.insertOne(tx, pa, { id: newId('policyApproval'), ...i }), created: true };
}

export const consumePolicyApproval = (db: DbHandle, id: string, dest?: string) =>
  C.updateById(
    db,
    pa,
    id,
    { consumedAt: new Date() },
    eq(pa.status, 'approved'),
    isNull(pa.consumedAt),
    gt(pa.expiresAt, new Date()),
    C.optEq(pa.destination, dest),
  );

export const decidePolicyApproval = (
  db: DbHandle,
  i: { id: string; decision: 'approve' | 'reject'; decidedBy: string; note?: string },
) =>
  C.updateById(
    db,
    pa,
    i.id,
    {
      status: i.decision === 'approve' ? 'approved' : 'rejected',
      decidedBy: i.decidedBy,
      decidedAt: new Date(),
      note: i.note ?? null,
    },
    eq(pa.status, 'pending'),
    gt(pa.expiresAt, new Date()),
  );

export async function createViolationCase(
  db: DbHandle,
  input: Omit<typeof vc.$inferInsert, 'id' | 'status' | 'createdAt' | 'updatedAt'>,
) {
  const row = await C.insertOne(db, vc, { id: newId('violationCase'), ...input });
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

export const listViolationCases = (db: Database, i: { status?: ViolationCaseStatus; limit: number; cursor?: string }) =>
  C.listKeyset(db, vc, { cursor: i.cursor, limit: i.limit, where: [C.optEq(vc.status, i.status)] });

export const countViolationCasesByStatus = (db: DbHandle, s: ViolationCaseStatus) =>
  C.countWhere(db, vc, eq(vc.status, s));
export const countPolicyApprovalsByStatus = (db: DbHandle, s: PolicyApprovalStatus) =>
  C.countWhere(db, pa, approvalStatusWhere(s));
export const updateViolationCase = (db: Database, id: string, patch: ViolationCaseUpdate) =>
  C.updateById(db, vc, id, C.patchFields(patch, { updatedAt: new Date() }));

// ── Tool approval policies ────────────────────────────────────────────────────

export const listToolApprovalPolicies = (db: Database) =>
  C.listRows(db, tap, { orderBy: [asc(tap.createdAt), asc(tap.id)] });

export const listEnabledToolPoliciesForTool = (
  db: DbHandle,
  i: {
    serverId: string;
    agentId: string | null;
    toolId: string;
    method: ToolApprovalMethod;
    pathTemplate: string;
  },
) =>
  C.listRows(db, tap, {
    where: [
      eq(tap.enabled, true),
      C.nullOrEq(tap.serverId, i.serverId),
      C.nullOrEq(tap.agentId, i.agentId),
      C.nullOrEq(tap.toolId, i.toolId),
      C.nullOrEq(tap.httpMethod, i.method),
      C.nullOrEq(tap.pathTemplate, i.pathTemplate),
    ],
    orderBy: [asc(tap.id)],
  });

export const listEnabledToolPoliciesForServer = (db: DbHandle, i: { serverId: string; agentId: string | null }) =>
  C.listRows(db, tap, {
    where: [
      eq(tap.enabled, true),
      C.nullOrEq(tap.serverId, i.serverId),
      C.nullOrEq(tap.agentId, i.agentId),
      isNull(tap.toolId),
      isNull(tap.httpMethod),
      isNull(tap.pathTemplate),
    ],
    orderBy: [asc(tap.id)],
  });

export const createToolApprovalPolicy = (db: Database, input: ToolApprovalPolicyCreate, actor: string) =>
  C.insertOne(db, tap, {
    id: newId('toolApprovalPolicy'),
    ...input,
    createdBy: actor,
    updatedBy: actor,
  });

export const updateToolApprovalPolicy = (
  db: Database,
  id: string,
  patch: ToolApprovalPolicyUpdate,
  actor: string,
  validate?: (cur: ToolApprovalPolicyRow) => Promise<void>,
) =>
  db.transaction(async (tx) => {
    const previous = await C.forUpd(tx, tap, eq(tap.id, id));
    if (!previous) return null;
    await validate?.(previous);
    const updated = await C.updateById(tx, tap, id, {
      ...patch,
      updatedBy: actor,
      version: sql`${tap.version} + 1`,
      updatedAt: new Date(),
    });
    return updated && { previous, updated };
  });

export const deleteToolApprovalPolicy = (db: Database, id: string) => C.deleteOne(db, tap, eq(tap.id, id));
export const toolApprovalPolicies = {
  create: createToolApprovalPolicy,
  delete: deleteToolApprovalPolicy,
};

// ── API tokens & Webhooks ─────────────────────────────────────────────────────

async function lockActiveOwner(tx: Transaction, o: { authUserId: string; ownerBusinessId: string }) {
  await lockAdminMutation(tx);
  if (
    !(await C.existsWhere(
      tx,
      usr,
      eq(usr.id, o.authUserId),
      eq(usr.businessId, o.ownerBusinessId),
      eq(usr.disabled, false),
    ))
  )
    fail('UNAUTHORIZED', '账户已删除或停用');
}

const tokCols = C.pickCols(
  tok,
  'id',
  'name',
  'tokenPrefix',
  'scopes',
  'expiresAt',
  'revokedAt',
  'lastUsedAt',
  'createdAt',
);
const weCols = {
  ...C.pickCols(we, 'id', 'name', 'direction', 'agentId', 'url', 'events', 'enabled', 'createdAt', 'updatedAt'),
  agentName: ag.name,
};
const wdCols = C.pickCols(
  wd,
  'id',
  'endpointId',
  'eventType',
  'sourceId',
  'status',
  'attempts',
  'nextAttemptAt',
  'lastError',
  'createdAt',
  'updatedAt',
  'deliveredAt',
);
const selectWebhookEndpoint = async (db: DbHandle, id: string) =>
  C.first(await db.select(weCols).from(we).leftJoin(ag, eq(ag.id, we.agentId)).where(eq(we.id, id)).limit(1));

export const listApiTokens = (db: DbHandle, i: { businessId: string; cursor?: string; limit: number }) =>
  keysetPage(db, {
    table: tok,
    cursor: i.cursor,
    limit: i.limit,
    where: [eq(tok.ownerBusinessId, i.businessId)],
    load: ({ where, limit }) =>
      db.select(tokCols).from(tok).where(where).orderBy(desc(tok.createdAt), desc(tok.id)).limit(limit),
  });

export const createApiToken = (
  db: Database,
  i: {
    authUserId: string;
    ownerBusinessId: string;
    name: string;
    tokenHash: string;
    tokenPrefix: string;
    scopes: IntegrationScope[];
    expiresAt?: Date | null;
  },
) =>
  db.transaction(async (tx) => {
    const { authUserId, ...v } = i;
    await lockActiveOwner(tx, { authUserId, ownerBusinessId: v.ownerBusinessId });
    return C.mustFirst(
      await tx
        .insert(tok)
        .values({ id: newId('apiToken'), ...v, expiresAt: v.expiresAt ?? null })
        .returning(tokCols),
    );
  });

export const revokeApiToken = (db: Database, businessId: string, id: string) =>
  C.updateExists(
    db,
    tok,
    { revokedAt: new Date(), updatedAt: new Date() },
    eq(tok.id, id),
    eq(tok.ownerBusinessId, businessId),
    isNull(tok.revokedAt),
  );

export const getApiTokenByHash = async (db: DbHandle, hash: string) =>
  C.first(
    await db
      .select(C.pickCols(tok, 'id', 'ownerBusinessId', 'scopes', 'expiresAt', 'revokedAt'))
      .from(tok)
      .where(eq(tok.tokenHash, hash))
      .limit(1),
  );

export const touchApiToken = async (db: Database, id: string) => {
  await db.update(tok).set({ lastUsedAt: new Date() }).where(eq(tok.id, id));
};

export const listWebhookEndpoints = (db: DbHandle, i: { businessId: string; cursor?: string; limit: number }) =>
  keysetPage(db, {
    table: we,
    cursor: i.cursor,
    limit: i.limit,
    where: [eq(we.ownerBusinessId, i.businessId)],
    load: ({ where, limit }) =>
      db
        .select(weCols)
        .from(we)
        .leftJoin(ag, eq(ag.id, we.agentId))
        .where(where)
        .orderBy(desc(we.createdAt), desc(we.id))
        .limit(limit),
  });

export const createWebhookEndpoint = (
  db: Database,
  i: {
    authUserId: string;
    ownerBusinessId: string;
    name: string;
    direction: 'inbound' | 'outbound';
    agentId?: string | null;
    url?: string | null;
    events?: WebhookEventType[];
    secretEncrypted: string;
  },
) =>
  db.transaction(async (tx) => {
    await lockActiveOwner(tx, i);
    const ins = C.mustFirst(
      await tx
        .insert(we)
        .values({
          id: newId('webhookEndpoint'),
          name: i.name,
          direction: i.direction,
          agentId: i.agentId ?? null,
          url: i.url ?? null,
          events: i.events ?? [],
          secretEncrypted: i.secretEncrypted,
          ownerBusinessId: i.ownerBusinessId,
        })
        .returning({ id: we.id }),
    );
    return C.mustFirst(await selectWebhookEndpoint(tx, ins.id).then((r) => (r ? [r] : [])));
  });

export const getWebhookEndpoint = async (db: DbHandle, ownerBusinessId: string, id: string) =>
  C.first(
    await db
      .select(weCols)
      .from(we)
      .leftJoin(ag, eq(ag.id, we.agentId))
      .where(and(eq(we.id, id), eq(we.ownerBusinessId, ownerBusinessId)))
      .limit(1),
  );

export const updateWebhookEndpoint = (
  db: Database,
  ownerBusinessId: string,
  id: string,
  patch: WebhookEndpointUpdateInput,
) =>
  db.transaction(async (tx) => {
    const cur = await C.forUpd(tx, we, eq(we.id, id), eq(we.ownerBusinessId, ownerBusinessId));
    if (!cur) return null;
    if (cur.direction === 'inbound') {
      if (patch.url !== undefined) fail('INVALID_INPUT', '入站端点不能配置 URL', { path: '/body/url' });
      if (patch.events !== undefined) fail('INVALID_INPUT', '入站端点不订阅事件', { path: '/body/events' });
    } else {
      if (patch.url !== undefined && !patch.url) fail('INVALID_INPUT', '出站端点必须配置 URL', { path: '/body/url' });
      if (patch.events !== undefined && patch.events.length === 0)
        fail('INVALID_INPUT', '至少订阅一个事件', { path: '/body/events' });
    }
    await C.updateById(
      tx,
      we,
      id,
      C.patchFields(patch, { updatedAt: new Date() }),
      eq(we.ownerBusinessId, ownerBusinessId),
    );
    return selectWebhookEndpoint(tx, id);
  });

export const listWebhookDeliveries = (
  db: DbHandle,
  endpointId: string,
  i: { cursor?: string; limit: number; status?: WebhookDeliveryStatus },
) =>
  keysetPage(db, {
    table: wd,
    cursor: i.cursor,
    limit: i.limit,
    where: [eq(wd.endpointId, endpointId), C.optEq(wd.status, i.status)],
    load: ({ where, limit }) =>
      db.select(wdCols).from(wd).where(where).orderBy(desc(wd.createdAt), desc(wd.id)).limit(limit),
  });

export const redeliverWebhookDelivery = (db: Database, endpointId: string, deliveryId: string) =>
  db.transaction(async (tx) => {
    const cur = await C.forUpd(tx, wd, eq(wd.id, deliveryId), eq(wd.endpointId, endpointId));
    if (!cur) return null;
    if (cur.status === 'delivering') fail('CONFLICT', '投递正在进行中，请稍后再试');
    const now = new Date();
    return C.mustFirst(
      await tx
        .update(wd)
        .set({
          status: 'pending',
          attempts: 0,
          nextAttemptAt: now,
          lastError: null,
          deliveredAt: null,
          updatedAt: now,
        })
        .where(and(eq(wd.id, deliveryId), eq(wd.endpointId, endpointId)))
        .returning(wdCols),
    );
  });

export const deleteWebhookEndpoint = (db: Database, businessId: string, id: string) =>
  C.deleteWhere(db, we, eq(we.id, id), eq(we.ownerBusinessId, businessId));

export async function getInboundWebhookEndpoint(db: DbHandle, id: string) {
  const r = await C.getOne(db, we, eq(we.id, id), eq(we.direction, 'inbound'));
  return r && r.agentId !== null ? { ...r, agentId: r.agentId } : null;
}

export const enqueueWebhookEvent = (
  db: DbHandle,
  i: { eventType: WebhookEventType; sourceId: string; ownerBusinessId: string; payload: string },
) =>
  db.transaction(async (tx) => {
    const eps = await tx
      .select({ id: we.id })
      .from(we)
      .where(
        and(
          eq(we.enabled, true),
          eq(we.direction, 'outbound'),
          eq(we.ownerBusinessId, i.ownerBusinessId),
          sql`${we.events} @> array[${i.eventType}]::text[]`,
        ),
      )
      .for('key share');
    if (eps.length === 0) return [];
    const rows = await tx
      .insert(wd)
      .values(
        eps.map((e) => ({
          id: newId('webhookDelivery'),
          endpointId: e.id,
          eventType: i.eventType,
          sourceId: i.sourceId,
          payload: i.payload,
        })),
      )
      .onConflictDoNothing()
      .returning({ id: wd.id });
    return rows.map((r) => r.id);
  });

export const cancelPendingRunFailedWebhooks = async (db: DbHandle, runId: string) => {
  await db
    .delete(wd)
    .where(
      and(
        inArray(wd.status, ['pending']),
        eq(wd.eventType, 'run.failed'),
        eq(wd.sourceId, runWebhookSourceId(runId, 'failed')),
      ),
    );
};

export const claimWebhookDeliveries = (db: Database, limit: number) =>
  db.transaction(async (tx) => {
    const rows = await tx
      .select({
        ...C.pickCols(wd, 'id', 'endpointId', 'eventType', 'sourceId', 'payload', 'attempts'),
        endpointName: we.name,
        url: we.url,
        secretEncrypted: we.secretEncrypted,
        enabled: we.enabled,
      })
      .from(wd)
      .innerJoin(we, eq(we.id, wd.endpointId))
      .where(
        or(
          and(eq(wd.status, 'pending'), sql`${wd.nextAttemptAt} <= now()`),
          and(eq(wd.status, 'delivering'), sql`${wd.updatedAt} < now() - interval '2 minutes'`),
        ),
      )
      .orderBy(asc(wd.nextAttemptAt), asc(wd.id))
      .limit(limit)
      .for('update', { of: wd, skipLocked: true });
    if (rows.length === 0) return [];
    const claimed = await tx
      .update(wd)
      .set({ status: 'delivering', attempts: sql`${wd.attempts} + 1`, updatedAt: new Date() })
      .where(
        inArray(
          wd.id,
          rows.map((r) => r.id),
        ),
      )
      .returning({ id: wd.id, attempts: wd.attempts });
    const byId = new Map(claimed.map((r) => [r.id, r.attempts]));
    return rows.map((r) => ({ ...r, attempts: byId.get(r.id) ?? r.attempts + 1 }));
  });

export const completeWebhookDelivery = (db: Database, id: string, attempts: number) =>
  C.updateExists(
    db,
    wd,
    { status: 'succeeded', deliveredAt: new Date(), lastError: null, updatedAt: new Date() },
    eq(wd.id, id),
    eq(wd.status, 'delivering'),
    eq(wd.attempts, attempts),
  );

export const failWebhookDelivery = (
  db: Database,
  id: string,
  attempts: number,
  error: string,
  nextAttemptAt: Date | null,
) =>
  C.updateExists(
    db,
    wd,
    nextAttemptAt === null
      ? { status: 'failed', lastError: error, updatedAt: new Date() }
      : { status: 'pending', lastError: error, nextAttemptAt, updatedAt: new Date() },
    eq(wd.id, id),
    eq(wd.status, 'delivering'),
    eq(wd.attempts, attempts),
  );
