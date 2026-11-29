import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { RunFailure } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import { errorText, type SandboxTaskInput } from '@agentport/shared';
import type { Logger } from 'pino';
import type { ModelProxy } from '../model-proxy.js';
import { runInSandbox, type SandboxRunOutcome } from '../runner-client.js';
import type { SessionSandboxLease } from '../sandbox/sessions.js';

export async function runSandboxExecution(input: {
  db: Database;
  runId: string;
  timeoutMs: number;
  task: SandboxTaskInput;
  lease: SessionSandboxLease;
  signal: AbortSignal;
  env: Record<string, string>;
  runLog: Logger;
  initiatedBy: string | null;
  channelId: string | null;
}): Promise<{ outcome: SandboxRunOutcome; latencyMs: number; leaseReleased: boolean }> {
  const startedAt = Date.now();
  const outcome = await runInSandbox({
    runId: input.runId,
    timeoutMs: input.timeoutMs,
    task: input.task,
    lease: input.lease,
    signal: input.signal,
    env: input.env,
    logger: input.runLog,
    questions: {
      request: async (event, expiresAt) => {
        const question = await repo.questions.createQuestion(input.db, {
          runId: input.runId,
          requestId: event.requestId,
          toolUseId: event.toolUseId,
          questions: event.questions,
          expiresAt,
        });
        if (input.initiatedBy !== null) {
          await repo.notifications
            .createNotification(input.db, {
              businessId: input.initiatedBy,
              kind: 'question',
              title: '运行需要你的回答',
              body: event.questions[0]?.question ?? '运行正在等待你的回答',
              link:
                input.channelId === null ? `/runs/${input.runId}` : `/channels/${input.channelId}`,
              sourceId: `question:${input.runId}:${event.requestId}`,
            })
            .catch((err: unknown) => {
              input.runLog.warn(
                { err, runId: input.runId, requestId: event.requestId },
                'question notification failed',
              );
            });
        }
        return question;
      },
      list: () => repo.questions.listQuestions(input.db, input.runId),
      close: (reason, requestId) =>
        repo.questions.closeQuestions(input.db, input.runId, reason, requestId),
      expireStale: () =>
        repo.questions.expireStaleQuestions(input.db, { runId: input.runId }).then(() => undefined),
    },
    ...(input.channelId === null
      ? {}
      : {
          instructions: {
            list: () => repo.runInstructions.listPendingRunInstructions(input.db, input.runId),
            markDelivered: (id) => repo.runInstructions.markRunInstructionDelivered(input.db, id),
          },
        }),
  });
  return {
    outcome,
    latencyMs: Date.now() - startedAt,
    leaseReleased: outcome.leaseReleased === true,
  };
}

export async function forceReleaseLease(
  lease: SessionSandboxLease,
  outcome: SandboxRunOutcome,
): Promise<boolean> {
  try {
    await lease.release({ reuse: false });
    outcome.settlement = { state: 'stopped', code: null, signal: null };
    return true;
  } catch (cleanupError) {
    outcome.cleanupError = errorText(cleanupError);
    outcome.settlement = { state: 'unconfirmed', error: outcome.cleanupError };
    return false;
  }
}

export function crashedSandboxOutcome(
  err: unknown,
  cleanupSandboxId: string | undefined,
  leaseSandboxId: string | undefined,
): SandboxRunOutcome {
  const error = err instanceof RunFailure || err instanceof Error ? err.message : String(err);
  return {
    status: err instanceof RunFailure && err.reason === 'cancelled' ? 'cancelled' : 'failed',
    ...(err instanceof RunFailure ? { failure: err } : {}),
    sandboxId: cleanupSandboxId ?? leaseSandboxId ?? '',
    settlement:
      cleanupSandboxId === undefined
        ? { state: 'stopped', code: null, signal: null }
        : { state: 'unconfirmed', error },
    ...(cleanupSandboxId === undefined ? {} : { cleanupError: error }),
    error,
    events: [],
  };
}

export async function cleanupAfterSandboxRun(input: {
  db: Database;
  runId: string;
  runLog: Logger;
  modelProxy: ModelProxy;
  outcome: SandboxRunOutcome;
  stableWorkspaceDir: string | undefined;
  lease: SessionSandboxLease | undefined;
  leaseReleased: boolean;
  reuseSession: boolean;
}): Promise<{ leaseReleased: boolean; reuseSession: boolean }> {
  let { leaseReleased, reuseSession } = input;
  if (input.outcome.settlement.state === 'stopped' && input.stableWorkspaceDir) {
    try {
      await rm(join(input.stableWorkspaceDir, '.mcp.json'), { force: true });
    } catch (err) {
      reuseSession = false;
      input.runLog.error({ err }, 'failed to remove idle workspace mcp credentials');
      if (input.lease && !leaseReleased) {
        leaseReleased = true;
        if (!(await forceReleaseLease(input.lease, input.outcome))) {
          input.runLog.error({ error: input.outcome.cleanupError }, 'sandbox cleanup failed');
        }
      }
    }
  }
  await repo.runs.clearRunTokens(input.db, input.runId).catch((err: unknown) => {
    input.runLog.warn({ err }, 'failed to clear run tokens');
  });
  input.modelProxy.revokeToken(input.runId);
  return { leaseReleased, reuseSession };
}
