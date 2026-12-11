import { assertSafeUrl, assertServerEndpoint } from '@agentport/core/net-guard';
import * as S from '@agentport/shared';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { runQueueJobAndWait, type RunQueueJobAndWaitInput } from '../../queue/job-wait.js';
import { withTimeout } from '../mcp-kit.js';

const TIMEOUT_MS = 5000;
type TestLogger = RunQueueJobAndWaitInput['logger'];

export async function testConnection(
  server: S.Server,
  nodeEnv?: string,
  self?: { baseUrl: string; token: string },
  logger?: TestLogger,
  privateHostAllowlist = '',
): Promise<S.ServerTestResult> {
  const t0 = Date.now();
  try {
    let url: string;
    let headers: Record<string, string>;
    if (server.kind === 'http') {
      await assertSafeUrl(server.url, nodeEnv);
      [url, headers] = [server.url, server.headers];
    } else if (server.kind === 'generated') {
      await assertServerEndpoint(server.baseUrl, { nodeEnv, allowlist: privateHostAllowlist });
      if (!self) throw new Error('generated server requires platform MCP endpoint info');
      [url, headers] = [`${self.baseUrl}${S.mcpEndpointPath(server.id)}`, { authorization: `Bearer ${self.token}` }];
    } else {
      throw new Error('stdio server 只能在沙盒内测试');
    }
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers, redirect: 'error' } });
    const client = new Client({ name: 'agentport', version: '0.1.0' });
    try {
      await withTimeout(client.connect(transport, { timeout: TIMEOUT_MS }), TIMEOUT_MS, 'connect');
      const listed = await withTimeout(client.listTools(undefined, { timeout: TIMEOUT_MS }), TIMEOUT_MS, 'listTools');
      const v = client.getServerVersion();
      const info = v ? { serverInfo: { name: v.name, version: v.version } } : {};
      return { ok: true, ...info, tools: S.limitToolCatalog(listed.tools), durationMs: Date.now() - t0 };
    } finally {
      await client.close().catch(() => undefined);
    }
  } catch (err) {
    const durationMs = Date.now() - t0;
    const error = S.redactSecrets(
      err instanceof Error ? err.message : typeof err === 'string' ? err : 'connection failed',
    );
    logger?.warn({ serverId: server.id, kind: server.kind, durationMs, error }, 'mcp server test failed');
    return { ok: false, tools: [], error, durationMs };
  }
}

export async function testStdioInSandbox(
  serverId: string,
  logger: TestLogger,
  options: { runtimeEnvironmentId?: string | null; timeoutMs?: number; redisUrl: string },
): Promise<S.ServerTestResult> {
  const timeoutMs = options.timeoutMs ?? S.SANDBOX_PROBE_WAIT_TIMEOUT_MS;
  const t0 = Date.now();
  const payload: S.SandboxProbeJob = {
    serverId,
    ...(options.runtimeEnvironmentId ? { runtimeEnvironmentId: options.runtimeEnvironmentId } : {}),
  };
  const res = await runQueueJobAndWait({
    redisUrl: options.redisUrl,
    queueName: S.SANDBOX_PROBES_QUEUE,
    jobName: 'probe',
    payload,
    timeoutMs,
    logger: { warn: (obj: object) => logger.warn(obj, 'sandbox probe queue error') },
  });
  if (res.status === 'completed') return res.value as S.ServerTestResult;
  const failRes = (error: string): S.ServerTestResult => ({ ok: false, tools: [], error, durationMs: Date.now() - t0 });
  if (res.status === 'timeout') {
    logger.warn({ serverId, timeoutMs }, 'sandbox probe timed out before returning a result');
    return failRes(`连接测试等待超时（${Math.round(timeoutMs / 1000)} 秒），请确认 worker 与 Docker 正常`);
  }
  const err = res.status === 'failed' ? new Error(res.message) : res.error;
  logger.warn({ err, serverId }, 'sandbox probe failed before returning a result');
  return failRes('连接测试队列不可用，请确认 worker 正在运行后重试');
}
