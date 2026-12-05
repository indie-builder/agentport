import { chmod, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { decryptSecrets, NOT_FOUND_MESSAGES, WORKSPACE_DIR_MODE } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Logger } from 'pino';
import { startRedisWorker } from '../queue-worker.js';
import {
  readChunks,
  type Sandbox,
  type SandboxCreateOptions,
  type SandboxProvider,
} from './docker.js';
import type { RuntimeEnvironmentResolver } from './sessions.js';

type ExitKind =
  | { kind: 'closing' | 'startup_timeout' | 'timeout' | 'output_too_large' }
  | { kind: 'exited'; detail: string };

async function runOneShotSandbox<TOut, TRes>(opts: {
  provider: Pick<SandboxProvider, 'create' | 'destroy'>;
  logger: Logger;
  closing?: AbortSignal;
  create: SandboxCreateOptions;
  payload: unknown;
  parseLine: (line: string) => TOut | null;
  startupMs?: number;
  totalMs: number;
  stderrMaxBytes: number;
  stderrKeep: 'head' | 'tail';
  logCtx: Record<string, unknown>;
  label: string;
  closingError: string;
  timeoutError: string;
  onResult: (output: TOut, stderr: string, tail: string) => TRes;
  onError: (error: string, tail?: string) => TRes;
}): Promise<TRes> {
  const { logger, logCtx, label } = opts;
  let sandbox: Sandbox | undefined;
  let [abandoned, destroyed, settled, stderr, oversize] = [false, false, false, '', false];
  const createAbort = new AbortController();
  const done = Promise.withResolvers<{ kind: 'result'; value: TOut } | ExitKind>();
  let lastExit: ExitKind | undefined;
  const finish = (s: { kind: 'result'; value: TOut } | ExitKind) => {
    if (settled) return;
    settled = true;
    if (s.kind !== 'result') lastExit = s;
    done.resolve(s);
  };
  const onClosing = () => {
    createAbort.abort();
    finish({ kind: 'closing' });
  };
  if (opts.closing?.aborted) onClosing();
  opts.closing?.addEventListener('abort', onClosing, { once: true });

  const collectErr = (c: string) => {
    stderr =
      opts.stderrKeep === 'head'
        ? stderr.length < opts.stderrMaxBytes
          ? (stderr + c).slice(0, opts.stderrMaxBytes)
          : stderr
        : (stderr + c).slice(-opts.stderrMaxBytes);
  };
  let timer = setTimeout(
    () => finish({ kind: opts.startupMs === undefined ? 'timeout' : 'startup_timeout' }),
    opts.startupMs ?? opts.totalMs,
  );
  try {
    const creating = opts.provider.create({ ...opts.create, signal: createAbort.signal });
    void creating.then(
      (late) => {
        if (abandoned) {
          void opts.provider
            .destroy(late)
            .catch((err) =>
              logger.warn(
                { err, ...logCtx, sandboxId: late.id },
                `${label} cleanup failed after timeout`,
              ),
            );
        }
      },
      () => undefined,
    );
    const created = await Promise.race([creating, done.promise.then(() => undefined)]);
    if (!created) {
      abandoned = true;
      createAbort.abort();
      const msg =
        lastExit?.kind === 'closing'
          ? opts.closingError
          : `沙盒启动超时（${opts.startupMs ?? opts.totalMs}ms），请检查 Docker 服务与镜像后重试`;
      return opts.onError(msg);
    }
    sandbox = created;
    if (opts.startupMs !== undefined) {
      clearTimeout(timer);
      timer = setTimeout(() => finish({ kind: 'timeout' }), opts.totalMs);
    }

    const { child } = created;
    const reader = S.createNdjsonReader({
      maxBytes: S.SUPERVISOR_INPUT_MAX_BYTES,
      onLine: (line) => {
        if (oversize) return;
        const r = opts.parseLine(line);
        if (r) finish({ kind: 'result', value: r });
      },
      onOversize: () => {
        oversize = true;
        finish({ kind: 'output_too_large' });
      },
    });
    const outDone = readChunks(child.stdout, (c) => reader.push(c)).catch((err) =>
      finish({ kind: 'exited', detail: S.errorText(err) }),
    );
    const errDone = readChunks(child.stderr, collectErr).catch(() => undefined);
    void Promise.all([outDone, errDone, child.exited]).then(([, , code]) =>
      finish({
        kind: 'exited',
        detail: `退出码 ${String(child.signalCode === null ? code : null)}${child.signalCode === null ? '' : ` (${child.signalCode})`}`,
      }),
    );
    const w = child.stdin.write(`${JSON.stringify(opts.payload)}\n`);
    if (w instanceof Promise) void w.catch(() => undefined);

    const out = await done.promise;
    if (out.kind === 'timeout' || out.kind === 'closing') createAbort.abort();
    const tail = S.redactSecrets(stderr.trim()).split('\n').at(-1)?.slice(0, 300) ?? '';
    if (out.kind === 'result') return opts.onResult(out.value, stderr, tail);
    const reason =
      out.kind === 'closing'
        ? opts.closingError
        : out.kind === 'timeout' || out.kind === 'startup_timeout'
          ? opts.timeoutError
          : out.kind === 'output_too_large'
            ? `沙盒输出超过 ${S.SUPERVISOR_INPUT_MAX_BYTES} 字节上限`
            : `沙盒没有返回结果（${out.kind === 'exited' ? out.detail : out.kind}）`;
    logger.warn({ ...logCtx, stderr: S.redactSecrets(stderr) }, `${label} failed`);
    return opts.onError(tail ? `${reason}: ${tail}` : reason, tail || undefined);
  } catch (err) {
    if (lastExit?.kind === 'closing' || opts.closing?.aborted) {
      logger.warn(logCtx, `${label} cancelled by shutdown`);
      return opts.onError(opts.closingError);
    }
    logger.warn({ err, ...logCtx }, `${label} crashed`);
    return opts.onError(`无法启动沙盒：${S.redactSecrets(S.errorText(err))}`);
  } finally {
    clearTimeout(timer);
    opts.closing?.removeEventListener('abort', onClosing);
    if (sandbox && !destroyed) {
      destroyed = true;
      sandbox.child.kill('SIGKILL');
      await opts.provider
        .destroy(sandbox)
        .catch((err) => logger.warn({ err, ...logCtx }, `${label} cleanup failed`));
    }
  }
}

