import { resolve } from 'node:path';

import { decryptSecrets, installProcessGuards, setUnifiedMode } from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import { createDb, type Database, type DatabaseClient, repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { createWorkerLogger, loadConfig } from './config.js';
import {
  configureWrenContainer,
  startDataDomainBuildReconciler,
  startDataDomainBuildWorker,
} from './data-domains/build.js';
import { startDataDomainEnrichmentReconciler, startDataDomainEnrichmentWorker } from './data-domains/enrich.js';
import { closeEvalRunQueue, createEvalFailedHandler, runEvalJob } from './eval-runner.js';
import { onRunJobFailed } from './handlers.js';
import { OnDemandContainerController } from './infra/on-demand-containers.js';
import { startWebhookDeliveryReconciler } from './integrations/deliver.js';
import { configureDoclingConcurrency, configureDoclingContainer } from './knowledge/docling.js';
import { startKnowledgeWorker } from './knowledge/queue.js';
import { startKnowledgeReconciler } from './knowledge/reconcile.js';
import { startKnowledgeScheduler } from './knowledge/scheduler.js';
import { startMaintenanceWorker } from './maintenance.js';
import { startWorkerModelProxy } from './model-proxy.js';
import { configureOneShotConcurrency } from './one-shot-sdk.js';
import {
  closeSharedQueueConnections,
  LONG_JOB_LOCK_OPTIONS,
  runShutdown,
  type ShutdownStep,
  startRedisWorker,
  WORKER_RUNS_CLOSE_TIMEOUT_MS,
} from './queue-worker.js';
import { closeRunnerClient, configureRunnerClient } from './runner-client.js';
import { runAgentJob } from './runs/execute.js';
import { startRuntimeEnvironmentBuildWorker } from './runtime-environments/build.js';
import {
  createRuntimeEnvironmentResolver,
  ensureDefaultEnvironmentWithRetry,
  startRuntimeEnvironmentBuildReconciler,
  syncStaleRuntimeEnvironments,
} from './runtime-environments/lifecycle.js';
import { DockerSandboxProvider } from './sandbox/docker.js';
import { registerNativePlugins, registerSandboxProbe } from './sandbox/one-shot.js';
import { createDbPrewarmSpecResolver, startPrewarmConsumer } from './sandbox/prewarm.js';
import { closeSessionRuntime, startSessionCleanupChannel } from './sandbox/session-cleanup.js';
import { SessionSandboxes } from './sandbox/sessions.js';
import { startReconciler } from './scheduling/reconcile.js';
import { startScheduleScheduler } from './scheduling/scheduler.js';
import { sweepStaleWorkspaces } from './session-workspace.js';

export interface StartWorkerOptions {
  db?: Database | undefined;
  client?: DatabaseClient | undefined;
  unified?: boolean | undefined;
  registerSignalHandlers?: boolean | undefined;
}

export interface WorkerHandle {
  close: () => Promise<number>;
}

export async function startWorker(opts: StartWorkerOptions = {}): Promise<WorkerHandle> {
  if (opts.unified !== undefined) setUnifiedMode(opts.unified);
  const c = loadConfig();
  const logger = createWorkerLogger(c);
  configureRunnerClient(c.REDIS_URL, logger);
  configureOneShotConcurrency(c.ONE_SHOT_MAX_CONCURRENT);
  configureDoclingConcurrency(c.DOCLING_MAX_CONCURRENT);
  if (opts.registerSignalHandlers) installProcessGuards(logger);

  const workspacesDir = resolve(c.WORKSPACES_DIR);
  const hostWorkspacesDir = resolve(c.HOST_WORKSPACES_DIR ?? c.WORKSPACES_DIR);
  if (c.SANDBOX_EGRESS === 'none') {
    logger.warn('SANDBOX_EGRESS=none: 沙盒无网络，HTTP MCP server、平台 /mcp 端点与模型 API 都将不可用');
  }

  const ownsDb = opts.db === undefined;
  const { db, client } = opts.db
    ? { db: opts.db, client: opts.client ?? opts.db.$client }
    : createDb(c.DATABASE_URL, { max: c.DB_POOL_MAX });
  const sandboxClosing = new AbortController();
  const provider = new DockerSandboxProvider({
    memory: c.SANDBOX_MEMORY,
    cpus: c.SANDBOX_CPUS,
    pids: c.SANDBOX_PIDS,
    egress: c.SANDBOX_EGRESS,
    closing: sandboxClosing.signal,
  });
  const workers: ShutdownStep[] = [];
  const steps: ShutdownStep[] = [];
  if (c.DOCLING_SCALE_TO_ZERO && c.DOCLING_URL) {
    const doclingController = new OnDemandContainerController({
      enabled: true,
      containerName: c.DOCLING_CONTAINER_NAME,
      idleStopMs: c.DOCLING_IDLE_STOP_MS,
      healthUrl: `${c.DOCLING_URL.replace(/\/+$/, '')}/health`,
      ...(c.DOCLING_TOKEN ? { healthHeaders: { 'X-Api-Key': c.DOCLING_TOKEN } } : {}),
      logger,
    });
    configureDoclingContainer(doclingController);
    steps.push(['docling container controller', () => doclingController.close()]);
  }
  if (c.WREN_SCALE_TO_ZERO && c.WREN_RUNTIME_URL) {
    const wrenController = new OnDemandContainerController({
      enabled: true,
      containerName: c.WREN_CONTAINER_NAME,
      idleStopMs: c.WREN_IDLE_STOP_MS,
      healthUrl: `${c.WREN_RUNTIME_URL.replace(/\/+$/, '')}/health`,
      logger,
    });
    configureWrenContainer(wrenController);
    steps.push(['wren container controller', () => wrenController.close()]);
  }
  let modelProxy: Awaited<ReturnType<typeof startWorkerModelProxy>> | undefined;
  let sessionSandboxes: SessionSandboxes | undefined;
  let sessionCleanup: Awaited<ReturnType<typeof startSessionCleanupChannel>> | undefined;

  const closeResources = () =>
    runShutdown({
      abort: () => sandboxClosing.abort(),
      logError: (label, err) => logger.error({ err }, `${label} cleanup failed`),
      logWarn: (msg, meta) => logger.warn(meta ?? {}, msg),
      workers,
      runsTimeoutMs: WORKER_RUNS_CLOSE_TIMEOUT_MS,
      provider: [
        'sandbox provider',
        () =>
          sessionCleanup && sessionSandboxes
            ? closeSessionRuntime(sessionCleanup, sessionSandboxes, provider, S.SESSION_CLEANUP_TIMEOUT_MS)
            : (sessionSandboxes?.close() ?? Promise.resolve()).then(() => provider.destroyAll()),
      ],
      steps,
      finalSteps: [
        ['eval queue', closeEvalRunQueue],
        ['shared queue redis', closeSharedQueueConnections],
        ...(modelProxy ? [['model proxy', modelProxy.close] satisfies ShutdownStep] : []),
        ['runner client', closeRunnerClient],
      ],
      database: ['postgres connections', () => (ownsDb ? client.close() : Promise.resolve())],
    });

  try {
    const retain = {
      runDays: c.RETAIN_RUN_DAYS,
      messageDays: c.RETAIN_MESSAGE_DAYS,
      agentVersions: c.RETAIN_AGENT_VERSIONS,
    };
    await repo.ops.ensureRetentionDefaults(db, retain);

    const resolveRuntimeEnvironment = createRuntimeEnvironmentResolver(db);
    modelProxy = await startWorkerModelProxy(db, c, logger);
    sessionSandboxes = new SessionSandboxes({
      provider,
      idleTimeoutMs: c.SANDBOX_IDLE_TIMEOUT_MS,
      warmRunnerTtlMs: c.SANDBOX_WARM_RUNNER_TTL_MS,
      maxWarmShells: c.SANDBOX_MAX_WARM_SHELLS,
      maxActive: c.SANDBOX_MAX_ACTIVE,
      resolveRuntimeEnvironment,
      logger,
      onSessionDestroy: (token) => modelProxy?.revokeSessionToken(token),
    });
    const activeSandboxes = sessionSandboxes;
    sessionCleanup = await startSessionCleanupChannel({ redisUrl: c.REDIS_URL, logger, sessions: activeSandboxes });
    const prewarmConsumer = await startPrewarmConsumer({
      logger,
      sessions: activeSandboxes,
      redisUrl: c.REDIS_URL,
      prepareSpec: createDbPrewarmSpecResolver({
        db,
        logger,
        workspacesDir,
        hostWorkspacesDir,
        resolveRuntimeEnvironment,
        ensureImage: (img, sig) => provider.ensureImage(img, sig),
      }),
    });
    steps.push(['chat prewarm consumer', () => prewarmConsumer.close()]);
    await sweepStaleWorkspaces(db, workspacesDir, logger);

    const base = { db, logger, redisUrl: c.REDIS_URL };
    const sbxBase = {
      ...base,
      provider,
      resolveRuntimeEnvironment,
      workspacesDir,
      hostWorkspacesDir,
      closingSignal: sandboxClosing.signal,
    };
    const runDeps = {
      db,
      client,
      config: c,
      logger,
      workspacesDir,
      hostWorkspacesDir,
      sandboxClosing,
      sessionSandboxes,
      modelProxy,
    };
    const providerConfig = {
      secretKey: c.APP_SECRET_KEY,
      nodeEnv: c.NODE_ENV,
      allowlist: c.MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST,
    };
    const judgeConfig = {
      evalJudgeModel: c.EVAL_JUDGE_MODEL,
      summaryModel: c.KNOWLEDGE_SUMMARY_MODEL,
      anthropicBaseUrl: c.ANTHROPIC_BASE_URL,
      provider: providerConfig,
    };

    const runWorker = startRedisWorker({
      queue: S.RUNS_QUEUE,
      redisUrl: c.REDIS_URL,
      logger,
      concurrency: c.AGENT_MAX_CONCURRENT,
      ...LONG_JOB_LOCK_OPTIONS,
      processor: () => (job) => runAgentJob(job, runDeps),
      onFailed: (job, err) => onRunJobFailed(db, logger, workspacesDir, job, err),
    });
    workers.push(['main worker', runWorker.close]);
    const evalWorker = startRedisWorker({
      queue: S.EVAL_RUNS_QUEUE,
      redisUrl: c.REDIS_URL,
      logger,
      concurrency: 1,
      ...LONG_JOB_LOCK_OPTIONS,
      processor: (signal) => (job) => runEvalJob({ ...base, judgeConfig, job, signal }),
      onFailed: createEvalFailedHandler({ db, logger }),
    });
    workers.push(['eval worker', evalWorker.close]);

    const stopDefaultEnvRetry = await ensureDefaultEnvironmentWithRetry({
      db,
      ensureImage: (img, sig) => provider.ensureImage(img, sig),
      sandboxImage: c.SANDBOX_IMAGE,
      signal: sandboxClosing.signal,
      logger,
    });
    steps.push(['default runtime environment retry', stopDefaultEnvRetry]);
    const knowledgeScheduler = startKnowledgeScheduler(base);
    steps.push(['knowledge scheduler', () => knowledgeScheduler.close()]);
    const scheduleScheduler = startScheduleScheduler({ ...base, reconcileMs: c.SCHEDULE_RECONCILE_MS });
    steps.push(['schedule scheduler', () => scheduleScheduler.close()]);
    const baseSyncDone = syncStaleRuntimeEnvironments({
      ...base,
      sandboxImage: c.SANDBOX_IMAGE,
      signal: sandboxClosing.signal,
    }).catch((err: unknown) => logger.warn({ err }, 'runtime environment base sync failed'));
    steps.push(['runtime environment base sync', () => baseSyncDone]);

    const trustedHosts = c.KNOWLEDGE_PRIVATE_HOST_ALLOWLIST.split(',')
      .map((h) => h.trim())
      .filter(Boolean);
    const asyncStarts = await Promise.allSettled([
      startKnowledgeReconciler(base),
      startKnowledgeWorker({
        ...base,
        knowledgeDir: c.KNOWLEDGE_DIR,
        wikiModel: c.KNOWLEDGE_WIKI_MODEL,
        summaryModel: c.KNOWLEDGE_SUMMARY_MODEL,
        anthropicBaseUrl: c.ANTHROPIC_BASE_URL,
        decrypt: (p) => decryptSecrets(p, c.APP_SECRET_KEY),
        parser: { url: c.DOCLING_URL, key: c.DOCLING_TOKEN },
        trustedHosts,
        nodeEnv: c.NODE_ENV,
        provider: providerConfig,
      }),
      startMaintenanceWorker({ ...base, retain, workspacesDir: c.WORKSPACES_DIR }),
      startRuntimeEnvironmentBuildWorker({ ...base, sandboxImage: c.SANDBOX_IMAGE }),
    ]);
    const [kbRecRes, kbWRes, maintWRes, rteWRes] = asyncStarts;
    if (kbRecRes.status === 'fulfilled') steps.push(['knowledge reconciler', kbRecRes.value]);
    if (kbWRes.status === 'fulfilled') steps.push(['knowledge worker', kbWRes.value.close]);
    if (maintWRes.status === 'fulfilled') steps.push(['maintenance worker', maintWRes.value.close]);
    if (rteWRes.status === 'fulfilled') steps.push(['runtime environment builds', rteWRes.value.close]);
    const firstRejected = asyncStarts.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (firstRejected) {
      throw firstRejected.reason instanceof Error ? firstRejected.reason : new Error(S.errorText(firstRejected.reason));
    }
    if (rteWRes.status !== 'fulfilled') throw new Error('runtime environment worker startup failed');
    const rteW = rteWRes.value;

    const ddBuildW = startDataDomainBuildWorker({ ...base, wrenRuntimeUrl: c.WREN_RUNTIME_URL });
    steps.push(['data domain builds', ddBuildW.close]);
    const ddEnrichW = startDataDomainEnrichmentWorker({
      ...base,
      enrichModel: c.DATA_DOMAIN_ENRICH_MODEL,
      anthropicBaseUrl: c.ANTHROPIC_BASE_URL,
      wrenRuntimeUrl: c.WREN_RUNTIME_URL,
      provider: providerConfig,
    });
    steps.push(['data domain enrichments', ddEnrichW.close]);
    const probeW = registerSandboxProbe({
      ...sbxBase,
      secretKey: c.APP_SECRET_KEY,
      concurrency: c.AGENT_MAX_CONCURRENT,
    });
    steps.push(['sandbox probe', probeW.close]);
    const pluginW = registerNativePlugins(sbxBase);
    steps.push(['native plugins', pluginW.close]);

    await Promise.all([
      runWorker.waitUntilReady(),
      evalWorker.waitUntilReady(),
      rteW.waitUntilReady(),
      ddBuildW.waitUntilReady(),
      ddEnrichW.waitUntilReady(),
      probeW.waitUntilReady(),
      pluginW.waitUntilReady(),
      knowledgeScheduler.waitUntilReady(),
      scheduleScheduler.waitUntilReady(),
    ]);

    steps.push([
      'webhook delivery reconciler',
      startWebhookDeliveryReconciler({
        ...base,
        secretKey: c.APP_SECRET_KEY,
        nodeEnv: c.NODE_ENV,
        allowlist: c.WEBHOOK_PRIVATE_HOST_ALLOWLIST,
      }),
    ]);
    steps.push([
      'reconciler',
      startReconciler({
        ...base,
        agentTimeoutMs: c.AGENT_TIMEOUT_MS,
        cleanup: ({ conversationId, sandboxId, runId }) => activeSandboxes.cleanup(conversationId, sandboxId, runId),
      }),
    ]);
    steps.push(['data domain build reconciler', startDataDomainBuildReconciler({ db, logger })]);
    steps.push(['data domain enrichment reconciler', startDataDomainEnrichmentReconciler({ db, logger })]);
    steps.push(['runtime environment build reconciler', startRuntimeEnvironmentBuildReconciler(base)]);

    await knowledgeScheduler.sync().catch((err) => logger.error({ err }, 'knowledge scheduler sync failed'));
    await scheduleScheduler.sync().catch((err) => logger.error({ err }, 'schedule reconcile failed'));
  } catch (err) {
    logger.error({ err }, 'worker startup failed');
    await closeResources().catch((closeErr: unknown) =>
      logger.error({ err: closeErr }, 'worker startup cleanup failed'),
    );
    throw err;
  }

  let closingPromise: Promise<number> | undefined;
  const close = (): Promise<number> => {
    closingPromise ??= (async () => {
      logger.info('shutting down');
      const code = await closeResources();
      logEvent(logger, 'worker stopped', {});
      return code;
    })();
    return closingPromise;
  };

  if (opts.registerSignalHandlers) {
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      void close().then((code) => process.exit(code));
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  }
  logEvent(logger, 'worker started', {}, 'info', { unified: Boolean(opts.unified) });
  return { close };
}

if (import.meta.main) {
  try {
    await startWorker({ registerSignalHandlers: true });
  } catch {
    process.exit(1);
  }
}
