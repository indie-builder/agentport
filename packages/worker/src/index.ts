import { resolve } from 'node:path';

import { decryptSecrets, installProcessGuards } from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import { createDb, repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { createWorkerLogger, loadConfig } from './config.js';
import { startDataDomainBuildReconciler, startDataDomainBuildWorker } from './data-domains/build.js';
import { startDataDomainEnrichmentReconciler, startDataDomainEnrichmentWorker } from './data-domains/enrich.js';
import { closeEvalRunQueue, createEvalFailedHandler, runEvalJob } from './eval-runner.js';
import { onRunJobFailed } from './handlers.js';
import { startWebhookDeliveryReconciler } from './integrations/deliver.js';
import { startKnowledgeWorker } from './knowledge/queue.js';
import { startKnowledgeReconciler } from './knowledge/reconcile.js';
import { startKnowledgeScheduler } from './knowledge/scheduler.js';
import { startMaintenanceWorker } from './maintenance.js';
import { startWorkerModelProxy } from './model-proxy.js';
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
import { closeSessionRuntime, startSessionCleanupChannel } from './sandbox/session-cleanup.js';
import { SessionSandboxes } from './sandbox/sessions.js';
import { startReconciler } from './scheduling/reconcile.js';
import { startScheduleScheduler } from './scheduling/scheduler.js';
import { sweepStaleWorkspaces } from './session-workspace.js';

const c = loadConfig();
const logger = createWorkerLogger(c);
configureRunnerClient(c.REDIS_URL, logger);

const workspacesDir = resolve(c.WORKSPACES_DIR);
const hostWorkspacesDir = resolve(c.HOST_WORKSPACES_DIR ?? c.WORKSPACES_DIR);
if (c.SANDBOX_EGRESS === 'none') {
  logger.warn('SANDBOX_EGRESS=none: 沙盒无网络，HTTP MCP server、平台 /mcp 端点与模型 API 都将不可用');
}

const { db, client } = createDb(c.DATABASE_URL, { max: c.DB_POOL_MAX });
const retain = {
  runDays: c.RETAIN_RUN_DAYS,
  messageDays: c.RETAIN_MESSAGE_DAYS,
  agentVersions: c.RETAIN_AGENT_VERSIONS,
};
await repo.ops.ensureRetentionDefaults(db, retain);

const resolveRuntimeEnvironment = createRuntimeEnvironmentResolver(db);
const sandboxClosing = new AbortController();
const provider = new DockerSandboxProvider({
  memory: c.SANDBOX_MEMORY,
  cpus: c.SANDBOX_CPUS,
  pids: c.SANDBOX_PIDS,
  egress: c.SANDBOX_EGRESS,
  closing: sandboxClosing.signal,
});
const modelProxy = await startWorkerModelProxy(db, c, logger);
const sessionSandboxes = new SessionSandboxes({
  provider,
  idleTimeoutMs: c.SANDBOX_IDLE_TIMEOUT_MS,
  maxActive: c.SANDBOX_MAX_ACTIVE,
  resolveRuntimeEnvironment,
  logger,
  onSessionDestroy: (token) => modelProxy.revokeSessionToken(token),
});
const sessionCleanup = await startSessionCleanupChannel({ redisUrl: c.REDIS_URL, logger, sessions: sessionSandboxes });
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
const judgeConfig = {
  evalJudgeModel: c.EVAL_JUDGE_MODEL,
  summaryModel: c.KNOWLEDGE_SUMMARY_MODEL,
  anthropicBaseUrl: c.ANTHROPIC_BASE_URL,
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
const evalWorker = startRedisWorker({
  queue: S.EVAL_RUNS_QUEUE,
  redisUrl: c.REDIS_URL,
  logger,
  concurrency: 1,
  ...LONG_JOB_LOCK_OPTIONS,
  processor: (signal) => (job) => runEvalJob({ ...base, judgeConfig, job, signal }),
  onFailed: createEvalFailedHandler({ db, logger }),
});

const stopDefaultEnvRetry = await ensureDefaultEnvironmentWithRetry({
  db,
  ensureImage: (img, sig) => provider.ensureImage(img, sig),
  sandboxImage: c.SANDBOX_IMAGE,
  signal: sandboxClosing.signal,
  logger,
});
const knowledgeScheduler = startKnowledgeScheduler(base);
const scheduleScheduler = startScheduleScheduler({ ...base, reconcileMs: c.SCHEDULE_RECONCILE_MS });
const baseSyncDone = syncStaleRuntimeEnvironments({
  ...base,
  sandboxImage: c.SANDBOX_IMAGE,
  signal: sandboxClosing.signal,
});

const trustedHosts = c.KNOWLEDGE_PRIVATE_HOST_ALLOWLIST.split(',')
  .map((h) => h.trim())
  .filter(Boolean);
const [kbRec, kbW, maintW, rteW] = await Promise.all([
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
  }),
  startMaintenanceWorker({ ...base, retain, workspacesDir: c.WORKSPACES_DIR }),
  startRuntimeEnvironmentBuildWorker({ ...base, sandboxImage: c.SANDBOX_IMAGE }),
]);
const ddBuildW = startDataDomainBuildWorker({ ...base, wrenRuntimeUrl: c.WREN_RUNTIME_URL });
const ddEnrichW = startDataDomainEnrichmentWorker({
  ...base,
  enrichModel: c.DATA_DOMAIN_ENRICH_MODEL,
  anthropicBaseUrl: c.ANTHROPIC_BASE_URL,
  wrenRuntimeUrl: c.WREN_RUNTIME_URL,
});
const probeW = registerSandboxProbe({ ...sbxBase, secretKey: c.APP_SECRET_KEY, concurrency: c.AGENT_MAX_CONCURRENT });
const pluginW = registerNativePlugins(sbxBase);
const webhookRec = startWebhookDeliveryReconciler({
  ...base,
  secretKey: c.APP_SECRET_KEY,
  nodeEnv: c.NODE_ENV,
  allowlist: c.WEBHOOK_PRIVATE_HOST_ALLOWLIST,
});
const runRec = startReconciler({
  ...base,
  agentTimeoutMs: c.AGENT_TIMEOUT_MS,
  cleanup: ({ conversationId, sandboxId, runId }) => sessionSandboxes.cleanup(conversationId, sandboxId, runId),
});

