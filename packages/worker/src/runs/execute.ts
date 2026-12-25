import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';

import * as core from '@agentport/core';
import { type Logger, runScopedLogger } from '@agentport/core/logger';
import { resolveWorkspaceMemoryPolicy } from '@agentport/core/workspace-input';
import { type createDb, idSuffix, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Job } from 'bullmq';
import { and, eq, or } from 'drizzle-orm';

import type { Config } from '../config.js';
import * as H from '../handlers.js';
import { executeMemoryReview } from '../memory/memory-review.js';
import {
  captureNativeMemorySnapshots,
  type NativeMemoryCapture,
  type NativeMemoryTarget,
  recordNativeMemoryChanges,
} from '../memory/native-memory-ledger.js';
import { MESSAGES_NOT_SAVED_MARKER, persistRunMessages } from '../messages.js';
import type { ModelProxy } from '../model-proxy.js';
import * as Fin from '../run-finish.js';
import * as RC from '../runner-client.js';
import { memoryMountFor, type SessionSandboxes, type SessionSandboxLease } from '../sandbox/sessions.js';
import * as WS from '../session-workspace.js';
import {
  applyMcpHeaderInterpolation,
  loadConversationSessionSecrets,
  loadUserMcpHeaderEnv,
  resolveEffectiveRunOptions,
} from './mcp-headers.js';
import * as Out from './outputs.js';
import { checkQueuedAgentActive, checkQueuedRunAccess, runExecutionSubject } from './run-access.js';
import { loadUserSandboxEnv, mergeUserSandboxEnv, shouldInjectPersonalContext } from './user-env.js';

type Db = ReturnType<typeof createDb>['db'];
type FinFields = Partial<
  Pick<
    RC.SandboxRunOutcome,
    | 'costUsd'
    | 'turns'
    | 'inputTokens'
    | 'outputTokens'
    | 'cacheReadTokens'
    | 'cacheCreationTokens'
    | 'ttftMs'
    | 'durationApiMs'
    | 'terminalReason'
    | 'startupFailureReason'
    | 'error'
  >
> & {
  errorKind?: S.RunErrorKind | null;
};
const { agentRuns: AR, agents: AG, memoryReviews: MR, messages: MSG } = schema;
const { runs: R, chat: C } = repo;
const personalSyncCache = new core.LRUCache<string, number>({ max: 512 });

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

const unwrap = <T>(r: PromiseSettledResult<T>): T => {
  if (r.status === 'rejected') throw r.reason;
  return r.value;
};

const claimRun = (db: Db, runId: string, trigger: typeof AR.$inferSelect.trigger) =>
  db.transaction(async (tx) => {
    const sel = { status: AR.status, errorKind: AR.errorKind, startedAt: AR.startedAt };
    const [cur] = await tx.select(sel).from(AR).where(eq(AR.id, runId)).limit(1).for('update');
    if (!cur || (cur.status !== 'queued' && !R.isNeverStartedFailure(cur))) return 'not_claimable' as const;
    if (trigger === 'review') {
      const [rev] = await tx.select({ d: MR.decision }).from(MR).where(eq(MR.runId, runId)).limit(1).for('update');
      if (rev?.d !== 'pending') return 'review_rejected' as const;
    }
    if (cur.status === 'failed') await repo.security.cancelPendingRunFailedWebhooks(tx, runId);
    const set = { status: 'running' as const, startedAt: new Date(), endedAt: null, error: null, errorKind: null };
    const where = and(eq(AR.id, runId), or(eq(AR.status, 'queued'), R.neverStartedFailureFilter()));
    const u = await tx.update(AR).set(set).where(where).returning({ id: AR.id });
    return u.length ? ('claimed' as const) : ('not_claimable' as const);
  });

