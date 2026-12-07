import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { BUILD_ABORTED_MESSAGE, BUILD_LOG_WRITE_FAILED_MESSAGE, BUILD_TIMEOUT_MESSAGE } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { startRedisWorker } from '../queue-worker.js';
import { dockerHardeningArgs, runDockerProcess, spawnDocker, type SpawnFn } from '../sandbox/docker.js';
import { resolveTmpDir } from '../tmp.js';

export const RUNTIME_ENVIRONMENT_BUILD_JOB = 'build';
export const RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS = 30 * 60_000;

const LOG_FLUSH_BYTES = 16 * 1024;
const LOG_FLUSH_MS = 1_000;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;

const VERIFY_SCRIPT = `
const fs = require('node:fs');
const fail = (m) => { console.error('verify: ' + m); process.exit(1); };
const tail = (t) => { const v = String(t || '').replace(/\\s+/g, ' ').trim(); return v.length > 600 ? '…' + v.slice(-600) : v; };
const run = (c, a, env) => {
  try {
    const r = Bun.spawnSync([c, ...a], { stdin: new Uint8Array(), stdout: 'pipe', stderr: 'pipe', timeout: 20000, ...(env ? { env } : {}) });
    return { exitCode: r.exitCode, stdout: r.stdout?.toString('utf8') ?? '', stderr: r.stderr?.toString('utf8') ?? '' };
  } catch (e) {
    return { exitCode: null, stdout: '', stderr: e instanceof Error ? e.message : String(e) };
  }
};
if (process.getuid() !== 1000) fail('expected uid 1000, got ' + process.getuid());
for (const n of ['runner', 'session-supervisor', 'probe', 'native-plugins']) {
  if (!fs.existsSync('/app/dist/' + n + '.js')) fail('missing artifact: /app/dist/' + n + '.js');
}
let writable = false;
try { fs.writeFileSync('/app/.runtime-env-check', ''); writable = true; } catch {}
if (writable) fail('/app is writable');
const bash = run('sh', ['-c', 'command -v bash']);
if (bash.exitCode !== 0 || !bash.stdout.trim()) fail('bash is not available on PATH' + (tail(bash.stderr) ? ': ' + tail(bash.stderr) : ''));
const sup = run(process.execPath, ['/app/dist/session-supervisor.js']);
if (sup.exitCode !== 0) fail('session-supervisor exited ' + sup.exitCode + ': ' + tail(sup.stderr));
if (!sup.stdout.includes('"type":"ready"')) fail('session-supervisor did not emit ready: ' + tail(sup.stdout + sup.stderr));
for (const [name, msg] of [
  ['probe', 'stdin closed before the probe task arrived'],
  ['native-plugins', 'stdin closed before the native plugin task arrived'],
]) {
  const r = run(process.execPath, ['/app/dist/' + name + '.js']);
  if (r.exitCode !== 0 || !r.stdout.includes('"ok":false') || !r.stdout.includes(msg)) fail(name + ' entry failed before reaching its protocol: ' + tail(r.stdout + r.stderr));
}
const runner = run(process.execPath, ['/app/dist/runner.js']);
if (!(runner.stdout + runner.stderr).includes('stdin closed before task JSON arrived')) fail('runner failed to load: ' + tail(runner.stdout + runner.stderr));
const base = require('node:module').createRequire('/app/packages/sandbox/package.json');
const sdk = require('node:module').createRequire(base.resolve('@anthropic-ai/claude-agent-sdk'));
const cli = sdk.resolve('@anthropic-ai/claude-agent-sdk-linux-' + process.arch + '-musl/claude');
if (!(fs.statSync(cli).mode & 0o111)) fail('SDK native CLI is not executable: ' + cli);
const ver = run(cli, ['--version'], Object.assign({}, process.env, { HOME: '/tmp' }));
if (ver.exitCode !== 0 || !ver.stdout.trim()) fail('SDK native CLI --version failed: ' + tail(ver.stdout + ver.stderr));
process.stdout.write('verify: ok\\n');
`;

const lastLine = (t: string) =>
  t
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1) ?? '';
const detail = (t: string, cap = 1_000) => {
  const l = lastLine(t);
  return l ? `: ${l.length > cap ? `…${l.slice(-cap)}` : l}` : '';
};

