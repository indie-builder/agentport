import { BUILD_ENQUEUE_FAILED_MESSAGE, BUILD_TIMEOUT_MESSAGE } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import {
  isActiveJobState,
  RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
  type RuntimeEnvironmentBuildJob,
  runtimeBuildEnqueueOptions,
} from '@agentport/shared';
import { createBunRedisClient, Queue } from 'bullmq';
import { RedisClient } from 'bun';
import type { Logger } from 'pino';
import { queueState, startQueueReconciler } from '../queue-runtime.js';
import type { RuntimeEnvironmentResolver } from '../sandbox/sessions.js';
import { RUNTIME_ENVIRONMENT_BUILD_JOB, RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS } from './build.js';

const RECONCILE_MS = 5 * 60_000;
const BUILDING_GRACE_MS = 5 * 60_000;
const QUEUED_STALE_MS = 2 * RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS;
const RUNTIME_ENVIRONMENT_BUILD_LOST_ERROR =
  'runtime environment build worker lost track of this build';

async function reconcileRuntimeEnvironmentBuilds(
  db: Database,
  logger: Logger,
  queue: Queue<{ versionId: string }>,
  now: number = Date.now(),
): Promise<void> {
  for (const row of await repo.runtimeEnvironments.listPendingRuntimeEnvironmentBuilds(db)) {
    if (
      row.status === 'building' &&
      now - (row.startedAt ?? row.createdAt).getTime() < BUILDING_GRACE_MS
    )
      continue;
    const state = await queueState(queue, row.id).catch(() => undefined);
    if (state === undefined) continue;
    if (row.status === 'building') {
      const timedOut =
        row.startedAt !== null &&
        now - row.startedAt.getTime() > 2 * RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS;
      if (!timedOut && state === 'active') continue;
      const error = timedOut ? BUILD_TIMEOUT_MESSAGE : RUNTIME_ENVIRONMENT_BUILD_LOST_ERROR;
      await repo.runtimeEnvironments.failRuntimeEnvironmentBuild(db, row.id, error);
      logger.warn({ versionId: row.id, error }, 'runtime environment build reconciled as failed');
      continue;
    }
    if (state === 'active') continue;
    if (state !== null && isActiveJobState(state)) {
      if (now - row.createdAt.getTime() > QUEUED_STALE_MS) {
        await repo.runtimeEnvironments.failRuntimeEnvironmentBuild(db, row.id, '构建排队超时');
        logger.warn(
          { versionId: row.id },
          'stale queued runtime environment build reconciled as failed',
        );
      }
      continue;
    }
    try {
      if (state !== null) await queue.remove(row.id).catch(() => undefined);
      await queue.add(
        RUNTIME_ENVIRONMENT_BUILD_JOB,
        { versionId: row.id },
        runtimeBuildEnqueueOptions(row.id),
      );
      logger.warn({ versionId: row.id }, 'runtime environment build re-enqueued');
    } catch (err) {
      logger.warn({ err, versionId: row.id }, 'runtime environment build re-enqueue failed');
    }
  }
}

export function startRuntimeEnvironmentBuildReconciler(input: {
  db: Database;
  logger: Logger;
  redisUrl: string;
  prefix?: string;
}): () => Promise<void> {
  return startQueueReconciler<{ buildQueue: Queue<{ versionId: string }> }>({
    redisUrl: input.redisUrl,
    logger: input.logger,
    intervalMs: RECONCILE_MS,
    ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
    queues: {
      buildQueue: {
        name: RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
        errorMessage: 'runtime environment build queue connection failed',
      },
    },
    run: ({ buildQueue }) =>
      reconcileRuntimeEnvironmentBuilds(input.db, input.logger, buildQueue).catch((err: unknown) =>
        input.logger.error({ err }, 'runtime environment build reconcile failed'),
      ),
  });
}

export function createRuntimeEnvironmentResolver(db: Database): RuntimeEnvironmentResolver {
  return async (environmentId, versionId) => {
    const resolved =
      versionId === null
        ? null
        : versionId === undefined
          ? await repo.runtimeEnvironments.resolveOnlineRuntimeEnvironment(db, environmentId)
          : await repo.runtimeEnvironments.resolveOnlineRuntimeEnvironment(
              db,
              environmentId,
              versionId,
            );
    if (resolved === null) {
      throw new Error(
        environmentId === null
          ? '平台默认运行环境还没有可用的线上版本，无法创建沙盒'
          : `运行环境 ${environmentId} 没有可用的线上版本，无法创建沙盒`,
      );
    }
    return resolved;
  };
}

