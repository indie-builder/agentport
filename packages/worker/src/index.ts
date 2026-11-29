import { resolve } from 'node:path';
import { decryptSecrets, installProcessGuards } from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import { createDb, repo } from '@agentport/db';
import { EVAL_RUNS_QUEUE, RUNS_QUEUE, SESSION_CLEANUP_TIMEOUT_MS } from '@agentport/shared';
import { createBunRedisClient, Worker } from 'bullmq';
import { RedisClient } from 'bun';
import { createWorkerLogger, loadConfig } from './config.js';
import {
  startDataDomainBuildReconciler,
  startDataDomainBuildWorker,
  startDataDomainEnrichmentReconciler,
  startDataDomainEnrichmentWorker,
} from './data-domains/build.js';
import { closeEvalRunQueue, runEvalJob } from './eval-runner.js';
import {
  cleanupSandboxIdOf,
  createEvalFailedHandler,
  createLoadAgentPlugins,
  createRunFailedHandler,
  createSandboxEnvFactory,
  denyQueuedRun,
  startWorkerModelProxy,
  toEntry,
} from './handlers.js';
import { startWebhookDeliveryReconciler } from './integrations/deliver.js';
import { startKnowledgeWorker } from './knowledge/queue.js';
import { startKnowledgeReconciler, startKnowledgeScheduler } from './knowledge/scheduler.js';
import { startMaintenanceWorker } from './maintenance.js';
import { closeRunnerClient, configureRunnerClient } from './runner-client.js';
import { runAgentJob } from './runs/execute.js';
import { createWorkspaceAssembly } from './runs/workspace-assembly.js';
import { startRuntimeEnvironmentBuildWorker } from './runtime-environments/build.js';
import {
  createRuntimeEnvironmentResolver,
  initDefaultEnvironment,
  runRuntimeEnvironmentBaseSync,
  startRuntimeEnvironmentBuildReconciler,
} from './runtime-environments/reconcile.js';
import { DockerSandboxProvider, resolveLocalImageId } from './sandbox/provider.js';
import { SessionSandboxes } from './sandbox/sessions.js';
import { registerNativePlugins, registerSandboxProbe } from './sandbox-tasks.js';
import { startReconciler } from './scheduling/reconcile.js';
import { startScheduleScheduler } from './scheduling/scheduler.js';
import { sweepStaleWorkspaces } from './session-workspace.js';
import {
  closeSessionRuntime,
  createShutdownRegistry,
  runShutdown,
  startSessionCleanupChannel,
} from './shutdown.js';

const config = loadConfig();
const logger = createWorkerLogger(config);
configureRunnerClient(config.REDIS_URL, logger);

const workspacesDir = resolve(config.WORKSPACES_DIR);
const hostWorkspacesDir = resolve(config.HOST_WORKSPACES_DIR ?? config.WORKSPACES_DIR);
if (config.SANDBOX_EGRESS === 'none') {
  logger.warn(
    'SANDBOX_EGRESS=none: 沙盒无网络，HTTP MCP server、平台 /mcp 端点与模型 API 都将不可用',
  );
}

const { db, client } = createDb(config.DATABASE_URL, { max: config.DB_POOL_MAX });
await repo.ops.ensureRetentionDefaults(db, {
  runDays: config.RETAIN_RUN_DAYS,
  messageDays: config.RETAIN_MESSAGE_DAYS,
  agentVersions: config.RETAIN_AGENT_VERSIONS,
});
const runConnection = createBunRedisClient(new RedisClient(config.REDIS_URL));
const evalConnection = createBunRedisClient(new RedisClient(config.REDIS_URL));
const resolveRuntimeEnvironment = createRuntimeEnvironmentResolver(db);
const sandboxClosing = new AbortController();
const provider = new DockerSandboxProvider({
  memory: config.SANDBOX_MEMORY,
  cpus: config.SANDBOX_CPUS,
  pids: config.SANDBOX_PIDS,
  egress: config.SANDBOX_EGRESS,
  closing: sandboxClosing.signal,
});
const sessionSandboxes = new SessionSandboxes({
  provider,
  idleTimeoutMs: config.SANDBOX_IDLE_TIMEOUT_MS,
  maxActive: config.SANDBOX_MAX_ACTIVE,
  resolveRuntimeEnvironment,
  logger,
});
const sessionCleanup = await startSessionCleanupChannel({
  redisUrl: config.REDIS_URL,
  logger,
  sessions: sessionSandboxes,
});
const modelProxy = await startWorkerModelProxy(db, config, logger);
const sandboxEnv = createSandboxEnvFactory(config, modelProxy);
logger.info('model credentials stay in the worker; sandbox gets a per-run proxy token');

