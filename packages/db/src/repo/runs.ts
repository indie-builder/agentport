import { fail, mergeToolSteps, toStep } from '@agentport/core';
import * as SH from '@agentport/shared';
import * as D from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { getAgentRelation, getAuthUserForPrincipal, getUserAccess, ownerScopeWhere } from './access.js';
import { getAgentVersion, getBoundServersByAgentIds } from './agents.js';
import * as C from './crud.js';
import { markBySource } from './ops.js';
import { consumeInstructionPolicyApproval } from './runs-policy.js';
import { enqueueWebhookEvent } from './security.js';

const { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, ne, or, sql } = D;
const { agentRuns: ar, agentServers: asv, agents: ag, agentVersions: av, approvalRequests: apr, channelWakes: cw } = S;
const { conversations: cv, messages: msg, runFeedback: rf, runInstructions: ri, runQuestions: rq, servers: sv } = S;

const arCrud = C.entityCrud(ar);
const rfCrud = C.childCrud(rf, rf.runId, C.orderPair(rf.createdAt, rf.id, 'asc'));
const nowSql = sql`clock_timestamp()`;

export type RecheckApproval = (
  tx: Transaction,
  i: { runId: string; serverId: string; toolName: string },
) => Promise<string | null>;

// ── Predicates & Queries ──────────────────────────────────────────────────────

export const neverStartedFailureFilter = () =>
  and(eq(ar.status, 'failed'), eq(ar.errorKind, 'infra'), isNull(ar.startedAt));
export const isNeverStartedFailure = (
  run: { status: string; errorKind: string | null; startedAt: Date | null } | null | undefined,
) => run?.status === 'failed' && run.errorKind === 'infra' && run.startedAt === null;

const runCols = {
  ...C.pickCols(ar, 'id', 'agentId', 'status', 'trigger', 'scheduleId', 'startedAt', 'endedAt'),
  ...C.pickCols(ar, 'latencyMs', 'costUsd', 'turns', 'inputTokens', 'outputTokens', 'error', 'agentVersion'),
  agentName: ag.name,
};

type RunFilter = { agentId?: string; status?: SH.RunStatus; trigger?: SH.RunTrigger };

export async function listRuns(
  db: Database,
  o: RunFilter & { since?: Date; cursor?: string; limit: number; access: SH.AccessFilter },
) {
  const filters: (D.SQL | undefined)[] = [
    isNull(ar.channelId),
    ownerScopeWhere(ar.initiatedBy, o.access),
    C.optEq(ar.agentId, o.agentId),
    C.optEq(ar.status, o.status),
    C.optEq(ar.trigger, o.trigger),
    o.since && gte(ar.startedAt, o.since),
  ];
  if (o.cursor !== undefined) {
    const [curStart, anchorId] = SH.decodeCursor(o.cursor, 2) ?? [];
    const bad =
      curStart === undefined ||
      !anchorId ||
      anchorId.includes('\u0000') ||
      (curStart !== '' && !C.isCanonicalTimestamp(curStart));
    if (bad || !(await C.existsWhere(db, ar, ...filters, eq(ar.id, anchorId)))) return null;
    filters.push(
      curStart === ''
        ? sql`(${ar.startedAt} is null and ${ar.id} < ${anchorId})`
        : sql`(${ar.startedAt} is null or (${ar.startedAt}, ${ar.id}) < (${curStart}::timestamptz, ${anchorId}))`,
    );
  }
  const rows = await db
    .select({ ...runCols, startedAtCursor: C.cursorValueSql(ar.startedAt) })
    .from(ar)
    .leftJoin(ag, eq(ag.id, ar.agentId))
    .where(C.whereAnd(...filters))
    .orderBy(sql`${ar.startedAt} desc nulls last`, desc(ar.id))
    .limit(o.limit + 1);
  const last = rows.length > o.limit ? rows[o.limit - 1] : undefined;
  return {
    items: rows.slice(0, o.limit).map(({ startedAtCursor: _, ...item }) => item),
    nextCursor: last ? SH.encodeCursor([last.startedAtCursor ?? '', last.id]) : null,
  };
}