export async function initDefaultEnvironment(input: {
  db: Database;
  ensureImage: (image: string, signal: AbortSignal) => Promise<void>;
  resolveImageId: (image: string) => Promise<string | null>;
  sandboxImage: string;
  signal: AbortSignal;
  logger: Logger;
}): Promise<(() => Promise<void>) | undefined> {
  const ensure = async (): Promise<'exists' | 'registered'> => {
    if ((await repo.runtimeEnvironments.getDefaultRuntimeEnvironment(input.db)) !== null) {
      await repo.agents.publishDefaultAgentIfNeeded(input.db);
      return 'exists';
    }
    await input.ensureImage(input.sandboxImage, input.signal);
    const imageId = await input.resolveImageId(input.sandboxImage);
    if (imageId === null)
      throw new Error(`sandbox image ${input.sandboxImage} is not present locally after pull`);
    await repo.runtimeEnvironments.ensureDefaultRuntimeEnvironment(input.db, {
      imageTag: input.sandboxImage,
      imageId,
    });
    await repo.agents.publishDefaultAgentIfNeeded(input.db);
    input.logger.info(
      { image: input.sandboxImage, imageId },
      'default runtime environment registered',
    );
    return 'registered';
  };
  try {
    await ensure();
    return undefined;
  } catch (err) {
    input.logger.error(
      { err, image: input.sandboxImage },
      'default runtime environment registration failed; sandbox creation will fail until it succeeds; retrying',
    );
    let timer: NodeJS.Timeout | undefined;
    let pendingAttempt: Promise<void> = Promise.resolve();
    let stopped = false;
    const attempt = (): void => {
      if (stopped || input.signal.aborted) return;
      pendingAttempt = ensure().then(
        () => undefined,
        (retryErr: unknown) => {
          input.logger.error(
            { err: retryErr, image: input.sandboxImage },
            'default runtime environment registration failed; retrying',
          );
          if (stopped || input.signal.aborted) return;
          timer = setTimeout(attempt, 60_000);
          timer.unref();
        },
      );
    };
    timer = setTimeout(attempt, 60_000);
    timer.unref();
    return async () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await pendingAttempt;
    };
  }
}

export async function runRuntimeEnvironmentBaseSync(input: {
  db: Database;
  redisUrl: string;
  sandboxImage: string;
  resolveImageId: (image: string) => Promise<string | null>;
  logger: Logger;
  signal: AbortSignal;
}): Promise<void> {
  if (input.signal.aborted) return;
  const connection = createBunRedisClient(new RedisClient(input.redisUrl));
  const queue = new Queue<RuntimeEnvironmentBuildJob>(RUNTIME_ENVIRONMENT_BUILDS_QUEUE, {
    connection,
  });
  queue.on('error', () =>
    input.logger.warn('runtime environment base sync queue connection failed'),
  );
  try {
    const currentBaseImageId = await input.resolveImageId(input.sandboxImage);
    if (input.signal.aborted) return;
    if (currentBaseImageId === null) {
      input.logger.warn(
        { sandboxImage: input.sandboxImage },
        'sandbox image not found locally; skipping runtime environment base sync',
      );
      return;
    }
    for (const env of await repo.runtimeEnvironments.listStaleOnlineRuntimeEnvironments(
      input.db,
      currentBaseImageId,
      input.sandboxImage,
    )) {
      if (input.signal.aborted) break;
      const version = await repo.runtimeEnvironments.enqueueRuntimeEnvironmentBuild(
        input.db,
        env.environmentId,
        currentBaseImageId,
      );
      if (version === null) continue;
      try {
        await queue.add(
          RUNTIME_ENVIRONMENT_BUILD_JOB,
          { versionId: version.id, autoPublishIfOnlineVersionId: env.onlineVersionId },
          runtimeBuildEnqueueOptions(version.id),
        );
        input.logger.info(
          {
            environmentId: env.environmentId,
            environmentName: env.environmentName,
            versionId: version.id,
            previousOnlineVersionId: env.onlineVersionId,
            previousBaseImageId: env.onlineBaseImageId,
            currentBaseImageId,
          },
          'queued stale runtime environment rebuild',
        );
      } catch (err) {
        await repo.runtimeEnvironments
          .failRuntimeEnvironmentBuild(input.db, version.id, BUILD_ENQUEUE_FAILED_MESSAGE)
          .catch(() => undefined);
        input.logger.warn(
          { err, environmentId: env.environmentId, versionId: version.id },
          'failed to enqueue stale runtime environment rebuild',
        );
      }
    }
  } catch (err) {
    input.logger.warn({ err }, 'runtime environment base sync failed');
  } finally {
    await queue.close().catch(() => undefined);
    await connection.quit().catch(() => undefined);
  }
}
