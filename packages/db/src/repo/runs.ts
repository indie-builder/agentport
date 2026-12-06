import { AppError, fail, mergeToolSteps, providerRouteDestination, toStep } from '@agentport/core';
import {
  type AccessFilter,
  type AgentDefinition,
  type AgentDefinitionServer,
  agentPermissionAllows,
  buildRunWebhookEvent,
  decodeCursor,
  encodeCursor,
  isActiveRunStatus,
  type NativeQuestions,
  type PublicQuestionResponse,
  questionPhase,
  questionResponseSchema,
  type ResolvedRuntimeEnvironment,
  type RunErrorKind,
  type RunPendingAction,
  type RunQuestion,
  type RunStatus,
  type RunStep,
  type RunTrigger,
} from '@agentport/shared';
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, ne, or, type SQL, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { getAgentRelation, getAuthUserForPrincipal, getUserAccess, ownerScopeWhere } from './access.js';
import { getAgentsByIds, getAgentVersion, getBoundServersByAgentIds } from './agents.js';
import * as C from './crud.js';
import {
  type CursorPage,
  cursorValueSql,
  getRunChannelAccess,
  isCanonicalTimestamp,
  keysetPage,
  markChannelWakeEnqueued,
} from './crud.js';
import { markBySource } from './ops.js';
import { getModelProvider } from './platform.js';
import {
  consumePolicyApproval,
  enqueueWebhookEvent,
  getApprovedPolicyApprovalForConversation,
  getApprovedPolicyApprovalForRun,
  linkPolicyApprovalToRun,
  POLICY_APPROVAL_STALE_MESSAGE,
} from './security.js';

const {
  agentRuns: ar,
  agentServers: asv,
  agents: ag,
  approvalRequests: apr,
  channelWakes: cw,
  conversations: cv,
  messages: msg,
  runFeedback: rf,
  runInstructions: ri,
  runQuestions: rq,
  servers: sv,
} = S;

export type RunFeedbackRow = typeof rf.$inferSelect;
export type RunListItem = Pick<
  typeof ar.$inferSelect,
  | 'id'
  | 'scheduleId'
  | 'agentId'
  | 'status'
  | 'startedAt'
  | 'endedAt'
  | 'latencyMs'
  | 'costUsd'
  | 'turns'
  | 'inputTokens'
  | 'outputTokens'
  | 'error'
  | 'agentVersion'
> & { agentName: string | null };

export type RunDetail = {
  run: RunListItem &
    Pick<
      typeof ar.$inferSelect,
      'conversationId' | 'channelId' | 'channelTriggerMessageId' | 'initiatedBy' | 'sessionId' | 'sandboxId'
    > & {
      runtimeEnvironment: ResolvedRuntimeEnvironment | null;
    };
  steps: RunStep[];
  conversation: { id: string; agentId: string; title: string };
};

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
  ...C.pickCols(
    ar,
    'id',
    'agentId',
    'status',
    'trigger',
    'scheduleId',
    'startedAt',
    'endedAt',
    'latencyMs',
    'costUsd',
    'turns',
    'inputTokens',
    'outputTokens',
    'error',
    'agentVersion',
  ),
  agentName: ag.name,
};

export async function listRuns(
  db: Database,
  o: {
    agentId?: string;
    status?: RunStatus;
    trigger?: RunTrigger;
    since?: Date;
    cursor?: string;
    limit: number;
    access: AccessFilter;
  },
): Promise<CursorPage<RunListItem> | null> {
  const filters: SQL[] = [
    isNull(ar.channelId),
    ...[
      ownerScopeWhere(ar.initiatedBy, o.access),
      C.optEq(ar.agentId, o.agentId),
      C.optEq(ar.status, o.status),
      C.optEq(ar.trigger, o.trigger),
      o.since && gte(ar.startedAt, o.since),
    ].filter((c): c is SQL => c !== undefined),
  ];
  if (o.cursor !== undefined) {
    const parts = decodeCursor(o.cursor, 2);
    const [curStart, anchorId] = parts ?? [];
    if (!parts || curStart === undefined || !anchorId || anchorId.includes('\u0000')) return null;
    if (curStart !== '' && !isCanonicalTimestamp(curStart)) return null;
    if (!(await C.existsWhere(db, ar, ...filters, eq(ar.id, anchorId)))) return null;
    filters.push(
      curStart === ''
        ? sql`(${ar.startedAt} is null and ${ar.id} < ${anchorId})`
        : sql`(${ar.startedAt} is null or (${ar.startedAt}, ${ar.id}) < (${curStart}::timestamptz, ${anchorId}))`,
    );
  }
  const rows = await db
    .select({ ...runCols, startedAtCursor: cursorValueSql(ar.startedAt) })
    .from(ar)
    .leftJoin(ag, eq(ag.id, ar.agentId))
    .where(and(...filters))
    .orderBy(sql`${ar.startedAt} desc nulls last`, desc(ar.id))
    .limit(o.limit + 1);
  const last = rows.length > o.limit ? rows[o.limit - 1] : undefined;
  return {
    items: rows.slice(0, o.limit).map(({ startedAtCursor: _, ...item }) => item),
    nextCursor: last ? encodeCursor([last.startedAtCursor ?? '', last.id]) : null,
  };
}