type PersonalRunFilter = RunFilter & { businessId: string; since: Date; until: Date };
const personalRunWhere = (businessId: string, since: Date, until: Date) => [
  eq(ar.subjectKind, 'user'),
  eq(ar.initiatedBy, businessId),
  gte(ar.createdAt, since),
  lte(ar.createdAt, until),
];
const personalFilters = (o: PersonalRunFilter) => [
  ...personalRunWhere(o.businessId, o.since, o.until),
  isNull(ar.channelId),
  C.optEq(ar.agentId, o.agentId),
  C.optEq(ar.status, o.status),
  C.optEq(ar.trigger, o.trigger),
];
const personalRunRows = (db: Database, businessId: string, where: D.SQL | undefined, limit: number) => {
  const conversationId = sql<
    string | null
  >`case when ${cv.createdBy} = ${businessId} then ${ar.conversationId} else null end`;
  return db
    .select({ ...runCols, createdAt: ar.createdAt, conversationId })
    .from(ar)
    .leftJoin(ag, eq(ag.id, ar.agentId))
    .leftJoin(cv, eq(cv.id, ar.conversationId))
    .where(where)
    .orderBy(...C.orderPair(ar.createdAt, ar.id))
    .limit(limit);
};

export const listPersonalRuns = (db: Database, o: PersonalRunFilter & { cursor?: string; limit: number }) =>
  C.keysetPage(db, {
    table: ar,
    cursor: o.cursor,
    limit: o.limit,
    where: personalFilters(o),
    load: ({ where, limit }) => personalRunRows(db, o.businessId, where, limit),
  });

export async function listPersonalRunsForExport(db: Database, o: PersonalRunFilter) {
  const rows = await personalRunRows(db, o.businessId, C.whereAnd(...personalFilters(o)), 5001);
  return { items: rows.slice(0, 5000), truncated: rows.length > 5000 };
}

const statusCount = (s: SH.RunStatus) => sql<number>`count(*) filter (where ${ar.status} = ${s})::int`;

export async function personalUsageSummary(db: Database, o: { businessId: string; since: Date; until: Date }) {
  const cols = {
    runCount: sql<number>`count(*)::int`,
    succeeded: statusCount('succeeded'),
    failed: statusCount('failed'),
    cancelled: statusCount('cancelled'),
    timeout: statusCount('timeout'),
    queued: statusCount('queued'),
    running: statusCount('running'),
    inputTokens: sql<number>`coalesce(sum(${ar.inputTokens}), 0)::int`,
    outputTokens: sql<number>`coalesce(sum(${ar.outputTokens}), 0)::int`,
    costUsd: sql<string | null>`sum(${ar.costUsd})::text`,
    costRecordedRuns: sql<number>`count(*) filter (where ${ar.costUsd} is not null)::int`,
  };
  const r = C.mustFirst(
    await db
      .select(cols)
      .from(ar)
      .where(and(...personalRunWhere(o.businessId, o.since, o.until))),
  );
  return { ...r, costMissingRuns: r.runCount - r.costRecordedRuns };
}

const runServerScope = (serverId: string) =>
  sql`((${ar.serverIds} is not null and ${ar.serverIds} @> ${JSON.stringify([serverId])}::text::jsonb) or (${ar.serverIds} is null and exists (select 1 from ${asv} where ${asv.serverId} = ${serverId} and (${asv.agentId} = ${ar.agentId} or exists (select 1 from ${ag} child where child.id = ${asv.agentId} and child.parent_id = ${ar.agentId} and child.enabled)))))`;