interface OneShotBaseDeps {
  provider: Pick<SandboxProvider, 'create' | 'destroy'>;
  resolveRuntimeEnvironment: RuntimeEnvironmentResolver;
  workspacesDir: string;
  hostWorkspacesDir: string;
  logger: Logger;
  redisUrl: string;
  closingSignal: AbortSignal;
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
      let env: S.ResolvedRuntimeEnvironment | undefined;
      const fail = (error: string, stderr?: string): S.ServerTestResult & { stderr?: string } => ({
        ok: false,
        tools: [],
        error,
        ...(stderr ? { stderr } : {}),
        ...(env ? { runtimeEnvironment: env } : {}),
        durationMs: Date.now() - startedAt,
      });

      const row = await repo.servers.getServer(input.db, serverId);
      if (!row) return fail(NOT_FOUND_MESSAGES.server);
      if (row.kind !== 'stdio') return fail('只支持 stdio 类型的连接测试');
      const secrets = row.secretsEncrypted
        ? await decryptSecrets(row.secretsEncrypted, input.secretKey)
        : {};
      const task = S.sandboxProbeTaskSchema.safeParse({
        kind: 'stdio',
        command: row.config.command,
        args: row.config.args,
        env: secrets,
      });
      if (!task.success) return fail('连接配置不完整，请检查命令后再测试');
      try {
        env = await input.resolveRuntimeEnvironment(runtimeEnvironmentId);
      } catch (err) {
        input.logger.warn(
          { err, serverId, runtimeEnvironmentId },
          'sandbox probe environment failed',
        );
        return fail(`无法解析运行环境：${S.redactSecrets(S.errorText(err))}`);
      }
      await mkdir(join(input.workspacesDir, 'sandbox-probes'), { recursive: true, mode: 0o700 });