const personalRunWhere = (businessId: string, since: Date, until: Date) => [
  eq(ar.subjectKind, 'user'),
  eq(ar.initiatedBy, businessId),
  gte(ar.createdAt, since),
  lte(ar.createdAt, until),
];

const personalRunRows = (db: Database, businessId: string, where: SQL | undefined, limit: number) =>
  db
    .select({
      ...runCols,
      createdAt: ar.createdAt,
      conversationId: sql<
        string | null
      >`case when ${cv.createdBy} = ${businessId} then ${ar.conversationId} else null end`,
    })
    .from(ar)
    .leftJoin(ag, eq(ag.id, ar.agentId))
    .leftJoin(cv, eq(cv.id, ar.conversationId))
    .where(where)
    .orderBy(desc(ar.createdAt), desc(ar.id))
    .limit(limit);

const personalFilters = (o: {
  businessId: string;
  since: Date;
  until: Date;
  agentId?: string;
  status?: RunStatus;
  trigger?: RunTrigger;
}) => [
  ...personalRunWhere(o.businessId, o.since, o.until),
  isNull(ar.channelId),
  C.optEq(ar.agentId, o.agentId),
  C.optEq(ar.status, o.status),
  C.optEq(ar.trigger, o.trigger),
];

export const listPersonalRuns = (
  db: Database,
  o: {
    businessId: string;
    since: Date;
    until: Date;
    agentId?: string;
    status?: RunStatus;
    trigger?: RunTrigger;
    cursor?: string;
    limit: number;
  },
) =>
  keysetPage(db, {
    table: ar,
    cursor: o.cursor,
    limit: o.limit,
    where: personalFilters(o),
    load: ({ where, limit }) => personalRunRows(db, o.businessId, where, limit),
  });

export async function listPersonalRunsForExport(
  db: Database,
  o: {
    businessId: string;
    since: Date;
    until: Date;
    agentId?: string;
    status?: RunStatus;
    trigger?: RunTrigger;
  },
) {
  const rows = await personalRunRows(db, o.businessId, C.whereAnd(...personalFilters(o)), 5001);
  return { items: rows.slice(0, 5000), truncated: rows.length > 5000 };
}

export async function personalUsageSummary(db: Database, o: { businessId: string; since: Date; until: Date }) {
  const [r] = await db
    .select({
      runCount: sql<number>`count(*)::int`,
      succeeded: sql<number>`count(*) filter (where ${ar.status} = 'succeeded')::int`,
      failed: sql<number>`count(*) filter (where ${ar.status} = 'failed')::int`,
      cancelled: sql<number>`count(*) filter (where ${ar.status} = 'cancelled')::int`,
      timeout: sql<number>`count(*) filter (where ${ar.status} = 'timeout')::int`,
      queued: sql<number>`count(*) filter (where ${ar.status} = 'queued')::int`,
      running: sql<number>`count(*) filter (where ${ar.status} = 'running')::int`,
      inputTokens: sql<number>`coalesce(sum(${ar.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${ar.outputTokens}), 0)::int`,
      costUsd: sql<string | null>`sum(${ar.costUsd})::text`,
      costRecordedRuns: sql<number>`count(*) filter (where ${ar.costUsd} is not null)::int`,
    })
    .from(ar)
    .where(and(...personalRunWhere(o.businessId, o.since, o.until)));
  const runCount = r?.runCount ?? 0;
  const costRecordedRuns = r?.costRecordedRuns ?? 0;
  return {
    runCount,
    succeeded: r?.succeeded ?? 0,
    failed: r?.failed ?? 0,
    cancelled: r?.cancelled ?? 0,
    timeout: r?.timeout ?? 0,
    queued: r?.queued ?? 0,
    running: r?.running ?? 0,
    inputTokens: r?.inputTokens ?? 0,
    outputTokens: r?.outputTokens ?? 0,
    costUsd: r?.costUsd ?? null,
    costRecordedRuns,
    costMissingRuns: runCount - costRecordedRuns,
  };
}

export const isRunActive = async (db: Database, runId: string) =>
  isActiveRunStatus((await C.getById(db, ar, runId))?.status);