export async function getRunServerSnapshot(
  db: DbHandle,
  runId: string,
  serverId: string,
): Promise<SH.AgentDefinitionServer | null> {
  const runColsSnap = C.pickCols(ar, 'agentId', 'agentVersion', 'definitionSnapshot', 'startedAt', 'serverIds');
  const [run] = await db.select(runColsSnap).from(ar).where(eq(ar.id, runId)).limit(1);
  if (!run) return null;
  const ver =
    run.definitionSnapshot === null && run.agentVersion !== null
      ? await getAgentVersion(db, run.agentId, run.agentVersion)
      : null;
  if (run.definitionSnapshot === null && run.agentVersion !== null && !ver?.definition)
    fail('FORBIDDEN', '主智能体发布版本不存在，无法确认工具定义');
  const def = run.definitionSnapshot ?? ver?.definition ?? null;
  const agCols = C.pickCols(ag, 'id', 'publishedVersion', 'publishedAt', 'enabled');
  const liveRefs = def
    ? null
    : await db.select(agCols).from(ag).where(eq(ag.parentId, run.agentId)).orderBy(asc(ag.id));
  const rawRefs = def ? def.resources.subAgents : (liveRefs ?? []);
  const subIds = rawRefs.map((c) => c.id);
  const versionPairs = rawRefs.flatMap((r) =>
    r.publishedVersion !== null ? [[r.id, r.publishedVersion] as const] : [],
  );
  const [liveRows, versionRows] = await Promise.all([
    liveRefs !== null
      ? Promise.resolve(liveRefs)
      : subIds.length
        ? db.select({ id: ag.id, enabled: ag.enabled }).from(ag).where(inArray(ag.id, subIds))
        : Promise.resolve([]),
    versionPairs.length
      ? db
          .select({ agentId: av.agentId, version: av.version, definition: av.definition })
          .from(av)
          .where(or(...versionPairs.map(([agentId, version]) => and(eq(av.agentId, agentId), eq(av.version, version)))))
      : Promise.resolve([]),
  ]);
  const liveMap = new Map(liveRows.map((c) => [c.id, c.enabled]));
  const versionMap = new Map(versionRows.map((v) => [`${v.agentId}:${v.version}`, v.definition]));
  const children: { agentId: string; definition: SH.AgentDefinition | null }[] = [];
  let failReason: string | null = null;
  for (const ref of rawRefs) {
    const pv = ref.publishedVersion;
    const cDef = pv === null ? null : (versionMap.get(`${ref.id}:${pv}`) ?? null);
    const pubAt = 'publishedAt' in ref ? ref.publishedAt : null;
    if (liveMap.get(ref.id) !== true) failReason ??= '子专家已停用或移除，无法确认工具定义';
    else if (def !== null && pv === null) failReason ??= '子专家未固定发布版本，无法确认工具定义';
    else if (pv !== null && !cDef) failReason ??= '子专家发布版本不存在，无法确认工具定义';
    else if (def === null && pv !== null && (!run.startedAt || !pubAt || pubAt > run.startedAt))
      failReason ??= '子专家在运行开始后重新发布，无法确认工具定义';
    else children.push({ agentId: ref.id, definition: cDef });
  }
  const liveIds = [
    ...(def === null ? [run.agentId] : []),
    ...children.filter((c) => c.definition === null).map((c) => c.agentId),
  ];
  const live = liveIds.length ? await getBoundServersByAgentIds(db, liveIds) : null;
  const of = (aid: string, d: SH.AgentDefinition | null): SH.AgentDefinitionServer[] =>
    d ? d.resources.servers : (live?.get(aid) ?? []).map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() }));
  const server = [...of(run.agentId, def), ...children.flatMap((c) => of(c.agentId, c.definition))].find(
    (s) => s.id === serverId,
  );
  if (failReason && (def === null || !server)) fail('FORBIDDEN', failReason);
  if (!server) fail('FORBIDDEN', '工具所属连接器绑定已移除或变更，无法确认工具定义');
  return server;
}

export const isRunActive = async (db: Database, runId: string) =>
  SH.isActiveRunStatus((await C.val(db, ar, ar.status, eq(ar.id, runId))) ?? undefined);
