import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { BUILD_ABORTED_MESSAGE, BUILD_LOG_WRITE_FAILED_MESSAGE, BUILD_TIMEOUT_MESSAGE } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { LONG_JOB_LOCK_OPTIONS, startRedisWorker } from '../queue-worker.js';
import { dockerHardeningArgs, runDockerProcess, spawnDocker, type SpawnFn } from '../sandbox/docker.js';
import { resolveTmpDir } from '../tmp.js';

export const RUNTIME_ENVIRONMENT_BUILD_JOB = 'build';
export const RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS = 30 * 60_000;
const [LOG_FLUSH_BYTES, LOG_FLUSH_MS, IMAGE_ID] = [16 * 1024, 1_000, /^sha256:[0-9a-f]{64}$/];

const VERIFY_SCRIPT = [
  `const fs=require('node:fs'),fail=m=>{console.error('verify: '+m);process.exit(1)};`,
  `const tail=t=>{const v=String(t||'').replace(/\\s+/g,' ').trim();return v.length>600?'…'+v.slice(-600):v};`,
  `const run=(c,a,env)=>{try{const r=Bun.spawnSync([c,...a],{stdin:new Uint8Array(),stdout:'pipe',stderr:'pipe',timeout:20000,...(env?{env}:{})});return{exitCode:r.exitCode,stdout:r.stdout?.toString('utf8')??'',stderr:r.stderr?.toString('utf8')??''}}catch(e){return{exitCode:null,stdout:'',stderr:e instanceof Error?e.message:String(e)}}};`,
  `if(process.getuid()!==1000)fail('expected uid 1000, got '+process.getuid());`,
  `for(const n of['runner','session-supervisor','probe','native-plugins'])if(!fs.existsSync('/app/dist/'+n+'.js'))fail('missing artifact: /app/dist/'+n+'.js');`,
  `try{fs.writeFileSync('/app/.runtime-env-check','');fail('/app is writable')}catch{}`,
  `const bash=run('sh',['-c','command -v bash']);if(bash.exitCode!==0||!bash.stdout.trim())fail('bash is not available on PATH'+(tail(bash.stderr)?': '+tail(bash.stderr):''));`,
  `const sup=run(process.execPath,['/app/dist/session-supervisor.js']);if(sup.exitCode!==0)fail('session-supervisor exited '+sup.exitCode+': '+tail(sup.stderr));if(!sup.stdout.includes('"type":"ready"'))fail('session-supervisor did not emit ready: '+tail(sup.stdout+sup.stderr));`,
  `for(const[name,msg]of[['probe','stdin closed before the probe task arrived'],['native-plugins','stdin closed before the native plugin task arrived']]){const r=run(process.execPath,['/app/dist/'+name+'.js']);if(r.exitCode!==0||!r.stdout.includes('"ok":false')||!r.stdout.includes(msg))fail(name+' entry failed before reaching its protocol: '+tail(r.stdout+r.stderr))}`,
  `const runner=run(process.execPath,['/app/dist/runner.js']);if(!(runner.stdout+runner.stderr).includes('stdin closed before task JSON arrived'))fail('runner failed to load: '+tail(runner.stdout+runner.stderr));`,
  `const base=require('node:module').createRequire('/app/packages/sandbox/package.json'),sdk=require('node:module').createRequire(base.resolve('@anthropic-ai/claude-agent-sdk')),cli=sdk.resolve('@anthropic-ai/claude-agent-sdk-linux-'+process.arch+'-musl/claude');`,
  `if(!(fs.statSync(cli).mode&0o111))fail('SDK native CLI is not executable: '+cli);`,
  `const ver=run(cli,['--version'],Object.assign({},process.env,{HOME:'/tmp'}));if(ver.exitCode!==0||!ver.stdout.trim())fail('SDK native CLI --version failed: '+tail(ver.stdout+ver.stderr));`,
  `process.stdout.write('verify: ok\\n');`,
].join('\n');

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
  const name = ref.split('@', 1)[0] ?? ref;
  const colon = name.lastIndexOf(':');
  return colon > name.lastIndexOf('/') ? name.slice(0, colon) : name;
}

