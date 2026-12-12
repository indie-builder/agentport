import { BUILD_ENQUEUE_FAILED_MESSAGE, BUILD_TIMEOUT_MESSAGE } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { startQueueReconciler, withQueue } from '../queue-worker.js';
import { resolveLocalImageId } from '../sandbox/docker.js';
import type { RuntimeEnvironmentResolver } from '../sandbox/sessions.js';
import { RUNTIME_ENVIRONMENT_BUILD_JOB, RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS } from './build.js';

const [DEFAULT_RETRY_MS, RECONCILE_MS, BUILDING_GRACE_MS] = [60_000, 5 * 60_000, 5 * 60_000];
const QUEUED_STALE_MS = 2 * RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS;
const BUILD_LOST_ERROR = 'runtime environment build worker lost track of this build';

export const createRuntimeEnvironmentResolver =
  (db: Database): RuntimeEnvironmentResolver =>
  async (environmentId, versionId) => {
    const resolved =
      versionId === null ? null : await repo.platform.resolveOnlineRuntimeEnvironment(db, environmentId, versionId);
    if (!resolved) {
      throw new Error(
        environmentId === null
          ? '平台默认运行环境还没有可用的线上版本，无法创建沙盒'
          : `运行环境 ${environmentId} 没有可用的线上版本，无法创建沙盒`,
      );
    }
    return resolved;
  };

export async function ensureDefaultEnvironmentWithRetry(deps: {
  db: Database;
  ensureImage: (image: string, signal: AbortSignal) => Promise<void>;
  sandboxImage: string;
  signal: AbortSignal;
  logger: Logger;
}): Promise<() => Promise<void>> {
  const ensureOnce = async () => {
    if ((await repo.platform.getDefaultRuntimeEnvironment(deps.db)) === null) {
      await deps.ensureImage(deps.sandboxImage, deps.signal);
      const imageId = await resolveLocalImageId(deps.sandboxImage);
      if (imageId === null) throw new Error(`sandbox image ${deps.sandboxImage} is not present locally after pull`);
      await repo.platform.ensureDefaultRuntimeEnvironment(deps.db, { imageTag: deps.sandboxImage, imageId });
      deps.logger.info({ image: deps.sandboxImage, imageId }, 'default runtime environment registered');
    }
    await repo.agents.publishDefaultAgentIfNeeded(deps.db);
  };

  try {
    await ensureOnce();
    return async () => undefined;
  } catch (err) {
    deps.logger.error(
      { err, image: deps.sandboxImage },
      'default runtime environment registration failed; sandbox creation will fail until it succeeds; retrying',
    );
  }

  let [timer, running, stopped] = [undefined as NodeJS.Timeout | undefined, Promise.resolve(), false];
  const attempt = () => {
    if (stopped || deps.signal.aborted) return;
    running = ensureOnce().catch((err: unknown) => {
      deps.logger.error({ err, image: deps.sandboxImage }, 'default runtime environment registration failed; retrying');
      if (stopped || deps.signal.aborted) return;
      timer = setTimeout(attempt, DEFAULT_RETRY_MS);
      timer.unref();
    });
  };
  timer = setTimeout(attempt, DEFAULT_RETRY_MS);
  timer.unref();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await running;
  };
}

