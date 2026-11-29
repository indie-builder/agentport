import { resolve } from 'node:path';
import { installProcessGuards } from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import { createDb, repo } from '@agentport/db';
import { EVAL_RUNS_QUEUE, RUNS_QUEUE, SESSION_CLEANUP_TIMEOUT_MS } from '@agentport/shared';
import { createBunRedisClient, Worker } from 'bullmq';
import { RedisClient } from 'bun';
import { loadConfig } from './config.js';
import { runEvalJob } from './eval-job.js';
import { closeEvalRunQueue } from './eval-runner.js';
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
import { createWorkerLogger } from './logger.js';
import { closeRunnerClient, configureRunnerClient } from './runner-client.js';
import { runAgentJob } from './runs/execute.js';
import { createWorkspaceAssembly } from './runs/workspace-assembly.js';
import { initDefaultEnvironment } from './runtime-environments/default.js';
import { createRuntimeEnvironmentResolver } from './runtime-environments/resolve.js';
import { DockerSandboxProvider, resolveLocalImageId } from './sandbox/docker.js';
import { closeSessionRuntime, startSessionCleanupChannel } from './sandbox/session-cleanup.js';
import { SessionSandboxes } from './sandbox/sessions.js';
import { sweepStaleWorkspaces } from './session-workspace.js';
import { createShutdownRegistry, runShutdown } from './shutdown.js';
import { startWorkerSubsystems } from './subsystems.js';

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
const resolveRuntimeEnvironment = createRuntimeEnvironmentResolver((environmentId, versionId) =>
  repo.runtimeEnvironments.resolveOnlineRuntimeEnvironment(db, environmentId, versionId),
);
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

await startWorkerSubsystems({
  db,
  config,
  logger,
  provider,
  sessionSandboxes,
  resolveRuntimeEnvironment,
  workspacesDir,
  hostWorkspacesDir,
  sandboxClosing,
  registry,
});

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