const runServerScope = (serverId: string) =>
  sql`((${ar.serverIds} is not null and ${ar.serverIds} @> ${JSON.stringify([serverId])}::jsonb) or (${ar.serverIds} is null and exists (select 1 from ${asv} where ${asv.serverId} = ${serverId} and (${asv.agentId} = ${ar.agentId} or exists (select 1 from ${ag} child where child.id = ${asv.agentId} and child.parent_id = ${ar.agentId} and child.enabled)))))`;

export async function getRunServerSnapshot(
  db: DbHandle,
  runId: string,
  serverId: string,
): Promise<AgentDefinitionServer | null> {
  const cols = C.pickCols(ar, 'agentId', 'agentVersion', 'definitionSnapshot', 'startedAt', 'serverIds');
  const [run] = await db.select(cols).from(ar).where(eq(ar.id, runId)).limit(1);
  if (!run) return null;
  const ver = run.agentVersion !== null ? await getAgentVersion(db, run.agentId, run.agentVersion) : null;
  if (run.definitionSnapshot === null && run.agentVersion !== null && !ver?.definition)
    throw new AppError('FORBIDDEN', '主智能体发布版本不存在，无法确认工具定义');
  const def = run.definitionSnapshot ?? ver?.definition ?? null;
  const agC = C.pickCols(ag, 'id', 'publishedVersion', 'publishedAt', 'enabled');
  const liveRefs = def ? null : await db.select(agC).from(ag).where(eq(ag.parentId, run.agentId)).orderBy(asc(ag.id));
  const rawRefs = def ? def.resources.subAgents : (liveRefs ?? []);
  const subIds = rawRefs.map((c) => c.id);
  const liveRows = liveRefs ?? (subIds.length ? await getAgentsByIds(db, subIds) : []);
  const liveMap = new Map(liveRows.map((c) => [c.id, c.enabled]));
  const children: { agentId: string; definition: AgentDefinition | null }[] = [];
  let failReason: string | null = null;
  for (const ref of rawRefs) {
    const pv = ref.publishedVersion;
    const cVer = pv === null ? null : await getAgentVersion(db, ref.id, pv);
    const pubAt = 'publishedAt' in ref ? ref.publishedAt : null;
    const stale = def === null && pv !== null && (!run.startedAt || !pubAt || pubAt > run.startedAt);
    if (liveMap.get(ref.id) !== true) failReason ??= '子专家已停用或移除，无法确认工具定义';
    else if (def !== null && pv === null) failReason ??= '子专家未固定发布版本，无法确认工具定义';
    else if (pv !== null && !cVer?.definition) failReason ??= '子专家发布版本不存在，无法确认工具定义';
    else if (stale) failReason ??= '子专家在运行开始后重新发布，无法确认工具定义';
    else children.push({ agentId: ref.id, definition: cVer?.definition ?? null });
  }
  const liveIds = [run.agentId, ...children.filter((c) => c.definition === null).map((c) => c.agentId)];
  const live = liveIds.length ? await getBoundServersByAgentIds(db, liveIds) : null;
  const of = (aid: string, d: AgentDefinition | null): AgentDefinitionServer[] =>
    d ? d.resources.servers : (live?.get(aid) ?? []).map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() }));
  const all = [...of(run.agentId, def), ...children.flatMap((c) => of(c.agentId, c.definition))];
  const server = all.find((s) => s.id === serverId);
  if (failReason && (def === null || !server)) throw new AppError('FORBIDDEN', failReason);
  if (!server) throw new AppError('FORBIDDEN', '工具所属连接器绑定已移除或变更，无法确认工具定义');
  return server;
}

export const getRunConversationId = async (db: Database, runId: string) =>
  (await C.getById(db, ar, runId))?.conversationId ?? null;
export const getRunInitiator = async (db: DbHandle, runId: string) =>
  (await C.getById(db, ar, runId))?.initiatedBy ?? null;
export const getRunAgentId = async (db: DbHandle, runId: string) => (await C.getById(db, ar, runId))?.agentId ?? null;
export const isRunBoundToServer = (db: DbHandle, runId: string, serverId: string) =>
  C.existsWhere(db, ar, eq(ar.id, runId), runServerScope(serverId));

const unstartedCols = C.pickCols(ar, 'id', 'agentId', 'conversationId', 'channelId', 'initiatedBy');
type FailedUnstarted = Pick<typeof ar.$inferSelect, 'id' | 'agentId' | 'conversationId' | 'channelId' | 'initiatedBy'>;

