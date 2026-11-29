import type { AgentDefinition, ExecutionSubject, RunTrigger } from '@agentport/shared';
import { ACTIVE_RUN_STATUSES } from '@agentport/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import { agentRuns, conversations, messages } from '../../schema.js';
import { firstOrNull, getById, insertOne } from '../crud.js';
import { definedPatch } from '../query-helpers.js';

export type AgentRun = typeof agentRuns.$inferSelect;
export type RunStatus = NonNullable<typeof agentRuns.$inferInsert.status>;

export interface RunPatch {
  status?: RunStatus;
  sessionId?: string | null;
  sandboxId?: string | null;
  startedAt?: Date | null;
  endedAt?: Date | null;
  error?: string | null;
  costUsd?: string | null;
  turns?: number | null;
}

export interface ConversationSdkState {
  sdkSessionId: string | null;
  forkFromSdkMessageUuid: string | null;
}

export interface RunMetricsRow {
  id: string;
  status: RunStatus;
  turns: number | null;
  latencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: string | null;
  error: string | null;
  endedAt: Date | null;
}

function runSubject(subject: ExecutionSubject) {
  return subject.kind === 'user'
    ? { subjectKind: 'user' as const, initiatedBy: subject.businessId, serviceId: null }
    : { subjectKind: 'service' as const, initiatedBy: null, serviceId: subject.serviceId };
}

export async function listRunMetrics(db: Database, runIds: string[]): Promise<RunMetricsRow[]> {
  if (runIds.length === 0) return [];
  return db
    .select({
      id: agentRuns.id,
      status: agentRuns.status,
      turns: agentRuns.turns,
      latencyMs: agentRuns.latencyMs,
      inputTokens: agentRuns.inputTokens,
      outputTokens: agentRuns.outputTokens,
      costUsd: agentRuns.costUsd,
      error: agentRuns.error,
      endedAt: agentRuns.endedAt,
    })
    .from(agentRuns)
    .where(inArray(agentRuns.id, runIds));
}

export async function getConversationSdkState(
  db: DbHandle,
  conversationId: string,
): Promise<ConversationSdkState | null> {
  return firstOrNull(
    await db
      .select({
        sdkSessionId: conversations.sdkSessionId,
        forkFromSdkMessageUuid: conversations.forkFromSdkMessageUuid,
      })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1),
  );
}

export async function createRun(
  db: DbHandle,
  input: {
    id: string;
    conversationId: string;
    agentId: string;
    trigger?: RunTrigger;
    evalRunId?: string;
    agentVersion?: number | null;
    model?: string | null;
    providerId?: string | null;
    departmentId?: string | null;
    definitionSnapshot?: AgentDefinition | null;
    serverIds?: string[];
    subject: ExecutionSubject;
    channelId?: string;
    channelTriggerMessageId?: string;
  },
): Promise<AgentRun> {
  return insertOne(
    await db
      .insert(agentRuns)
      .values({
        id: input.id,
        conversationId: input.conversationId,
        agentId: input.agentId,
        status: 'queued',
        ...runSubject(input.subject),
        ...definedPatch({
          evalRunId: input.evalRunId,
          trigger: input.trigger,
          agentVersion: input.agentVersion,
          model: input.model,
          providerId: input.providerId,
          departmentId: input.departmentId,
          definitionSnapshot: input.definitionSnapshot,
          serverIds: input.serverIds,
          channelId: input.channelId,
          channelTriggerMessageId: input.channelTriggerMessageId,
        }),
      })
      .returning(),
    'agent run',
  );
}

export async function saveSdkState(
  db: DbHandle,
  input: {
    conversationId: string;
    sdkSessionId: string;
    uuidMap?: Array<{ from: string; to: string }>;
  },
): Promise<void> {
  await db
    .update(conversations)
    .set({ sdkSessionId: input.sdkSessionId, forkFromSdkMessageUuid: null })
    .where(eq(conversations.id, input.conversationId));
  if (input.uuidMap === undefined || input.uuidMap.length === 0) return;
  const map = sql.join(
    input.uuidMap.map(({ from, to }) => sql`(${from}::text, ${to}::text)`),
    sql`, `,
  );
  await db.execute(sql`
    update ${messages} m
    set sdk_message_uuid = v.to_uuid
    from (values ${map}) as v(from_uuid, to_uuid)
    where m.conversation_id = ${input.conversationId}
      and m.sdk_message_uuid = v.from_uuid
  `);
}

export function getRun(db: Database, runId: string): Promise<AgentRun | null> {
  return getById(db, agentRuns, runId);
}

export async function updateRun(
  db: Database,
  runId: string,
  patch: RunPatch,
): Promise<AgentRun | null> {
  if (Object.keys(patch).length === 0) return getRun(db, runId);
  return firstOrNull(
    await db.update(agentRuns).set(patch).where(eq(agentRuns.id, runId)).returning(),
  );
}

export async function cancelRun(db: Database, runId: string): Promise<AgentRun | null> {
  return firstOrNull(
    await db
      .update(agentRuns)
      .set({ status: 'cancelled', endedAt: new Date() })
      .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES])))
      .returning(),
  );
}