export async function runAgentJob(job: Job, deps: RunAgentJobDeps): Promise<void> {
  const { db, client, config, logger, workspacesDir, hostWorkspacesDir, sandboxClosing, sessionSandboxes, modelProxy } =
    deps;
  const parsed = S.agentRunJobSchema.safeParse(job.data);
  if (!parsed.success) throw new Error(`invalid job payload: ${parsed.error.message}`);
  const { runId, prompt, replacesRunId, requestId, forkFromMessageUuid: jobForkFrom, regenerateContent } = parsed.data;

  const [run] = await db.select().from(AR).where(eq(AR.id, runId)).limit(1);
  const retryingEnqueue = R.isNeverStartedFailure(run);
  if (!run || (!S.isActiveRunStatus(run.status) && !retryingEnqueue))
    return logger.info({ runId, status: run?.status }, 'run no longer pending, skipping');
  const subject = runExecutionSubject(run);
  const deny = (d: Parameters<typeof H.denyQueuedRun>[3]) => H.denyQueuedRun(db, logger, runId, d);
  if (run.status === 'queued' || retryingEnqueue) {
    const denial = !subject
      ? ({ reason: 'invalid_subject', message: '运行缺少有效执行主体，未启动' } as const)
      : subject.kind === 'user'
        ? await checkQueuedRunAccess(db, { ...run, runId, businessId: subject.businessId })
        : await checkQueuedAgentActive(db, run.agentId);
    if (denial) {
      if (subject) logger.warn({ runId, reason: denial.reason }, 'run denied before sandbox start');
      return deny(denial);
    }
  }
  if (!subject) return;

  const { agentId, conversationId, channelId } = run;
  const runLog = runScopedLogger(logger, { runId, requestId, agentId, conversationId });
  const claim = await claimRun(db, runId, run.trigger);
  if (claim === 'review_rejected') {
    if (run.status === 'queued') await deny({ reason: 'permission_denied', message: '审核已拒绝，未执行' });
    return;
  }
  if (claim === 'not_claimable') return runLog.info('run externally terminated before claim, skipping');
  if (run.trigger === 'review')
    return executeMemoryReview(
      db,
      { runId, redisUrl: config.REDIS_URL, signal: sandboxClosing.signal },
      { config, logger: runLog, modelProxy },
    );

  const runningW = and(eq(AR.id, runId), eq(AR.status, 'running'));
  try {
    await RC.publishRun(runId, { type: 'run_started', runId, conversationId }, runLog);
  } catch (err) {
    const onErr = (e: unknown) => runLog.error({ err: e }, 'failed to requeue after publish failure');
    await db.update(AR).set({ status: 'queued', startedAt: null }).where(runningW).catch(onErr);
    throw err;
  }
  if (run.initiatedBy) {
    RC.publishUserEvent(run.initiatedBy, { type: 'run_status', conversationId, runId, status: 'running' }, runLog);
  }
  void Fin.writeWorkerAudit(db, runLog, runId, {
    action: 'agent.run.started',
    status: 'ok',
    dedupeKey: `aud_started_${idSuffix(runId)}`,
  }).catch((err: unknown) => runLog.warn({ err }, 'run started audit failed'));
  if (channelId !== null)
    void RC.publishChannelEventSafely(channelId, { type: 'run.started', channelId, runId, agentId }, runLog, {
      runId,
    });

  let lease: SessionSandboxLease | undefined;
  let [stableWs, stableOut]: [string?, string?] = [];
  let [leaseReleased, reuseSession, outPrepared, mcpJsonWritten, runTokensWritten] = [
    false,
    false,
    false,
    false,
    false,
  ];
  let [slug, uiFormat]: [string, 'markdown' | 'openui'] = ['', 'markdown'];
  let [sessionsDir, userMsgId, outputsHostPath]: [string | null, string | null, string | null] = [null, null, null];
  let latencyMs: number | null = null;
  let memoryBusinessId = subject.kind === 'user' ? subject.businessId : '';
  let nativeMemoryTargets: NativeMemoryTarget[] = [];
  let beforeMemoryCapture: NativeMemoryCapture | undefined;
  const hp = (d: string) => WS.toHostWorkspacePath({ workspacesDir, hostWorkspacesDir }, d);
  const outId = () => ({ workspacesDir, hostWorkspacesDir, slug, conversationId, runId });
  const releaseNoReuse = async (target: RC.SandboxRunOutcome, logErr = false) => {
    if (!lease || leaseReleased) return;
    leaseReleased = true;
    await RC.releaseLeaseNoReuse(lease, target, runLog, logErr);
  };

  const execute = async (): Promise<RC.SandboxRunOutcome> => {
    const snap = run.definitionSnapshot ?? null;
    const defRef = { agentId, agentVersion: run.agentVersion ?? null, definitionSnapshot: snap };
    const [[agent], def] = await Promise.all([
      db.select().from(AG).where(eq(AG.id, agentId)).limit(1),
      H.resolveAgentVersionSnapshot(db, defRef),
    ]);
    if (!agent) throw new Error(`agent ${agentId} not found`);
    if (subject.kind !== 'user') memoryBusinessId = agent.ownerBusinessId;
    if (def && !def.resources.runtimeEnvironment) throw new Error('运行定义缺少固定的运行环境');
    const eff = def ? H.applyAgentDef(def) : agent;
    slug = eff.slug;
    const baseMem = resolveWorkspaceMemoryPolicy(def?.memoryPolicy ?? agent.memoryPolicy, { mode: 'run', channelId });
    const memoryPolicy = snap ? { ...baseMem, writeMode: 'proposal_only' as const } : baseMem;
    const allowPersonal = shouldInjectPersonalContext(run, subject);
    const personalBizId =
      allowPersonal && subject.kind === 'user' && memoryPolicy.injectPersonalMemory ? subject.businessId : undefined;
    const syncPersonal = async () => {
      if (!personalBizId) return;
      const cacheKey = `${workspacesDir}\0${personalBizId}`;
      const pref = await repo.access.getUserPreference(db, personalBizId);
      const rev = pref?.revision ?? -1;
      if (personalSyncCache.get(cacheKey) === rev) {
        const file = join(core.personalMemoryDir(workspacesDir, personalBizId), S.PERSONAL_MEMORY_FILENAME);
        const st = await lstat(file).catch(() => null);
        if (st && !st.isSymbolicLink() && st.isFile() && st.nlink === 1) return;
      }
      const key = repo.locks.memoryTargetLockKey({ kind: 'personal' }, personalBizId);
      await repo.locks.withAdvisoryLock(client, key, async () => {
        const latest = await repo.access.getUserPreference(db, personalBizId);
        await core.writePersonalMemoryProjection(workspacesDir, personalBizId, latest?.content ?? '');
        personalSyncCache.set(cacheKey, latest?.revision ?? -1);
      });
    };
    const [children] = await Promise.all([H.loadChildren(db, agentId, def), syncPersonal()]);
    const effChildren = children.map((c) => c.row);
    const subSlugs = effChildren.map((r) => r.slug);
    const p = await WS.ensureSessionWorkspace(workspacesDir, slug, conversationId, personalBizId, subSlugs);
    uiFormat = run.trigger === 'chat' && channelId === null && eff.uiFormat === 'openui' ? 'openui' : 'markdown';
    const msgW = and(
      eq(MSG.runId, replacesRunId ?? runId),
      eq(MSG.role, 'user'),
      eq(MSG.conversationId, conversationId),
    );
    const defRte = def?.resources.runtimeEnvironment;
    const { SANDBOX_API_URL: apiUrl, APP_SECRET_KEY: secretKey } = config;

    const cancel = RC.openRunCancel(runId, runLog, sandboxClosing.signal);
    try {
      const rteVer = !def || agent.isDefault ? {} : { runtimeEnvironmentVersionId: defRte?.versionId ?? null };
      const subAgentMemoryDirs = p.subAgentMemoryDirs.map((d) => ({ slug: d.slug, memoryDir: hp(d.memoryDir) }));
      const sbxSpec = {
        agentId,
        conversationId,
        runtimeEnvironmentId: defRte?.id ?? eff.runtimeEnvironmentId,
        ...rteVer,
        workspaceDir: hp(p.workspaceDir),
        outputsDir: hp(p.outputsDir),
        inputsDir: hp(p.inputsDir),
        ...memoryMountFor(memoryPolicy, hp(p.memoryDir)),
        sessionsDir: hp(p.sessionsDir),
        ...(p.personalDir ? { personalDir: hp(p.personalDir) } : {}),
        subAgentMemoryDirs,
      };
      const wsOpts = {
        db,
        apiUrl,
        secretKey,
        logger,
        runId,
        agent: eff,
        def,
        children,
        uiFormat,
        memoryPolicy,
        onTokensWritten: () => {
          runTokensWritten = true;
        },
      };
      const msgQ = db.select({ id: MSG.id, content: MSG.content, sdkMessageUuid: MSG.sdkMessageUuid }).from(MSG);
      const [leaseRes, sdkStateRes, userMsgRes, wsRes] = await Promise.allSettled([
        RC.acquireSessionSandbox(runId, sessionSandboxes, sbxSpec, cancel),
        C.getConversationSdkState(db, conversationId),
        msgQ.where(msgW).limit(1),
        WS.prepareRunWorkspace(wsOpts),
      ]);
      if (wsRes.status === 'fulfilled' && wsRes.value.serverRows.length > 0) runTokensWritten = true;
      const l = unwrap(leaseRes);
      [lease, stableWs, stableOut] = [l, p.workspaceDir, p.outputsDir];
      const [sdkState, [userMsg], ws] = [unwrap(sdkStateRes), unwrap(userMsgRes), unwrap(wsRes)];
      if (!sdkState) throw new Error(`conversation ${conversationId} not found`);
      if (!userMsg) throw new Error(`user message for run ${runId} not found`);
      userMsgId = userMsg.id;

      const chosenOut = Out.selectedOutput(userMsg.content);
      const basePrompt = Out.promptWithOpenUiAction(regenerateContent?.openuiAction ?? userMsg.content, prompt);
      const p1 = Out.promptWithSelectedOutput(basePrompt, chosenOut);
      const taskPrompt = Out.promptWithAttachments(p1, S.messageAttachments(userMsg.content));
      const userMessageUuid = userMsg.sdkMessageUuid ?? crypto.randomUUID();
      const rte = l.runtimeEnvironment;
      const runRte = {
        sandboxId: l.sandboxId,
        runtimeEnvironmentId: rte.environmentId,
        runtimeEnvironmentName: rte.environmentName,
        runtimeEnvironmentVersionId: rte.versionId,
        runtimeEnvironmentImageId: rte.imageId,
      };
      const prepOutputs = async () => {
        const src = chosenOut ? { sourceRunId: chosenOut.runId, sourcePath: chosenOut.path } : {};
        const out = await Out.prepareRunOutputs({ ...outId(), ...src });
        outputsHostPath = out.hostPath;
        await WS.refreshSessionDirectory(out.dir, p.outputsDir);
        outPrepared = true;
      };
      const setUuid = userMsg.sdkMessageUuid
        ? Promise.resolve()
        : db.update(MSG).set({ sdkMessageUuid: userMessageUuid }).where(eq(MSG.id, userMsg.id));
      const resumeSessionId = replacesRunId !== undefined && jobForkFrom === undefined ? null : sdkState.sdkSessionId;
      const forkFrom = replacesRunId !== undefined ? jobForkFrom : (sdkState.forkFromSdkMessageUuid ?? undefined);
      let effectiveServers = ws.servers;
      let effectiveFiles = ws.files;
      const hasExternalHttpMcp = ws.servers.some((s) => s.kind === 'http' && s.entry.type === 'http');
      if (allowPersonal && subject.kind === 'user' && hasExternalHttpMcp) {
        const [userMcpEnv, sessionSecrets] = await Promise.all([
          loadUserMcpHeaderEnv(db, subject.businessId, secretKey, runLog),
          loadConversationSessionSecrets(config.REDIS_URL, conversationId, secretKey, runLog),
        ]);
        const interpolated = applyMcpHeaderInterpolation(ws.servers, { userEnv: userMcpEnv, sessionSecrets });
        if (interpolated.changed) {
          effectiveServers = interpolated.servers;
          effectiveFiles = {
            ...ws.files,
            mcpJson: `${JSON.stringify({ mcpServers: Object.fromEntries(effectiveServers.map((s) => [s.name, s.entry])) }, null, 2)}\n`,
          };
        }
      }
      const dynMcp = WS.resolveDynamicMcp({
        servers: effectiveServers,
        hasPluginMcp: ws.runPlugins.some((x) => x.mcpServerNames.length > 0),
        hasSubAgentMcp: effChildren.some((r) => (ws.serverNames.get(r.id)?.length ?? 0) > 0),
        replacesRunId,
        forkFrom,
      });
      const useDynamicMcp = dynMcp.eligible && dynMcp.dynamicMcpServers !== undefined;
      if (ws.serverRows.length > 0) {
        runTokensWritten = true;
        mcpJsonWritten = !useDynamicMcp;
      }
      const prep = await Promise.allSettled([
        db.update(AR).set(runRte).where(eq(AR.id, runId)),
        setUuid,
        WS.syncWorkspaceToSession(p.workspaceDir, effectiveFiles, {
          omitMcpJson: useDynamicMcp,
          ...(ws.staticWorkspace ? { staticWorkspace: ws.staticWorkspace } : {}),
        }),
        prepOutputs(),
      ]);
      for (const r of prep as PromiseSettledResult<unknown>[]) unwrap(r);
      const wsTreeHash = unwrap(prep[2]);
      runLog.info({ workspaceDir: p.workspaceDir }, 'agent run started');
      sessionsDir = p.sessionsDir;

      const startedAt = Date.now();
      const pDir = `${S.WORKSPACE_CONTAINER_DIR}/.claude/plugins`;
      const plugins = ws.runPlugins.map((x) => ({
        path: `${pDir}/${x.slug}`,
        runtimeName: x.runtimeName,
        skills: x.skillNames,
        mcpServers: x.mcpServerNames,
        hasAgents: x.hasAgents,
      }));
      const subAgents = effChildren.map((r) => ({
        slug: r.slug,
        servers: ws.serverNames.get(r.id) ?? [],
        skills: (ws.skillsByAgent.get(r.id) ?? []).map((s) => s.slug),
      }));
      const defaultChatModel =
        !run.metadata?.modelOverride?.trim() && !eff.model.trim()
          ? (await repo.governance.getSystemSettings(db)).defaultChatModel
          : undefined;
      const runOptions = resolveEffectiveRunOptions({
        agentModel: eff.model,
        agentEffort: eff.effort,
        metadata: run.metadata,
        defaultChatModel,
      });
      const baseTask: S.SandboxTaskInput = {
        prompt: taskPrompt,
        model: runOptions.model,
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
        ...(runOptions.effort ? { effort: runOptions.effort } : {}),
        allowSubAgents: ws.hasSubAgents,
        maxFieldBytes: config.SANDBOX_MAX_FIELD_BYTES,
        plugins,
        subAgents,
        userMessageUuid,
        memoryPolicy,
        ...(channelId ? { tokenAccounting: 'channel' as const } : {}),
        ...(resumeSessionId ? { resumeSessionId } : {}),
        ...(forkFrom ? { forkFromMessageUuid: forkFrom } : {}),
        ...(useDynamicMcp ? { dynamicMcpServers: dynMcp.dynamicMcpServers } : {}),
      };
      // 常驻复用允许无 MCP 或纯 HTTP MCP（经 options.mcpServers initialize 首轮注入 + next_turn setMcpServers 刷新 per-run token）；
      // 严格排除 stdio/插件/子智能体 MCP 及重生成/分叉场景，并将 MCP 静态拓扑纳入 persistentKey 哈希确保变更时自动重建。
      const {
        prompt: _p,
        userMessageUuid: _u,
        resumeSessionId: _r,
        forkFromMessageUuid: _f,
        dynamicMcpServers: _d,
        ...stableTask
      } = baseTask;
      const userEnv =
        allowPersonal && subject.kind === 'user'
          ? await loadUserSandboxEnv(db, subject.businessId, secretKey, runLog)
          : {};
      const userEnvHash = Object.keys(userEnv).length ? core.sha256Hex(core.canonicalJson(userEnv)) : undefined;
      const persistentKey = dynMcp.eligible
        ? core.sha256Hex(
            JSON.stringify({
              task: stableTask,
              wsTreeHash,
              mcpTopology: dynMcp.topology,
              ...(userEnvHash !== undefined && { userEnvHash }),
            }),
          )
        : undefined;
      const task: S.SandboxTaskInput = persistentKey ? { ...baseTask, persistentKey } : baseTask;
      let authToken = l.sessionToken;
      if (persistentKey) {
        modelProxy.bindSessionRun(l.sessionToken, { runId, conversationId, agentId });
      } else {
        authToken = modelProxy.issueToken(runId);
        runTokensWritten = true;
        await R.setRunModelTokenHash(db, runId, core.hashMcpToken(authToken));
      }
      const env = mergeUserSandboxEnv(H.buildSandboxEnv(config, modelProxy, apiUrl, authToken), userEnv);
      if (S.memoryWritable(memoryPolicy)) {
        nativeMemoryTargets = [{ agentId, slug }, ...effChildren.map((r) => ({ agentId: r.id, slug: r.slug }))];
        beforeMemoryCapture = await captureNativeMemorySnapshots(workspacesDir, nativeMemoryTargets, runLog);
      }
      let outcome: RC.SandboxRunOutcome;
      try {
        const runOpts = { db, run, timeoutMs: eff.timeoutMs, task, lease: l, cancel, env, logger: runLog };
        outcome = await RC.runInSandbox(runOpts);
      } finally {
        if (persistentKey) modelProxy.unbindSessionRun(l.sessionToken, runId);
      }
      latencyMs = Date.now() - startedAt;
      leaseReleased = outcome.leaseReleased === true;
      reuseSession =
        outcome.settlement.state === 'stopped' &&
        (outcome.status === 'succeeded' || outcome.status === 'cancelled') &&
        !leaseReleased;
      return outcome;
    } finally {
      cancel.close();
    }
  };

  try {
    let outcome: RC.SandboxRunOutcome;
    try {
      outcome = await execute();
    } catch (err) {
      const error = S.errorText(err);
      runLog.error({ err }, 'agent run crashed');
      const cid = H.cleanupSandboxIdOf(err);
      const isFail = err instanceof core.RunFailure;
      outcome = {
        status: isFail && err.reason === 'cancelled' ? 'cancelled' : 'failed',
        ...(isFail ? { failure: err } : {}),
        sandboxId: cid ?? lease?.sandboxId ?? '',
        settlement: cid ? { state: 'unconfirmed', error } : { state: 'stopped', code: null, signal: null },
        ...(cid ? { cleanupError: error } : {}),
        error,
      };
      await releaseNoReuse(outcome);
    }

    if (stableWs && mcpJsonWritten) {
      await rm(join(stableWs, '.mcp.json'), { force: true }).catch(async (err) => {
        reuseSession = false;
        runLog.error({ err }, 'failed to remove idle workspace mcp credentials');
        await releaseNoReuse(outcome, true);
      });
    }
    if (runTokensWritten)
      await R.clearRunTokens(db, runId).catch((err) => runLog.warn({ err }, 'failed to clear run tokens'));
    modelProxy.revokeToken(runId);

    const oid = outId();
    let outSettleErr: string | undefined;
    if (outputsHostPath !== null) {
      try {
        if (outcome.settlement.state === 'stopped' && stableOut && outPrepared)
          await core.captureOutputDraft({ root: workspacesDir, slug, conversationId, runId, sourceDir: stableOut });
        await Out.recordOutputSandboxSettlement(oid, outcome);
      } catch (err) {
        outSettleErr = S.errorText(err);
        runLog.error({ err }, 'failed to record output sandbox settlement');
      }
    }
    if (outcome.settlement.state === 'stopped' && beforeMemoryCapture) {
      await recordNativeMemoryChanges({
        db,
        client,
        workspacesDir,
        businessId: memoryBusinessId,
        targets: nativeMemoryTargets,
        beforeCapture: beforeMemoryCapture,
        logger: runLog,
      });
    }

    const retryable = RC.isRetryable(outcome);
    const willRetry = retryable && job.attemptsMade + 1 < (job.opts.attempts ?? 1);
    const modelExecuted =
      outcome.status === 'succeeded' ||
      (outcome.inputTokens ?? 0) > 0 ||
      (outcome.outputTokens ?? 0) > 0 ||
      outcome.hasToolActivity === true;
    const sdkSessionId = willRetry || (channelId !== null && !modelExecuted) ? undefined : outcome.sessionId;
    const forkedSessionId = outcome.forkedSessionId;
    let persisted: Awaited<ReturnType<typeof persistRunMessages>> | undefined;
    let msgSaveErr: string | undefined;
    const skipPersist = willRetry || (replacesRunId !== undefined && outcome.status !== 'succeeded');

    if (!skipPersist) {
      try {
        const canFork =
          !willRetry && (channelId === null || modelExecuted) && forkedSessionId !== undefined && sessionsDir !== null;
        const uuidMap =
          canFork && sessionsDir
            ? await Out.readForkUuidMap(
                sessionsDir,
                forkedSessionId,
                new Set(await C.listConversationMessageUuids(db, conversationId)),
              )
            : undefined;
        const opt = RC.defined({
          sdkSessionId,
          uuidMap,
          replacesRunId,
          modelExecuted: channelId && modelExecuted ? true : undefined,
        });
        const [events, projectChannelReply] = [RC.takeOutcomeEvents(outcome), !willRetry];
        const base = {
          agentId,
          conversationId,
          runId,
          events,
          uiFormat,
          projectChannelReply,
          alreadyRedacted: true,
          logger: runLog,
        };
        persisted = await persistRunMessages(db, { ...base, ...opt });
        if (!persisted.written) msgSaveErr = '消息保存被拒绝，运行或会话已由外部终止';
      } catch (err) {
        msgSaveErr = S.errorText(err);
        runLog.error({ err }, 'failed to persist run messages');
      } finally {
        RC.releaseOutcomeEvents(outcome);
      }
    } else {
      RC.releaseOutcomeEvents(outcome);
    }

    const { written: msgsWritten = false, messages: persistedMsgs = [], channelMessage: chMsg } = persisted ?? {};
    if (chMsg) {
      const { id, channelId: cid, seq } = chMsg;
      const [input, dedupeKey] = [{ channelId: cid, runId, seq }, `aud_chmsg_${idSuffix(id)}`];
      const chAudit = {
        actor: agentId,
        actorKind: 'agent' as const,
        action: 'channel.message.posted',
        target: id,
        input,
        status: 'ok' as const,
        dedupeKey,
      };
      await repo.audit.writeAudit(db, runLog, chAudit);
      const ev = S.channelMessageCreatedEvent(cid, repo.channels.toChannelMessage(chMsg));
      await RC.publishChannelEventSafely(cid, ev, runLog, { runId });
    }

    const appendErr = (s: string) => {
      if (!willRetry) outcome = { ...outcome, error: `${outcome.error ?? outcome.status}${s}` };
    };
    if (!msgsWritten && !skipPersist) appendErr(`${MESSAGES_NOT_SAVED_MARKER}${msgSaveErr ?? '消息保存被拒绝'}`);
    if (outSettleErr) appendErr(`；产出停稳状态保存失败，产出未发布：${outSettleErr}`);
    if (outputsHostPath !== null && userMsgId !== null && msgsWritten && !outSettleErr) {
      try {
        const afterMessageId = () => Out.lastMessageIdOfRun(db, runId);
        const [status, userMessageId, messagesWritten, retrying] = [outcome.status, userMsgId, msgsWritten, willRetry];
        const base = { status, userMessageId, afterMessageId, messagesWritten, retrying };
        const pub = await Out.publishRunOutputsIfSettled(oid, {
          ...base,
          ...RC.defined({ cleanupError: outcome.cleanupError }),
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
          .where(runningW)
          .returning({ id: AR.id });
        if (rows.length) await R.resetInstructionDeliveryForRun(tx, runId);
        return rows;
      });
      if (requeued.length) {
        runLog.warn({ attempt: job.attemptsMade + 1 }, 'retrying sandbox failure');
        throw new Error(`retryable sandbox failure: ${outcome.error ?? 'unknown'}`);
      }
    }

    const mkEvent = (status: S.TerminalRunStatus, o: FinFields): Fin.RunFinishedEvent => {
      const {
        costUsd,
        turns,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        ttftMs,
        durationApiMs,
        terminalReason,
        startupFailureReason,
        error,
        errorKind,
      } = o;
      const [messageIds, failureKind] = [
        persistedMsgs.length ? persistedMsgs : undefined,
        errorKind ? S.wireFailureKind(errorKind) : undefined,
      ];
      return {
        type: 'run_finished',
        status,
        ...RC.defined({
          messageIds,
          costUsd,
          turns,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreationTokens,
          ttftMs,
          durationApiMs,
          terminalReason,
          startupFailureReason,
          error,
          failureKind,
        }),
      };
    };
    const event = mkEvent(outcome.status, { ...outcome, errorKind: outcome.failure?.reason ?? null });
    const values = {
      ...(outcome.sandboxId ? { sandboxId: outcome.sandboxId } : {}),
      latencyMs,
      costUsd: outcome.costUsd === undefined ? null : String(outcome.costUsd),
      turns: outcome.turns ?? null,
      sessionId: outcome.sessionId ?? null,
      inputTokens: outcome.inputTokens ?? null,
      outputTokens: outcome.outputTokens ?? null,
      error: outcome.error ?? null,
      errorKind: outcome.failure?.reason ?? null,
    };
    if (outcome.settlement.state === 'unconfirmed') {
      await Fin.handOffPendingFinish({ db, logger: runLog, runId, event, values });
      return runLog.warn(
        { sandboxId: outcome.sandboxId },
        'run stop unconfirmed; terminal state deferred to reconcile',
      );
    }

    const auditFor = (s: S.TerminalRunStatus) => ({
      action: 'agent.run.finished',
      status: (s === 'succeeded' ? 'ok' : 'error') as 'ok' | 'error',
      dedupeKey: `aud_${idSuffix(runId)}`,
      ...(latencyMs === null ? {} : { durationMs: latencyMs }),
    });
    const won = await Fin.finalizeRun({ db, logger: runLog, runId, event, values, audit: auditFor(outcome.status) });
    let [finalStatus, finalCost] = [outcome.status, outcome.costUsd];
    if (!won) {
      const cur = await C.getRun(db, runId);
      if (!cur || S.isActiveRunStatus(cur.status))
        return runLog.warn({ status: cur?.status }, 'run disappeared or is no longer terminal');
      [finalStatus, finalCost] = [cur.status, cur.costUsd === null ? undefined : Number(cur.costUsd)];
      const curEv = mkEvent(cur.status, {
        ...RC.defined({ costUsd: finalCost, turns: cur.turns ?? undefined, error: cur.error ?? undefined }),
        errorKind: cur.errorKind,
      });
      await Fin.publishRunFinished({ db, logger: runLog, runId, event: curEv, audit: auditFor(cur.status) });
      if (run.initiatedBy) {
        RC.publishUserEvent(run.initiatedBy, { type: 'run_status', conversationId, runId, status: cur.status }, runLog);
      }
    }
    runLog.info(
      {
        status: finalStatus,
        costUsd: finalCost,
        latencyMs,
        ...RC.defined({
          ttftMs: outcome.ttftMs,
          durationApiMs: outcome.durationApiMs,
          terminalReason: outcome.terminalReason,
          startupFailureReason: outcome.startupFailureReason,
          cacheReadTokens: outcome.cacheReadTokens,
          cacheCreationTokens: outcome.cacheCreationTokens,
        }),
      },
      'agent run finished',
    );
    if (retryable && won) throw new Error(`retryable sandbox failure: ${outcome.error ?? 'unknown'}`);
  } finally {
    if (lease && !leaseReleased)
      await lease
        .release({ reuse: reuseSession })
        .catch((err) => runLog.error({ err }, 'session lease release failed'));
  }
}
