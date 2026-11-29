import { decryptSecrets } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import type { Logger } from 'pino';
import type { Config } from './config.js';
import {
  startDataDomainBuildReconciler,
  startDataDomainBuildWorker,
} from './data-domains/build.js';
import {
  startDataDomainEnrichmentReconciler,
  startDataDomainEnrichmentWorker,
} from './data-domains/enrich.js';
import { startWebhookDeliveryReconciler } from './integrations/deliver.js';
import { startKnowledgeWorker } from './knowledge/queue.js';
import { startKnowledgeReconciler } from './knowledge/reconcile.js';
import { startKnowledgeScheduler } from './knowledge/scheduler.js';
import { startMaintenanceWorker } from './maintenance.js';
import { registerNativePlugins } from './native-plugins.js';
import {
  createRuntimeEnvironmentBuildStore,
  startRuntimeEnvironmentBuildWorker,
} from './runtime-environments/build.js';
import { startRuntimeEnvironmentBuildReconciler } from './runtime-environments/reconcile.js';
import { runRuntimeEnvironmentBaseSync } from './runtime-environments/sync-base.js';
import { type DockerSandboxProvider, resolveLocalImageId } from './sandbox/docker.js';
import type { RuntimeEnvironmentResolver, SessionSandboxes } from './sandbox/sessions.js';
import { registerSandboxProbe } from './sandbox-probe.js';
import { startReconciler } from './scheduling/reconcile.js';
import { startScheduleScheduler } from './scheduling/scheduler.js';
import type { createShutdownRegistry } from './shutdown.js';

export async function startWorkerSubsystems(input: {
  db: Database;
  config: Config;
  logger: Logger;
  provider: DockerSandboxProvider;
  sessionSandboxes: SessionSandboxes;
  resolveRuntimeEnvironment: RuntimeEnvironmentResolver;
  workspacesDir: string;
  hostWorkspacesDir: string;
  sandboxClosing: AbortController;
  registry: ReturnType<typeof createShutdownRegistry>;
}): Promise<void> {
  const { db, config, logger, provider, sessionSandboxes, registry } = input;
  const addClose = async <T extends { close: () => Promise<unknown> }>(
    label: string,
    p: Promise<T>,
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

  const runtimeEnvironmentBuildStore = createRuntimeEnvironmentBuildStore(db);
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
        resolveRuntimeEnvironment: input.resolveRuntimeEnvironment,
        workspacesDir: input.workspacesDir,
        hostWorkspacesDir: input.hostWorkspacesDir,
        secretKey: config.APP_SECRET_KEY,
        redisUrl: config.REDIS_URL,
        concurrency: config.AGENT_MAX_CONCURRENT,
        closingSignal: input.sandboxClosing.signal,
      }),
    ),
    addClose(
      'native plugins',
      registerNativePlugins({
        provider,
        resolveRuntimeEnvironment: input.resolveRuntimeEnvironment,
        workspacesDir: input.workspacesDir,
        hostWorkspacesDir: input.hostWorkspacesDir,
        logger,
        redisUrl: config.REDIS_URL,
        closingSignal: input.sandboxClosing.signal,
      }),
    ),
    addClose(
      'runtime environment builds',
      startRuntimeEnvironmentBuildWorker({
        store: runtimeEnvironmentBuildStore,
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
        signal: input.sandboxClosing.signal,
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
    startRuntimeEnvironmentBuildReconciler({
      store: {
        ...runtimeEnvironmentBuildStore,
        listPendingBuilds: () => repo.runtimeEnvironments.listPendingRuntimeEnvironmentBuilds(db),
      },
      logger,
      redisUrl: config.REDIS_URL,
    }),
  );
  const baseSyncDone = runRuntimeEnvironmentBaseSync({
    db,
    redisUrl: config.REDIS_URL,
    sandboxImage: config.SANDBOX_IMAGE,
    resolveImageId: resolveLocalImageId,
    logger,
    signal: input.sandboxClosing.signal,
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

  const knowledgeScheduler = startKnowledgeScheduler({ db, logger, redisUrl: config.REDIS_URL });
  registry.addStep('knowledge scheduler', () => knowledgeScheduler.close());
  await knowledgeScheduler.sync().catch((err: unknown) => {
    logger.error({ err }, 'knowledge scheduler sync failed');
  });

  const scheduleScheduler = startScheduleScheduler({
    db,
    logger,
    redisUrl: config.REDIS_URL,
    reconcileMs: config.SCHEDULE_RECONCILE_MS,
  });
  registry.addStep('schedule scheduler', () => scheduleScheduler.close());
  await scheduleScheduler.sync().catch((err: unknown) => {
    logger.error({ err }, 'schedule reconcile failed');
  });
}