      return runOneShotSandbox({
        provider: input.provider,
        logger: input.logger,
        closing,
        create: {
          image: env.imageId,
          workspaceDir: join(input.hostWorkspacesDir, 'sandbox-probes'),
          env: { HOME: '/tmp' },
          name: `agentport-probe-${crypto.getRandomValues(new Uint8Array(4)).toHex()}`,
          entrypoint: 'bun',
          command: ['dist/probe.js'],
        },
        payload: task.data,
        parseLine: (line) => S.parseJsonAs(line, S.sandboxProbeOutputSchema),
        startupMs: timeoutMs,
        totalMs: timeoutMs,
        stderrMaxBytes: S.SANDBOX_PROBE_STDERR_MAX_BYTES,
        stderrKeep: 'head',
        logCtx: { serverId },
        label: 'sandbox probe',
        closingError: 'worker 正在关停，连接测试已取消',
        timeoutError: `连接测试超时（${timeoutMs}ms），请检查 Server 是否能正常启动`,
        onError: fail,
        onResult: (out, stderr, tail) => {
          if (!out.ok) {
            input.logger.warn(
              { serverId, durationMs: Date.now() - startedAt, stderr: S.redactSecrets(stderr) },
              'sandbox probe reported failure',
            );
            return fail(S.redactSecrets(out.error ?? 'connection failed'), tail || undefined);
          }
          try {
            return {
              ok: true,
              ...(out.serverInfo ? { serverInfo: out.serverInfo } : {}),
              tools: S.limitToolCatalog(out.tools),
              runtimeEnvironment: env,
              durationMs: Date.now() - startedAt,
            };
          } catch (err) {
            return fail(S.redactSecrets(S.errorText(err)), tail || undefined);
          }
        },
      });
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
    processor: (closing) => async (job) => {
      const parsed = S.nativePluginActionSchema.safeParse(job.data);
      if (!parsed.success) throw new Error('invalid native plugin payload');
      const action = parsed.data;
      const startedAt = Date.now();
      const cacheDir = join(input.workspacesDir, 'plugin-cache');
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

      let image: string;
      try {
        image = (await input.resolveRuntimeEnvironment(null)).imageId;
      } catch (err) {
        input.logger.warn({ err, action: action.action }, 'native plugin environment failed');
        return { ok: false, error: `无法解析运行环境：${S.redactSecrets(S.errorText(err))}` };
      }

      return runOneShotSandbox<S.NativePluginOutput, S.NativePluginOutput>({
        provider: input.provider,
        logger: input.logger,
        closing,
        create: {
          image,
          workspaceDir: join(input.hostWorkspacesDir, 'native-plugin-actions'),
          env: { HOME: '/tmp', TMPDIR: '/tmp' },
          name: `agentport-native-plugin-${crypto.getRandomValues(new Uint8Array(4)).toHex()}`,
          entrypoint: 'bun',
          command: ['dist/native-plugins.js'],
          extraMounts: [
            {
              hostPath: join(input.hostWorkspacesDir, 'plugin-cache'),
              containerPath: S.PLUGIN_CACHE_CONTAINER_DIR,
            },
          ],
        },
        payload: action,
        parseLine: (line) => S.parseJsonAs(line, S.nativePluginOutputSchema),
        totalMs: S.NATIVE_PLUGIN_TIMEOUT_MS,
        stderrMaxBytes: 2 * 1024,
        stderrKeep: 'tail',
        logCtx: { action: action.action },
        label: 'native plugin sandbox',
        closingError: 'worker 正在关停，安装已取消',
        timeoutError: `沙盒动作超时（${S.NATIVE_PLUGIN_TIMEOUT_MS}ms）`,
        onError: (error) => ({ ok: false, error }),
        onResult: (out, stderr) => {
          if (!out.ok) {
            input.logger.warn(
              {
                action: action.action,
                duration: `${Date.now() - startedAt}ms`,
                stderr: S.redactSecrets(stderr),
              },
              'native plugin action reported failure',
            );
            return { ok: false, error: S.redactSecrets(out.error) };
          }
          return out;
        },
      });
    },
  });
}
