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
  RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT,
  RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
  type RuntimeEnvironmentBuildJob,
} from '@agentport/shared';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { resolveTmpDir } from '../one-shot-sdk.js';
import { startRedisWorker } from '../queue-runtime.js';
import {
  dockerHardeningArgs,
  runDockerProcess,
  type SpawnFn,
  spawnDocker,
} from '../sandbox/provider.js';

export const RUNTIME_ENVIRONMENT_BUILD_JOB = 'build';
export const RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS = 30 * 60_000;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const ERROR_DETAIL_LIMIT = 1_000;

const VERIFY_SCRIPT = `
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const fail = (m) => { console.error('verify: ' + m); process.exit(1); };
const tail = (t) => { const v = String(t || '').replace(/\\s+/g, ' ').trim(); return v.length > 600 ? '…' + v.slice(-600) : v; };
const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', input: '', timeout: 20000 });
if (process.getuid() !== 1000) fail('expected uid 1000, got ' + process.getuid());
for (const n of ['runner', 'session-supervisor', 'probe', 'native-plugins']) {
  const p = '/app/dist/' + n + '.js';
  if (!fs.existsSync(p)) fail('missing artifact: ' + p);
}
try { fs.writeFileSync('/app/.runtime-env-check', ''); fail('/app is writable'); } catch (e) { if (String(e.message).includes('/app is writable')) throw e; }
const bash = run('sh', ['-c', 'command -v bash']);
if (bash.status !== 0 || bash.stdout.trim() === '') fail('bash is not available on PATH' + (tail(bash.stderr) ? ': ' + tail(bash.stderr) : ''));
const sup = run(process.execPath, ['/app/dist/session-supervisor.js']);
if (sup.status !== 0) fail('session-supervisor exited ' + sup.status + ': ' + tail(sup.stderr));
if (!sup.stdout.includes('"type":"ready"')) fail('session-supervisor did not emit ready: ' + tail(sup.stdout + sup.stderr));
for (const [name, msg] of [['probe', 'stdin closed before the probe task arrived'], ['native-plugins', 'stdin closed before the native plugin task arrived']]) {
  const res = run(process.execPath, ['/app/dist/' + name + '.js']);
  if (res.status !== 0 || !res.stdout.includes('"ok":false') || !res.stdout.includes(msg)) fail(name + ' entry failed before reaching its protocol: ' + tail(res.stdout + res.stderr));
}
const runner = run(process.execPath, ['/app/dist/runner.js']);
if (!(runner.stdout + runner.stderr).includes('stdin closed before task JSON arrived')) fail('runner failed to load: ' + tail(runner.stdout + runner.stderr));
const base = require('node:module').createRequire('/app/packages/sandbox/package.json');
const sdk = require('node:module').createRequire(base.resolve('@anthropic-ai/claude-agent-sdk'));
const cli = sdk.resolve('@anthropic-ai/claude-agent-sdk-linux-' + process.arch + '-musl/claude');
if (!(fs.statSync(cli).mode & 0o111)) fail('SDK native CLI is not executable: ' + cli);
const ver = spawnSync(cli, ['--version'], { encoding: 'utf8', input: '', timeout: 20000, env: Object.assign({}, process.env, { HOME: '/tmp' }) });
if (ver.status !== 0 || ver.stdout.trim() === '') fail('SDK native CLI --version failed: ' + tail(ver.stdout + ver.stderr));
process.stdout.write('verify: ok\\n');
`;

function lastLine(text: string, maxLen?: number): string {
  const line =
    text
      .split('\n')
      .map((v) => v.trim())
      .filter(Boolean)
      .at(-1) ?? '';
  return maxLen !== undefined && line.length > maxLen ? `…${line.slice(-maxLen)}` : line;
}

const detail = (stderr: string, maxLen?: number) => {
  const line = lastLine(stderr, maxLen);
  return line === '' ? '' : `: ${line}`;
};

const runDocker = (
  spawnFn: SpawnFn,
  args: string[],
  signal: AbortSignal | undefined,
  onOutput?: (chunk: string) => void,
) =>
  runDockerProcess({
    args,
    spawn: spawnFn,
    tailLimit: RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT,
    signal,
    onOutput,
  });

function createBuildLogStream(db: Database, versionId: string, logger: Logger) {
  let pending = '';
  let appendError: unknown;
  let draining: Promise<void> | null = null;
  const drain = (): Promise<void> => {
    if (draining !== null) return draining;
    if (pending === '') return Promise.resolve();
    const owned = Promise.resolve()
      .then(async () => {
        while (pending !== '') {
          const chunk = pending;
          pending = '';
          await repo.runtimeEnvironments.appendRuntimeEnvironmentBuildLog(db, versionId, chunk);
        }
      })
      .catch((err) => {
        if (appendError === undefined) {
          appendError = err;
          logger.warn({ err, versionId }, 'runtime environment build log append failed');
        }
      })
      .finally(() => {
        draining = null;
      });
    draining = owned;
    return owned;
  };
  const timer = setInterval(() => void drain(), 1_000);
  timer.unref();
  return {
    append: (chunk: string) => {
      pending += chunk;
      if (pending.length >= 16 * 1024) void drain();
    },
    flush: async () => {
      while (draining !== null || pending !== '') await drain();
      if (appendError !== undefined) throw appendError;
    },
    close: () => clearInterval(timer),
  };
}

