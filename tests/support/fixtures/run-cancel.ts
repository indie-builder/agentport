import { agentRuns, agents, conversations, newId } from '../../../packages/db/src/index.js';
import { RUN_CANCEL_PAYLOAD, runCancelKey } from '../../../packages/shared/src/run-stream.js';
import { db, redis, client as sql } from './database.js';

type Fixture = { agentId: string; conversationId: string; runId: string };

export async function seedRun(status: 'queued' | 'running'): Promise<Fixture> {
  const f: Fixture = {
    agentId: newId('agent'),
    conversationId: newId('conversation'),
    runId: newId('run'),
  };
  await db.insert(agents).values({
    id: f.agentId,
    slug: `e2e-run-cancel-${crypto.randomUUID().slice(0, 8)}`,
    name: `E2E 取消运行 ${f.agentId.slice(-6)}`,
    model: 'test-model',
    createdBy: 'bootstrap-admin',
    ownerBusinessId: 'bootstrap-admin',
  });
  await db.insert(conversations).values({
    id: f.conversationId,
    agentId: f.agentId,
    title: 'E2E 取消运行',
    createdBy: 'bootstrap-admin',
  });
  await db.insert(agentRuns).values({
    id: f.runId,
    conversationId: f.conversationId,
    agentId: f.agentId,
    status,
    subjectKind: 'user',
    initiatedBy: 'bootstrap-admin',
    ...(status === 'running' ? { startedAt: new Date() } : {}),
  });
  return f;
}

export const runStatus = async (runId: string) =>
  (await sql<{ status: string }[]>`select status from agent_runs where id = ${runId}`)[0]?.status;

export const cancelRequested = async (runId: string) =>
  (await redis().get(runCancelKey(runId))) === RUN_CANCEL_PAYLOAD;

export async function cleanup(created: Fixture[]): Promise<void> {
  if (!created.length) return;
  const targets = created.flatMap((f) => [f.agentId, f.conversationId, f.runId]);
  await sql`delete from audit_log where target = any(${sql.array(targets, 'TEXT')})`;
  await redis().send(
    'DEL',
    created.map((f) => runCancelKey(f.runId)),
  );
  await sql`delete from agents where id = any(${sql.array(
    created.map((f) => f.agentId),
    'TEXT',
  )})`;
}
