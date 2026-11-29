import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BUILD_ABORTED_MESSAGE,
  BUILD_LOG_WRITE_FAILED_MESSAGE,
  BUILD_TIMEOUT_MESSAGE,
} from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import {
  errorText,
  RUNTIME_ENVIRONMENT_BUILD_CONCURRENCY,
  RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
  type RuntimeEnvironmentBuildJob,
} from '@agentport/shared';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { startRedisWorker } from '../queue-worker.js';
import { resolveTmpDir } from '../tmp.js';
import { createBuildLogStream, createInMemoryBuildLog } from './build-log-stream.js';
import { detail, lastLine, runDocker, type SpawnFn, spawnDocker } from './command.js';
import { verifyRuntimeEnvironmentImage } from './verify.js';

export const RUNTIME_ENVIRONMENT_BUILD_JOB = 'build';
export const RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS = 30 * 60_000;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;

function repositoryFor(imageRef: string, fallbackRef?: string): string {
  const ref = IMAGE_ID.test(imageRef)
    ? fallbackRef !== undefined && fallbackRef !== '' && !IMAGE_ID.test(fallbackRef)
      ? fallbackRef
      : 'agentport/sandbox'
    : imageRef;
  const at = ref.indexOf('@');
  const name = at === -1 ? ref : ref.slice(0, at);
  const slash = name.lastIndexOf('/');
  const colon = name.lastIndexOf(':');
  return colon > slash ? name.slice(0, colon) : name;
}

/** BuildKit 不接受裸镜像 ID 作为 FROM；用 ID 派生不可变 tag 再传给构建。 */
function immutableBaseTagFor(baseImageRef: string, imageId: string, sandboxImage?: string): string {
  return `${repositoryFor(baseImageRef, sandboxImage)}:runtime-base-${imageId.slice('sha256:'.length, 'sha256:'.length + 12)}`;
}

interface RuntimeEnvironmentBuildSuccess {
  ok: true;
  baseImageId: string;
  imageId: string;
  imageTag: string;
  buildLog: string;
  logTruncated: boolean;
}

interface RuntimeEnvironmentBuildFailure {
  ok: false;
  aborted: boolean;
  error: string;
  buildLog: string;
  logTruncated: boolean;
}

type RuntimeEnvironmentBuildResult =
  | RuntimeEnvironmentBuildSuccess
  | RuntimeEnvironmentBuildFailure;

interface RuntimeEnvironmentBuildInput {
  versionId: string;
  dockerfile: string;
  baseImageId: string;
  sandboxImage?: string | undefined;
  onOutput?: ((chunk: string) => void) | undefined;
  spawn?: SpawnFn | undefined;
  signal?: AbortSignal | undefined;
}

function buildFailure(
  log: ReturnType<typeof createInMemoryBuildLog>,
  error: string,
  aborted: boolean,
): RuntimeEnvironmentBuildFailure {
  return { ok: false, aborted, error, buildLog: log.text(), logTruncated: log.truncated() };
}

