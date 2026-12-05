import { BUILD_ENQUEUE_FAILED_MESSAGE, BUILD_TIMEOUT_MESSAGE } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Logger } from 'pino';
import { startIntervalTicker } from '../interval-ticker.js';
import { queueState } from '../queue-state.js';
import { openQueue, withQueue } from '../queue-worker.js';
import { resolveLocalImageId } from '../sandbox/docker.js';
import type { RuntimeEnvironmentResolver } from '../sandbox/sessions.js';
import { RUNTIME_ENVIRONMENT_BUILD_JOB, RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS } from './build.js';

const DEFAULT_RETRY_MS = 60_000;
const RECONCILE_MS = 5 * 60_000;
const BUILDING_GRACE_MS = 5 * 60_000;
const QUEUED_STALE_MS = 2 * RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS;
const BUILD_LOST_ERROR = 'runtime environment build worker lost track of this build';

export const createRuntimeEnvironmentResolver =
  (db: Database): RuntimeEnvironmentResolver =>
  async (environmentId, versionId) => {
    const resolved =
      versionId === null
        ? null
        : await repo.platform.resolveOnlineRuntimeEnvironment(db, environmentId, versionId);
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
    if ((await repo.platform.getDefaultRuntimeEnvironment(deps.db)) !== null) {
      return void (await repo.agents.publishDefaultAgentIfNeeded(deps.db));
    }
    await deps.ensureImage(deps.sandboxImage, deps.signal);
    const imageId = await resolveLocalImageId(deps.sandboxImage);
    if (imageId === null)
      throw new Error(`sandbox image ${deps.sandboxImage} is not present locally after pull`);
    await repo.platform.ensureDefaultRuntimeEnvironment(deps.db, {
      imageTag: deps.sandboxImage,
      imageId,
    });
    await repo.agents.publishDefaultAgentIfNeeded(deps.db);
    deps.logger.info(
      { image: deps.sandboxImage, imageId },
      'default runtime environment registered',
    );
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

  let timer: NodeJS.Timeout | undefined;
  let running = Promise.resolve();
  let stopped = false;
  const attempt = () => {
    if (stopped || deps.signal.aborted) return;
    running = ensureOnce().catch((err: unknown) => {
      deps.logger.error(
        { err, image: deps.sandboxImage },
        'default runtime environment registration failed; retrying',
      );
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
          return void deps.logger.warn(
            { sandboxImage: deps.sandboxImage },
            'sandbox image not found locally; skipping runtime environment base sync',
          );
        }
        for (const env of await repo.platform.listStaleOnlineRuntimeEnvironments(
          deps.db,
          baseId,
          deps.sandboxImage,
        )) {
          if (deps.signal.aborted) break;
          const ver = await repo.platform.enqueueRuntimeEnvironmentBuild(
            deps.db,
            env.environmentId,
            baseId,
          );
          if (!ver) continue;
          try {
            await queue.add(
              RUNTIME_ENVIRONMENT_BUILD_JOB,
              { versionId: ver.id, autoPublishIfOnlineVersionId: env.onlineVersionId },
              S.runtimeBuildEnqueueOptions(ver.id),
            );
            const meta = {
              environmentId: env.environmentId,
              environmentName: env.environmentName,
              versionId: ver.id,
              previousOnlineVersionId: env.onlineVersionId,
              previousBaseImageId: env.onlineBaseImageId,
              currentBaseImageId: baseId,
            };
            deps.logger.info(meta, 'queued stale runtime environment rebuild');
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
    () => deps.logger.warn('runtime environment base sync queue connection failed'),
  );
}

export function startRuntimeEnvironmentBuildReconciler(input: {
  db: Database;
  logger: Logger;
  redisUrl: string;
}) {
  const qh = openQueue<{ versionId: string }>(input.redisUrl, S.RUNTIME_ENVIRONMENT_BUILDS_QUEUE, {
    onError: () => input.logger.warn('runtime environment build queue connection failed'),
  });
  const tick = async () => {
    const now = Date.now();
    for (const row of await repo.platform.listPendingRuntimeEnvironmentBuilds(input.db)) {
      if (
        row.status === 'building' &&
        now - (row.startedAt ?? row.createdAt).getTime() < BUILDING_GRACE_MS
      )
        continue;
      const state = await queueState(qh.queue, row.id).catch(() => undefined);
      if (state === undefined) continue;
      if (row.status === 'building') {
        const timedOut =
          row.startedAt !== null &&
          now - row.startedAt.getTime() > 2 * RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS;
        if (!timedOut && state === 'active') continue;
        const error = timedOut ? BUILD_TIMEOUT_MESSAGE : BUILD_LOST_ERROR;
        await repo.platform.failRuntimeEnvironmentBuild(input.db, row.id, error);
        input.logger.warn(
          { versionId: row.id, error },
          'runtime environment build reconciled as failed',
        );
        continue;
      }
      if (state === 'active') continue;
      if (state !== null && S.isActiveJobState(state)) {
        if (now - row.createdAt.getTime() > QUEUED_STALE_MS) {
          await repo.platform.failRuntimeEnvironmentBuild(input.db, row.id, '构建排队超时');
          input.logger.warn(
            { versionId: row.id },
            'stale queued runtime environment build reconciled as failed',
          );
        }
        continue;
      }
      try {
        if (state !== null) await qh.queue.remove(row.id).catch(() => undefined);
        await qh.queue.add(
          RUNTIME_ENVIRONMENT_BUILD_JOB,
          { versionId: row.id },
          S.runtimeBuildEnqueueOptions(row.id),
        );
        input.logger.warn({ versionId: row.id }, 'runtime environment build re-enqueued');
      } catch (err) {
        input.logger.warn(
          { err, versionId: row.id },
          'runtime environment build re-enqueue failed',
        );
      }
    }
  };
  const stopTicker = startIntervalTicker(
    () =>
      tick().catch((err: unknown) =>
        input.logger.error({ err }, 'runtime environment build reconcile failed'),
      ),
    RECONCILE_MS,
  );
  return async () => {
    await stopTicker();
    await qh.close();
  };
}