export async function syncStaleRuntimeEnvironments(deps: {
  db: Database;
  redisUrl: string;
  sandboxImage: string;
  logger: Logger;
  signal: AbortSignal;
}) {
  if (deps.signal.aborted) return;
  await withQueue<S.RuntimeEnvironmentBuildJob, void>(
    deps.redisUrl,
    S.RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
    async (queue) => {
      try {
        const baseId = await resolveLocalImageId(deps.sandboxImage);
        if (deps.signal.aborted) return;
        if (baseId === null) {
          deps.logger.warn(
            { sandboxImage: deps.sandboxImage },
            'sandbox image not found locally; skipping runtime environment base sync',
          );
          return;
        }
        for (const env of await repo.platform.listStaleOnlineRuntimeEnvironments(deps.db, baseId, deps.sandboxImage)) {
          if (deps.signal.aborted) break;
          const ver = await repo.platform.enqueueRuntimeEnvironmentBuild(deps.db, env.environmentId, baseId);
          if (!ver) continue;
          try {
            await queue.add(
              RUNTIME_ENVIRONMENT_BUILD_JOB,
              { versionId: ver.id, autoPublishIfOnlineVersionId: env.onlineVersionId },
              S.runtimeBuildEnqueueOptions(ver.id),
            );
            deps.logger.info(
              {
                environmentId: env.environmentId,
                environmentName: env.environmentName,
                versionId: ver.id,
                previousOnlineVersionId: env.onlineVersionId,
                previousBaseImageId: env.onlineBaseImageId,
                currentBaseImageId: baseId,
              },
              'queued stale runtime environment rebuild',
            );
          } catch (err) {
            await repo.platform
              .failRuntimeEnvironmentBuild(deps.db, ver.id, BUILD_ENQUEUE_FAILED_MESSAGE)
              .catch(() => undefined);
            deps.logger.warn(
              { err, environmentId: env.environmentId, versionId: ver.id },
              'failed to enqueue stale runtime environment rebuild',
            );
          }
        }
      } catch (err) {
        deps.logger.warn({ err }, 'runtime environment base sync failed');
      }
    },
    (err) => deps.logger.warn({ err }, 'runtime environment base sync queue connection failed'),
  );
}

export const runtimeBuildReenqueuePayload = (
  versionId: string,
  existingData?: Partial<S.RuntimeEnvironmentBuildJob> | null,
): S.RuntimeEnvironmentBuildJob => ({
  versionId,
  ...(existingData?.autoPublishIfOnlineVersionId !== undefined
    ? { autoPublishIfOnlineVersionId: existingData.autoPublishIfOnlineVersionId }
    : {}),
});

export const startRuntimeEnvironmentBuildReconciler = (input: { db: Database; logger: Logger; redisUrl: string }) =>
  startQueueReconciler<S.RuntimeEnvironmentBuildJob>({
    redisUrl: input.redisUrl,
    queue: S.RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
    intervalMs: RECONCILE_MS,
    logger: input.logger,
    label: 'runtime environment build',
    tick: async (queue) => {
      const now = Date.now();
      for (const row of await repo.platform.listPendingRuntimeEnvironmentBuilds(input.db)) {
        if (row.status === 'building' && now - (row.startedAt ?? row.createdAt).getTime() < BUILDING_GRACE_MS) continue;
        const existing = await queue
          .getJob(row.id)
          .then(async (job) => ({ job, state: job ? await job.getState() : null }))
          .catch(() => undefined);
        if (existing === undefined) continue;
        const { job, state } = existing;
        if (row.status === 'building') {
          const timedOut = row.startedAt !== null && now - row.startedAt.getTime() > QUEUED_STALE_MS;
          if (!timedOut && state === 'active') continue;
          const error = timedOut ? BUILD_TIMEOUT_MESSAGE : BUILD_LOST_ERROR;
          await repo.platform.failRuntimeEnvironmentBuild(input.db, row.id, error);
          input.logger.warn({ versionId: row.id, error }, 'runtime environment build reconciled as failed');
          continue;
        }
        if (state === 'active') continue;
        if (state !== null && S.isActiveJobState(state)) {
          if (now - row.createdAt.getTime() > QUEUED_STALE_MS) {
            await repo.platform.failRuntimeEnvironmentBuild(input.db, row.id, '构建排队超时');
            input.logger.warn({ versionId: row.id }, 'stale queued runtime environment build reconciled as failed');
          }
          continue;
        }
        try {
          const payload = runtimeBuildReenqueuePayload(row.id, job?.data);
          if (state !== null) await queue.remove(row.id).catch(() => undefined);
          await queue.add(RUNTIME_ENVIRONMENT_BUILD_JOB, payload, S.runtimeBuildEnqueueOptions(row.id));
          input.logger.warn(
            {
              versionId: row.id,
              ...(payload.autoPublishIfOnlineVersionId
                ? { autoPublishIfOnlineVersionId: payload.autoPublishIfOnlineVersionId }
                : {}),
            },
            'runtime environment build re-enqueued',
          );
        } catch (err) {
          input.logger.warn({ err, versionId: row.id }, 'runtime environment build re-enqueue failed');
        }
      }
    },
  });
