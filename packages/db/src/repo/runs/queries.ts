import { mergeToolSteps, toStep } from '@agentport/core';
import type {
  AccessFilter,
  ResolvedRuntimeEnvironment,
  RunStatus,
  RunStep,
  RunTrigger,
} from '@agentport/shared';
import { asc, desc, eq, gte, isNull, lte, type SQL, sql } from 'drizzle-orm';
import type { Database } from '../../client.js';
import { agentRuns, agents, conversations, messages } from '../../schema.js';
import { ownerScopeWhere } from '../access.js';
import { type CursorPage, cursorValueSql, keysetPage } from '../pagination.js';
import { defined, eqIf, whereAll } from '../query-helpers.js';

type RunSelect = typeof agentRuns.$inferSelect;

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

export type RunDetailRow = RunListItem &
  Pick<
    RunSelect,
    | 'conversationId'
    | 'channelId'
    | 'channelTriggerMessageId'
    | 'initiatedBy'
    | 'sessionId'
    | 'sandboxId'
  > & { runtimeEnvironment: ResolvedRuntimeEnvironment | null };

export interface RunDetail {
  run: RunDetailRow;
  steps: RunStep[];
  conversation: { id: string; agentId: string; title: string };
}

export type PersonalRunRow = RunListItem &
  Pick<RunSelect, 'trigger' | 'createdAt'> & { conversationId: string | null };

export type PersonalRunPage = CursorPage<PersonalRunRow>;

export interface PersonalUsageSummaryRow {
  runCount: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  timeout: number;
  queued: number;
  running: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: string | null;
  costRecordedRuns: number;
  costMissingRuns: number;
}

type RunFilterOptions = { agentId?: string; status?: RunStatus; trigger?: RunTrigger };
type PersonalRunFilterOptions = RunFilterOptions & {
  businessId: string;
  since: Date;
  until: Date;
};

const runColumns = {
  id: agentRuns.id,
  agentId: agentRuns.agentId,
  agentName: agents.name,
  status: agentRuns.status,
  trigger: agentRuns.trigger,
  scheduleId: agentRuns.scheduleId,
  startedAt: agentRuns.startedAt,
  endedAt: agentRuns.endedAt,
  latencyMs: agentRuns.latencyMs,
  costUsd: agentRuns.costUsd,
  turns: agentRuns.turns,
  inputTokens: agentRuns.inputTokens,
  outputTokens: agentRuns.outputTokens,
  error: agentRuns.error,
  agentVersion: agentRuns.agentVersion,
};

const commonRunFilters = (o: RunFilterOptions) => [
  isNull(agentRuns.channelId),
  eqIf(agentRuns.agentId, o.agentId),
  eqIf(agentRuns.status, o.status),
  eqIf(agentRuns.trigger, o.trigger),
];

const personalRunWhere = (businessId: string, since: Date, until: Date): SQL[] => [
  eq(agentRuns.subjectKind, 'user'),
  eq(agentRuns.initiatedBy, businessId),
  gte(agentRuns.createdAt, since),
  lte(agentRuns.createdAt, until),
];

function personalRunRows(
  db: Database,
  options: { businessId: string; where: SQL | undefined; limit: number },
) {
  return db
    .select({
      ...runColumns,
      createdAt: agentRuns.createdAt,
      conversationId: sql<
        string | null
      >`case when ${conversations.createdBy} = ${options.businessId} then ${agentRuns.conversationId} else null end`,
    })
    .from(agentRuns)
    .leftJoin(agents, eq(agents.id, agentRuns.agentId))
    .leftJoin(conversations, eq(conversations.id, agentRuns.conversationId))
    .where(options.where)
    .orderBy(desc(agentRuns.createdAt), desc(agentRuns.id))
    .limit(options.limit);
}