function repositoryFor(imageRef: string, fallbackRef?: string): string {
  const ref = IMAGE_ID.test(imageRef)
    ? fallbackRef && !IMAGE_ID.test(fallbackRef)
      ? fallbackRef
      : 'agentport/sandbox'
    : imageRef;
  const at = ref.indexOf('@');
  const name = at === -1 ? ref : ref.slice(0, at);
  const colon = name.lastIndexOf(':');
  return colon > name.lastIndexOf('/') ? name.slice(0, colon) : name;
}

async function verifyImage(
  run: (args: string[]) => ReturnType<typeof runDockerProcess>,
  imageId: string,
): Promise<{ ok: true } | { ok: false; aborted: boolean; error: string }> {
  // 拒绝镜像声明容器卷，避免只读根文件系统下的 /app/dist 被可写匿名卷绕过
  const vol = await run(['image', 'inspect', imageId, '--format', '{{json .Config.Volumes}}']);
  if (vol.aborted) return { ok: false, aborted: true, error: '校验已中断' };
  if (vol.code !== 0) return { ok: false, aborted: false, error: `无法检查镜像卷声明${detail(vol.stderr)}` };
  const volumes = vol.stdout.trim();
  if (volumes && volumes !== 'null' && volumes !== '{}') {
    return {
      ok: false,
      aborted: false,
      error: `镜像声明了容器卷 ${volumes}；可写挂载必须由平台提供，镜像不能自带卷`,
    };
  }
  const v = await run([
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
  ]);
  if (v.aborted) return { ok: false, aborted: true, error: '校验已中断' };
  if (v.code !== 0)
    return {
      ok: false,
      aborted: false,
      error: `产物验证失败${detail(v.stderr) || detail(v.stdout)}`,
    };
  return { ok: true };
}

async function executeBuild(input: {
  versionId: string;
  dockerfile: string;
  baseImageId: string;
  sandboxImage?: string;
  onOutput?: (chunk: string) => void;
  spawn?: SpawnFn;
  signal?: AbortSignal;
}): Promise<
  { ok: true; baseImageId: string; imageId: string; imageTag: string } | { ok: false; aborted: boolean; error: string }