export const failUnstartedRun = (
  db: DbHandle,
  runId: string,
  i: {
    error: string;
    errorKind: Extract<RunErrorKind, 'agent' | 'infra'>;
    includeNeverStarted?: boolean;
  },
  afterFail?: (tx: Transaction, row: FailedUnstarted) => Promise<void>,
) =>
  db.transaction(async (tx) => {
    const [failed] = await tx
      .update(ar)
      .set({ status: 'failed', endedAt: new Date(), error: i.error, errorKind: i.errorKind })
      .where(
        and(
          eq(ar.id, runId),
          i.includeNeverStarted ? or(eq(ar.status, 'queued'), neverStartedFailureFilter()) : eq(ar.status, 'queued'),
        ),
      )
      .returning(unstartedCols);
    if (!failed) return undefined;
    await afterFail?.(tx, failed);
    if (failed.initiatedBy !== null)
      await enqueueWebhookEvent(tx, {
        ...buildRunWebhookEvent({ status: 'failed', error: i.error }, failed),
        ownerBusinessId: failed.initiatedBy,
      });
    return failed;
  });

export const cancelQueuedRun = (db: DbHandle, runId: string) =>
  db.transaction(async (tx) => {
    const [q] = await tx
      .update(ar)
      .set({ status: 'cancelled', endedAt: new Date() })
      .where(and(eq(ar.id, runId), eq(ar.status, 'queued')))
      .returning(unstartedCols);
    if (!q) return undefined;
    if (q.channelId !== null) await requeueUndeliveredInstructionWakes(tx, { runId: q.id, agentId: q.agentId });
    if (q.initiatedBy !== null)
      await enqueueWebhookEvent(tx, {
        ...buildRunWebhookEvent({ status: 'cancelled', error: null }, q),
        ownerBusinessId: q.initiatedBy,
      });
    return q;
  });

export async function getRunApprovalSubject(db: DbHandle, runId: string) {
  const [run] = await db
    .select(
      C.pickCols(ar, 'agentId', 'subjectKind', 'initiatedBy', 'serviceId', 'channelId', 'conversationId', 'trigger'),
    )
    .from(ar)
    .where(eq(ar.id, runId))
    .limit(1);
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
    if (!agentPermissionAllows(access.grants, 'agents.use', rel, initiatedBy)) return null;
  } else {
    const lane = conversationId
      ? await getRunChannelAccess(db, {
          channelId,
          agentId,
          conversationId,
          businessId: initiatedBy,
        })
      : null;
    if (
      !lane ||
      lane.conversationChannelId !== channelId ||
      lane.conversationAgentId !== agentId ||
      lane.archivedAt !== null ||
      !lane.role ||
      lane.role === 'viewer' ||
      lane.bindingStatus !== 'active'
    )
      return null;
    channelRole = lane.role;
  }
  const roles = access.roles.map((r) => `platform:${r.id}`);
  if (rel.ownerBusinessId === initiatedBy) roles.push('agent:owner');
  if (rel.canMaintain) roles.push('agent:maintainer');
  if (rel.canUse || rel.canMaintain || rel.organizationVisible || rel.isDefault) roles.push('agent:user');
  if (channelRole !== null) roles.push(`channel:${channelRole}`);
  return { agentId, subjectKind: run.subjectKind, roles };
}

export async function setRunMcpToken(
  db: Database,
  runId: string,
  mcpTokenHash: string,
  mcpTokenExpiresAt: Date,
  modelTokenHash?: string | null,
  serverIds?: string[],
) {
  await db
    .update(ar)
    .set(C.patchFields({ modelTokenHash, serverIds }, { mcpTokenHash, mcpTokenExpiresAt }))
    .where(eq(ar.id, runId));
}

export const setRunModelTokenHash = async (db: Database, runId: string, modelTokenHash: string | null) => {
  await db.update(ar).set({ modelTokenHash }).where(eq(ar.id, runId));
};

export const clearRunTokens = async (db: Database, runId: string) => {
  await db
    .update(ar)
    .set({ mcpTokenHash: null, mcpTokenExpiresAt: null, modelTokenHash: null })
    .where(eq(ar.id, runId));
};

export async function findRunByModelToken(db: Database, tokenHash: string) {
  const [r] = await db
    .select({ runId: ar.id, conversationId: ar.conversationId, agentId: ar.agentId })
    .from(ar)
    .where(and(eq(ar.modelTokenHash, tokenHash), eq(ar.status, 'running')))
    .limit(1);
  return r ?? null;
}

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
const runToolScope = (k: RunToolKey) =>
  and(eq(apr.runId, k.runId), eq(apr.serverId, k.serverId), eq(apr.toolName, k.toolName), isNull(apr.supersededAt));

export const getCurrentApproval = (db: DbHandle, i: RunToolKey & { decisionHash: string }) =>
  C.getOne(db, apr, runToolScope(i), eq(apr.decisionHash, i.decisionHash));