export const getRunConversationId = (db: Database, runId: string) => C.val(db, ar, ar.conversationId, eq(ar.id, runId));
export const getRunInitiator = (db: DbHandle, runId: string) => C.val(db, ar, ar.initiatedBy, eq(ar.id, runId));
export const getRunAgentId = (db: DbHandle, runId: string) => C.val(db, ar, ar.agentId, eq(ar.id, runId));
export const isRunBoundToServer = (db: DbHandle, runId: string, serverId: string) =>
  C.existsWhere(db, ar, eq(ar.id, runId), runServerScope(serverId));

const unstartedCols = C.pickCols(ar, 'id', 'agentId', 'conversationId', 'channelId', 'initiatedBy', 'metadata');
type UnstartedRun = Pick<typeof ar.$inferSelect, keyof typeof unstartedCols>;

const transitionQueuedRun = (
  db: DbHandle,
  runId: string,
  status: 'failed' | 'cancelled',
  where: D.SQL | undefined,
  error: string | null,
  patch?: Partial<typeof ar.$inferInsert>,
  after?: (tx: Transaction, row: UnstartedRun) => Promise<void>,
) =>
  db.transaction(async (tx) => {
    const [row] = await tx
      .update(ar)
      .set({ status, endedAt: new Date(), ...patch })
      .where(and(eq(ar.id, runId), where))
      .returning(unstartedCols);
    if (!row) return undefined;
    await after?.(tx, row);
    if (row.initiatedBy !== null) {
      const ev = SH.buildRunWebhookEvent({ status, error, eventId: newId('webhookEvent') }, row);
      await enqueueWebhookEvent(tx, { ...ev, ownerBusinessId: row.initiatedBy });
    }
    return row;
  });

export const failUnstartedRun = (
  db: DbHandle,
  runId: string,
  i: { error: string; errorKind: Extract<SH.RunErrorKind, 'agent' | 'infra'>; includeNeverStarted?: boolean },
  afterFail?: (tx: Transaction, row: UnstartedRun) => Promise<void>,
) =>
  transitionQueuedRun(
    db,
    runId,
    'failed',
    i.includeNeverStarted ? or(eq(ar.status, 'queued'), neverStartedFailureFilter()) : eq(ar.status, 'queued'),
    i.error,
    { error: i.error, errorKind: i.errorKind },
    afterFail,
  );

export const cancelQueuedRun = (db: DbHandle, runId: string) =>
  transitionQueuedRun(db, runId, 'cancelled', eq(ar.status, 'queued'), null, undefined, async (tx, q) => {
    if (q.channelId !== null) await requeueUndeliveredInstructionWakes(tx, { runId: q.id, agentId: q.agentId });
  });

export async function getRunApprovalSubject(db: DbHandle, runId: string) {
  const cols = C.pickCols(
    ar,
    'agentId',
    'subjectKind',
    'initiatedBy',
    'serviceId',
    'channelId',
    'conversationId',
    'trigger',
  );
  const [run] = await db.select(cols).from(ar).where(eq(ar.id, runId)).limit(1);
  if (!run || (run.trigger === 'channel' && run.channelId === null)) return null;
  if (run.subjectKind === 'service')
    return run.serviceId === 'system' || run.serviceId === 'mcp'
      ? { agentId: run.agentId, subjectKind: run.subjectKind, roles: [`service:${run.serviceId}`] }
      : null;
  if (run.subjectKind !== 'user' || run.initiatedBy === null) return null;
  const { agentId, initiatedBy, channelId, conversationId } = run;
  const [account, access, rel] = await Promise.all([
    getAuthUserForPrincipal(db, initiatedBy),
    getUserAccess(db, initiatedBy),
    getAgentRelation(db, agentId, initiatedBy),
  ]);
  if (!account || account.disabled || !rel.exists || rel.inactive) return null;
  let channelRole: string | null = null;
  if (channelId === null) {
    if (!SH.agentPermissionAllows(access.grants, 'agents.use', rel, initiatedBy)) return null;
  } else {
    const lane = conversationId
      ? await C.getRunChannelAccess(db, { channelId, agentId, conversationId, businessId: initiatedBy })
      : null;
    const valid =
      lane &&
      lane.conversationChannelId === channelId &&
      lane.conversationAgentId === agentId &&
      lane.archivedAt === null &&
      lane.role &&
      lane.role !== 'viewer' &&
      lane.bindingStatus === 'active';
    if (!valid) return null;
    channelRole = lane.role;
  }
  return {
    agentId,
    subjectKind: run.subjectKind,
    roles: [
      ...access.roles.map((r) => `platform:${r.id}`),
      ...(rel.ownerBusinessId === initiatedBy ? ['agent:owner'] : []),
      ...(rel.canMaintain ? ['agent:maintainer'] : []),
      ...(rel.canUse || rel.canMaintain || rel.organizationVisible || rel.isDefault ? ['agent:user'] : []),
      ...(channelRole !== null ? [`channel:${channelRole}`] : []),
    ],
  };
}