class BuildStepError extends Error {
  constructor(
    msg: string,
    readonly aborted = false,
  ) {
    super(msg);
  }
}

async function executeBuild(i: {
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
  const { signal, onOutput } = i;
  const step = async (
    args: string[],
    errFn: (r: Awaited<ReturnType<typeof runDockerProcess>>) => string,
    abortMsg = BUILD_ABORTED_MESSAGE,
  ) => {
    const r = await runDockerProcess({
      args,
      spawn: i.spawn ?? spawnDocker,
      tailLimit: S.RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT,
      signal,
      onOutput,
    });
    if (r.aborted) throw new BuildStepError(abortMsg, true);
    if (r.code !== 0) throw new BuildStepError(errFn(r));
    return r;
  };
  if (signal?.aborted) return { ok: false, aborted: true, error: BUILD_ABORTED_MESSAGE };

  let tempDir: string | undefined;
  try {
    const insp = await step(
      ['image', 'inspect', i.baseImageId, '--format', '{{.Id}}'],
      (r) => `基座镜像 ${i.baseImageId} 不存在或不可用${detail(r.stderr)}`,
    );
    const baseImageId = insp.stdout.trim();
    if (!IMAGE_ID.test(baseImageId)) throw new BuildStepError(`基座镜像 ${i.baseImageId} 不存在或不可用`);
    const repoName = repositoryFor(i.baseImageId, i.sandboxImage);
    const baseTag = `${repoName}:runtime-base-${baseImageId.slice(7, 19)}`;
    await step(['tag', baseImageId, baseTag], (r) => `固定基座镜像失败${detail(r.stderr)}`);

    tempDir = await mkdtemp(join(resolveTmpDir(), 'runtime-env-build-'));
    const iidFile = join(tempDir, 'image.iid');
    await Bun.write(join(tempDir, 'Dockerfile'), i.dockerfile);
    const imageTag = `${repoName}:runtime-env-${i.versionId}`;
    await step(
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
      (r) => lastLine(r.stderr) || lastLine(r.stdout) || `构建失败 (exit ${r.code})`,
    );
    const imageId = (await Bun.file(iidFile).text()).trim();
    if (!IMAGE_ID.test(imageId)) throw new BuildStepError('构建未产出有效的镜像 ID');

    const cfgUser = (
      await step(
        ['image', 'inspect', imageId, '--format', '{{.Config.User}}'],
        (r) => `无法检查镜像用户${detail(r.stderr)}`,
      )
    ).stdout.trim();
    if (cfgUser !== 'node' && cfgUser !== '1000' && cfgUser !== '1000:1000') {
      throw new BuildStepError(`镜像默认用户必须是 uid 1000 或 node，实际为 ${cfgUser || '(root)'}`);
    }
    // 拒绝镜像声明容器卷，避免只读根文件系统下的 /app/dist 被可写匿名卷绕过
    const volumes = (
      await step(
        ['image', 'inspect', imageId, '--format', '{{json .Config.Volumes}}'],
        (r) => `无法检查镜像卷声明${detail(r.stderr)}`,
        '校验已中断',
      )
    ).stdout.trim();
    if (volumes && volumes !== 'null' && volumes !== '{}') {
      throw new BuildStepError(`镜像声明了容器卷 ${volumes}；可写挂载必须由平台提供，镜像不能自带卷`);
    }
    await step(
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
      (r) => `产物验证失败${detail(r.stderr) || detail(r.stdout)}`,
      '校验已中断',
    );
    return { ok: true, baseImageId, imageId, imageTag };
  } catch (err) {
    if (err instanceof BuildStepError) return { ok: false, aborted: err.aborted, error: err.message };
    return { ok: false, aborted: signal?.aborted === true, error: S.errorText(err) };
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function createBuildLogStream(db: Database, versionId: string, log: Logger) {
  let [pending, appendErr, draining] = ['', undefined as Error | undefined, null as Promise<void> | null];
  const drain = (): Promise<void> => {
    if (draining || !pending) return draining ?? Promise.resolve();
    draining = (async () => {
      while (pending) {
        const chunk = pending;
        pending = '';
        await repo.platform.appendRuntimeEnvironmentBuildLog(db, versionId, chunk);
      }
    })()
      .catch((err: unknown) => {
        if (appendErr === undefined) {
          appendErr = err instanceof Error ? err : new Error(S.errorText(err), { cause: err });
          log.warn({ err, versionId }, 'runtime environment build log append failed');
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

export async function startRuntimeEnvironmentBuildWorker(c: {
  db: Database;
  logger: Logger;
  redisUrl: string;
  sandboxImage?: string;
  spawn?: SpawnFn;
  timeoutMs?: number;
  prefix?: string;
}) {
  const P = repo.platform;
  return startRedisWorker<S.RuntimeEnvironmentBuildJob>({
    queue: S.RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
    redisUrl: c.redisUrl,
    logger: c.logger,
    failureMessage: 'runtime environment build job failed',
    concurrency: S.RUNTIME_ENVIRONMENT_BUILD_CONCURRENCY,
    ...LONG_JOB_LOCK_OPTIONS,
    includeErrorInFailedLog: true,
    ...(c.prefix ? { prefix: c.prefix } : {}),
    processor: (closingSignal) => async (job) => {
      const { versionId, autoPublishIfOnlineVersionId: prevOnline } = job.data;
      const claim = await P.claimRuntimeEnvironmentBuild(c.db, versionId);
      if (!claim) return;
      const timeout = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        timeout.abort();
      }, c.timeoutMs ?? RUNTIME_ENVIRONMENT_BUILD_TIMEOUT_MS);
      const logStream = createBuildLogStream(c.db, versionId, c.logger);
      try {
        const res = await executeBuild({
          versionId,
          dockerfile: claim.dockerfile,
          baseImageId: claim.baseImageId,
          ...(c.sandboxImage ? { sandboxImage: c.sandboxImage } : {}),
          onOutput: logStream.append,
          ...(c.spawn ? { spawn: c.spawn } : {}),
          signal: AbortSignal.any([timeout.signal, closingSignal]),
        });
        let logErr: unknown;
        await logStream.flush().catch((err) => {
          logErr = err;
          c.logger.warn({ err, versionId }, 'runtime environment build log flush failed');
        });
        if (res.ok && logErr === undefined) {
          await P.completeRuntimeEnvironmentBuild(c.db, versionId, {
            imageTag: res.imageTag,
            imageId: res.imageId,
            baseImageId: res.baseImageId,
          });
          if (prevOnline !== undefined) {
            await P.publishRuntimeEnvironmentVersionIfOnlineMatches(c.db, claim.environmentId, versionId, prevOnline)
              .then(
                (pub) =>
                  pub &&
                  c.logger.info(
                    { environmentId: claim.environmentId, versionId, previousOnlineVersionId: prevOnline },
                    'runtime environment auto-published after base image rebuild',
                  ),
              )
              .catch((err) =>
                c.logger.warn(
                  { err, environmentId: claim.environmentId, versionId },
                  'runtime environment auto-publish failed',
                ),
              );
          }
          return;
        }
        await P.failRuntimeEnvironmentBuild(
          c.db,
          versionId,
          res.ok ? BUILD_LOG_WRITE_FAILED_MESSAGE : timedOut ? BUILD_TIMEOUT_MESSAGE : res.error,
        );
      } finally {
        clearTimeout(timer);
        logStream.close();
      }
    },
  });
}