> {
  const { signal, onOutput } = input;
  const run = (args: string[]) =>
    runDockerProcess({
      args,
      spawn: input.spawn ?? spawnDocker,
      tailLimit: S.RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT,
      signal,
      onOutput,
    });
  const fail = (error: string, aborted = false) => ({ ok: false as const, aborted, error });
  if (signal?.aborted) return fail(BUILD_ABORTED_MESSAGE, true);

  let tempDir: string | undefined;
  try {
    const inspected = await run(['image', 'inspect', input.baseImageId, '--format', '{{.Id}}']);
    if (inspected.aborted) return fail(BUILD_ABORTED_MESSAGE, true);
    const baseImageId = inspected.stdout.trim();
    if (inspected.code !== 0 || !IMAGE_ID.test(baseImageId)) {
      return fail(`基座镜像 ${input.baseImageId} 不存在或不可用${detail(inspected.stderr)}`);
    }
    const repoName = repositoryFor(input.baseImageId, input.sandboxImage);
    const baseTag = `${repoName}:runtime-base-${baseImageId.slice(7, 19)}`;
    const tagged = await run(['tag', baseImageId, baseTag]);
    if (tagged.aborted) return fail(BUILD_ABORTED_MESSAGE, true);
    if (tagged.code !== 0) return fail(`固定基座镜像失败${detail(tagged.stderr)}`);

    tempDir = await mkdtemp(join(resolveTmpDir(), 'runtime-env-build-'));
    const iidFile = join(tempDir, 'image.iid');
    await Bun.write(join(tempDir, 'Dockerfile'), input.dockerfile);
    const imageTag = `${repoName}:runtime-env-${input.versionId}`;
    const built = await run([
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
    ]);
    if (built.aborted) return fail(BUILD_ABORTED_MESSAGE, true);
    if (built.code !== 0)
      return fail(lastLine(built.stderr) || lastLine(built.stdout) || `构建失败 (exit ${built.code})`);
    const imageId = (await Bun.file(iidFile).text()).trim();
    if (!IMAGE_ID.test(imageId)) return fail('构建未产出有效的镜像 ID');

    const user = await run(['image', 'inspect', imageId, '--format', '{{.Config.User}}']);
    if (user.aborted) return fail(BUILD_ABORTED_MESSAGE, true);
    if (user.code !== 0) return fail(`无法检查镜像用户${detail(user.stderr)}`);
    const cfgUser = user.stdout.trim();
    if (cfgUser !== 'node' && cfgUser !== '1000' && cfgUser !== '1000:1000') {
      return fail(`镜像默认用户必须是 uid 1000 或 node，实际为 ${cfgUser || '(root)'}`);
    }
    const verified = await verifyImage(run, imageId);
    if (!verified.ok) return fail(verified.error, verified.aborted);
    return { ok: true, baseImageId, imageId, imageTag };
  } catch (err) {
    return fail(S.errorText(err), signal?.aborted === true);
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function createBuildLogStream(db: Database, versionId: string, logger: Logger) {
  let pending = '';
  let appendErr: unknown;
  let draining: Promise<void> | null = null;
  const drain = (): Promise<void> => {
    if (draining) return draining;
    if (!pending) return Promise.resolve();
    draining = (async () => {
      while (pending) {
        const chunk = pending;
        pending = '';
        await repo.platform.appendRuntimeEnvironmentBuildLog(db, versionId, chunk);
      }
    })()
      .catch((err) => {
        if (appendErr === undefined) {
          appendErr = err;
          logger.warn({ err, versionId }, 'runtime environment build log append failed');
        }
      })
      .finally(() => {
        draining = null;
      });
    return draining;
  };
  const timer = setInterval(() => void drain(), LOG_FLUSH_MS);
  timer.unref();
  return {
    append: (chunk: string) => {
      pending += chunk;
      if (pending.length >= LOG_FLUSH_BYTES) void drain();
    },
    async flush() {
      while (draining || pending) await drain();
      if (appendErr !== undefined) throw appendErr;
    },
    close: () => clearInterval(timer),
  };
}

export async function startRuntimeEnvironmentBuildWorker(config: {
  db: Database;
  logger: Logger;
  redisUrl: string;
  sandboxImage?: string;
  spawn?: SpawnFn;
  timeoutMs?: number;
  prefix?: string;
}) {
  return startRedisWorker<S.RuntimeEnvironmentBuildJob>({
    queue: S.RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
    redisUrl: config.redisUrl,
    logger: config.logger,
    failureMessage: 'runtime environment build job failed',
    concurrency: S.RUNTIME_ENVIRONMENT_BUILD_CONCURRENCY,
    includeErrorInFailedLog: true,
    ...(config.prefix ? { prefix: config.prefix } : {}),
    processor: (closingSignal) => async (job) => {
      const { versionId, autoPublishIfOnlineVersionId } = job.data;
      const claim = await repo.platform.claimRuntimeEnvironmentBuild(config.db, versionId);
      if (!claim) return;

      const timeout = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        timeout.abort();
      }, config.timeoutMs ?? RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS);
      const logStream = createBuildLogStream(config.db, versionId, config.logger);
      try {
        const result = await executeBuild({
          versionId,
          dockerfile: claim.dockerfile,
          baseImageId: claim.baseImageId,
          ...(config.sandboxImage ? { sandboxImage: config.sandboxImage } : {}),
          onOutput: logStream.append,
          ...(config.spawn ? { spawn: config.spawn } : {}),
          signal: AbortSignal.any([timeout.signal, closingSignal]),
        });
        let logErr: unknown;
        await logStream.flush().catch((err) => {
          logErr = err;
          config.logger.warn({ err, versionId }, 'runtime environment build log flush failed');
        });
        if (result.ok && logErr === undefined) {
          await repo.platform.completeRuntimeEnvironmentBuild(config.db, versionId, {
            imageTag: result.imageTag,
            imageId: result.imageId,
            baseImageId: result.baseImageId,
          });
          if (autoPublishIfOnlineVersionId !== undefined) {
            await repo.platform
              .publishRuntimeEnvironmentVersionIfOnlineMatches(
                config.db,
                claim.environmentId,
                versionId,
                autoPublishIfOnlineVersionId,
              )
              .then((pub) => {
                if (pub) {
                  config.logger.info(
                    {
                      environmentId: claim.environmentId,
                      versionId,
                      previousOnlineVersionId: autoPublishIfOnlineVersionId,
                    },
                    'runtime environment auto-published after base image rebuild',
                  );
                }
              })
              .catch((err) =>
                config.logger.warn(
                  { err, environmentId: claim.environmentId, versionId },
                  'runtime environment auto-publish failed',
                ),
              );
          }
          return;
        }
        const errMsg = result.ok ? BUILD_LOG_WRITE_FAILED_MESSAGE : timedOut ? BUILD_TIMEOUT_MESSAGE : result.error;
        await repo.platform.failRuntimeEnvironmentBuild(config.db, versionId, errMsg);
      } finally {
        clearTimeout(timer);
        logStream.close();
      }
    },
  });
}