const patchRun = async (db: Database, id: string, set: Partial<typeof ar.$inferInsert>) => {
  await db.update(ar).set(set).where(eq(ar.id, id));
};
export const setRunMcpToken = (
  db: Database,
  runId: string,
  mcpTokenHash: string,
  mcpTokenExpiresAt: Date,
  modelTokenHash?: string | null,
  serverIds?: string[],
) => patchRun(db, runId, C.patchFields({ modelTokenHash, serverIds }, { mcpTokenHash, mcpTokenExpiresAt }));
export const setRunModelTokenHash = (db: Database, runId: string, modelTokenHash: string | null) =>
  patchRun(db, runId, { modelTokenHash });
export const clearRunTokens = (db: Database, runId: string) =>
  patchRun(db, runId, { mcpTokenHash: null, mcpTokenExpiresAt: null, modelTokenHash: null });

export const findRunByModelToken = async (db: Database, tokenHash: string) =>
  C.first(
    await db
      .select({ runId: ar.id, conversationId: ar.conversationId, agentId: ar.agentId })
      .from(ar)
      .where(and(eq(ar.modelTokenHash, tokenHash), eq(ar.status, 'running')))
      .limit(1),
  );
export const getRunToken = async (db: Database, runId: string, serverId: string) =>
  C.first(
    await db
      .select({ hash: ar.mcpTokenHash, expiresAt: ar.mcpTokenExpiresAt })
      .from(ar)
      .where(and(eq(ar.id, runId), runServerScope(serverId)))
      .limit(1),
  );

// ── Tool approval requests ────────────────────────────────────────────────────

type RunToolKey = { runId: string; serverId: string; toolName: string };
const aprKey = (k: RunToolKey) =>
  and(eq(apr.runId, k.runId), eq(apr.serverId, k.serverId), eq(apr.toolName, k.toolName));
const undecidedApr = () => [isNull(apr.approvedAt), isNull(apr.deniedAt)];
const activeAprWhere = (now: Date | D.SQL = nowSql) => [
  isNull(apr.supersededAt),
  ...undecidedApr(),
  or(isNull(apr.expiresAt), gt(apr.expiresAt, now)),
];
const aprRet = { id: apr.id, runId: apr.runId, channelId: apr.channelId };
const markRead = (tx: Transaction, rows: { id: string; runId: string | null; channelId: string | null }[]) =>
  Promise.all(
    rows.flatMap((r) =>
      r.runId
        ? [markBySource(tx, 'approval', r.channelId ? `channel-approval:${r.id}` : `approval:${r.runId}:${r.id}`)]
        : [],
    ),
  );

export const getCurrentApproval = (db: DbHandle, i: RunToolKey & { decisionHash: string }) =>
  C.getOne(db, apr, aprKey(i), isNull(apr.supersededAt), eq(apr.decisionHash, i.decisionHash));