export const getApprovalById = (db: DbHandle, i: RunToolKey & { approvalId: string }) =>
  C.getOne(
    db,
    apr,
    eq(apr.id, i.approvalId),
    eq(apr.runId, i.runId),
    eq(apr.serverId, i.serverId),
    eq(apr.toolName, i.toolName),
  );

const aprRet = { id: apr.id, runId: apr.runId, channelId: apr.channelId };
const markRead = (db: Transaction, rows: { id: string; runId: string | null; channelId: string | null }[]) =>
  Promise.all(
    rows.flatMap((r) =>
      r.runId
        ? [markBySource(db, 'approval', r.channelId ? `channel-approval:${r.id}` : `approval:${r.runId}:${r.id}`)]
        : [],
    ),
  );

export async function supersedeMismatchedApprovals(db: Transaction, i: RunToolKey & { decisionHash: string | null }) {
  const h = i.decisionHash === null ? undefined : ne(apr.decisionHash, i.decisionHash);
  const w = and(runToolScope(i), isNotNull(apr.decisionHash), h);
  await markRead(
    db,
    await db
      .update(apr)
      .set({ supersededAt: sql`clock_timestamp()` })
      .where(w)
      .returning(aprRet),
  );
}

export async function voidPendingToolApprovals(
  tx: Transaction,
  serverId: string,
  names: readonly string[],
  by: string,
) {
  if (!names.length) return [];
  const pending = [
    eq(apr.serverId, serverId),
    inArray(apr.toolName, [...names]),
    isNull(apr.approvedAt),
    isNull(apr.deniedAt),
  ];
  const now = sql`clock_timestamp()`;
  const patch = { supersededAt: now, deniedAt: now, deniedByBusinessId: by };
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

export const lockRunForApproval = (tx: Transaction, runId: string) => C.forUpd(tx, ar, eq(ar.id, runId));

export async function requestApproval(
  tx: Transaction,
  i: RunToolKey & {
    decisionHash: string;
    expiresAt?: Date | null;
    argumentsSummary?: Record<string, unknown> | null;
  },
) {
  const run = await lockRunForApproval(tx, i.runId);
  const existing = await getCurrentApproval(tx, i);
  if (
    existing &&
    (existing.approvedAt !== null ||
      existing.deniedAt !== null ||
      existing.expiresAt === null ||
      existing.expiresAt.getTime() > Date.now())
  )
    return existing;
  if (existing)
    await tx
      .update(apr)
      .set({ supersededAt: sql`clock_timestamp()` })
      .where(eq(apr.id, existing.id));
  return C.insertOne(tx, apr, { id: newId('approval'), ...i, channelId: run?.channelId ?? null });
}

export const expireStaleApprovals = (db: DbHandle, now: Date) =>
  db
    .update(apr)
    .set({ expiredAt: now })
    .where(
      and(
        isNull(apr.approvedAt),
        isNull(apr.deniedAt),
        isNull(apr.expiredAt),
        isNotNull(apr.expiresAt),
        lte(apr.expiresAt, now),
      ),
    )
    .returning(C.pickCols(apr, 'id', 'runId', 'serverId', 'toolName', 'conversationId', 'channelId'));

export async function listApprovalRequests(db: Database, runId: string) {
  const rows = await db
    .select({
      ...C.pickCols(apr, 'id', 'serverId', 'toolName', 'createdAt', 'approvedAt', 'deniedAt', 'expiresAt'),
      serverName: sv.name,
    })
    .from(apr)
    .leftJoin(sv, eq(sv.id, apr.serverId))
    .where(and(eq(apr.runId, runId), isNull(apr.supersededAt), isNotNull(apr.decisionHash)))
    .orderBy(asc(apr.createdAt), asc(apr.id));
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
    scopeWhere: SQL;
  },
  recheck: RecheckApproval,
) {
  if (i.decisionHash === null || i.supersededAt !== null) return { kind: 'decision_changed' as const };
  const current = await recheck(tx, { runId: i.runId, serverId: i.serverId, toolName: i.toolName });
  if (current !== i.decisionHash) return { kind: 'decision_changed' as const };
  if (i.decision === 'approve' && i.approvedAt != null) return { kind: 'already_approved' as const };
  const decided = await C.updateOne(
    tx,
    apr,
    i.decision === 'approve'
      ? { approvedAt: sql`clock_timestamp()`, approvedByBusinessId: i.businessId }
      : { deniedAt: sql`clock_timestamp()`, deniedByBusinessId: i.businessId },
    eq(apr.id, i.approvalId),
    i.scopeWhere,
    eq(apr.decisionHash, current),
    isNull(apr.supersededAt),
    isNull(apr.approvedAt),
    isNull(apr.deniedAt),
    or(isNull(apr.expiresAt), gt(apr.expiresAt, sql`clock_timestamp()`)),
  );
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
    const res = await applyApprovalDecision(
      tx,
      {
        ...C.pickCols(approval, 'serverId', 'toolName', 'decisionHash', 'supersededAt', 'approvedAt'),
        ...C.pickCols(i, 'approvalId', 'runId', 'decision', 'businessId'),
        scopeWhere: eq(apr.runId, i.runId),
      },
      recheck,
    );
    if (res.kind === 'already_approved')
      return {
        kind: 'ok' as const,
        approval,
        waiting: approval.expiresAt !== null && approval.expiresAt.getTime() > Date.now(),
      };
    if (res.kind !== 'ok') return { kind: 'conflict' as const };
    return { kind: 'ok' as const, approval: res.approval, waiting: res.approval.expiresAt !== null };
  });