await sweepStaleWorkspaces(db, workspacesDir, logger);

const registry = createShutdownRegistry();
const stopDefaultEnvironmentRetry = await initDefaultEnvironment({
  db,
  ensureImage: (image, signal) => provider.ensureImage(image, signal),
  resolveImageId: resolveLocalImageId,
  sandboxImage: config.SANDBOX_IMAGE,
  signal: sandboxClosing.signal,
  logger,
});
registry.addStep('default runtime environment retry', async () => stopDefaultEnvironmentRetry?.());

const loadAgentPlugins = createLoadAgentPlugins(db, logger);
const writeWorkspace = createWorkspaceAssembly({ db, workspacesDir, logger });
const worker = new Worker(
  RUNS_QUEUE,
  (job) =>
    runAgentJob(job, {
      db,
      client,
      config,
      logger,
      workspacesDir,
      hostWorkspacesDir,
      sandboxApiUrl: config.SANDBOX_API_URL,
      sandboxClosing,
      sessionSandboxes,
      modelProxy,
      denyQueuedRun,
      loadAgentPlugins,
      writeWorkspace,
      toEntry,
      sandboxEnv,
      cleanupSandboxIdOf,
    }),
  { connection: runConnection, concurrency: config.AGENT_MAX_CONCURRENT },
);
worker.on('failed', createRunFailedHandler({ db, logger, workspacesDir }));
registry.addWorker('main worker', () => worker.close());

const evalWorker = new Worker(
  EVAL_RUNS_QUEUE,
  (job) =>
    runEvalJob({
      db,
      logger,
      redisUrl: config.REDIS_URL,
      judgeConfig: {
        knowledgeDir: config.KNOWLEDGE_DIR,
        evalJudgeModel: config.EVAL_JUDGE_MODEL,
        summaryModel: config.KNOWLEDGE_SUMMARY_MODEL,
        anthropicBaseUrl: config.ANTHROPIC_BASE_URL,
      },
      job,
    }),
  { connection: evalConnection, concurrency: 1 },
);
evalWorker.on('failed', createEvalFailedHandler({ db, logger }));
registry.addWorker('eval worker', () => evalWorker.close());

const addClose = async <T extends { close: () => Promise<unknown> }>(
  label: string,
  p: T | Promise<T>,
) => {
  const resource = await p;
  registry.addStep(label, () => resource.close());
  return resource;
};
const stopKnowledgeReconciler = await startKnowledgeReconciler({
  db,
  logger,
  redisUrl: config.REDIS_URL,
});
registry.addStep('knowledge reconciler', () => stopKnowledgeReconciler());

await Promise.all([
  addClose(
    'knowledge worker',
    startKnowledgeWorker({
      db,
      logger,
      redisUrl: config.REDIS_URL,
      knowledgeDir: config.KNOWLEDGE_DIR,
      wikiModel: config.KNOWLEDGE_WIKI_MODEL,
      summaryModel: config.KNOWLEDGE_SUMMARY_MODEL,
      anthropicBaseUrl: config.ANTHROPIC_BASE_URL,
      decrypt: (payload) => decryptSecrets(payload, config.APP_SECRET_KEY),
      parser: { url: config.DOCLING_URL, key: config.DOCLING_TOKEN },
      trustedHosts: config.KNOWLEDGE_PRIVATE_HOST_ALLOWLIST.split(',')
        .map((host) => host.trim())
        .filter((host) => host !== ''),
      nodeEnv: config.NODE_ENV,
    }),
  ),
  addClose(
    'maintenance worker',
    startMaintenanceWorker({
      db,
      logger,
      redisUrl: config.REDIS_URL,
      retain: {
        runDays: config.RETAIN_RUN_DAYS,
        messageDays: config.RETAIN_MESSAGE_DAYS,
        agentVersions: config.RETAIN_AGENT_VERSIONS,
      },
      workspacesDir: config.WORKSPACES_DIR,
    }),
  ),
  addClose(
    'sandbox probe',
    registerSandboxProbe({
      db,
      logger,
      provider,
      resolveRuntimeEnvironment,
      workspacesDir,
      hostWorkspacesDir,
      secretKey: config.APP_SECRET_KEY,
      redisUrl: config.REDIS_URL,
      concurrency: config.AGENT_MAX_CONCURRENT,
      closingSignal: sandboxClosing.signal,
    }),
  ),
  addClose(
    'native plugins',
    registerNativePlugins({
      provider,
      resolveRuntimeEnvironment,
      workspacesDir,
      hostWorkspacesDir,
      logger,
      redisUrl: config.REDIS_URL,
      closingSignal: sandboxClosing.signal,
    }),
  ),
  addClose(
    'runtime environment builds',
    startRuntimeEnvironmentBuildWorker({
      db,
      logger,
      redisUrl: config.REDIS_URL,
      sandboxImage: config.SANDBOX_IMAGE,
    }),
  ),
  addClose(
    'data domain builds',
    startDataDomainBuildWorker({
      db,
      logger,
      redisUrl: config.REDIS_URL,
      wrenRuntimeUrl: config.WREN_RUNTIME_URL,
      secretKey: config.APP_SECRET_KEY,
    }),
  ),
  addClose(
    'data domain enrichments',
    startDataDomainEnrichmentWorker({
      db,
      logger,
      redisUrl: config.REDIS_URL,
      enrichModel: config.DATA_DOMAIN_ENRICH_MODEL,
      anthropicBaseUrl: config.ANTHROPIC_BASE_URL,
      signal: sandboxClosing.signal,
    }),
  ),
]);