export const getApprovalById = (db: DbHandle, i: RunToolKey & { approvalId: string }) =>
  C.getOne(db, apr, eq(apr.id, i.approvalId), aprKey(i));
export const lockRunForApproval = arCrud.lock;

export async function supersedeMismatchedApprovals(db: Transaction, i: RunToolKey & { decisionHash: string | null }) {
  const mismatch = i.decisionHash === null ? undefined : ne(apr.decisionHash, i.decisionHash);
  const where = and(aprKey(i), isNull(apr.supersededAt), isNotNull(apr.decisionHash), mismatch);
  await markRead(db, await db.update(apr).set({ supersededAt: nowSql }).where(where).returning(aprRet));
}

export async function voidPendingToolApprovals(
  tx: Transaction,
  serverId: string,
  names: readonly string[],
  by: string,
) {
  if (!names.length) return [];
  const pending = [eq(apr.serverId, serverId), inArray(apr.toolName, [...names]), ...undecidedApr()];
  const patch = { supersededAt: nowSql, deniedAt: nowSql, deniedByBusinessId: by };
  const runRows = await tx
    .update(apr)
    .set(patch)
    .where(and(...pending, isNotNull(apr.runId), isNull(apr.supersededAt)))
    .returning(aprRet);
  const uiRows = await tx
    .delete(apr)
    .where(and(...pending, isNull(apr.runId)))
    .returning({ id: apr.id });
  await markRead(tx, runRows);
  return [...runRows, ...uiRows].map((r) => r.id);
}

const isLiveApproval = (r: typeof apr.$inferSelect) =>
  r.approvedAt !== null || r.deniedAt !== null || r.expiresAt === null || r.expiresAt.getTime() > Date.now();

export async function requestApproval(
  tx: Transaction,
  i: RunToolKey & { decisionHash: string; expiresAt?: Date | null; argumentsSummary?: Record<string, unknown> | null },
) {
  const run = await lockRunForApproval(tx, i.runId);
  const existing = await getCurrentApproval(tx, i);
  if (existing && isLiveApproval(existing)) return existing;
  if (existing) await tx.update(apr).set({ supersededAt: nowSql }).where(eq(apr.id, existing.id));
  return C.insertOne(tx, apr, { id: newId('approval'), ...i, channelId: run?.channelId ?? null });
}

export const expireStaleApprovals = (db: DbHandle, now: Date) =>
  db
    .update(apr)
    .set({ expiredAt: now })
    .where(and(...undecidedApr(), isNull(apr.expiredAt), isNotNull(apr.expiresAt), lte(apr.expiresAt, now)))
    .returning(C.pickCols(apr, 'id', 'runId', 'serverId', 'toolName', 'conversationId', 'channelId'));

export async function listApprovalRequests(db: Database, runId: string) {
  const cols = {
    ...C.pickCols(apr, 'id', 'serverId', 'toolName', 'createdAt', 'approvedAt', 'deniedAt', 'expiresAt'),
    serverName: sv.name,
  };
  const rows = await db
    .select(cols)
    .from(apr)
    .leftJoin(sv, eq(sv.id, apr.serverId))
    .where(and(eq(apr.runId, runId), isNull(apr.supersededAt), isNotNull(apr.decisionHash)))
    .orderBy(...C.orderPair(apr.createdAt, apr.id, 'asc'));
  return rows.map((r) => ({ ...r, runId }));
}

