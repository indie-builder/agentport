import { AppError, mergeToolSteps, toStep } from '@agentport/core';
import {
  type AccessFilter,
  type AgentDefinition,
  type AgentDefinitionServer,
  buildRunWebhookEvent,
  isActiveRunStatus,
  type ResolvedRuntimeEnvironment,
  type RunErrorKind,
  type RunStatus,
  type RunStep,
  type RunTrigger,
} from '@agentport/shared';
import { and, asc, desc, eq, gte, isNull, lte, or, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import * as s from '../schema.js';
import { ownerScopeWhere } from './access.js';
import { getAgentVersion } from './agent-configs.js';
import { getAgentsByIds, getBoundServersByAgentIds } from './agents.js';
import {
  defined,
  definedPatch,
  eqIf,
  existsWhere,
  listWhere,
  pickOne,
  pickVal,
  whereAll,
} from './crud.js';
import { enqueueWebhookEvent } from './integrations.js';
import { type CursorPage, cursorValueSql, keysetPage } from './pagination.js';
import {
  neverStartedFailureFilter,
  requeueUndeliveredInstructionWakes,
} from './run-interactions.js';

export * from './runs/approvals.js';

type RunSelect = typeof s.agentRuns.$inferSelect;
export type RunListItem = Pick<
  RunSelect,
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
type RunFilter = { agentId?: string; status?: RunStatus; trigger?: RunTrigger };
type PersonalRunFilter = RunFilter & { businessId: string; since: Date; until: Date };
type FailedUnstartedRunRow = {
  id: string;
  agentId: string;
  conversationId: string;
  channelId: string | null;
  initiatedBy: string | null;
};

const runColumns = {
  id: s.agentRuns.id,
  agentId: s.agentRuns.agentId,
  agentName: s.agents.name,
  status: s.agentRuns.status,
  trigger: s.agentRuns.trigger,
  scheduleId: s.agentRuns.scheduleId,
  startedAt: s.agentRuns.startedAt,
  endedAt: s.agentRuns.endedAt,
  latencyMs: s.agentRuns.latencyMs,
  costUsd: s.agentRuns.costUsd,
  turns: s.agentRuns.turns,
  inputTokens: s.agentRuns.inputTokens,
  outputTokens: s.agentRuns.outputTokens,
  error: s.agentRuns.error,
  agentVersion: s.agentRuns.agentVersion,
};

const commonRunFilters = (o: RunFilter) => [
  isNull(s.agentRuns.channelId),
  eqIf(s.agentRuns.agentId, o.agentId),
  eqIf(s.agentRuns.status, o.status),
  eqIf(s.agentRuns.trigger, o.trigger),
];

const personalRunWhere = (businessId: string, since: Date, until: Date) => [
  eq(s.agentRuns.subjectKind, 'user'),
  eq(s.agentRuns.initiatedBy, businessId),
  gte(s.agentRuns.createdAt, since),
  lte(s.agentRuns.createdAt, until),
];

const personalRunRows = (
  db: Database,
  options: { businessId: string; where: SQL | undefined; limit: number },
) =>
  db
    .select({
      ...runColumns,
      createdAt: s.agentRuns.createdAt,
      conversationId: sql<
        string | null
      >`case when ${s.conversations.createdBy} = ${options.businessId} then ${s.agentRuns.conversationId} else null end`,
    })
    .from(s.agentRuns)
    .leftJoin(s.agents, eq(s.agents.id, s.agentRuns.agentId))
    .leftJoin(s.conversations, eq(s.conversations.id, s.agentRuns.conversationId))
    .where(options.where)
    .orderBy(desc(s.agentRuns.createdAt), desc(s.agentRuns.id))
    .limit(options.limit);

export const listRuns = (
  db: Database,
  options: RunFilter & { since?: Date; cursor?: string; limit: number; access: AccessFilter },
): Promise<CursorPage<RunListItem> | null> =>
  keysetPage(db, {
    table: s.agentRuns,
    column: s.agentRuns.startedAt,
    direction: 'desc',
    nullable: true,
    cursor: options.cursor,
    limit: options.limit,
    cursorKind: 'timestamp',
    stripCursorValue: true,
    where: [
      ...commonRunFilters(options),
      ownerScopeWhere(s.agentRuns.initiatedBy, options.access),
      defined(options.since, (since) => gte(s.agentRuns.startedAt, since)),
    ],
    load: ({ where, limit }) =>
      // drizzle 0.45 的 ORDER BY 没有 nullsLast 构造器（只有索引列有），保留原始 sql。
      db
        .select({
          ...runColumns,
          cursorValue: cursorValueSql<string | null>(s.agentRuns.startedAt),
        })
        .from(s.agentRuns)
        .leftJoin(s.agents, eq(s.agents.id, s.agentRuns.agentId))
        .where(where)
        .orderBy(sql`${s.agentRuns.startedAt} desc nulls last`, desc(s.agentRuns.id))
        .limit(limit),
  });

export const listPersonalRuns = (
  db: Database,
  options: PersonalRunFilter & { cursor?: string; limit: number },
) =>
  keysetPage(db, {
    table: s.agentRuns,
    cursor: options.cursor,
    limit: options.limit,
    where: [
      ...personalRunWhere(options.businessId, options.since, options.until),
      ...commonRunFilters(options),
    ],
    load: ({ where, limit }) =>
      personalRunRows(db, { businessId: options.businessId, where, limit }),
  });

export async function listPersonalRunsForExport(db: Database, options: PersonalRunFilter) {
  const EXPORT_LIMIT = 5000;
  const rows = await personalRunRows(db, {
    businessId: options.businessId,
    where: whereAll(
      ...personalRunWhere(options.businessId, options.since, options.until),
      ...commonRunFilters(options),
    ),
    limit: EXPORT_LIMIT + 1,
  });
  return { items: rows.slice(0, EXPORT_LIMIT), truncated: rows.length > EXPORT_LIMIT };
}

export async function personalUsageSummary(
  db: Database,
  options: { businessId: string; since: Date; until: Date },
) {
  const statusCount = (st: RunStatus) =>
    sql<number>`count(*) filter (where ${s.agentRuns.status} = ${st})::int`;
  const [row] = await db
    .select({
      runCount: sql<number>`count(*)::int`,
      succeeded: statusCount('succeeded'),
      failed: statusCount('failed'),
      cancelled: statusCount('cancelled'),
      timeout: statusCount('timeout'),
      queued: statusCount('queued'),
      running: statusCount('running'),
      inputTokens: sql<number>`coalesce(sum(${s.agentRuns.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${s.agentRuns.outputTokens}), 0)::int`,
      costUsd: sql<string | null>`sum(${s.agentRuns.costUsd})::text`,
      costRecordedRuns: sql<number>`count(*) filter (where ${s.agentRuns.costUsd} is not null)::int`,
    })
    .from(s.agentRuns)
    .where(whereAll(...personalRunWhere(options.businessId, options.since, options.until)));
  const runCount = row?.runCount ?? 0;
  const costRecordedRuns = row?.costRecordedRuns ?? 0;
  return {
    runCount,
    succeeded: row?.succeeded ?? 0,
    failed: row?.failed ?? 0,
    cancelled: row?.cancelled ?? 0,
    timeout: row?.timeout ?? 0,
    queued: row?.queued ?? 0,
    running: row?.running ?? 0,
    inputTokens: row?.inputTokens ?? 0,
    outputTokens: row?.outputTokens ?? 0,
    costUsd: row?.costUsd ?? null,
    costRecordedRuns,
    costMissingRuns: runCount - costRecordedRuns,
  };
}

export async function getRunDetail(db: Database, runId: string) {
  const [row] = await db
    .select({
      ...runColumns,
      conversationId: s.agentRuns.conversationId,
      channelId: s.agentRuns.channelId,
      channelTriggerMessageId: s.agentRuns.channelTriggerMessageId,
      initiatedBy: s.agentRuns.initiatedBy,
      sessionId: s.agentRuns.sessionId,
      sandboxId: s.agentRuns.sandboxId,
      envId: s.agentRuns.runtimeEnvironmentId,
      envName: s.agentRuns.runtimeEnvironmentName,
      envVer: s.agentRuns.runtimeEnvironmentVersionId,
      envImg: s.agentRuns.runtimeEnvironmentImageId,
      conversationAgentId: s.conversations.agentId,
      conversationTitle: s.conversations.title,
    })
    .from(s.agentRuns)
    .leftJoin(s.agents, eq(s.agents.id, s.agentRuns.agentId))
    .leftJoin(s.conversations, eq(s.conversations.id, s.agentRuns.conversationId))
    .where(eq(s.agentRuns.id, runId))
    .limit(1);
  if (!row) return null;
  const { conversationAgentId, conversationTitle, envId, envName, envVer, envImg, ...run } = row;
  const runtimeEnvironment: ResolvedRuntimeEnvironment | null =
    envId !== null && envName !== null && envVer !== null && envImg !== null
      ? { environmentId: envId, environmentName: envName, versionId: envVer, imageId: envImg }
      : null;
  const rows = await listWhere(
    db,
    s.messages,
    eq(s.messages.runId, runId),
    asc(s.messages.createdAt),
    asc(s.messages.id),
  );
  return {
    run: { ...run, runtimeEnvironment },
    steps: mergeToolSteps(rows.map(toStep).filter((step): step is RunStep => step !== null)),
    conversation: {
      id: run.conversationId,
      agentId: conversationAgentId ?? run.agentId,
      title: conversationTitle ?? '',
    },
  };
}

const runMayUseServer = () =>
  sql`${s.agentServers.agentId} = ${s.agentRuns.agentId} or exists (select 1 from ${s.agents} child where child.id = ${s.agentServers.agentId} and child.parent_id = ${s.agentRuns.agentId} and child.enabled)`;

const runServerScope = (serverId: string) =>
  sql`((${s.agentRuns.serverIds} is not null and ${s.agentRuns.serverIds} @> ${JSON.stringify([serverId])}::jsonb) or (${s.agentRuns.serverIds} is null and exists (select 1 from ${s.agentServers} where ${s.agentServers.serverId} = ${serverId} and (${runMayUseServer()}))))`;

export const isRunActive = async (db: Database, runId: string) =>
  isActiveRunStatus(
    (await pickVal(db, s.agentRuns, s.agentRuns.status, eq(s.agentRuns.id, runId))) ?? undefined,
  );
export const getRunConversationId = (db: Database, runId: string) =>
  pickVal(db, s.agentRuns, s.agentRuns.conversationId, eq(s.agentRuns.id, runId));
export const getRunInitiator = (db: DbHandle, runId: string) =>
  pickVal(db, s.agentRuns, s.agentRuns.initiatedBy, eq(s.agentRuns.id, runId));
export const getRunAgentId = (db: DbHandle, runId: string) =>
  pickVal(db, s.agentRuns, s.agentRuns.agentId, eq(s.agentRuns.id, runId));
export const isRunBoundToServer = (db: DbHandle, runId: string, serverId: string) =>
  existsWhere(db, s.agentRuns, and(eq(s.agentRuns.id, runId), runServerScope(serverId)));

const toDefinitionServer = (row: typeof s.servers.$inferSelect): AgentDefinitionServer => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  config: row.config,
  secretsEncrypted: row.secretsEncrypted,
  updatedAt: row.updatedAt.toISOString(),
});