const steps: ShutdownStep[] = [
  ['knowledge reconciler', kbRec],
  ['knowledge worker', kbW.close],
  ['maintenance worker', maintW.close],
  ['sandbox probe', probeW.close],
  ['native plugins', pluginW.close],
  ['default runtime environment retry', stopDefaultEnvRetry],
  ['runtime environment builds', rteW.close],
  ['data domain builds', ddBuildW.close],
  ['data domain enrichments', ddEnrichW.close],
  ['data domain build reconciler', startDataDomainBuildReconciler({ db, logger })],
  ['data domain enrichment reconciler', startDataDomainEnrichmentReconciler({ db, logger })],
  ['runtime environment build reconciler', startRuntimeEnvironmentBuildReconciler(base)],
  ['runtime environment base sync', () => baseSyncDone],
  ['knowledge scheduler', () => knowledgeScheduler.close()],
  ['schedule scheduler', () => scheduleScheduler.close()],
  ['webhook delivery reconciler', webhookRec],
  ['reconciler', runRec],
];

installProcessGuards(logger);
await knowledgeScheduler.sync().catch((err) => logger.error({ err }, 'knowledge scheduler sync failed'));
await scheduleScheduler.sync().catch((err) => logger.error({ err }, 'schedule reconcile failed'));

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutting down');
  const code = await runShutdown({
    abort: () => sandboxClosing.abort(),
    logError: (label, err) => logger.error({ err }, `${label} cleanup failed`),
    workers: [
      ['main worker', runWorker.close],
      ['eval worker', evalWorker.close],
    ],
    runsTimeoutMs: WORKER_RUNS_CLOSE_TIMEOUT_MS,
    provider: [
      'sandbox provider',
      () => closeSessionRuntime(sessionCleanup, sessionSandboxes, provider, S.SESSION_CLEANUP_TIMEOUT_MS),
    ],
    steps,
    finalSteps: [
      ['eval queue', closeEvalRunQueue],
      ['shared queue redis', closeSharedQueueConnections],
      ['model proxy', modelProxy.close],
      ['runner client', closeRunnerClient],
    ],
    database: ['postgres connections', () => client.close()],
  });
  logEvent(logger, 'worker stopped', {});
  process.exit(code);
};

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
logEvent(logger, 'worker started', {});
