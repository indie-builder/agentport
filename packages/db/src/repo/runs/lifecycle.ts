import { AppError } from '@agentport/core';
import type { AgentDefinition, AgentDefinitionServer, RunErrorKind } from '@agentport/shared';
import { buildRunWebhookEvent, isActiveRunStatus } from '@agentport/shared';
import { and, asc, eq, type GetColumnData, or, type SQL, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { agentRuns, agentServers, agents, type servers } from '../../schema.js';
import { getAgentVersion } from '../agent-versions.js';
import { getAgentsByIds, getBoundServersByAgentIds } from '../agents.js';
import { existsWhere } from '../crud.js';
import { enqueueWebhookEvent } from '../integrations.js';
import { definedPatch } from '../query-helpers.js';
import { requeueUndeliveredInstructionWakes } from '../run-instructions.js';
import { neverStartedFailureFilter } from '../run-predicates.js';

export interface FailedUnstartedRunRow {
  id: string;
  agentId: string;
  conversationId: string;
  channelId: string | null;
  initiatedBy: string | null;
}

const runMayUseServer = () => sql`${agentServers.agentId} = ${agentRuns.agentId} or exists (
  select 1 from ${agents} child
  where child.id = ${agentServers.agentId} and child.parent_id = ${agentRuns.agentId} and child.enabled
)`;

const runServerScope = (serverId: string) =>
  sql`((${agentRuns.serverIds} is not null and ${agentRuns.serverIds} @> ${JSON.stringify([serverId])}::jsonb) or (
    ${agentRuns.serverIds} is null and exists (
      select 1 from ${agentServers} where ${agentServers.serverId} = ${serverId} and (${runMayUseServer()})
    )
  ))`;

async function getRunColumn<TColumn extends PgColumn>(
  db: DbHandle,
  runId: string,
  column: TColumn,
): Promise<GetColumnData<TColumn, 'query'> | null> {
  const [row] = await db
    .select({ value: column })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .limit(1);
  return (row?.value ?? null) as GetColumnData<TColumn, 'query'> | null;
}

export const isRunActive = async (db: Database, runId: string) =>
  isActiveRunStatus((await getRunColumn(db, runId, agentRuns.status)) ?? undefined);

export const getRunConversationId = (db: Database, runId: string) =>
  getRunColumn(db, runId, agentRuns.conversationId);

export const getRunInitiator = (db: DbHandle, runId: string) =>
  getRunColumn(db, runId, agentRuns.initiatedBy);

export const getRunAgentId = (db: DbHandle, runId: string) =>
  getRunColumn(db, runId, agentRuns.agentId);

export const isRunBoundToServer = (db: DbHandle, runId: string, serverId: string) =>
  existsWhere(db, agentRuns, and(eq(agentRuns.id, runId), runServerScope(serverId)));

const toDefinitionServer = (row: typeof servers.$inferSelect): AgentDefinitionServer => ({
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
  const [run] = await db
    .select({
      agentId: agentRuns.agentId,
      agentVersion: agentRuns.agentVersion,
      definitionSnapshot: agentRuns.definitionSnapshot,
      startedAt: agentRuns.startedAt,
    })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .limit(1);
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
          id: agents.id,
          publishedVersion: agents.publishedVersion,
          publishedAt: agents.publishedAt,
          enabled: agents.enabled,
        })
        .from(agents)
        .where(eq(agents.parentId, run.agentId))
        .orderBy(asc(agents.id));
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

async function transitionQueuedRun(
  db: DbHandle,
  runId: string,
  options: {
    eligible: SQL | undefined;
    set: Partial<typeof agentRuns.$inferInsert>;
    webhook: { status: 'failed'; error: string } | { status: 'cancelled'; error: null };
    afterTransition?: ((tx: Transaction, row: FailedUnstartedRunRow) => Promise<void>) | undefined;
  },
): Promise<FailedUnstartedRunRow | undefined> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(agentRuns)
      .set({ ...options.set, endedAt: new Date() })
      .where(and(eq(agentRuns.id, runId), options.eligible))
      .returning({
        id: agentRuns.id,
        agentId: agentRuns.agentId,
        conversationId: agentRuns.conversationId,
        channelId: agentRuns.channelId,
        initiatedBy: agentRuns.initiatedBy,
      });
    if (row === undefined) return undefined;
    if (options.afterTransition !== undefined) await options.afterTransition(tx, row);
    if (row.initiatedBy !== null) {
      await enqueueWebhookEvent(tx, {
        ...buildRunWebhookEvent(options.webhook, row),
        ownerBusinessId: row.initiatedBy,
      });
    }
    return row;
  });
}

export function failUnstartedRun(
  db: DbHandle,
  runId: string,
  input: {
    error: string;
    errorKind: Extract<RunErrorKind, 'agent' | 'infra'>;
    includeNeverStarted?: boolean;
  },
  afterFail?: (tx: Transaction, row: FailedUnstartedRunRow) => Promise<void>,
) {
  const queued = eq(agentRuns.status, 'queued');
  return transitionQueuedRun(db, runId, {
    eligible: input.includeNeverStarted === true ? or(queued, neverStartedFailureFilter()) : queued,
    set: { status: 'failed', error: input.error, errorKind: input.errorKind },
    webhook: { status: 'failed', error: input.error },
    afterTransition: afterFail,
  });
}

export function cancelQueuedRun(db: DbHandle, runId: string) {
  return transitionQueuedRun(db, runId, {
    eligible: eq(agentRuns.status, 'queued'),
    set: { status: 'cancelled' },
    webhook: { status: 'cancelled', error: null },
    afterTransition: async (tx, row) => {
      if (row.channelId !== null) {
        await requeueUndeliveredInstructionWakes(tx, { runId: row.id, agentId: row.agentId });
      }
    },
  });
}

export async function setRunMcpToken(
  db: Database,
  runId: string,
  tokenHash: string,
  expiresAt: Date,
  modelTokenHash?: string | null,
  serverIds?: string[],
): Promise<void> {
  await db
    .update(agentRuns)
    .set({
      mcpTokenHash: tokenHash,
      mcpTokenExpiresAt: expiresAt,
      ...definedPatch({ modelTokenHash, serverIds }),
    })
    .where(eq(agentRuns.id, runId));
}

export async function setRunModelTokenHash(
  db: Database,
  runId: string,
  tokenHash: string | null,
): Promise<void> {
  await db.update(agentRuns).set({ modelTokenHash: tokenHash }).where(eq(agentRuns.id, runId));
}

export async function clearRunTokens(db: Database, runId: string): Promise<void> {
  await db
    .update(agentRuns)
    .set({ mcpTokenHash: null, mcpTokenExpiresAt: null, modelTokenHash: null })
    .where(eq(agentRuns.id, runId));
}

export async function findRunByModelToken(
  db: Database,
  tokenHash: string,
): Promise<{ runId: string; conversationId: string; agentId: string } | null> {
  const [row] = await db
    .select({
      runId: agentRuns.id,
      conversationId: agentRuns.conversationId,
      agentId: agentRuns.agentId,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.modelTokenHash, tokenHash), eq(agentRuns.status, 'running')))
    .limit(1);
  return row ?? null;
}

export async function getRunToken(
  db: Database,
  runId: string,
  serverId: string,
): Promise<{ hash: string | null; expiresAt: Date | null } | null> {
  const [row] = await db
    .select({ hash: agentRuns.mcpTokenHash, expiresAt: agentRuns.mcpTokenExpiresAt })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), runServerScope(serverId)))
    .limit(1);
  return row ?? null;
}
