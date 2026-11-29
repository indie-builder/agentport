import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { RunFailure } from '@agentport/core';
import { runScopedLogger } from '@agentport/core/logger';
import { repo, schema } from '@agentport/db';
import { agentRunJobSchema, errorText, isActiveRunStatus } from '@agentport/shared';
import type { Job } from 'bullmq';
import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { executeMemoryReview } from '../memory/memory-review.js';
import type { ModelProxy } from '../model-proxy.js';
import { acquireSessionSandbox, runInSandbox, type SandboxRunOutcome } from '../runner-client.js';
import type { SessionSandboxes, SessionSandboxLease } from '../sandbox/sessions.js';
import { runWorkspaceDir } from '../session-workspace.js';
import { buildSandboxTaskContext } from './build-task.js';
import {
  checkQueuedAgentActive,
  checkQueuedRunAccess,
  claimRunForExecution,
  publishRunStarted,
  type RunAccessDenial,
  runExecutionSubject,
} from './run-access.js';
import { settleRunExecution } from './settle.js';
import { prepareSessionContext, type RunAgentDeps } from './workspace-assembly.js';

async function forceReleaseLease(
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

export async function runAgentJob(
  job: Job,
  deps: RunAgentDeps & {
    logger: Logger;
    sandboxClosing: AbortController;
    sessionSandboxes: SessionSandboxes;
    modelProxy: ModelProxy;
    sandboxEnv: (apiUrl: string, runId: string) => Record<string, string>;
    cleanupSandboxIdOf: (err: unknown) => string | undefined;
    denyQueuedRun: (
      db: RunAgentDeps['db'],
      logger: Logger,
      runId: string,
      denial: RunAccessDenial,
    ) => Promise<void>;
  },
): Promise<void> {
  const parsed = agentRunJobSchema.safeParse(job.data);
  if (!parsed.success) throw new Error(`invalid job payload: ${parsed.error.message}`);

  const { runId, prompt, replacesRunId, forkFromMessageUuid: jobForkFrom } = parsed.data;
  const { db, logger, workspacesDir, hostWorkspacesDir } = deps;

  const [run] = await db
    .select({
      status: schema.agentRuns.status,
      errorKind: schema.agentRuns.errorKind,
      startedAt: schema.agentRuns.startedAt,
      agentVersion: schema.agentRuns.agentVersion,
      definitionSnapshot: schema.agentRuns.definitionSnapshot,
      trigger: schema.agentRuns.trigger,
      evalRunId: schema.agentRuns.evalRunId,
      agentId: schema.agentRuns.agentId,
      conversationId: schema.agentRuns.conversationId,
      channelId: schema.agentRuns.channelId,
      subjectKind: schema.agentRuns.subjectKind,
      initiatedBy: schema.agentRuns.initiatedBy,
      serviceId: schema.agentRuns.serviceId,
    })
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.id, runId))
    .limit(1);

  const retryingEnqueueFailure = repo.runPredicates.isNeverStartedFailure(run);
  if (run === undefined || (!isActiveRunStatus(run.status) && !retryingEnqueueFailure)) {
    logger.info({ runId, status: run?.status }, 'run no longer pending, skipping');
    return;
  }
  const subject = runExecutionSubject(run);
  if (run.status === 'queued' || retryingEnqueueFailure) {
    if (subject === null) {
      await deps.denyQueuedRun(db, logger, runId, {
        reason: 'invalid_subject',
        message: '运行缺少有效执行主体，未启动',
      });
      return;
    }
    const denial =
      subject.kind === 'user'
        ? await checkQueuedRunAccess(db, {
            runId,
            trigger: run.trigger,
            evalRunId: run.evalRunId,
            agentId: run.agentId,
            conversationId: run.conversationId,
            businessId: subject.businessId,
            channelId: run.channelId,
          })
        : await checkQueuedAgentActive(db, run.agentId);
    if (denial !== null) {
      logger.warn({ runId, reason: denial.reason }, 'run denied before sandbox start');
      await deps.denyQueuedRun(db, logger, runId, denial);
      return;
    }
  }
  if (subject === null) return;

  const { agentId, conversationId } = run;
  const runLog = runScopedLogger(logger, {
    runId,
    requestId: parsed.data.requestId,
    agentId,
    conversationId,
  });
  const claim = await claimRunForExecution(db, runId, run.trigger);
  if (claim === 'review_rejected') {
    if (run.status === 'queued')
      await deps.denyQueuedRun(db, logger, runId, {
        reason: 'permission_denied',
        message: '审核已拒绝，未执行',
      });
    return;
  }
  if (claim === 'not_claimable') {
    runLog.info('run externally terminated before claim, skipping');
    return;
  }
  if (run.trigger === 'review') {
    await executeMemoryReview(
      db,
      { runId, redisUrl: deps.config.REDIS_URL, signal: deps.sandboxClosing.signal },
      { config: deps.config, logger: runLog, modelProxy: deps.modelProxy },
    );
    return;
  }

  await publishRunStarted({ db, runId, conversationId, agentId, channelId: run.channelId, runLog });

  let lease: SessionSandboxLease | undefined;
  let leaseReleased = false;
  let reuseSession = false;
  let stableWorkspaceDir: string | undefined;
  let stableOutputsDir: string | undefined;
  let stableOutputsPrepared = false;
  let agentSlug = '';
  let sessionsDir: string | null = null;
  let userMessageId: string | null = null;
  let outputsHostPath: string | null = null;
  let runUiFormat: 'markdown' | 'openui' = 'markdown';
  let runLatencyMs: number | null = null;

  try {
    let outcome: SandboxRunOutcome;
    try {
      const session = await prepareSessionContext({
        deps,
        runId,
        agentId,
        conversationId,
        channelId: run.channelId,
        agentVersion: run.agentVersion ?? null,
        definitionSnapshot: run.definitionSnapshot ?? null,
        subject,
        runLog,
      });
      agentSlug = session.effectiveAgent.slug;
      lease = await acquireSessionSandbox({
        runId,
        manager: deps.sessionSandboxes,
        logger: runLog,
        signal: deps.sandboxClosing.signal,
        spec: session.spec,
      });
      stableWorkspaceDir = session.sessionPaths.workspaceDir;
      stableOutputsDir = session.sessionPaths.outputsDir;

      const envMeta = lease.runtimeEnvironment;
      await db
        .update(schema.agentRuns)
        .set({
          sandboxId: lease.sandboxId,
          runtimeEnvironmentId: envMeta.environmentId,
          runtimeEnvironmentName: envMeta.environmentName,
          runtimeEnvironmentVersionId: envMeta.versionId,
          runtimeEnvironmentImageId: envMeta.imageId,
        })
        .where(eq(schema.agentRuns.id, runId));

      const taskCtx = await buildSandboxTaskContext({
        deps,
        session,
        runId,
        agentId,
        conversationId,
        channelId: run.channelId,
        prompt,
        replacesRunId,
        jobForkFrom,
        regenerateOpenuiAction: parsed.data.regenerateContent?.openuiAction,
        runLog,
      });
      sessionsDir = session.sessionPaths.sessionsDir;
      userMessageId = taskCtx.userMessageId;
      outputsHostPath = taskCtx.outputsHostPath;
      runUiFormat = taskCtx.runUiFormat;
      stableOutputsPrepared = true;

      const startedAt = Date.now();
      outcome = await runInSandbox({
        runId,
        timeoutMs: taskCtx.timeoutMs,
        task: taskCtx.task,
        lease,
        signal: deps.sandboxClosing.signal,
        env: deps.sandboxEnv(deps.sandboxApiUrl, runId),
        logger: runLog,
        questions: {
          request: async (event, expiresAt) => {
            const question = await repo.questions.createQuestion(db, {
              runId,
              requestId: event.requestId,
              toolUseId: event.toolUseId,
              questions: event.questions,
              expiresAt,
            });
            if (run.initiatedBy !== null) {
              await repo.notifications
                .createNotification(db, {
                  businessId: run.initiatedBy,
                  kind: 'question',
                  title: '运行需要你的回答',
                  body: event.questions[0]?.question ?? '运行正在等待你的回答',
                  link: run.channelId === null ? `/runs/${runId}` : `/channels/${run.channelId}`,
                  sourceId: `question:${runId}:${event.requestId}`,
                })
                .catch((err: unknown) =>
                  runLog.warn(
                    { err, runId, requestId: event.requestId },
                    'question notification failed',
                  ),
                );
            }
            return question;
          },
          list: () => repo.questions.listQuestions(db, runId),
          close: (reason, requestId) => repo.questions.closeQuestions(db, runId, reason, requestId),
          expireStale: () =>
            repo.questions.expireStaleQuestions(db, { runId }).then(() => undefined),
        },
        ...(run.channelId === null
          ? {}
          : {
              instructions: {
                list: () => repo.runInstructions.listPendingRunInstructions(db, runId),
                markDelivered: (id) => repo.runInstructions.markRunInstructionDelivered(db, id),
              },
            }),
      });
      runLatencyMs = Date.now() - startedAt;
      leaseReleased = outcome.leaseReleased === true;
      reuseSession =
        outcome.settlement.state === 'stopped' &&
        (outcome.status === 'succeeded' || outcome.status === 'cancelled') &&
        !leaseReleased;
    } catch (err) {
      runLog.error({ err }, 'agent run crashed');
      const cleanupSandboxId = deps.cleanupSandboxIdOf(err);
      const error = err instanceof RunFailure || err instanceof Error ? err.message : String(err);
      outcome = {
        status: err instanceof RunFailure && err.reason === 'cancelled' ? 'cancelled' : 'failed',
        ...(err instanceof RunFailure ? { failure: err } : {}),
        sandboxId: cleanupSandboxId ?? lease?.sandboxId ?? '',
        settlement:
          cleanupSandboxId === undefined
            ? { state: 'stopped', code: null, signal: null }
            : { state: 'unconfirmed', error },
        ...(cleanupSandboxId === undefined ? {} : { cleanupError: error }),
        error,
        events: [],
      };
      if (lease && !leaseReleased) {
        leaseReleased = true;
        await forceReleaseLease(lease, outcome);
      }
    }

    if (outcome.settlement.state === 'stopped' && stableWorkspaceDir) {
      try {
        await rm(join(stableWorkspaceDir, '.mcp.json'), { force: true });
      } catch (err) {
        reuseSession = false;
        runLog.error({ err }, 'failed to remove idle workspace mcp credentials');
        if (lease && !leaseReleased) {
          leaseReleased = true;
          if (!(await forceReleaseLease(lease, outcome)))
            runLog.error({ error: outcome.cleanupError }, 'sandbox cleanup failed');
        }
      }
    }
    await repo.runs
      .clearRunTokens(db, runId)
      .catch((err: unknown) => runLog.warn({ err }, 'failed to clear run tokens'));
    deps.modelProxy.revokeToken(runId);

    await settleRunExecution({
      db,
      runLog,
      runId,
      agentId,
      conversationId,
      channelId: run.channelId,
      replacesRunId,
      workspacesDir,
      hostWorkspacesDir,
      agentSlug,
      stableOutputsDir,
      stableOutputsPrepared,
      outputsHostPath,
      sessionsDir,
      userMessageId,
      runUiFormat,
      runLatencyMs,
      attemptsMade: job.attemptsMade,
      maxAttempts: job.opts.attempts ?? 1,
      outcome,
    });
  } finally {
    await rm(runWorkspaceDir(workspacesDir, agentSlug, runId), {
      recursive: true,
      force: true,
    }).catch((err: unknown) => runLog.warn({ err }, 'workspace cleanup failed'));
    if (lease && !leaseReleased) {
      await lease
        .release({ reuse: reuseSession })
        .catch((err: unknown) => runLog.error({ err }, 'session lease release failed'));
    }
  }
}