registry.addStep('data domain build reconciler', startDataDomainBuildReconciler({ db, logger }));
registry.addStep(
  'data domain enrichment reconciler',
  startDataDomainEnrichmentReconciler({ db, logger }),
);
registry.addStep(
  'runtime environment build reconciler',
  startRuntimeEnvironmentBuildReconciler({ db, logger, redisUrl: config.REDIS_URL }),
);
const baseSyncDone = runRuntimeEnvironmentBaseSync({
  db,
  redisUrl: config.REDIS_URL,
  sandboxImage: config.SANDBOX_IMAGE,
  resolveImageId: resolveLocalImageId,
  logger,
  signal: sandboxClosing.signal,
});
registry.addStep('runtime environment base sync', () => baseSyncDone);
registry.addStep(
  'reconciler',
  startReconciler({
    db,
    logger,
    agentTimeoutMs: config.AGENT_TIMEOUT_MS,
    redisUrl: config.REDIS_URL,
    cleanup: ({ conversationId, sandboxId, runId }) =>
      sessionSandboxes.cleanup(conversationId, sandboxId, runId),
  }),
);
registry.addStep(
  'webhook delivery reconciler',
  startWebhookDeliveryReconciler({
    db,
    logger,
    secretKey: config.APP_SECRET_KEY,
    nodeEnv: config.NODE_ENV,
    allowlist: config.WEBHOOK_PRIVATE_HOST_ALLOWLIST,
  }),
);

for (const [label, scheduler] of [
  ['knowledge scheduler', startKnowledgeScheduler({ db, logger, redisUrl: config.REDIS_URL })],
  [
    'schedule scheduler',
    startScheduleScheduler({
      db,
      logger,
      redisUrl: config.REDIS_URL,
      reconcileMs: config.SCHEDULE_RECONCILE_MS,
    }),
  ],
] as const) {
  registry.addStep(label, () => scheduler.close());
  await scheduler.sync().catch((err: unknown) => logger.error({ err }, `${label} sync failed`));
}

installProcessGuards(logger);
registry.addFinal('eval queue', () => closeEvalRunQueue());
registry.addFinal('model proxy', () => modelProxy.close());
registry.addFinal('runner client', () => closeRunnerClient());

let shuttingDown = false;
const shutdown = async (): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutting down');
  const code = await runShutdown(
    registry.build({
      abort: () => sandboxClosing.abort(),
      logError: (label, err) => logger.error({ err }, `${label} cleanup failed`),
      provider: {
        label: 'sandbox provider',
        close: () =>
          closeSessionRuntime({
            channel: sessionCleanup,
            sessions: sessionSandboxes,
            provider,
            timeoutMs: SESSION_CLEANUP_TIMEOUT_MS,
          }),
      },
      database: {
        label: 'redis/postgres connections',
        close: async () => {
          await Promise.all([runConnection.quit(), evalConnection.quit()]);
          await client.close();
        },
      },
    }),
  );
  logEvent(logger, 'worker stopped', {});
  process.exit(code);
};

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
logEvent(logger, 'worker started', {});
