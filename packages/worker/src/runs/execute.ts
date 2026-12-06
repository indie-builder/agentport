import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import * as core from '@agentport/core';
import { runScopedLogger } from '@agentport/core/logger';
import { resolveWorkspaceMemoryPolicy } from '@agentport/core/workspace-input';
import { type createDb, idSuffix, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Job } from 'bullmq';
import { and, eq, or } from 'drizzle-orm';
import type { Logger } from 'pino';

import type { Config } from '../config.js';
import * as H from '../handlers.js';
import { executeMemoryReview } from '../memory/memory-review.js';
import {
  MESSAGES_NOT_SAVED_MARKER,
  type PersistedChannelMessage,
  type PersistedMessage,
  persistRunMessages,
} from '../messages.js';
import type { ModelProxy } from '../model-proxy.js';
import * as Fin from '../run-finish.js';
import * as RC from '../runner-client.js';
import { memoryMountFor, type SessionSandboxes, type SessionSandboxLease } from '../sandbox/sessions.js';
import * as WS from '../session-workspace.js';
import * as Out from './outputs.js';
import { checkQueuedAgentActive, checkQueuedRunAccess, runExecutionSubject } from './run-access.js';

type Db = ReturnType<typeof createDb>['db'];
const { agentRuns: AR, agents: AG, memoryReviews: MR, messages: MSG } = schema;
const { runs: R, chat: C } = repo;

export interface RunAgentJobDeps {
  db: Db;
  client: ReturnType<typeof createDb>['client'];
  config: Config;
  logger: Logger;
  workspacesDir: string;
  hostWorkspacesDir: string;
  sandboxClosing: AbortController;
  sessionSandboxes: SessionSandboxes;
  modelProxy: ModelProxy;
}

const makeState = () => ({
  lease: undefined as SessionSandboxLease | undefined,
  leaseReleased: false,
  reuseSession: false,
  stableWs: undefined as string | undefined,
  stableOut: undefined as string | undefined,
  outPrepared: false,
  slug: '',
  sessionsDir: null as string | null,
  userMsgId: null as string | null,
  outputsHostPath: null as string | null,
  runUiFormat: 'markdown' as 'markdown' | 'openui',
  latencyMs: null as number | null,
});
type ExecState = ReturnType<typeof makeState>;

function computeRunnerConfigKey(task: S.SandboxTaskInput, wsTreeHash: string): string {
  const {
    prompt: _prompt,
    userMessageUuid: _userMessageUuid,
    resumeSessionId: _resumeSessionId,
    forkFromMessageUuid: _forkFromMessageUuid,
    persistentKey: _persistentKey,
    ...stableTask
  } = task;
  return core.sha256Hex(JSON.stringify({ task: stableTask, wsTreeHash }));
}

function claimRun(db: Db, runId: string, trigger: typeof AR.$inferSelect.trigger) {
  return db.transaction(async (tx) => {
    const [cur] = await tx
      .select({ status: AR.status, errorKind: AR.errorKind, startedAt: AR.startedAt })
      .from(AR)
      .where(eq(AR.id, runId))
      .limit(1)
      .for('update');
    if (!cur || (cur.status !== 'queued' && !R.isNeverStartedFailure(cur))) return 'not_claimable' as const;
    if (trigger === 'review') {
      const [rev] = await tx
        .select({ decision: MR.decision })
        .from(MR)
        .where(eq(MR.runId, runId))
        .limit(1)
        .for('update');
      if (rev?.decision !== 'pending') return 'review_rejected' as const;
    }
    if (cur.status === 'failed') await repo.security.cancelPendingRunFailedWebhooks(tx, runId);
    const where = and(eq(AR.id, runId), or(eq(AR.status, 'queued'), R.neverStartedFailureFilter()));
    const set = {
      status: 'running' as const,
      startedAt: new Date(),
      endedAt: null,
      error: null,
      errorKind: null,
    };
    const updated = await tx.update(AR).set(set).where(where).returning({ id: AR.id });
    return updated.length ? ('claimed' as const) : ('not_claimable' as const);
  });
}