async function verifyRuntimeEnvironmentImage(
  imageId: string,
  spawnFn: SpawnFn,
  signal: AbortSignal | undefined,
  onOutput?: (chunk: string) => void,
): Promise<{ ok: true } | { ok: false; aborted: boolean; error: string }> {
  if (signal?.aborted) return { ok: false, aborted: true, error: '校验已中断' };
  try {
    // 拒绝镜像声明的任何容器卷：VOLUME /app/dist 会让只读根文件系统变成可写匿名卷，绕过隔离前提。
    const inspected = await runDocker(
      spawnFn,
      ['image', 'inspect', imageId, '--format', '{{json .Config.Volumes}}'],
      signal,
      onOutput,
    );
    if (inspected.aborted) return { ok: false, aborted: true, error: '校验已中断' };
    if (inspected.code !== 0)
      return {
        ok: false,
        aborted: false,
        error: `无法检查镜像卷声明${detail(inspected.stderr, ERROR_DETAIL_LIMIT)}`,
      };
    const volumes = inspected.stdout.trim();
    if (volumes !== '' && volumes !== 'null' && volumes !== '{}') {
      return {
        ok: false,
        aborted: false,
        error: `镜像声明了容器卷 ${volumes}；可写挂载必须由平台提供，镜像不能自带卷`,
      };
    }
    const verified = await runDocker(
      spawnFn,
      [
        'run',
        '--rm',
        '--network',
        'none',
        ...dockerHardeningArgs({ mountConfigTmpfs: true }),
        '--entrypoint',
        'bun',
        imageId,
        '-e',
        VERIFY_SCRIPT,
      ],
      signal,
      onOutput,
    );
    if (verified.aborted) return { ok: false, aborted: true, error: '校验已中断' };
    if (verified.code !== 0) {
      return {
        ok: false,
        aborted: false,
        error: `产物验证失败${detail(verified.stderr, ERROR_DETAIL_LIMIT) || detail(verified.stdout, ERROR_DETAIL_LIMIT)}`,
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, aborted: signal?.aborted === true, error: errorText(err) };
  }
}

function repositoryFor(imageRef: string, fallbackRef?: string): string {
  const ref = IMAGE_ID.test(imageRef)
    ? fallbackRef && !IMAGE_ID.test(fallbackRef)
      ? fallbackRef
      : 'agentport/sandbox'
    : imageRef;
  const name = ref.split('@', 1)[0] ?? ref;
  const slash = name.lastIndexOf('/');
  const colon = name.lastIndexOf(':');
  return colon > slash ? name.slice(0, colon) : name;
}

async function executeRuntimeEnvironmentBuild(input: {
  versionId: string;
  dockerfile: string;
  baseImageId: string;
  sandboxImage?: string | undefined;
  onOutput?: ((chunk: string) => void) | undefined;
  spawn?: SpawnFn | undefined;
  signal?: AbortSignal | undefined;
}): Promise<
  | {
      ok: true;
      baseImageId: string;
      imageId: string;
      imageTag: string;
      buildLog: string;
      logTruncated: boolean;
    }
  | { ok: false; aborted: boolean; error: string; buildLog: string; logTruncated: boolean }
> {
  let logText = '';
  let truncated = false;
  const spawnFn = input.spawn ?? spawnDocker;
  const { signal } = input;
  const emit = (chunk: string) => {
    const next = logText + chunk;
    if (next.length > RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT) {
      logText = next.slice(next.length - RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT);
      truncated = true;
    } else logText = next;
    input.onOutput?.(chunk);
  };
  const fail = (error: string, aborted = false) => ({
    ok: false as const,
    aborted,
    error,
    buildLog: logText,
    logTruncated: truncated,
  });
  if (signal?.aborted) return fail(BUILD_ABORTED_MESSAGE, true);

  let tempDir: string | undefined;
  try {
    const inspected = await runDocker(
      spawnFn,
      ['image', 'inspect', input.baseImageId, '--format', '{{.Id}}'],
      signal,
      emit,
    );
    if (inspected.aborted) return fail(BUILD_ABORTED_MESSAGE, true);
    const baseImageId = inspected.stdout.trim();
    if (inspected.code !== 0 || !IMAGE_ID.test(baseImageId))
      return fail(`基座镜像 ${input.baseImageId} 不存在或不可用${detail(inspected.stderr)}`);
    const repoName = repositoryFor(input.baseImageId, input.sandboxImage);
    /** BuildKit 不接受裸镜像 ID 作为 FROM；用 ID 派生不可变 tag 再传给构建。 */
    const baseTag = `${repoName}:runtime-base-${baseImageId.slice('sha256:'.length, 'sha256:'.length + 12)}`;
    const tagged = await runDocker(spawnFn, ['tag', baseImageId, baseTag], signal, emit);
    if (tagged.aborted) return fail(BUILD_ABORTED_MESSAGE, true);
    if (tagged.code !== 0) return fail(`固定基座镜像失败${detail(tagged.stderr)}`);

    tempDir = await mkdtemp(join(resolveTmpDir(), 'runtime-env-build-'));
    const iidFile = join(tempDir, 'image.iid');
    await Bun.write(join(tempDir, 'Dockerfile'), input.dockerfile);
    const imageTag = `${repoName}:runtime-env-${input.versionId}`;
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
    if (built.aborted) return fail(BUILD_ABORTED_MESSAGE, true);
    if (built.code !== 0)
      return fail(
        lastLine(built.stderr) || lastLine(built.stdout) || `构建失败 (exit ${built.code})`,
      );

    const imageId = (await Bun.file(iidFile).text()).trim();
    if (!IMAGE_ID.test(imageId)) return fail('构建未产出有效的镜像 ID');
    const user = await runDocker(
      spawnFn,
      ['image', 'inspect', imageId, '--format', '{{.Config.User}}'],
      signal,
      emit,
    );
    if (user.aborted) return fail(BUILD_ABORTED_MESSAGE, true);
    const configuredUser = user.stdout.trim();
    if (user.code !== 0) return fail(`无法检查镜像用户${detail(user.stderr)}`);
    if (configuredUser !== 'node' && configuredUser !== '1000' && configuredUser !== '1000:1000') {
      return fail(`镜像默认用户必须是 uid 1000 或 node，实际为 ${configuredUser || '(root)'}`);
    }
    const verified = await verifyRuntimeEnvironmentImage(imageId, spawnFn, signal, emit);
    if (!verified.ok) return fail(verified.error, verified.aborted);
    return { ok: true, baseImageId, imageId, imageTag, buildLog: logText, logTruncated: truncated };
  } catch (err) {
    return fail(errorText(err), signal?.aborted === true);
  } finally {
    if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function startRuntimeEnvironmentBuildWorker(config: {
  db: Database;
  logger: Logger;
  redisUrl: string;
  sandboxImage?: string | undefined;
  prefix?: string | undefined;
}) {
  return startRedisWorker<RuntimeEnvironmentBuildJob>({
    queue: RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
    redisUrl: config.redisUrl,
    logger: config.logger,
    failureMessage: 'runtime environment build job failed',
    concurrency: RUNTIME_ENVIRONMENT_BUILD_CONCURRENCY,
    processor: (workerSignal) => async (job: Job<RuntimeEnvironmentBuildJob>) => {
      const { versionId } = job.data;
      const claim = await repo.runtimeEnvironments.claimRuntimeEnvironmentBuild(
        config.db,
        versionId,
      );
      if (claim === null) return;
      const timeout = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        timeout.abort();
      }, RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS);
      const signal = AbortSignal.any([timeout.signal, workerSignal]);
      const logStream = createBuildLogStream(config.db, versionId, config.logger);
      try {
        const result = await executeRuntimeEnvironmentBuild({
          versionId,
          dockerfile: claim.dockerfile,
          baseImageId: claim.baseImageId,
          ...(config.sandboxImage === undefined ? {} : { sandboxImage: config.sandboxImage }),
          onOutput: logStream.append,
          signal,
        });
        let logError: unknown;
        try {
          await logStream.flush();
        } catch (err) {
          logError = err;
          config.logger.warn({ err, versionId }, 'runtime environment build log flush failed');
        }
        if (result.ok && logError === undefined) {
          await repo.runtimeEnvironments.completeRuntimeEnvironmentBuild(config.db, versionId, {
            imageTag: result.imageTag,
            imageId: result.imageId,
            baseImageId: result.baseImageId,
          });
          const expectedOnline = job.data.autoPublishIfOnlineVersionId;
          if (expectedOnline !== undefined) {
            try {
              if (
                await repo.runtimeEnvironments.publishRuntimeEnvironmentVersionIfOnlineMatches(
                  config.db,
                  claim.environmentId,
                  versionId,
                  expectedOnline,
                )
              ) {
                config.logger.info(
                  {
                    environmentId: claim.environmentId,
                    versionId,
                    previousOnlineVersionId: expectedOnline,
                  },
                  'runtime environment auto-published after base image rebuild',
                );
              }
            } catch (err) {
              config.logger.warn(
                { err, environmentId: claim.environmentId, versionId },
                'runtime environment auto-publish failed',
              );
            }
          }
          return;
        }
        await repo.runtimeEnvironments.failRuntimeEnvironmentBuild(
          config.db,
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
    },
    ...(config.prefix === undefined ? {} : { prefix: config.prefix }),
    includeErrorInFailedLog: true,
  });
}