export async function getRunServerSnapshot(
  db: DbHandle,
  runId: string,
  serverId: string,
): Promise<AgentDefinitionServer | null> {
  const run = await pickOne(
    db,
    s.agentRuns,
    {
      agentId: s.agentRuns.agentId,
      agentVersion: s.agentRuns.agentVersion,
      definitionSnapshot: s.agentRuns.definitionSnapshot,
      startedAt: s.agentRuns.startedAt,
    },
    eq(s.agentRuns.id, runId),
  );
  if (!run) return null;
  const definition =
    run.definitionSnapshot ??
    (run.agentVersion !== null
      ? (await getAgentVersion(db, run.agentId, run.agentVersion))?.definition
      : null) ??
    null;
  const childRefs = definition
    ? definition.resources.subAgents.map(({ id, publishedVersion }) => ({
        id,
        publishedVersion,
        publishedAt: null,
        enabled: true,
      }))
    : await db
        .select({
          id: s.agents.id,
          publishedVersion: s.agents.publishedVersion,
          publishedAt: s.agents.publishedAt,
          enabled: s.agents.enabled,
        })
        .from(s.agents)
        .where(eq(s.agents.parentId, run.agentId))
        .orderBy(asc(s.agents.id));
  const liveChildren = new Map(
    (definition
      ? await getAgentsByIds(
          db,
          childRefs.map(({ id }) => id),
        )
      : childRefs
    ).map((row) => [row.id, row.enabled]),
  );
  const children: Array<{ agentId: string; definition: AgentDefinition | null }> = [];
  let ambiguous = false;
  for (const ref of childRefs) {
    if (liveChildren.get(ref.id) !== true) continue;
    const version =
      ref.publishedVersion === null
        ? null
        : await getAgentVersion(db, ref.id, ref.publishedVersion);
    if (ref.publishedVersion !== null && version === null) continue;
    if (
      definition === null &&
      run.startedAt !== null &&
      ref.publishedVersion !== null &&
      (ref.publishedAt === null || ref.publishedAt.getTime() > run.startedAt.getTime())
    ) {
      ambiguous = true;
      continue;
    }
    children.push({ agentId: ref.id, definition: version?.definition ?? null });
  }
  const liveIds = [
    run.agentId,
    ...children.filter(({ definition: child }) => child === null).map(({ agentId }) => agentId),
  ];
  const liveServers = await getBoundServersByAgentIds(db, liveIds);
  const serversOf = (agentId: string, agentDefinition: AgentDefinition | null) =>
    agentDefinition !== null
      ? agentDefinition.resources.servers
      : (liveServers.get(agentId) ?? []).map(toDefinitionServer);
  const server = [
    ...serversOf(run.agentId, definition),
    ...children.flatMap(({ agentId, definition: child }) => serversOf(agentId, child)),
  ].find((entry) => entry.id === serverId);
  if (ambiguous) throw new AppError('FORBIDDEN', '子专家在运行开始后重新发布，无法确认工具定义');
  return server ?? null;
}

