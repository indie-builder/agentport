import { chmod, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { decryptSecrets, NOT_FOUND_MESSAGES, WORKSPACE_DIR_MODE } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { z } from 'zod';

import { LONG_JOB_LOCK_OPTIONS, startRedisWorker } from '../queue-worker.js';
import { readChunks, type Sandbox, type SandboxCreateOptions, type SandboxProvider } from './docker.js';
import type { RuntimeEnvironmentResolver } from './sessions.js';

interface OneShotBaseDeps {
  provider: Pick<SandboxProvider, 'create' | 'destroy'>;
  resolveRuntimeEnvironment: RuntimeEnvironmentResolver;
  workspacesDir: string;
  hostWorkspacesDir: string;
  logger: Logger;
  redisUrl: string;
  closingSignal: AbortSignal;
}
type OkOutput<T> = Extract<T, { ok: true }> extends never ? T : Extract<T, { ok: true }>;
type OneShotOutcome<T> =
  | { ok: true; output: OkOutput<T>; env: S.ResolvedRuntimeEnvironment; tail: string }
  | { ok: false; error: string; env?: S.ResolvedRuntimeEnvironment; tail?: string };

async function runOneShotSandbox<TOut extends { ok: boolean; error?: string | undefined }>(
  deps: OneShotBaseDeps,
  closing: AbortSignal,
  startedAt: number,
  opts: {
    envId: string | null;
    subDir: string;
    entry: 'probe' | 'native-plugins';
    env?: Record<string, string>;
    extraMounts?: SandboxCreateOptions['extraMounts'];
    payload: unknown;
    schema: z.ZodType<TOut>;
    resetTimeout?: boolean;
    totalMs: number;
    stderrMax: number;
    keepHead?: boolean;
    logCtx: Record<string, unknown>;
    label: string;
    closingError: string;
    timeoutError: string;
  },
): Promise<OneShotOutcome<TOut>> {
  const { logger, provider } = deps;
  const { logCtx, label } = opts;
  let env: S.ResolvedRuntimeEnvironment | undefined;
  const onErr = (error: string, tail?: string): OneShotOutcome<TOut> => ({
    ok: false,
    error,
    ...(env ? { env } : {}),
    ...(tail ? { tail } : {}),
  });
  try {
    env = await deps.resolveRuntimeEnvironment(opts.envId);
  } catch (err) {
    logger.warn(
      { err, ...logCtx, ...(opts.envId ? { runtimeEnvironmentId: opts.envId } : {}) },
      `${label} environment failed`,
    );
    return onErr(`无法解析运行环境：${S.redactSecrets(S.errorText(err))}`);
  }
  const abort = new AbortController();
  const done = Promise.withResolvers<{ output: TOut } | { error: string }>();
  let [settled, stderr, sandbox] = [false, '', undefined as Sandbox | undefined];
  const finish = (s: { output: TOut } | { error: string }, doAbort = false) => {
    if (doAbort) abort.abort();
    if (settled) return;
    settled = true;
    done.resolve(s);
  };
  const destroy = (s: Sandbox, why: string) =>
    provider.destroy(s).catch((err) => logger.warn({ err, ...logCtx, sandboxId: s.id }, `${label} ${why}`));
  const onClosing = () => finish({ error: opts.closingError }, true);
  closing.addEventListener('abort', onClosing, { once: true });
  if (closing.aborted) onClosing();
  let timer = setTimeout(() => finish({ error: opts.timeoutError }, true), opts.totalMs);
  try {
    const creating = provider.create({
      image: env.imageId,
      workspaceDir: join(deps.hostWorkspacesDir, opts.subDir),
      env: opts.env ?? { HOME: '/tmp' },
      name: `agentport-${opts.entry}-${crypto.getRandomValues(new Uint8Array(4)).toHex()}`,
      entrypoint: 'bun',
      command: [`packages/sandbox/src/${opts.entry}.ts`],
      ...(opts.extraMounts ? { extraMounts: opts.extraMounts } : {}),
      signal: abort.signal,
    });
    const created = await Promise.race([creating, done.promise.then(() => undefined)]);
    if (!created) {
      abort.abort();
      void creating.then(
        (late) => destroy(late, 'cleanup failed after timeout'),
        () => undefined,
      );
      return onErr(
        closing.aborted ? opts.closingError : `沙盒启动超时（${opts.totalMs}ms），请检查 Docker 服务与镜像后重试`,
      );
    }
    sandbox = created;
    if (opts.resetTimeout) {
      clearTimeout(timer);
      timer = setTimeout(() => finish({ error: opts.timeoutError }, true), opts.totalMs);
    }
    const { child } = created;
    const reader = S.createNdjsonReader({
      maxBytes: S.SUPERVISOR_INPUT_MAX_BYTES,
      onLine: (line) => {
        const output = settled ? null : S.parseJsonAs(line, opts.schema);
        if (output) finish({ output });
      },
      onOversize: () => finish({ error: `沙盒输出超过 ${S.SUPERVISOR_INPUT_MAX_BYTES} 字节上限` }),
    });
    void Promise.all([
      readChunks(child.stdout, (c) => reader.push(c)).catch((err) =>
        finish({ error: `沙盒没有返回结果（${S.errorText(err)}）` }),
      ),
      readChunks(child.stderr, (c) => {
        stderr = opts.keepHead ? (stderr + c).slice(0, opts.stderrMax) : (stderr + c).slice(-opts.stderrMax);
      }).catch(() => undefined),
      child.exited,
    ]).then(([, , code]) =>
      finish({
        error: `沙盒没有返回结果（退出码 ${String(child.signalCode === null ? code : null)}${child.signalCode ? ` (${child.signalCode})` : ''}）`,
      }),
    );
    const w = child.stdin.write(`${JSON.stringify(opts.payload)}\n`);
    if (w instanceof Promise) void w.catch(() => undefined);

    const out = await done.promise;
    const tail = S.redactSecrets(stderr.trim()).split('\n').at(-1)?.slice(0, 300) ?? '';
    if ('output' in out && out.output.ok) return { ok: true, output: out.output as OkOutput<TOut>, env, tail };
    const isFailure = 'output' in out;
    logger.warn(
      { ...logCtx, ...(isFailure ? { durationMs: Date.now() - startedAt } : {}), stderr: S.redactSecrets(stderr) },
      `${label} ${isFailure ? 'reported failure' : 'failed'}`,
    );
    return onErr(
      isFailure ? S.redactSecrets(out.output.error ?? 'connection failed') : tail ? `${out.error}: ${tail}` : out.error,
      tail,
    );
  } catch (err) {
    const aborted = closing.aborted;
    logger.warn(aborted ? logCtx : { err, ...logCtx }, `${label} ${aborted ? 'cancelled by shutdown' : 'crashed'}`);
    return onErr(aborted ? opts.closingError : `无法启动沙盒：${S.redactSecrets(S.errorText(err))}`);
  } finally {
    clearTimeout(timer);
    closing.removeEventListener('abort', onClosing);
    if (sandbox) {
      sandbox.child.kill('SIGKILL');
      await destroy(sandbox, 'cleanup failed');
    }
  }
}

export function registerSandboxProbe(
  input: OneShotBaseDeps & { db: Database; secretKey: string; concurrency: number },
) {
  return startRedisWorker<S.SandboxProbeJob>({
    queue: S.SANDBOX_PROBES_QUEUE,
    redisUrl: input.redisUrl,
    logger: input.logger,
    failureMessage: 'sandbox probe job failed',
    concurrency: input.concurrency,
    externalSignal: input.closingSignal,
    processor: (closing) => async (job) => {
      const parsed = S.sandboxProbeJobSchema.safeParse(job.data);
      if (!parsed.success) throw new Error('invalid sandbox probe payload');
      const { serverId, runtimeEnvironmentId = null } = parsed.data;
      const [timeoutMs, startedAt] = [S.SANDBOX_PROBE_STARTUP_TIMEOUT_MS, Date.now()];
      const fail = (
        error: string,
        stderr?: string,
        runtimeEnvironment?: S.ResolvedRuntimeEnvironment,
      ): S.ServerTestResult & { stderr?: string } => ({
        ok: false,
        tools: [],
        error,
        durationMs: Date.now() - startedAt,
        ...(stderr ? { stderr } : {}),
        ...(runtimeEnvironment ? { runtimeEnvironment } : {}),
      });
      const row = await repo.servers.getServer(input.db, serverId);
      if (!row) return fail(NOT_FOUND_MESSAGES.server);
      if (row.kind !== 'stdio') return fail('只支持 stdio 类型的连接测试');
      const env = row.secretsEncrypted ? await decryptSecrets(row.secretsEncrypted, input.secretKey) : {};
      const task = S.sandboxProbeTaskSchema.safeParse({
        kind: 'stdio',
        command: row.config.command,
        args: row.config.args,
        env,
      });
      if (!task.success) return fail('连接配置不完整，请检查命令后再测试');
      await mkdir(join(input.workspacesDir, 'sandbox-probes'), { recursive: true, mode: 0o700 });
      const res = await runOneShotSandbox(input, closing, startedAt, {
        envId: runtimeEnvironmentId,
        subDir: 'sandbox-probes',
        entry: 'probe',
        payload: task.data,
        schema: S.sandboxProbeOutputSchema,
        resetTimeout: true,
        totalMs: timeoutMs,
        stderrMax: S.SANDBOX_PROBE_STDERR_MAX_BYTES,
        keepHead: true,
        logCtx: { serverId },
        label: 'sandbox probe',
        closingError: 'worker 正在关停，连接测试已取消',
        timeoutError: `连接测试超时（${timeoutMs}ms），请检查 Server 是否能正常启动`,
      });
      if (!res.ok) return fail(res.error, res.tail, res.env);
      try {
        return {
          ok: true,
          ...(res.output.serverInfo ? { serverInfo: res.output.serverInfo } : {}),
          tools: S.limitToolCatalog(res.output.tools),
          runtimeEnvironment: res.env,
          durationMs: Date.now() - startedAt,
        };
      } catch (err) {
        return fail(S.redactSecrets(S.errorText(err)), res.tail || undefined, res.env);
      }
    },
  });
}

export function registerNativePlugins(input: OneShotBaseDeps) {
  return startRedisWorker<S.NativePluginAction>({
    queue: S.NATIVE_PLUGINS_QUEUE,
    redisUrl: input.redisUrl,
    logger: input.logger,
    failureMessage: 'native plugin job failed',
    externalSignal: input.closingSignal,
    ...LONG_JOB_LOCK_OPTIONS,
    processor:
      (closing) =>
      async (job): Promise<S.NativePluginOutput> => {
        const parsed = S.nativePluginActionSchema.safeParse(job.data);
        if (!parsed.success) throw new Error('invalid native plugin payload');
        const [action, startedAt, cacheDir] = [parsed.data, Date.now(), join(input.workspacesDir, 'plugin-cache')];
        try {
          await mkdir(cacheDir, { recursive: true, mode: WORKSPACE_DIR_MODE });
          await mkdir(join(input.workspacesDir, 'native-plugin-actions'), {
            recursive: true,
            mode: WORKSPACE_DIR_MODE,
          });
          const info = await lstat(cacheDir);
          if (!info.isDirectory() || info.isSymbolicLink())
            throw new Error(`Native plugin cache path must be a real directory: ${cacheDir}`);
          await chmod(cacheDir, WORKSPACE_DIR_MODE);
        } catch (err) {
          input.logger.error({ err }, 'native plugin cache unavailable');
          return { ok: false, error: `安装缓存不可用：${S.redactSecrets(S.errorText(err))}` };
        }
        const res = await runOneShotSandbox(input, closing, startedAt, {
          envId: null,
          subDir: 'native-plugin-actions',
          entry: 'native-plugins',
          env: { HOME: '/tmp', TMPDIR: '/tmp' },
          extraMounts: [
            { hostPath: join(input.hostWorkspacesDir, 'plugin-cache'), containerPath: S.PLUGIN_CACHE_CONTAINER_DIR },
          ],
          payload: action,
          schema: S.nativePluginOutputSchema,
          totalMs: S.NATIVE_PLUGIN_TIMEOUT_MS,
          stderrMax: 2 * 1024,
          logCtx: { action: action.action },
          label: 'native plugin sandbox',
          closingError: 'worker 正在关停，安装已取消',
          timeoutError: `沙盒动作超时（${S.NATIVE_PLUGIN_TIMEOUT_MS}ms）`,
        });
        return res.ok ? res.output : { ok: false, error: res.error };
      },
  });
}
