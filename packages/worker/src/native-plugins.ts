import { chmod, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { WORKSPACE_DIR_MODE } from '@agentport/core';
import {
  errorText,
  NATIVE_PLUGIN_TIMEOUT_MS,
  NATIVE_PLUGINS_QUEUE,
  type NativePluginAction,
  type NativePluginOutput,
  nativePluginActionSchema,
  nativePluginOutputSchema,
  PLUGIN_CACHE_CONTAINER_DIR,
  parseJsonAs,
  redactSecrets,
} from '@agentport/shared';
import type { Logger } from 'pino';
import { startRedisWorker } from './queue-worker.js';
import { oneShotHandlers, runSandboxTask } from './sandbox/one-shot.js';
import type { SandboxCreateOptions, SandboxProvider } from './sandbox/provider.js';
import type { RuntimeEnvironmentResolver } from './sandbox/sessions.js';

const STDERR_TAIL_BYTES = 2 * 1024;
const ACTION_WORKSPACE = 'native-plugin-actions';
const CACHE_DIR = 'plugin-cache';

interface NativePluginsDeps {
  provider: Pick<SandboxProvider, 'create' | 'destroy'>;
  resolveRuntimeEnvironment: RuntimeEnvironmentResolver;
  workspacesDir: string;
  hostWorkspacesDir: string;
  logger: Logger;
  timeoutMs?: number;
  closing?: AbortSignal;
}

async function ensureCacheDir(deps: NativePluginsDeps): Promise<string> {
  const dir = join(deps.workspacesDir, CACHE_DIR);
  await mkdir(dir, { recursive: true, mode: WORKSPACE_DIR_MODE });
  await mkdir(join(deps.workspacesDir, ACTION_WORKSPACE), {
    recursive: true,
    mode: WORKSPACE_DIR_MODE,
  });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`Native plugin cache path must be a real directory: ${dir}`);
  }
  await chmod(dir, WORKSPACE_DIR_MODE);
  return dir;
}

function parseResultLine(line: string): NativePluginOutput | null {
  return parseJsonAs(line, nativePluginOutputSchema);
}

async function runNativePluginAction(
  deps: NativePluginsDeps,
  action: NativePluginAction,
): Promise<NativePluginOutput> {
  const timeoutMs = deps.timeoutMs ?? NATIVE_PLUGIN_TIMEOUT_MS;
  const startedAt = Date.now();
  const elapsed = (): { duration: string } => ({ duration: `${Date.now() - startedAt}ms` });

  try {
    await ensureCacheDir(deps);
  } catch (err) {
    deps.logger.error({ err }, 'native plugin cache unavailable');
    return { ok: false, error: `安装缓存不可用：${redactSecrets(errorText(err))}` };
  }

  let runtimeEnvironmentImageId: string;
  try {
    runtimeEnvironmentImageId = (await deps.resolveRuntimeEnvironment(null)).imageId;
  } catch (err) {
    deps.logger.warn({ err, action: action.action }, 'native plugin environment failed');
    return { ok: false, error: `无法解析运行环境：${redactSecrets(errorText(err))}` };
  }

  const createOptions: SandboxCreateOptions = {
    image: runtimeEnvironmentImageId,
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
  };

  return runSandboxTask<NativePluginOutput, NativePluginOutput>(
    {
      provider: deps.provider,
      logger: deps.logger,
      closing: deps.closing,
      create: createOptions,
      payload: action,
      parseLine: parseResultLine,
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

export async function registerNativePlugins(input: {
  provider: Pick<SandboxProvider, 'create' | 'destroy'>;
  resolveRuntimeEnvironment: RuntimeEnvironmentResolver;
  workspacesDir: string;
  hostWorkspacesDir: string;
  logger: Logger;
  redisUrl: string;
  closingSignal: AbortSignal;
}): Promise<{ close(): Promise<void> }> {
  const deps: NativePluginsDeps = {
    provider: input.provider,
    resolveRuntimeEnvironment: input.resolveRuntimeEnvironment,
    workspacesDir: input.workspacesDir,
    hostWorkspacesDir: input.hostWorkspacesDir,
    logger: input.logger,
  };

  return startRedisWorker<NativePluginAction>({
    queue: NATIVE_PLUGINS_QUEUE,
    redisUrl: input.redisUrl,
    logger: input.logger,
    failureMessage: 'native plugin job failed',
    externalSignal: input.closingSignal,
    processor: (signal) => async (job) => {
      const parsed = nativePluginActionSchema.safeParse(job.data);
      if (!parsed.success) throw new Error('invalid native plugin payload');
      return runNativePluginAction({ ...deps, closing: signal }, parsed.data);
    },
  });
}