const transitionQueuedRun = (
  db: DbHandle,
  runId: string,
  options: {
    eligible: SQL | undefined;
    set: Partial<typeof s.agentRuns.$inferInsert>;
    webhook: { status: 'failed'; error: string } | { status: 'cancelled'; error: null };
    afterTransition?: ((tx: Transaction, row: FailedUnstartedRunRow) => Promise<void>) | undefined;
  },
) =>
  db.transaction(async (tx) => {
    const [row] = await tx
      .update(s.agentRuns)
      .set({ ...options.set, endedAt: new Date() })
      .where(and(eq(s.agentRuns.id, runId), options.eligible))
      .returning({
        id: s.agentRuns.id,
        agentId: s.agentRuns.agentId,
        conversationId: s.agentRuns.conversationId,
        channelId: s.agentRuns.channelId,
        initiatedBy: s.agentRuns.initiatedBy,
      });
    if (row === undefined) return undefined;
    if (options.afterTransition !== undefined) await options.afterTransition(tx, row);
    if (row.initiatedBy !== null)
      await enqueueWebhookEvent(tx, {
        ...buildRunWebhookEvent(options.webhook, row),
        ownerBusinessId: row.initiatedBy,
      });
    return row;
  });

export const failUnstartedRun = (
  db: DbHandle,
  runId: string,
  input: {
    error: string;
    errorKind: Extract<RunErrorKind, 'agent' | 'infra'>;
    includeNeverStarted?: boolean;
  },
  afterFail?: (tx: Transaction, row: FailedUnstartedRunRow) => Promise<void>,
) =>
  transitionQueuedRun(db, runId, {
    eligible:
      input.includeNeverStarted === true
        ? or(eq(s.agentRuns.status, 'queued'), neverStartedFailureFilter())
        : eq(s.agentRuns.status, 'queued'),
    set: { status: 'failed', error: input.error, errorKind: input.errorKind },
    webhook: { status: 'failed', error: input.error },
    afterTransition: afterFail,
  });