async function executeRuntimeEnvironmentBuild(
  input: RuntimeEnvironmentBuildInput,
): Promise<RuntimeEnvironmentBuildResult> {
  const log = createInMemoryBuildLog();
  const spawnFn = input.spawn ?? spawnDocker;
  const { signal } = input;
  const emit = (chunk: string): void => {
    log.append(chunk);
    input.onOutput?.(chunk);
  };
  if (signal?.aborted) return buildFailure(log, BUILD_ABORTED_MESSAGE, true);

  let tempDir: string | undefined;
  try {
    const inspected = await runDocker(
      spawnFn,
      ['image', 'inspect', input.baseImageId, '--format', '{{.Id}}'],
      signal,
      emit,
    );
    if (inspected.aborted) return buildFailure(log, BUILD_ABORTED_MESSAGE, true);
    const baseImageId = inspected.stdout.trim();
    if (inspected.code !== 0 || !IMAGE_ID.test(baseImageId)) {
      return buildFailure(
        log,
        `基座镜像 ${input.baseImageId} 不存在或不可用${detail(inspected.stderr)}`,
        false,
      );
    }
    const baseTag = immutableBaseTagFor(input.baseImageId, baseImageId, input.sandboxImage);
    const tagged = await runDocker(spawnFn, ['tag', baseImageId, baseTag], signal, emit);
    if (tagged.aborted) return buildFailure(log, BUILD_ABORTED_MESSAGE, true);
    if (tagged.code !== 0) {
      return buildFailure(log, `固定基座镜像失败${detail(tagged.stderr)}`, false);
    }

    tempDir = await mkdtemp(join(resolveTmpDir(), 'runtime-env-build-'));
    const iidFile = join(tempDir, 'image.iid');
    await Bun.write(join(tempDir, 'Dockerfile'), input.dockerfile);
    const imageTag = `${repositoryFor(input.baseImageId, input.sandboxImage)}:runtime-env-${input.versionId}`;

    const built = await runDocker(
      spawnFn,
      [
        'buildx',
        'build',
        '--progress',
        'plain',
        '--load',
        '--iidfile',
        iidFile,
        '--build-arg',
        `RUNTIME_BASE_IMAGE=${baseTag}`,
        '--tag',
        imageTag,
        tempDir,
      ],
      signal,
      emit,
    );
    if (built.aborted) return buildFailure(log, BUILD_ABORTED_MESSAGE, true);
    if (built.code !== 0) {
      return buildFailure(
        log,
        lastLine(built.stderr) || lastLine(built.stdout) || `构建失败 (exit ${built.code})`,
        false,
      );
    }

    const imageId = (await Bun.file(iidFile).text()).trim();
    if (!IMAGE_ID.test(imageId)) return buildFailure(log, '构建未产出有效的镜像 ID', false);

    const user = await runDocker(
      spawnFn,
      ['image', 'inspect', imageId, '--format', '{{.Config.User}}'],
      signal,
      emit,
    );
    if (user.aborted) return buildFailure(log, BUILD_ABORTED_MESSAGE, true);
    const configuredUser = user.stdout.trim();
    if (user.code !== 0) {
      return buildFailure(log, `无法检查镜像用户${detail(user.stderr)}`, false);
    }
    if (configuredUser !== 'node' && configuredUser !== '1000' && configuredUser !== '1000:1000') {
      return buildFailure(
        log,
        `镜像默认用户必须是 uid 1000 或 node，实际为 ${configuredUser || '(root)'}`,
        false,
      );
    }

    const verified = await verifyRuntimeEnvironmentImage({
      imageId,
      spawn: spawnFn,
      onOutput: emit,
      ...(signal === undefined ? {} : { signal }),
    });
    if (!verified.ok) return buildFailure(log, verified.error, verified.aborted);

    return {
      ok: true,
      baseImageId,
      imageId,
      imageTag,
      buildLog: log.text(),
      logTruncated: log.truncated(),
    };
  } catch (err) {
    return buildFailure(log, errorText(err), signal?.aborted === true);
  } finally {
    if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

interface RuntimeEnvironmentBuildClaim {
  environmentId: string;
  versionId: string;
  dockerfile: string;
  baseImageId: string;
}

export interface RuntimeEnvironmentBuildStore {
  claimBuild(versionId: string): Promise<RuntimeEnvironmentBuildClaim | null>;
  appendBuildLog(versionId: string, chunk: string): Promise<void>;
  completeBuild(
    versionId: string,
    image: { imageTag: string; imageId: string; baseImageId: string },
  ): Promise<void>;
  failBuild(versionId: string, error: string): Promise<void>;
  publishIfOnlineMatches?: (
    environmentId: string,
    versionId: string,
    expectedOnlineVersionId: string,
  ) => Promise<boolean>;
}

export function createRuntimeEnvironmentBuildStore(db: Database): RuntimeEnvironmentBuildStore {
  return {
    claimBuild: async (versionId) => {
      const version = await repo.runtimeEnvironments.claimRuntimeEnvironmentBuild(db, versionId);
      return version === null
        ? null
        : {
            environmentId: version.environmentId,
            versionId: version.id,
            dockerfile: version.dockerfile,
            baseImageId: version.baseImageId,
          };
    },
    appendBuildLog: (versionId, chunk) =>
      repo.runtimeEnvironments.appendRuntimeEnvironmentBuildLog(db, versionId, chunk),
    completeBuild: async (versionId, image) => {
      await repo.runtimeEnvironments.completeRuntimeEnvironmentBuild(db, versionId, image);
    },
    failBuild: async (versionId, error) => {
      await repo.runtimeEnvironments.failRuntimeEnvironmentBuild(db, versionId, error);
    },
    publishIfOnlineMatches: (environmentId, versionId, expectedOnlineVersionId) =>
      repo.runtimeEnvironments.publishRuntimeEnvironmentVersionIfOnlineMatches(
        db,
        environmentId,
        versionId,
        expectedOnlineVersionId,
      ),
  };
}

interface RuntimeEnvironmentBuildDeps {
  store: RuntimeEnvironmentBuildStore;
  logger: Logger;
  sandboxImage?: string | undefined;
  signal?: AbortSignal | undefined;
  spawn?: SpawnFn | undefined;
  timeoutMs?: number | undefined;
}

function createRuntimeEnvironmentBuildHandler(
  deps: RuntimeEnvironmentBuildDeps,
): (job: Job<RuntimeEnvironmentBuildJob>) => Promise<void> {
  return async (job) => {
    const { versionId } = job.data;
    const claim = await deps.store.claimBuild(versionId);
    if (claim === null) return;

    const timeout = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeout.abort();
    }, deps.timeoutMs ?? RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS);
    const signal =
      deps.signal === undefined ? timeout.signal : AbortSignal.any([timeout.signal, deps.signal]);
    const logStream = createBuildLogStream(deps.store, versionId, deps.logger);
    try {
      const result = await executeRuntimeEnvironmentBuild({
        versionId,
        dockerfile: claim.dockerfile,
        baseImageId: claim.baseImageId,
        ...(deps.sandboxImage === undefined ? {} : { sandboxImage: deps.sandboxImage }),
        onOutput: logStream.append,
        ...(deps.spawn === undefined ? {} : { spawn: deps.spawn }),
        signal,
      });
      let logError: unknown;
      try {
        await logStream.flush();
      } catch (err) {
        logError = err;
        deps.logger.warn({ err, versionId }, 'runtime environment build log flush failed');
      }
      if (result.ok && logError === undefined) {
        await deps.store.completeBuild(versionId, {
          imageTag: result.imageTag,
          imageId: result.imageId,
          baseImageId: result.baseImageId,
        });
        const expectedOnline = job.data.autoPublishIfOnlineVersionId;
        if (expectedOnline !== undefined && deps.store.publishIfOnlineMatches !== undefined) {
          try {
            const published = await deps.store.publishIfOnlineMatches(
              claim.environmentId,
              versionId,
              expectedOnline,
            );
            if (published) {
              deps.logger.info(
                {
                  environmentId: claim.environmentId,
                  versionId,
                  previousOnlineVersionId: expectedOnline,
                },
                'runtime environment auto-published after base image rebuild',
              );
            }
          } catch (err) {
            deps.logger.warn(
              { err, environmentId: claim.environmentId, versionId },
              'runtime environment auto-publish failed',
            );
          }
        }
        return;
      }
      await deps.store.failBuild(
        versionId,
        result.ok
          ? BUILD_LOG_WRITE_FAILED_MESSAGE
          : timedOut
            ? BUILD_TIMEOUT_MESSAGE
            : result.error,
      );
    } finally {
      clearTimeout(timer);
      logStream.close();
    }
  };
}

interface RuntimeEnvironmentBuildWorkerConfig {
  store: RuntimeEnvironmentBuildStore;
  logger: Logger;
  redisUrl: string;
  sandboxImage?: string | undefined;
  spawn?: SpawnFn | undefined;
  timeoutMs?: number | undefined;
  prefix?: string | undefined;
}

export async function startRuntimeEnvironmentBuildWorker(
  config: RuntimeEnvironmentBuildWorkerConfig,
): Promise<{ close: () => Promise<void> }> {
  return startRedisWorker<RuntimeEnvironmentBuildJob>({
    queue: RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
    redisUrl: config.redisUrl,
    logger: config.logger,
    failureMessage: 'runtime environment build job failed',
    concurrency: RUNTIME_ENVIRONMENT_BUILD_CONCURRENCY,
    processor: (signal) =>
      createRuntimeEnvironmentBuildHandler({
        store: config.store,
        logger: config.logger,
        ...(config.sandboxImage === undefined ? {} : { sandboxImage: config.sandboxImage }),
        signal,
        ...(config.spawn === undefined ? {} : { spawn: config.spawn }),
        ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
      }),
    ...(config.prefix === undefined ? {} : { prefix: config.prefix }),
    includeErrorInFailedLog: true,
  });
}