export async function getRunPendingAction(db: DbHandle, runId: string): Promise<RunPendingAction | null> {
  const now = new Date();
  const [a, q] = await Promise.all([
    C.countWhere(
      db,
      apr,
      eq(apr.runId, runId),
      isNotNull(apr.decisionHash),
      and(isNull(apr.supersededAt), isNull(apr.approvedAt), isNull(apr.deniedAt), isNull(apr.expiredAt)),
      or(isNull(apr.expiresAt), gt(apr.expiresAt, now)),
    ),
    C.countWhere(db, rq, eq(rq.runId, runId), eq(rq.status, 'pending'), gt(rq.expiresAt, now)),
  ]);
  return a > 0 ? { type: 'tool_approval', count: a } : q > 0 ? { type: 'question', count: q } : null;
}

export async function getRunDetail(db: Database, runId: string): Promise<RunDetail | null> {
  const [row] = await db
    .select({
      ...runCols,
      ...C.pickCols(
        ar,
        'conversationId',
        'channelId',
        'channelTriggerMessageId',
        'initiatedBy',
        'sessionId',
        'sandboxId',
        'runtimeEnvironmentId',
        'runtimeEnvironmentName',
        'runtimeEnvironmentVersionId',
        'runtimeEnvironmentImageId',
      ),
      conversationAgentId: cv.agentId,
      conversationTitle: cv.title,
    })
    .from(ar)
    .leftJoin(ag, eq(ag.id, ar.agentId))
    .leftJoin(cv, eq(cv.id, ar.conversationId))
    .where(eq(ar.id, runId))
    .limit(1);
  if (!row) return null;
  const {
    conversationAgentId,
    conversationTitle,
    runtimeEnvironmentId,
    runtimeEnvironmentName,
    runtimeEnvironmentVersionId,
    runtimeEnvironmentImageId,
    ...run
  } = row;
  const runtimeEnvironment =
    runtimeEnvironmentId && runtimeEnvironmentName && runtimeEnvironmentVersionId && runtimeEnvironmentImageId
      ? {
          environmentId: runtimeEnvironmentId,
          environmentName: runtimeEnvironmentName,
          versionId: runtimeEnvironmentVersionId,
          imageId: runtimeEnvironmentImageId,
        }
      : null;
  const msgRows = await db
    .select(C.pickCols(msg, 'id', 'role', 'content', 'createdAt'))
    .from(msg)
    .where(eq(msg.runId, runId))
    .orderBy(asc(msg.createdAt), asc(msg.id));
  return {
    run: { ...run, runtimeEnvironment },
    steps: mergeToolSteps(msgRows.map(toStep).filter((s): s is RunStep => s !== null)),
    conversation: {
      id: run.conversationId,
      agentId: conversationAgentId ?? run.agentId,
      title: conversationTitle ?? '',
    },
  };
}

// ── Run feedback ──────────────────────────────────────────────────────────────

export const createRunFeedback = (db: DbHandle, input: Omit<typeof rf.$inferInsert, 'id' | 'createdAt'>) =>
  C.insertOne(db, rf, { id: newId('runFeedback'), ...input });
export const listRunFeedback = (db: DbHandle, runId: string) =>
  C.listRows(db, rf, { where: [eq(rf.runId, runId)], orderBy: [asc(rf.createdAt), asc(rf.id)] });
export const getRunFeedback = (db: DbHandle, id: string) => C.getById(db, rf, id);
export const setRunFeedbackEvalCase = (db: DbHandle, id: string, evalCaseId: string) =>
  C.updateById(db, rf, id, { evalCaseId }, isNull(rf.evalCaseId));