const settleAll = async <T extends readonly Promise<unknown>[]>(
  promises: T,
): Promise<{ [K in keyof T]: Awaited<T[K]> }> => {
  const results = await Promise.allSettled(promises);
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
  return results.map((r) => (r as PromiseFulfilledResult<unknown>).value) as { [K in keyof T]: Awaited<T[K]> };
};

async function executeRunInSandbox(
  deps: RunAgentJobDeps,
  run: typeof AR.$inferSelect,
  data: S.AgentRunJob,
  subject: S.ExecutionSubject,
  runLog: Logger,
  st: ExecState,
): Promise<RC.SandboxRunOutcome> {
  const { db, client, config, logger, workspacesDir, hostWorkspacesDir, sandboxClosing, sessionSandboxes, modelProxy } =
    deps;
  const { runId, prompt, replacesRunId, forkFromMessageUuid: jobForkFrom } = data;
  const { agentId, conversationId } = run;
  const hostPath = (d: string) => WS.toHostWorkspacePath({ workspacesDir, hostWorkspacesDir }, d);

  const [agent] = await db.select().from(AG).where(eq(AG.id, agentId)).limit(1);
  if (!agent) throw new Error(`agent ${agentId} not found`);
  const snap = run.definitionSnapshot ?? null;
  const def = await H.resolveAgentVersionSnapshot(
    db,
    { agentId, agentVersion: run.agentVersion ?? null, definitionSnapshot: snap },
    { requireVersion: true, logger: runLog },
  );
  if (def && !def.resources.runtimeEnvironment) throw new Error('运行定义缺少固定的运行环境');
  const eff = def ? H.applyAgentDef(def) : agent;
  st.slug = eff.slug;
  const baseMem = resolveWorkspaceMemoryPolicy(def?.memoryPolicy ?? agent.memoryPolicy, {
    mode: 'run',
    channelId: run.channelId,
  });
  const memPolicy = snap ? { ...baseMem, writeMode: 'proposal_only' as const } : baseMem;
  const personalBizId =
    subject.kind === 'user' && run.channelId === null && memPolicy.injectPersonalMemory
      ? subject.businessId
      : undefined;
  const [children] = await Promise.all([
    H.loadChildren(db, agentId, def),
    personalBizId
      ? repo.locks.withAdvisoryLock(
          client,
          repo.locks.memoryTargetLockKey({ kind: 'personal' }, personalBizId),
          async () => {
            const pref = await repo.access.getUserPreference(db, personalBizId);
            await core.writePersonalMemoryProjection(workspacesDir, personalBizId, pref?.content ?? '');
          },
        )
      : Promise.resolve(),
  ]);
  const effChildren = children.map((c) => c.row);

  const paths = await WS.ensureSessionWorkspace(
    workspacesDir,
    st.slug,
    conversationId,
    personalBizId,
    effChildren.map((r) => r.slug),
  );
  const rteVer =
    !def || agent.isDefault ? {} : { runtimeEnvironmentVersionId: def.resources.runtimeEnvironment?.versionId ?? null };
  const subAgentMemoryDirs = paths.subAgentMemoryDirs.map((d) => ({
    slug: d.slug,
    memoryDir: hostPath(d.memoryDir),
  }));
  st.runUiFormat = run.channelId === null && eff.uiFormat === 'openui' ? 'openui' : 'markdown';
  const msgWhere = and(
    eq(MSG.runId, replacesRunId ?? runId),
    eq(MSG.role, 'user'),
    eq(MSG.conversationId, conversationId),
  );

  const cancel = RC.openRunCancel(runId, runLog, sandboxClosing.signal);
  try {
    const [leaseRes, sdkStateRes, userMsgRes, wsRes] = await Promise.allSettled([
      RC.acquireSessionSandbox(
        runId,
        sessionSandboxes,
        {
          agentId,
          conversationId,
          runtimeEnvironmentId: def?.resources.runtimeEnvironment?.id ?? eff.runtimeEnvironmentId,
          ...rteVer,
          workspaceDir: hostPath(paths.workspaceDir),
          outputsDir: hostPath(paths.outputsDir),
          inputsDir: hostPath(paths.inputsDir),
          ...memoryMountFor(memPolicy, hostPath(paths.memoryDir)),
          sessionsDir: hostPath(paths.sessionsDir),
          ...(paths.personalDir ? { personalDir: hostPath(paths.personalDir) } : {}),
          subAgentMemoryDirs,
        },
        sandboxClosing.signal,
        runLog,
        cancel,
      ),
      C.getConversationSdkState(db, conversationId),
      db
        .select({ id: MSG.id, content: MSG.content, sdkMessageUuid: MSG.sdkMessageUuid })
        .from(MSG)
        .where(msgWhere)
        .limit(1),
      WS.prepareRunWorkspace({
        db,
        apiUrl: config.SANDBOX_API_URL,
        secretKey: config.APP_SECRET_KEY,
        logger,
        runId,
        agent: eff,
        def,
        children,
        uiFormat: st.runUiFormat,
        memoryPolicy: memPolicy,
      }),
    ]);
    if (leaseRes.status === 'rejected') throw leaseRes.reason;
    const lease = leaseRes.value;
    [st.lease, st.stableWs, st.stableOut] = [lease, paths.workspaceDir, paths.outputsDir];
    if (sdkStateRes.status === 'rejected') throw sdkStateRes.reason;
    if (userMsgRes.status === 'rejected') throw userMsgRes.reason;
    if (wsRes.status === 'rejected') throw wsRes.reason;
    const sdkState = sdkStateRes.value;
    const [userMsg] = userMsgRes.value;
    const ws = wsRes.value;
    if (!sdkState) throw new Error(`conversation ${conversationId} not found`);
    if (!userMsg) throw new Error(`user message for run ${runId} not found`);
    st.userMsgId = userMsg.id;

    const chosenOut = Out.selectedOutput(userMsg.content);
    const basePrompt = Out.promptWithOpenUiAction(data.regenerateContent?.openuiAction ?? userMsg.content, prompt);
    const taskPrompt = Out.promptWithAttachments(
      Out.promptWithSelectedOutput(basePrompt, chosenOut),
      S.messageAttachments(userMsg.content),
    );
    const userMessageUuid = userMsg.sdkMessageUuid ?? crypto.randomUUID();
    const rte = lease.runtimeEnvironment;
    const srcOut = chosenOut ? { sourceRunId: chosenOut.runId, sourcePath: chosenOut.path } : {};

    const [, , wsTreeHash] = await settleAll([
      db
        .update(AR)
        .set({
          sandboxId: lease.sandboxId,
          runtimeEnvironmentId: rte.environmentId,
          runtimeEnvironmentName: rte.environmentName,
          runtimeEnvironmentVersionId: rte.versionId,
          runtimeEnvironmentImageId: rte.imageId,
        })
        .where(eq(AR.id, runId)),
      userMsg.sdkMessageUuid
        ? Promise.resolve()
        : db.update(MSG).set({ sdkMessageUuid: userMessageUuid }).where(eq(MSG.id, userMsg.id)),
      WS.syncWorkspaceToSession(paths.workspaceDir, ws.files),
      (async () => {
        const preparedOut = await Out.prepareRunOutputs({
          workspacesDir,
          hostWorkspacesDir,
          slug: st.slug,
          conversationId,
          runId,
          ...srcOut,
        });
        st.outputsHostPath = preparedOut.hostPath;
        await WS.refreshSessionDirectory(preparedOut.dir, paths.outputsDir);
        st.outPrepared = true;
      })(),
    ]);
    runLog.info({ workspaceDir: paths.workspaceDir }, 'agent run started');
    st.sessionsDir = paths.sessionsDir;

    const startedAt = Date.now();
    const resumeSessionId = replacesRunId !== undefined && jobForkFrom === undefined ? null : sdkState.sdkSessionId;
    const forkFrom = replacesRunId !== undefined ? jobForkFrom : (sdkState.forkFromSdkMessageUuid ?? undefined);
    const baseTask: S.SandboxTaskInput = {
      prompt: taskPrompt,
      model: eff.model,
      maxTurns: eff.maxTurns,
      maxBudgetUsd: Number(eff.maxBudgetUsd),
      permissionMode: S.permissionModeSchema.parse(eff.permissionMode),
      mcpServers: ws.parentServers,
      mcpServerIds: Object.fromEntries(ws.serverRows.map((s) => [s.name, s.id])),
      mcpApprovalTools: ws.mcpApprovalTools,
      skills: ws.skillsWithFiles.map((s) => s.slug),
      hasWorkflows: ws.hasWorkflows,
      extraAllowedTools: eff.allowedTools,
      extraDisallowedTools: eff.disallowedTools,
      ...(eff.effort ? { effort: S.effortSchema.parse(eff.effort) } : {}),
      allowSubAgents: ws.hasSubAgents,
      maxFieldBytes: config.SANDBOX_MAX_FIELD_BYTES,
      plugins: ws.runPlugins.map((p) => ({
        path: `${S.WORKSPACE_CONTAINER_DIR}/.claude/plugins/${p.slug}`,
        runtimeName: p.runtimeName,
        skills: p.skillNames,
        mcpServers: p.mcpServerNames,
        hasAgents: p.hasAgents,
      })),
      subAgents: effChildren.map((r) => ({
        slug: r.slug,
        servers: ws.serverNames.get(r.id) ?? [],
        skills: (ws.skillsByAgent.get(r.id) ?? []).map((s) => s.slug),
      })),
      userMessageUuid,
      memoryPolicy: memPolicy,
      ...(run.channelId ? { tokenAccounting: 'channel' as const } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(forkFrom ? { forkFromMessageUuid: forkFrom } : {}),
    };
    // 常驻复用严格排除 MCP（含插件与子智能体 MCP）及重生成/分叉场景，确保 per-run MCP token 隔离不变。
    const persistentEligible =
      replacesRunId === undefined &&
      forkFrom === undefined &&
      ws.serverRows.length === 0 &&
      ws.parentServers.length === 0 &&
      !ws.runPlugins.some((p) => p.mcpServerNames.length > 0) &&
      effChildren.every((r) => (ws.serverNames.get(r.id)?.length ?? 0) === 0);
    const persistentKey = persistentEligible ? computeRunnerConfigKey(baseTask, wsTreeHash) : undefined;
    const task: S.SandboxTaskInput = persistentKey ? { ...baseTask, persistentKey } : baseTask;

    const questions = {
      request: async (ev: { requestId: string; toolUseId: string; questions: S.NativeQuestion[] }, expiresAt: Date) => {
        const q = await R.createQuestion(db, { runId, ...ev, expiresAt });
        if (run.initiatedBy) {
          const note = {
            businessId: run.initiatedBy,
            kind: 'question' as const,
            title: '运行需要你的回答',
            body: ev.questions[0]?.question ?? '运行正在等待你的回答',
            link: run.channelId ? `/channels/${run.channelId}` : `/runs/${runId}`,
            sourceId: `question:${runId}:${ev.requestId}`,
          };
          await repo.notifications
            .createNotification(db, note)
            .catch((e) => runLog.warn({ err: e, runId, requestId: ev.requestId }, 'question notification failed'));
        }
        return q;
      },
      list: () => R.listQuestions(db, runId),
      close: (reason: string, reqId?: string) => R.closeQuestions(db, runId, reason, reqId),
      expireStale: () => R.expireStaleQuestions(db, { runId }).then(() => undefined),
    };
    const inst = run.channelId
      ? {
          instructions: {
            list: () => R.listPendingRunInstructions(db, runId),
            markDelivered: (id: string) => R.markRunInstructionDelivered(db, id),
          },
        }
      : {};

    const envFactory = H.createSandboxEnvFactory(config, modelProxy);
    const env = persistentKey
      ? envFactory(config.SANDBOX_API_URL, runId, lease.sessionToken)
      : envFactory(config.SANDBOX_API_URL, runId);
    if (persistentKey) modelProxy.bindSessionRun(lease.sessionToken, { runId, conversationId, agentId });
    let outcome: RC.SandboxRunOutcome;
    try {
      outcome = await RC.runInSandbox({
        runId,
        timeoutMs: eff.timeoutMs,
        task,
        lease,
        signal: sandboxClosing.signal,
        cancel,
        env,
        logger: runLog,
        questions,
        ...inst,
      });
    } finally {
      if (persistentKey) modelProxy.unbindSessionRun(lease.sessionToken, runId);
    }
    st.latencyMs = Date.now() - startedAt;
    st.leaseReleased = outcome.leaseReleased === true;
    st.reuseSession =
      outcome.settlement.state === 'stopped' &&
      (outcome.status === 'succeeded' || outcome.status === 'cancelled') &&
      !st.leaseReleased;
    return outcome;
  } finally {
    cancel.close();
  }
}

async function settleAndFinalize(
  deps: RunAgentJobDeps,
  job: Job,
  run: typeof AR.$inferSelect,
  replacesRunId: string | undefined,
  runLog: Logger,
  st: ExecState,
  initial: RC.SandboxRunOutcome,
  releaseNoReuse: (target: RC.SandboxRunOutcome, logErr?: boolean) => Promise<void>,
) {
  const { db, workspacesDir, hostWorkspacesDir, modelProxy } = deps;
  const { id: runId, agentId, conversationId } = run;
  let outcome = initial;

  if (outcome.settlement.state === 'stopped' && st.stableWs) {
    await rm(join(st.stableWs, '.mcp.json'), { force: true }).catch(async (err) => {
      st.reuseSession = false;
      runLog.error({ err }, 'failed to remove idle workspace mcp credentials');
      await releaseNoReuse(outcome, true);
    });
  }
  await R.clearRunTokens(db, runId).catch((err) => runLog.warn({ err }, 'failed to clear run tokens'));
  modelProxy.revokeToken(runId);

  const outId = { workspacesDir, hostWorkspacesDir, slug: st.slug, conversationId, runId };
  let outSettleErr: string | undefined;
  if (st.outputsHostPath !== null) {
    try {
      if (outcome.settlement.state === 'stopped' && st.stableOut && st.outPrepared) {
        await core.captureOutputDraft({
          root: workspacesDir,
          slug: st.slug,
          conversationId,
          runId,
          sourceDir: st.stableOut,
        });
      }
      await Out.recordOutputSandboxSettlement(outId, outcome);
    } catch (err) {
      outSettleErr = S.errorText(err);
      runLog.error({ err }, 'failed to record output sandbox settlement');
    }
  }

  const retryable = RC.isRetryable(outcome);
  const willRetry = retryable && job.attemptsMade + 1 < (job.opts.attempts ?? 1);
  const modelExecuted =
    outcome.status === 'succeeded' ||
    (outcome.inputTokens ?? 0) > 0 ||
    (outcome.outputTokens ?? 0) > 0 ||
    outcome.events.some((e) => e.type === 'tool_start' || e.type === 'tool_result');
  const sdkSessionId = willRetry || (run.channelId !== null && !modelExecuted) ? undefined : outcome.sessionId;
  const forked = outcome.events.find((e) => e.type === 'session_forked');
  let persistedMsgs: PersistedMessage[] = [];
  let chMsg: PersistedChannelMessage | undefined;
  let msgsWritten = false;
  let msgSaveErr: string | undefined;
  const skipPersist = replacesRunId !== undefined && (willRetry || outcome.status !== 'succeeded');

  if (!skipPersist) {
    try {
      const canFork =
        !willRetry &&
        (run.channelId === null || modelExecuted) &&
        forked?.type === 'session_forked' &&
        st.sessionsDir !== null;
      const uuidMap =
        canFork && st.sessionsDir
          ? await Out.readForkUuidMap(
              st.sessionsDir,
              forked.sessionId,
              new Set(await C.listConversationMessageUuids(db, conversationId)),
            )
          : undefined;
      const p = await persistRunMessages(db, {
        agentId,
        conversationId,
        runId,
        events: outcome.events,
        ...(sdkSessionId ? { sdkSessionId } : {}),
        ...(uuidMap ? { uuidMap } : {}),
        ...(replacesRunId ? { replacesRunId } : {}),
        uiFormat: st.runUiFormat,
        projectChannelReply: !willRetry,
        logger: runLog,
        ...(run.channelId && modelExecuted ? { modelExecuted: true } : {}),
      });
      [msgsWritten, persistedMsgs, chMsg] = [p.written, p.messages, p.channelMessage];
      if (!p.written) msgSaveErr = '消息保存被拒绝，运行或会话已由外部终止';
    } catch (err) {
      msgSaveErr = S.errorText(err);
      runLog.error({ err }, 'failed to persist run messages');
    }
  }

  if (chMsg) {
    const chAudit = {
      actor: agentId,
      actorKind: 'agent' as const,
      action: 'channel.message.posted',
      target: chMsg.id,
      input: { channelId: chMsg.channelId, runId, seq: chMsg.seq },
      status: 'ok' as const,
      dedupeKey: `aud_chmsg_${idSuffix(chMsg.id)}`,
    };
    await repo.audit.writeAudit(db, runLog, chAudit);
    const ev = S.channelMessageCreatedEvent(chMsg.channelId, repo.channels.toChannelMessage(chMsg));
    await RC.publishChannelEventSafely(chMsg.channelId, ev, runLog, { runId });
  }

  const appendErr = (s: string) => {
    if (!willRetry) outcome = { ...outcome, error: `${outcome.error ?? outcome.status}${s}` };
  };
  if (!msgsWritten && !skipPersist) appendErr(`${MESSAGES_NOT_SAVED_MARKER}${msgSaveErr ?? '消息保存被拒绝'}`);
  if (outSettleErr) appendErr(`；产出停稳状态保存失败，产出未发布：${outSettleErr}`);
  if (st.outputsHostPath !== null && st.userMsgId !== null && msgsWritten && !outSettleErr) {
    try {
      const pub = await Out.publishRunOutputsIfSettled(outId, {
        status: outcome.status,
        userMessageId: st.userMsgId,
        afterMessageId: () => Out.lastMessageIdOfRun(db, runId),
        messagesWritten: msgsWritten,
        retrying: willRetry,
        ...(outcome.cleanupError ? { cleanupError: outcome.cleanupError } : {}),
      });
      if (pub.problem) {
        runLog.warn({ problem: pub.problem }, 'run outputs not published');
        appendErr(`；${pub.problem}`);
      }
    } catch (err) {
      runLog.error({ err }, 'failed to publish run outputs');
      appendErr(`；产出发布失败：${S.errorText(err)}`);
    }
  }

  if (willRetry) {
    const requeued = await db.transaction(async (tx) => {
      const rows = await tx
        .update(AR)
        .set({ status: 'queued', startedAt: null })
        .where(and(eq(AR.id, runId), eq(AR.status, 'running')))
        .returning({ id: AR.id });
      if (rows.length) await R.resetInstructionDeliveryForRun(tx, runId);
      return rows;
    });
    if (requeued.length) {
      runLog.warn({ attempt: job.attemptsMade + 1 }, 'retrying sandbox failure');
      throw new Error(`retryable sandbox failure: ${outcome.error ?? 'unknown'}`);
    }
  }

  const finishedEvent = (): Fin.RunFinishedEvent => ({
    type: 'run_finished',
    status: outcome.status,
    ...(persistedMsgs.length ? { messageIds: persistedMsgs } : {}),
    ...(outcome.costUsd === undefined ? {} : { costUsd: outcome.costUsd }),
    ...(outcome.turns === undefined ? {} : { turns: outcome.turns }),
    ...(outcome.inputTokens == null ? {} : { inputTokens: outcome.inputTokens }),
    ...(outcome.outputTokens == null ? {} : { outputTokens: outcome.outputTokens }),
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
    ...(outcome.failure ? { failureKind: S.wireFailureKind(outcome.failure.reason) } : {}),
  });
  const values = {
    ...(outcome.sandboxId ? { sandboxId: outcome.sandboxId } : {}),
    latencyMs: st.latencyMs,
    costUsd: outcome.costUsd === undefined ? null : String(outcome.costUsd),
    turns: outcome.turns ?? null,
    sessionId: outcome.sessionId ?? null,
    inputTokens: outcome.inputTokens ?? null,
    outputTokens: outcome.outputTokens ?? null,
    error: outcome.error ?? null,
    errorKind: outcome.failure?.reason ?? null,
  };
  if (outcome.settlement.state === 'unconfirmed') {
    await Fin.handOffPendingFinish({ db, logger: runLog, runId, event: finishedEvent(), values });
    return void runLog.warn(
      { sandboxId: outcome.sandboxId },
      'run stop unconfirmed; terminal state deferred to reconcile',
    );
  }

  const audit = () => ({
    action: 'agent.run.finished',
    status: (outcome.status === 'succeeded' ? 'ok' : 'error') as 'ok' | 'error',
    dedupeKey: `aud_${idSuffix(runId)}`,
    ...(st.latencyMs === null ? {} : { durationMs: st.latencyMs }),
  });
  const won = await Fin.finalizeRun({
    db,
    logger: runLog,
    runId,
    event: finishedEvent(),
    values,
    audit: audit(),
  });
  if (!won) {
    const cur = await C.getRun(db, runId);
    if (!cur || S.isActiveRunStatus(cur.status)) {
      return void runLog.warn({ status: cur?.status }, 'run disappeared or is no longer terminal');
    }
    outcome = {
      settlement: outcome.settlement,
      status: cur.status,
      sandboxId: cur.sandboxId ?? '',
      events: outcome.events,
      ...(cur.costUsd === null ? {} : { costUsd: Number(cur.costUsd) }),
      ...(cur.turns === null ? {} : { turns: cur.turns }),
      ...(cur.error === null ? {} : { error: cur.error }),
      ...(cur.errorKind === null ? {} : { failure: new core.RunFailure(cur.errorKind, cur.error ?? cur.status) }),
    };
    await Fin.publishRunFinished({
      db,
      logger: runLog,
      runId,
      event: finishedEvent(),
      audit: audit(),
    });
  }
  runLog.info({ status: outcome.status, costUsd: outcome.costUsd, latencyMs: st.latencyMs }, 'agent run finished');
  if (retryable && won) throw new Error(`retryable sandbox failure: ${outcome.error ?? 'unknown'}`);
}

export async function runAgentJob(job: Job, deps: RunAgentJobDeps): Promise<void> {
  const { db, config, logger, sandboxClosing, modelProxy } = deps;
  const parsed = S.agentRunJobSchema.safeParse(job.data);
  if (!parsed.success) throw new Error(`invalid job payload: ${parsed.error.message}`);
  const { runId, replacesRunId, requestId } = parsed.data;

  const [run] = await db.select().from(AR).where(eq(AR.id, runId)).limit(1);
  const retryingEnqueue = R.isNeverStartedFailure(run);
  if (!run || (!S.isActiveRunStatus(run.status) && !retryingEnqueue)) {
    return void logger.info({ runId, status: run?.status }, 'run no longer pending, skipping');
  }
  const subject = runExecutionSubject(run);
  if (run.status === 'queued' || retryingEnqueue) {
    const denial = !subject
      ? ({ reason: 'invalid_subject', message: '运行缺少有效执行主体，未启动' } as const)
      : subject.kind === 'user'
        ? await checkQueuedRunAccess(db, { ...run, runId, businessId: subject.businessId })
        : await checkQueuedAgentActive(db, run.agentId);
    if (denial) {
      if (subject) logger.warn({ runId, reason: denial.reason }, 'run denied before sandbox start');
      return H.denyQueuedRun(db, logger, runId, denial);
    }
  }
  if (!subject) return;

  const { agentId, conversationId } = run;
  const runLog = runScopedLogger(logger, { runId, requestId, agentId, conversationId });
  const claim = await claimRun(db, runId, run.trigger);
  if (claim === 'review_rejected') {
    if (run.status === 'queued')
      await H.denyQueuedRun(db, logger, runId, {
        reason: 'permission_denied',
        message: '审核已拒绝，未执行',
      });
    return;
  }
  if (claim === 'not_claimable') return void runLog.info('run externally terminated before claim, skipping');
  if (run.trigger === 'review') {
    return executeMemoryReview(
      db,
      { runId, redisUrl: config.REDIS_URL, signal: sandboxClosing.signal },
      { config, logger: runLog, modelProxy },
    );
  }

  try {
    await RC.publishRun(runId, { type: 'run_started', runId, conversationId }, runLog);
  } catch (err) {
    const where = and(eq(AR.id, runId), eq(AR.status, 'running'));
    await db
      .update(AR)
      .set({ status: 'queued', startedAt: null })
      .where(where)
      .catch((e) => runLog.error({ err: e }, 'failed to requeue after publish failure'));
    throw err;
  }
  await repo.audit.writeAudit(db, runLog, {
    actor: 'worker',
    actorKind: 'service',
    action: 'agent.run.started',
    target: runId,
    status: 'ok',
    dedupeKey: `aud_started_${idSuffix(runId)}`,
  });
  if (run.channelId !== null) {
    const ev = { type: 'run.started' as const, channelId: run.channelId, runId, agentId };
    await RC.publishChannelEventSafely(run.channelId, ev, runLog, { runId });
  }

  const st = makeState();
  const releaseNoReuse = async (target: RC.SandboxRunOutcome, logErr = false) => {
    if (!st.lease || st.leaseReleased) return;
    st.leaseReleased = true;
    try {
      await st.lease.release({ reuse: false });
      target.settlement = { state: 'stopped', code: null, signal: null };
    } catch (ce) {
      target.cleanupError = S.errorText(ce);
      target.settlement = { state: 'unconfirmed', error: target.cleanupError };
      if (logErr) runLog.error({ err: ce }, 'sandbox cleanup failed');
    }
  };

  try {
    let outcome: RC.SandboxRunOutcome;
    try {
      outcome = await executeRunInSandbox(deps, run, parsed.data, subject, runLog, st);
    } catch (err) {
      const error = err instanceof core.RunFailure || err instanceof Error ? err.message : String(err);
      runLog.error({ err }, 'agent run crashed');
      const cleanupId = H.cleanupSandboxIdOf(err);
      outcome = {
        status: err instanceof core.RunFailure && err.reason === 'cancelled' ? 'cancelled' : 'failed',
        ...(err instanceof core.RunFailure ? { failure: err } : {}),
        sandboxId: cleanupId ?? st.lease?.sandboxId ?? '',
        settlement: cleanupId ? { state: 'unconfirmed', error } : { state: 'stopped', code: null, signal: null },
        ...(cleanupId ? { cleanupError: error } : {}),
        error,
        events: [],
      };
      await releaseNoReuse(outcome);
    }
    await settleAndFinalize(deps, job, run, replacesRunId, runLog, st, outcome, releaseNoReuse);
  } finally {
    if (st.lease && !st.leaseReleased) {
      await st.lease
        .release({ reuse: st.reuseSession })
        .catch((err) => runLog.error({ err }, 'session lease release failed'));
    }
  }
}