export async function applyApprovalDecision(
  tx: Transaction,
  i: RunToolKey & {
    approvalId: string;
    decisionHash: string | null;
    supersededAt: Date | null;
    approvedAt?: Date | null;
    decision: 'approve' | 'deny';
    businessId: string;
    scopeWhere: D.SQL;
  },
  recheck: RecheckApproval,
) {
  const current =
    i.decisionHash === null || i.supersededAt !== null
      ? null
      : await recheck(tx, C.pickCols(i, 'runId', 'serverId', 'toolName'));
  if (current === null || current !== i.decisionHash) return { kind: 'decision_changed' as const };
  if (i.decision === 'approve' && i.approvedAt != null) return { kind: 'already_approved' as const };
  const patch =
    i.decision === 'approve'
      ? { approvedAt: nowSql, approvedByBusinessId: i.businessId }
      : { deniedAt: nowSql, deniedByBusinessId: i.businessId };
  const where = [eq(apr.id, i.approvalId), i.scopeWhere, eq(apr.decisionHash, current), ...activeAprWhere()];
  const decided = await C.updateOne(tx, apr, patch, ...where);
  return decided ? { kind: 'ok' as const, approval: decided } : { kind: 'conflict' as const };
}

export const decideToolApproval = (
  db: Database,
  i: { runId: string; approvalId: string; businessId: string; decision: 'approve' | 'deny' },
  recheck: RecheckApproval,
) =>
  db.transaction(async (tx) => {
    const run = await lockRunForApproval(tx, i.runId);
    const approval = await C.getOne(tx, apr, eq(apr.id, i.approvalId), eq(apr.runId, i.runId));
    if (!run || run.channelId !== null || !approval) return { kind: 'not_found' as const };
    if (run.status !== 'running') return { kind: 'conflict' as const };
    const ctx = {
      ...C.pickCols(approval, 'serverId', 'toolName', 'decisionHash', 'supersededAt', 'approvedAt'),
      ...i,
      scopeWhere: eq(apr.runId, i.runId),
    };
    const res = await applyApprovalDecision(tx, ctx, recheck);
    if (res.kind === 'already_approved')
      return {
        kind: 'ok' as const,
        approval,
        waiting: approval.expiresAt !== null && approval.expiresAt.getTime() > Date.now(),
      };
    return res.kind === 'ok'
      ? { kind: 'ok' as const, approval: res.approval, waiting: res.approval.expiresAt !== null }
      : { kind: 'conflict' as const };
  });

export async function getRunPendingAction(db: DbHandle, runId: string): Promise<SH.RunPendingAction | null> {
  const now = new Date();
  const aprConds = [eq(apr.runId, runId), isNotNull(apr.decisionHash), isNull(apr.expiredAt), ...activeAprWhere(now)];
  const [a, q] = await Promise.all([
    C.countWhere(db, apr, ...aprConds),
    C.countWhere(db, rq, eq(rq.runId, runId), eq(rq.status, 'pending'), gt(rq.expiresAt, now)),
  ]);
  return a > 0 ? { type: 'tool_approval', count: a } : q > 0 ? { type: 'question', count: q } : null;
}

const runDetailCols = {
  ...runCols,
  ...C.pickCols(ar, 'conversationId', 'channelId', 'channelTriggerMessageId', 'initiatedBy', 'sessionId', 'sandboxId'),
  env: {
    environmentId: ar.runtimeEnvironmentId,
    environmentName: ar.runtimeEnvironmentName,
    versionId: ar.runtimeEnvironmentVersionId,
    imageId: ar.runtimeEnvironmentImageId,
  },
  conversationAgentId: cv.agentId,
  conversationTitle: cv.title,
};

export async function getRunDetail(db: Database, runId: string) {
  const [row] = await db
    .select(runDetailCols)
    .from(ar)
    .leftJoin(ag, eq(ag.id, ar.agentId))
    .leftJoin(cv, eq(cv.id, ar.conversationId))
    .where(eq(ar.id, runId))
    .limit(1);
  if (!row) return null;
  const { conversationAgentId, conversationTitle, env, ...run } = row;
  const msgRows = await db
    .select(C.pickCols(msg, 'id', 'role', 'content', 'createdAt'))
    .from(msg)
    .where(eq(msg.runId, runId))
    .orderBy(...C.orderPair(msg.createdAt, msg.id, 'asc'));
  const hasEnv = env.environmentId && env.environmentName && env.versionId && env.imageId;
  const runtimeEnvironment = hasEnv ? (env as SH.ResolvedRuntimeEnvironment) : null;
  const conversation = {
    id: run.conversationId,
    agentId: conversationAgentId ?? run.agentId,
    title: conversationTitle ?? '',
  };
  return {
    run: { ...run, runtimeEnvironment },
    steps: mergeToolSteps(msgRows.map(toStep).filter((s): s is SH.RunStep => s !== null)),
    conversation,
  };
}

