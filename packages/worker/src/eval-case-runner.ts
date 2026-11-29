import { logEvent } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import {
  type AgentDefinition,
  type AgentRunJob,
  errorText,
  RUNS_QUEUE,
  runEnqueueOptions,
} from '@agentport/shared';
import { createBunRedisClient, Queue, QueueEvents, UnrecoverableError } from 'bullmq';
import { RedisClient } from 'bun';
import type { Logger } from 'pino';
import { checkRunPromptPolicy } from './content-policy.js';
import { MESSAGES_NOT_SAVED_ERROR, MESSAGES_NOT_SAVED_MARKER } from './messages.js';

const chatRepo = repo.chat;

const EVAL_FAILURE_PUBLIC_MESSAGE =
  'eval run failed due to a database or infrastructure error; start a new evaluation';

export function publicEvalFailureMessage(error: unknown): string {
  return error instanceof UnrecoverableError ? error.message : EVAL_FAILURE_PUBLIC_MESSAGE;
}

function errorCodeOf(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export function evalFailureDiagnostics(error: unknown): {
  errorName: string;
  errorCode?: string;
} {
  const errorName =
    error instanceof Error
      ? error.name
      : typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'DbError'
        ? 'DbError'
        : typeof error;
  const errorCode = errorCodeOf(error);
  return errorCode === undefined ? { errorName } : { errorName, errorCode };
}

let runQueue: Queue<AgentRunJob> | undefined;
let runQueueEvents: QueueEvents | undefined;
let connection: ReturnType<typeof createBunRedisClient> | undefined;

function getConnection(redisUrl: string) {
  connection ??= createBunRedisClient(new RedisClient(redisUrl));
  return connection;
}

function getRunQueue(redisUrl: string): Queue<AgentRunJob> {
  if (!runQueue) {
    runQueue = new Queue<AgentRunJob>(RUNS_QUEUE, { connection: getConnection(redisUrl) });
  }
  return runQueue;
}

function getRunQueueEvents(redisUrl: string, log: Logger): QueueEvents {
  if (!runQueueEvents) {
    runQueueEvents = new QueueEvents(RUNS_QUEUE, { connection: getConnection(redisUrl) });
    runQueueEvents.on('error', (error) => {
      logEvent(log, 'queue error', { queue: RUNS_QUEUE }, 'error', { err: error });
    });
  }
  return runQueueEvents;
}

export async function closeEvalRunQueue(): Promise<void> {
  await Promise.allSettled([runQueue?.close(), runQueueEvents?.close()]);
  await connection?.quit();
  connection = undefined;
  runQueue = undefined;
  runQueueEvents = undefined;
}

function messagesForRun<T extends { runId: string | null }>(messages: T[], runId: string): T[] {
  return messages.filter((message) => message.runId === runId);
}

function assistantText(messages: repo.chat.Message[]): string {
  return messages
    .filter((message) => message.role === 'assistant')
    .map((message) => chatRepo.messageText(message.content) ?? '')
    .filter((part) => part.length > 0)
    .join('\n\n');
}

function calledToolNames(messages: repo.chat.Message[]): string[] {
  return messages.flatMap((message) => {
    if (message.role !== 'tool') return [];
    const content = message.content;
    if (typeof content !== 'object' || content === null) return [];
    const { type, name } = content as { type?: unknown; name?: unknown };
    return type === 'tool_use' && typeof name === 'string' ? [name] : [];
  });
}

export type CaseRunResult =
  | { ok: true; output: string; prompt: string; actualTools: string[] }
  | { ok: false; output: string };

export async function runOneEvalCase(
  db: Database,
  redisUrl: string,
  log: Logger,
  input: {
    agentId: string;
    evalRunId: string;
    businessId: string;
    prompt: string;
    timeoutMs: number;
    title: string;
    agentVersion: number | null;
    definitionSnapshot: AgentDefinition | null;
  },
  context: { runId: string | null },
): Promise<CaseRunResult> {
  let prompt: string | null;
  let admitted: Awaited<ReturnType<typeof chatRepo.admitChatRun>>;
  try {
    prompt = await checkRunPromptPolicy(db, {
      agentId: input.agentId,
      prompt: input.prompt,
      sourceId: `eval:${input.evalRunId}`,
      subject: { kind: 'user', id: input.businessId },
    });
    if (prompt === null) return { ok: false, output: '内容命中安全策略，评估已停止' };
    admitted = await chatRepo.admitChatRun(db, {
      agentId: input.agentId,
      message: prompt,
      title: input.title,
      trigger: 'event',
      evalRunId: input.evalRunId,
      budgetExempt: true,
      subject: { kind: 'user', businessId: input.businessId },
      ...(input.agentVersion === null ? {} : { agentVersion: input.agentVersion }),
      definitionSnapshot: input.definitionSnapshot,
    });
  } catch {
    return { ok: false, output: EVAL_FAILURE_PUBLIC_MESSAGE };
  }

  const run = admitted.run;
  context.runId = run.id;
  let job: Awaited<ReturnType<Queue<AgentRunJob>['add']>>;
  const queueEvents = getRunQueueEvents(redisUrl, log);
  try {
    await queueEvents.waitUntilReady();
    job = await getRunQueue(redisUrl).add(
      'run',
      {
        runId: run.id,
        agentId: input.agentId,
        conversationId: admitted.conversationId,
        prompt,
      },
      runEnqueueOptions(run.id),
    );
  } catch (err) {
    return { ok: false, output: errorText(err) };
  }

  const timeoutMs = Math.min(input.timeoutMs, 30 * 60_000);
  const deadline = Date.now() + timeoutMs;
  let waitOutcome: { failed: false } | { failed: true; error: unknown } = { failed: false };
  try {
    await job.waitUntilFinished(queueEvents, timeoutMs);
  } catch (error) {
    waitOutcome = { failed: true, error };
  }

  try {
    const current = await chatRepo.getRun(db, run.id);
    if (!current) return { ok: false, output: 'run disappeared' };
    if (['failed', 'cancelled', 'timeout'].includes(current.status)) {
      return {
        ok: false,
        output: `run ended with ${current.status}${current.error ? `: ${current.error}` : ''}`,
      };
    }
    if (current.status === 'succeeded') {
      if (current.error?.includes(MESSAGES_NOT_SAVED_MARKER)) {
        return { ok: false, output: MESSAGES_NOT_SAVED_ERROR };
      }
      const messages = messagesForRun(
        await chatRepo.listMessages(db, admitted.conversationId),
        run.id,
      );
      return {
        ok: true,
        output: assistantText(messages),
        prompt,
        actualTools: calledToolNames(messages),
      };
    }
    if (waitOutcome.failed) {
      return {
        ok: false,
        output: Date.now() >= deadline ? 'run timed out' : errorText(waitOutcome.error),
      };
    }
    return { ok: false, output: `run ended with ${current.status}` };
  } catch {
    return { ok: false, output: EVAL_FAILURE_PUBLIC_MESSAGE };
  }
}
