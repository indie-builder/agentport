import { chmod, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { decryptSecrets, NOT_FOUND_MESSAGES, WORKSPACE_DIR_MODE } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import {
  errorText,
  limitToolCatalog,
  NATIVE_PLUGIN_TIMEOUT_MS,
  NATIVE_PLUGINS_QUEUE,
  type NativePluginAction,
  type NativePluginOutput,
  nativePluginActionSchema,
  nativePluginOutputSchema,
  PLUGIN_CACHE_CONTAINER_DIR,
  parseJsonAs,
  type ResolvedRuntimeEnvironment,
  redactSecrets,
  SANDBOX_PROBE_STARTUP_TIMEOUT_MS,
  SANDBOX_PROBE_STDERR_MAX_BYTES,
  SANDBOX_PROBES_QUEUE,
  type SandboxProbeJob,
  type SandboxProbeOutput,
  type ServerTestResult,
  sandboxProbeJobSchema,
  sandboxProbeOutputSchema,
  sandboxProbeTaskSchema,
} from '@agentport/shared';
import type { Logger } from 'pino';
import { startRedisWorker } from './queue-runtime.js';
import { oneShotHandlers, runSandboxTask, type SandboxProvider } from './sandbox/provider.js';
import type { RuntimeEnvironmentResolver } from './sandbox/sessions.js';

const STDERR_TAIL_BYTES = 2 * 1024;
const ACTION_WORKSPACE = 'native-plugin-actions';
const CACHE_DIR = 'plugin-cache';

interface SandboxTaskWorkerDeps {
  provider: Pick<SandboxProvider, 'create' | 'destroy'>;
  resolveRuntimeEnvironment: RuntimeEnvironmentResolver;
  workspacesDir: string;
  hostWorkspacesDir: string;
  logger: Logger;
  closing?: AbortSignal;
}

async function runNativePluginAction(
  deps: SandboxTaskWorkerDeps,
  action: NativePluginAction,
): Promise<NativePluginOutput> {
  const timeoutMs = NATIVE_PLUGIN_TIMEOUT_MS;
  const startedAt = Date.now();
  const elapsed = () => ({ duration: `${Date.now() - startedAt}ms` });
  try {
    const dir = join(deps.workspacesDir, CACHE_DIR);
    await mkdir(dir, { recursive: true, mode: WORKSPACE_DIR_MODE });
    await mkdir(join(deps.workspacesDir, ACTION_WORKSPACE), {
      recursive: true,
      mode: WORKSPACE_DIR_MODE,
    });
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error(`Native plugin cache path must be a real directory: ${dir}`);
    await chmod(dir, WORKSPACE_DIR_MODE);
  } catch (err) {
    deps.logger.error({ err }, 'native plugin cache unavailable');
    return { ok: false, error: `安装缓存不可用：${redactSecrets(errorText(err))}` };
  }
  let imageId: string;
  try {
    imageId = (await deps.resolveRuntimeEnvironment(null)).imageId;
  } catch (err) {
    deps.logger.warn({ err, action: action.action }, 'native plugin environment failed');
    return { ok: false, error: `无法解析运行环境：${redactSecrets(errorText(err))}` };
  }
  return runSandboxTask<NativePluginOutput, NativePluginOutput>(
    {
      provider: deps.provider,
      logger: deps.logger,
      closing: deps.closing,
      create: {
        image: imageId,
        workspaceDir: join(deps.hostWorkspacesDir, ACTION_WORKSPACE),
        env: { HOME: '/tmp', TMPDIR: '/tmp' },
        name: `agentport-native-plugin-${crypto.getRandomValues(new Uint8Array(4)).toHex()}`,
        entrypoint: 'bun',
        command: ['dist/native-plugins.js'],
        extraMounts: [
          {
            hostPath: join(deps.hostWorkspacesDir, CACHE_DIR),
            containerPath: PLUGIN_CACHE_CONTAINER_DIR,
          },
        ],
      },
      payload: action,
      parseLine: (line) => parseJsonAs(line, nativePluginOutputSchema),
      totalMs: timeoutMs,
      stderrMaxBytes: STDERR_TAIL_BYTES,
      stderrKeep: 'tail',
      logContext: { action: action.action },
      cleanupLog: 'native plugin sandbox cleanup failed',
      lateCleanupLog: 'native plugin sandbox cleanup failed after timeout',
    },
    oneShotHandlers<NativePluginOutput, NativePluginOutput>({
      logger: deps.logger,
      logContext: { action: action.action },
      elapsed,
      timeoutMs,
      closingMessage: 'worker 正在关停，安装已取消',
      timeoutMessage: `沙盒动作超时（${timeoutMs}ms）`,
      reportedFailureLog: 'native plugin action reported failure',
      failedLog: 'native plugin sandbox failed',
      cancelledLog: 'native plugin action cancelled by shutdown',
      crashedLog: 'native plugin sandbox crashed',
      onFailure: (error) => ({ ok: false, error }),
      onSuccess: (output) => output,
    }),
  );
}

export function registerNativePlugins(
  input: SandboxTaskWorkerDeps & { redisUrl: string; closingSignal: AbortSignal },
) {
  return startRedisWorker<NativePluginAction>({
    queue: NATIVE_PLUGINS_QUEUE,
    redisUrl: input.redisUrl,
    logger: input.logger,
    failureMessage: 'native plugin job failed',
    externalSignal: input.closingSignal,
    processor: (signal) => async (job) => {
      const parsed = nativePluginActionSchema.safeParse(job.data);
      if (!parsed.success) throw new Error('invalid native plugin payload');
      return runNativePluginAction({ ...input, closing: signal }, parsed.data);
    },
  });
}

interface ProbeOutcome extends ServerTestResult {
  stderr?: string;
}

async function runSandboxProbe(
  deps: SandboxTaskWorkerDeps & { db: Database; secretKey: string },
  serverId: string,
  runtimeEnvironmentId: string | null = null,
): Promise<ProbeOutcome> {
  const timeoutMs = SANDBOX_PROBE_STARTUP_TIMEOUT_MS;
  const startedAt = Date.now();
  const elapsed = () => ({ durationMs: Date.now() - startedAt });
  let runtimeEnvironment: ResolvedRuntimeEnvironment | undefined;
  const failure = (error: string, stderr?: string): ProbeOutcome => ({
    ok: false,
    tools: [],
    error,
    ...(stderr ? { stderr } : {}),
    ...(runtimeEnvironment === undefined ? {} : { runtimeEnvironment }),
    ...elapsed(),
  });
  const row = await repo.servers.getServer(deps.db, serverId);
  if (!row) return failure(NOT_FOUND_MESSAGES.server);
  if (row.kind !== 'stdio') return failure('只支持 stdio 类型的连接测试');
  const secrets = row.secretsEncrypted
    ? await decryptSecrets(row.secretsEncrypted, deps.secretKey)
    : {};
  const task = sandboxProbeTaskSchema.safeParse({
    kind: 'stdio',
    command: row.config.command,
    args: row.config.args,
    env: secrets,
  });
  if (!task.success) return failure('连接配置不完整，请检查命令后再测试');
  let resolved: ResolvedRuntimeEnvironment;
  try {
    resolved = await deps.resolveRuntimeEnvironment(runtimeEnvironmentId);
  } catch (err) {
    deps.logger.warn({ err, serverId, runtimeEnvironmentId }, 'sandbox probe environment failed');
    return failure(`无法解析运行环境：${redactSecrets(errorText(err))}`);
  }
  runtimeEnvironment = resolved;
  const workspaceDir = join(deps.hostWorkspacesDir, 'sandbox-probes');
  await mkdir(join(deps.workspacesDir, 'sandbox-probes'), { recursive: true, mode: 0o700 });
  return runSandboxTask<SandboxProbeOutput, ProbeOutcome>(
    {
      provider: deps.provider,
      logger: deps.logger,
      closing: deps.closing,
      create: {
        image: resolved.imageId,
        workspaceDir,
        env: { HOME: '/tmp' },
        name: `agentport-probe-${crypto.getRandomValues(new Uint8Array(4)).toHex()}`,
        entrypoint: 'bun',
        command: ['dist/probe.js'],
      },
      payload: task.data,
      parseLine: (line) => parseJsonAs(line, sandboxProbeOutputSchema),
      startupMs: timeoutMs,
      totalMs: timeoutMs,
      stderrMaxBytes: SANDBOX_PROBE_STDERR_MAX_BYTES,
      stderrKeep: 'head',
      logContext: { serverId },
      cleanupLog: 'sandbox probe cleanup failed',
      lateCleanupLog: 'sandbox probe cleanup failed after timeout',
    },
    oneShotHandlers<SandboxProbeOutput, ProbeOutcome>({
      logger: deps.logger,
      logContext: { serverId },
      elapsed,
      timeoutMs,
      closingMessage: 'worker 正在关停，连接测试已取消',
      timeoutMessage: `连接测试超时（${timeoutMs}ms），请检查 Server 是否能正常启动`,
      reportedFailureLog: 'sandbox probe reported failure',
      failedLog: 'sandbox probe failed',
      cancelledLog: 'sandbox probe cancelled by shutdown',
      crashedLog: 'sandbox probe crashed',
      onFailure: failure,
      onSuccess: (output, stderrTail) => {
        try {
          return {
            ok: true,
            ...(output.serverInfo ? { serverInfo: output.serverInfo } : {}),
            tools: limitToolCatalog(output.tools),
            runtimeEnvironment,
            ...elapsed(),
          };
        } catch (err) {
          return failure(redactSecrets(errorText(err)), stderrTail);
        }
      },
    }),
  );
}

export function registerSandboxProbe(
  input: SandboxTaskWorkerDeps & {
    db: Database;
    secretKey: string;
    redisUrl: string;
    concurrency: number;
    closingSignal: AbortSignal;
  },
) {
  return startRedisWorker<SandboxProbeJob>({
    queue: SANDBOX_PROBES_QUEUE,
    redisUrl: input.redisUrl,
    logger: input.logger,
    failureMessage: 'sandbox probe job failed',
    concurrency: input.concurrency,
    externalSignal: input.closingSignal,
    processor: (signal) => async (job) => {
      const parsed = sandboxProbeJobSchema.safeParse(job.data);
      if (!parsed.success) throw new Error('invalid sandbox probe payload');
      return runSandboxProbe(
        { ...input, closing: signal },
        parsed.data.serverId,
        parsed.data.runtimeEnvironmentId ?? null,
      );
    },
  });
}