// ── Run feedback ──────────────────────────────────────────────────────────────

export const createRunFeedback = (db: DbHandle, input: Omit<typeof rf.$inferInsert, 'id' | 'createdAt'>) =>
  rfCrud.insert(db, { id: newId('runFeedback'), ...input });
export const listRunFeedback = rfCrud.listByParent;
export const getRunFeedback = rfCrud.get;
export const setRunFeedbackEvalCase = (db: DbHandle, id: string, evalCaseId: string) =>
  rfCrud.update(db, id, { evalCaseId }, isNull(rf.evalCaseId));
export const getRunMessage = async (db: DbHandle, runId: string, messageId: string) => {
  const id = await C.val(db, msg, msg.id, eq(msg.id, messageId), eq(msg.runId, runId), eq(msg.role, 'assistant'));
  return id ? { id } : null;
};

// ── Run instructions ──────────────────────────────────────────────────────────

export const createRunInstruction = (
  db: Database,
  i: {
    runId: string;
    channelMessageId: string;
    body: string;
    createdBy: string;
    fallbackDestination: string;
    consumePolicyApprovalId?: string;
    wake: { id: string; claimedAt: Date };
  },
) =>
  db.transaction(async (tx) => {
    const run = await arCrud.lock(tx, i.runId);
    if (!run || !SH.isActiveRunStatus(run.status)) return 'run_ended' as const;
    if (!(await C.markChannelWakeEnqueued(tx, i.wake))) return 'claim_lost' as const;
    const pol = { approvalId: i.consumePolicyApprovalId, fallbackDestination: i.fallbackDestination };
    await consumeInstructionPolicyApproval(tx, run, pol);
    const row = { id: newId('runInstruction'), ...C.pickCols(i, 'runId', 'channelMessageId', 'body', 'createdBy') };
    await tx.insert(ri).values(row).onConflictDoNothing();
    return 'enqueued' as const;
  });

export async function requeueUndeliveredInstructionWakes(db: DbHandle, i: { runId: string; agentId: string }) {
  const where = [eq(ri.runId, i.runId), isNull(ri.deliveredAt), isNotNull(ri.channelMessageId)];
  const ids = (await C.pluck(db, ri, ri.channelMessageId, { where })).filter((id): id is string => id !== null);
  if (ids.length === 0) return 0;
  const now = new Date();
  const patch = {
    status: 'pending' as const,
    claimedAt: null,
    nextAttemptAt: now,
    updatedAt: now,
    lastError: '运行已结束，追加指令未送达，已重新唤醒',
  };
  const conds = [eq(cw.agentId, i.agentId), inArray(cw.channelMessageId, ids), eq(cw.status, 'enqueued')];
  return C.updateCount(db, cw, patch, ...conds);
}

export const resetInstructionDeliveryForRun = async (db: DbHandle, runId: string) => {
  await db.update(ri).set({ deliveredAt: null }).where(eq(ri.runId, runId));
};
export const listPendingRunInstructions = (db: DbHandle, runId: string) =>
  db
    .select({ id: ri.id, body: ri.body })
    .from(ri)
    .where(and(eq(ri.runId, runId), isNull(ri.deliveredAt)))
    .orderBy(...C.orderPair(ri.createdAt, ri.id, 'asc'));
export const markRunInstructionDelivered = async (db: DbHandle, id: string) => {
  await db
    .update(ri)
    .set({ deliveredAt: new Date() })
    .where(and(eq(ri.id, id), isNull(ri.deliveredAt)));
};

export * from './runs-external.js';
export * from './runs-questions.js';