export function listRuns(
  db: Database,
  options: RunFilterOptions & {
    since?: Date;
    cursor?: string;
    limit: number;
    access: AccessFilter;
  },
): Promise<CursorPage<RunListItem> | null> {
  return keysetPage(db, {
    table: agentRuns,
    column: agentRuns.startedAt,
    direction: 'desc',
    nullable: true,
    cursor: options.cursor,
    limit: options.limit,
    cursorKind: 'timestamp',
    stripCursorValue: true,
    where: [
      ...commonRunFilters(options),
      ownerScopeWhere(agentRuns.initiatedBy, options.access),
      defined(options.since, (since) => gte(agentRuns.startedAt, since)),
    ],
    load: ({ where, limit }) =>
      // drizzle 0.45 的 ORDER BY 没有 nullsLast 构造器（只有索引列有），保留原始 sql。
      db
        .select({ ...runColumns, cursorValue: cursorValueSql<string | null>(agentRuns.startedAt) })
        .from(agentRuns)
        .leftJoin(agents, eq(agents.id, agentRuns.agentId))
        .where(where)
        .orderBy(sql`${agentRuns.startedAt} desc nulls last`, desc(agentRuns.id))
        .limit(limit),
  });
}

export function listPersonalRuns(
  db: Database,
  options: PersonalRunFilterOptions & { cursor?: string; limit: number },
): Promise<PersonalRunPage | null> {
  return keysetPage(db, {
    table: agentRuns,
    cursor: options.cursor,
    limit: options.limit,
    where: [
      ...personalRunWhere(options.businessId, options.since, options.until),
      ...commonRunFilters(options),
    ],
    load: ({ where, limit }) =>
      personalRunRows(db, { businessId: options.businessId, where, limit }),
  });
}

export async function listPersonalRunsForExport(
  db: Database,
  options: PersonalRunFilterOptions,
): Promise<{ items: PersonalRunRow[]; truncated: boolean }> {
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
): Promise<PersonalUsageSummaryRow> {
  const statusCount = (s: RunStatus) =>
    sql<number>`count(*) filter (where ${agentRuns.status} = ${s})::int`;
  const [row] = await db
    .select({
      runCount: sql<number>`count(*)::int`,
      succeeded: statusCount('succeeded'),
      failed: statusCount('failed'),
      cancelled: statusCount('cancelled'),
      timeout: statusCount('timeout'),
      queued: statusCount('queued'),
      running: statusCount('running'),
      inputTokens: sql<number>`coalesce(sum(${agentRuns.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${agentRuns.outputTokens}), 0)::int`,
      costUsd: sql<string | null>`sum(${agentRuns.costUsd})::text`,
      costRecordedRuns: sql<number>`count(*) filter (where ${agentRuns.costUsd} is not null)::int`,
    })
    .from(agentRuns)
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

export async function getRunDetail(db: Database, runId: string): Promise<RunDetail | null> {
  const [row] = await db
    .select({
      ...runColumns,
      conversationId: agentRuns.conversationId,
      channelId: agentRuns.channelId,
      channelTriggerMessageId: agentRuns.channelTriggerMessageId,
      initiatedBy: agentRuns.initiatedBy,
      sessionId: agentRuns.sessionId,
      sandboxId: agentRuns.sandboxId,
      envId: agentRuns.runtimeEnvironmentId,
      envName: agentRuns.runtimeEnvironmentName,
      envVer: agentRuns.runtimeEnvironmentVersionId,
      envImg: agentRuns.runtimeEnvironmentImageId,
      conversationAgentId: conversations.agentId,
      conversationTitle: conversations.title,
    })
    .from(agentRuns)
    .leftJoin(agents, eq(agents.id, agentRuns.agentId))
    .leftJoin(conversations, eq(conversations.id, agentRuns.conversationId))
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!row) return null;
  const { conversationAgentId, conversationTitle, envId, envName, envVer, envImg, ...run } = row;
  const runtimeEnvironment =
    envId !== null && envName !== null && envVer !== null && envImg !== null
      ? { environmentId: envId, environmentName: envName, versionId: envVer, imageId: envImg }
      : null;
  const { id, role, content, createdAt } = messages;
  const rows = await db
    .select({ id, role, content, createdAt })
    .from(messages)
    .where(eq(messages.runId, runId))
    .orderBy(asc(messages.createdAt), asc(messages.id));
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