export const cancelQueuedRun = (db: DbHandle, runId: string) =>
  transitionQueuedRun(db, runId, {
    eligible: eq(s.agentRuns.status, 'queued'),
    set: { status: 'cancelled' },
    webhook: { status: 'cancelled', error: null },
    afterTransition: async (tx, row) => {
      if (row.channelId !== null)
        await requeueUndeliveredInstructionWakes(tx, { runId: row.id, agentId: row.agentId });
    },
  });

export async function setRunMcpToken(
  db: Database,
  runId: string,
  tokenHash: string,
  expiresAt: Date,
  modelTokenHash?: string | null,
  serverIds?: string[],
) {
  await db
    .update(s.agentRuns)
    .set({
      mcpTokenHash: tokenHash,
      mcpTokenExpiresAt: expiresAt,
      ...definedPatch({ modelTokenHash, serverIds }),
    })
    .where(eq(s.agentRuns.id, runId));
}

export async function setRunModelTokenHash(db: Database, runId: string, tokenHash: string | null) {
  await db.update(s.agentRuns).set({ modelTokenHash: tokenHash }).where(eq(s.agentRuns.id, runId));
}

export async function clearRunTokens(db: Database, runId: string) {
  await db
    .update(s.agentRuns)
    .set({ mcpTokenHash: null, mcpTokenExpiresAt: null, modelTokenHash: null })
    .where(eq(s.agentRuns.id, runId));
}

export const findRunByModelToken = (db: Database, tokenHash: string) =>
  pickOne(
    db,
    s.agentRuns,
    {
      runId: s.agentRuns.id,
      conversationId: s.agentRuns.conversationId,
      agentId: s.agentRuns.agentId,
    },
    and(eq(s.agentRuns.modelTokenHash, tokenHash), eq(s.agentRuns.status, 'running')),
  );

export const getRunToken = (db: Database, runId: string, serverId: string) =>
  pickOne(
    db,
    s.agentRuns,
    { hash: s.agentRuns.mcpTokenHash, expiresAt: s.agentRuns.mcpTokenExpiresAt },
    and(eq(s.agentRuns.id, runId), runServerScope(serverId)),
  );