export const getRunMessage = async (db: DbHandle, runId: string, messageId: string) =>
  C.first(
    await db
      .select({ id: msg.id })
      .from(msg)
      .where(and(eq(msg.id, messageId), eq(msg.runId, runId), eq(msg.role, 'assistant')))
      .limit(1),
  );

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
    const run = await C.forUpd(tx, ar, eq(ar.id, i.runId));
    if (!run || !isActiveRunStatus(run.status)) return 'run_ended' as const;
    if (!(await markChannelWakeEnqueued(tx, i.wake))) return 'claim_lost' as const;
    if (i.consumePolicyApprovalId !== undefined) {
      let destination = (await getApprovedPolicyApprovalForConversation(tx, run.conversationId))?.destination ?? null;
      if (destination === null) {
        if (run.servedProviderId === null && run.providerId !== null)
          fail('CONTENT_BLOCKED', '运行尚未开始使用模型供应商，请稍后重试');
        const provider = run.servedProviderId === null ? null : await getModelProvider(tx, run.servedProviderId);
        if (run.servedProviderId !== null && provider === null)
          fail('CONTENT_BLOCKED', '追加指令审批的目标与当前运行不一致');
        destination = provider === null ? i.fallbackDestination : providerRouteDestination(provider);
      }
      const approvedRoute = await getApprovedPolicyApprovalForRun(tx, i.runId);
      if (approvedRoute !== null && approvedRoute.destination !== destination)
        fail('CONTENT_BLOCKED', '追加指令审批的目标与当前运行不一致');
      const consumed = await consumePolicyApproval(tx, i.consumePolicyApprovalId, destination);
      if (consumed === null || consumed.runId !== i.runId)
        fail('CONTENT_APPROVAL_REQUIRED', POLICY_APPROVAL_STALE_MESSAGE);
      await linkPolicyApprovalToRun(tx, i.consumePolicyApprovalId, i.runId);
    }
    await tx
      .insert(ri)
      .values({
        id: newId('runInstruction'),
        runId: i.runId,
        channelMessageId: i.channelMessageId,
        body: i.body,
        createdBy: i.createdBy,
      })
      .onConflictDoNothing();
    return 'enqueued' as const;
  });

export async function requeueUndeliveredInstructionWakes(db: DbHandle, i: { runId: string; agentId: string }) {
  const rows = await db
    .select({ channelMessageId: ri.channelMessageId })
    .from(ri)
    .where(and(eq(ri.runId, i.runId), isNull(ri.deliveredAt)));
  if (rows.length === 0) return 0;
  return C.updateCount(
    db,
    cw,
    {
      status: 'pending',
      claimedAt: null,
      nextAttemptAt: new Date(),
      updatedAt: new Date(),
      lastError: '运行已结束，追加指令未送达，已重新唤醒',
    },
    eq(cw.agentId, i.agentId),
    inArray(
      cw.channelMessageId,
      rows.map((r) => r.channelMessageId),
    ),
    eq(cw.status, 'enqueued'),
  );
}

export const resetInstructionDeliveryForRun = (db: DbHandle, runId: string) =>
  db
    .update(ri)
    .set({ deliveredAt: null })
    .where(eq(ri.runId, runId))
    .then(() => undefined);

export const listPendingRunInstructions = (db: DbHandle, runId: string) =>
  db
    .select({ id: ri.id, body: ri.body })
    .from(ri)
    .where(and(eq(ri.runId, runId), isNull(ri.deliveredAt)))
    .orderBy(asc(ri.createdAt), asc(ri.id));

export const markRunInstructionDelivered = (db: DbHandle, id: string) =>
  db
    .update(ri)
    .set({ deliveredAt: new Date() })
    .where(and(eq(ri.id, id), isNull(ri.deliveredAt)))
    .then(() => undefined);

// ── Run questions ─────────────────────────────────────────────────────────────

const expiredQuestion = (now: Date) => ({ status: 'expired' as const, closeReason: '超时未回答', resolvedAt: now });
const toRunQuestion = (r: typeof rq.$inferSelect): RunQuestion => ({
  ...C.pickCols(r, 'requestId', 'runId', 'toolUseId', 'questions', 'status', 'answers', 'closeReason'),
  createdAt: r.createdAt.toISOString(),
  resolvedAt: r.resolvedAt?.toISOString() ?? null,
  expiresAt: r.expiresAt.toISOString(),
});

export const createQuestion = async (
  db: Database,
  i: { runId: string; requestId: string; toolUseId: string; questions: NativeQuestions; expiresAt: Date },
) => {
  const row =
    (await C.insertIgnore(db, rq, { id: newId('question'), ...i })) ??
    (await C.getOne(db, rq, eq(rq.runId, i.runId), eq(rq.requestId, i.requestId)));
  if (!row) fail('INTERNAL_ERROR', '提问记录写入失败');
  return toRunQuestion(row);
};

export const listQuestions = async (db: Database, runId: string) =>
  (await C.listRows(db, rq, { where: [eq(rq.runId, runId)], orderBy: [asc(rq.createdAt), asc(rq.id)] })).map(
    toRunQuestion,
  );

