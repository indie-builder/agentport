import { assertSafeUrl, assertServerEndpoint } from '@agentport/core/net-guard';
import type { SandboxProbeJob, Server, ServerTestResult } from '@agentport/shared';
import {
  limitToolCatalog,
  mcpEndpointPath,
  redactSecrets,
  SANDBOX_PROBE_WAIT_TIMEOUT_MS,
  SANDBOX_PROBES_QUEUE,
} from '@agentport/shared';
import { Client, StreamableHTTPClientTransport, type Transport } from '@modelcontextprotocol/client';

import { type QueueJobLogger, runQueueJobAndWait } from '../../queue/job-wait.js';

const TIMEOUT_MS = 5000;

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function transportFor(server: Server, self?: { baseUrl: string; token: string }): Transport {
  if (server.kind === 'http') {
    return new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: server.headers, redirect: 'error' },
    });
  }
  if (server.kind === 'generated') {
    if (!self) throw new Error('generated server requires platform MCP endpoint info');
    return new StreamableHTTPClientTransport(new URL(`${self.baseUrl}${mcpEndpointPath(server.id)}`), {
      requestInit: { headers: { authorization: `Bearer ${self.token}` }, redirect: 'error' },
    });
  }
  throw new Error('stdio server 只能在沙盒内测试');
}

export async function testConnection(
  server: Server,
  nodeEnv?: string,
  self?: { baseUrl: string; token: string },
  logger?: QueueJobLogger,
  privateHostAllowlist = '',
): Promise<ServerTestResult> {
  const startedAt = Date.now();
  try {
    if (server.kind === 'http') await assertSafeUrl(server.url, nodeEnv);
    if (server.kind === 'generated')
      await assertServerEndpoint(server.baseUrl, { nodeEnv, allowlist: privateHostAllowlist });
    const client = new Client({ name: 'agentport', version: '0.1.0' });
    try {
      await withTimeout(client.connect(transportFor(server, self), { timeout: TIMEOUT_MS }), TIMEOUT_MS, 'connect');
      const listed = await withTimeout(client.listTools(undefined, { timeout: TIMEOUT_MS }), TIMEOUT_MS, 'listTools');
      const version = client.getServerVersion();
      const tools = limitToolCatalog(listed.tools);
      return {
        ok: true,
        ...(version ? { serverInfo: { name: version.name, version: version.version } } : {}),
        tools,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      await client.close().catch(() => undefined);
    }
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const error = redactSecrets(
      err instanceof Error ? err.message : typeof err === 'string' ? err : 'connection failed',
    );
    logger?.warn({ serverId: server.id, kind: server.kind, durationMs, error }, 'mcp server test failed');
    return { ok: false, tools: [], error, durationMs };
  }
}

export async function testStdioInSandbox(
  serverId: string,
  logger: QueueJobLogger,
  options: { runtimeEnvironmentId?: string | null; timeoutMs?: number; redisUrl: string },
): Promise<ServerTestResult> {
  const timeoutMs = options.timeoutMs ?? SANDBOX_PROBE_WAIT_TIMEOUT_MS;
  const startedAt = Date.now();
  const payload: SandboxProbeJob = {
    serverId,
    ...(options.runtimeEnvironmentId ? { runtimeEnvironmentId: options.runtimeEnvironmentId } : {}),
  };
  const result = await runQueueJobAndWait({
    redisUrl: options.redisUrl,
    queueName: SANDBOX_PROBES_QUEUE,
    jobName: 'probe',
    payload,
    timeoutMs,
    logger: { warn: (obj: object) => logger.warn(obj, 'sandbox probe queue error') },
  });
  if (result.status === 'completed') return result.value as ServerTestResult;
  if (result.status === 'timeout') {
    logger.warn({ serverId, timeoutMs }, 'sandbox probe timed out before returning a result');
    return {
      ok: false,
      tools: [],
      error: `连接测试等待超时（${Math.round(timeoutMs / 1000)} 秒），请确认 worker 与 Docker 正常`,
      durationMs: Date.now() - startedAt,
    };
  }
  logger.warn(
    { err: result.status === 'failed' ? new Error(result.message) : result.error, serverId },
    'sandbox probe failed before returning a result',
  );
  return {
    ok: false,
    tools: [],
    error: '连接测试队列不可用，请确认 worker 正在运行后重试',
    durationMs: Date.now() - startedAt,
  };
}