export async function expireStaleQuestions(db: Database, i: { runId: string; now?: Date }) {
  const now = i.now ?? new Date();
  return (
    await db
      .update(rq)
      .set(expiredQuestion(now))
      .where(and(eq(rq.runId, i.runId), eq(rq.status, 'pending'), lte(rq.expiresAt, now)))
      .returning()
  ).map(toRunQuestion);
}

export function buildQuestionAnswers(
  questions: NativeQuestions,
  response: Extract<PublicQuestionResponse, { answers: Record<string, string> }>,
) {
  const choices = response.choices ?? {};
  const expected = new Set(questions.map((_, i) => String(i)));
  const keys = new Set([...Object.keys(response.answers), ...Object.keys(choices)]);
  if (keys.size !== expected.size || [...keys].some((k) => !expected.has(k)))
    fail('CONFLICT', '回答必须对应本次提问的每个问题，不能缺项或夹带额外问题');
  const answers = Object.fromEntries(
    questions.map((item, idx) => {
      const key = String(idx);
      const text = response.answers[key];
      const selected = choices[key] ?? [];
      if (text !== undefined && text.trim().length === 0) fail('CONFLICT', '回答不能为空');
      const labels = selected.map((val) => {
        const opt = item.options.find((_, oi) => String(oi) === val);
        if (!opt) fail('CONFLICT', '选项必须对应本次提问的有效选项');
        return opt.label;
      });
      if (new Set(selected).size !== selected.length) fail('CONFLICT', '选项不能重复');
      if (!item.multiSelect && (selected.length > 1 || (selected.length > 0 && text !== undefined)))
        fail('CONFLICT', '单选问题只能选择一个选项或填写其他回答');
      const answer = [...labels, ...(text === undefined ? [] : [text])].join(', ');
      if (!answer) fail('CONFLICT', '回答不能为空');
      return [item.question, answer];
    }),
  );
  const parsed = questionResponseSchema.safeParse({ answers });
  if (!parsed.success) fail('CONFLICT', parsed.error.issues[0]?.message ?? '回答内容超出大小限制');
  return answers;
}

export async function respondToQuestion(
  db: Database,
  runId: string,
  requestId: string,
  response: PublicQuestionResponse,
): Promise<RunQuestion | null> {
  const res = await db.transaction(async (tx) => {
    const run = await C.forUpd(tx, ar, eq(ar.id, runId));
    if (!run) return null;
    const row = await C.forUpd(tx, rq, eq(rq.runId, runId), eq(rq.requestId, requestId));
    if (!row) return null;
    const answers = 'decline' in response ? null : buildQuestionAnswers(row.questions, response);
    const same =
      'decline' in response
        ? row.status === 'declined'
        : row.status === 'answered' &&
          answers !== null &&
          row.answers !== null &&
          Object.keys(row.answers).length === Object.keys(answers).length &&
          Object.keys(answers).every((k) => row.answers?.[k] === answers[k]);
    if (row.status !== 'pending') {
      if (same) return { question: toRunQuestion(row) };
      fail(
        'CONFLICT',
        row.status === 'closed'
          ? '这次提问已关闭，无法回答'
          : row.status === 'expired'
            ? '这次提问已过期，无法回答'
            : '这次提问已经回答过，不能覆盖',
      );
    }
    if (run.status !== 'running') fail('CONFLICT', '运行已结束，无法回答这次提问');
    if (questionPhase(row) !== 'pending') {
      await tx
        .update(rq)
        .set(expiredQuestion(new Date()))
        .where(and(eq(rq.id, row.id), eq(rq.status, 'pending')));
      return { expired: true as const };
    }
    const updated = await C.updateById(tx, rq, row.id, {
      status: answers === null ? 'declined' : 'answered',
      answers,
      resolvedAt: new Date(),
      closeReason: null,
    });
    if (!updated) fail('INTERNAL_ERROR', '回答写入失败');
    return { question: toRunQuestion(updated) };
  });
  if (res === null) return null;
  if ('expired' in res) fail('CONFLICT', '这次提问已过期，无法回答');
  return res.question;
}

export function closeQuestions(db: Database, runId: string, reason: string, requestId?: string) {
  const now = new Date();
  const matching = and(eq(rq.runId, runId), eq(rq.status, 'pending'), C.optEq(rq.requestId, requestId));
  return db.transaction(async (tx) => {
    const expired = await tx
      .update(rq)
      .set(expiredQuestion(now))
      .where(and(matching, lte(rq.expiresAt, now)))
      .returning();
    const closed = await tx
      .update(rq)
      .set({ status: 'closed', closeReason: reason, resolvedAt: now })
      .where(matching)
      .returning();
    return [...expired, ...closed].map(toRunQuestion);
  });
}
