import { assertSafeUrl, assertServerEndpoint } from '@agentport/core/net-guard';
import type { SandboxProbeJob, Server, ServerTestResult } from '@agentport/shared';
import {
  limitToolCatalog,
  mcpEndpointPath,
  redactSecrets,
  SANDBOX_PROBE_WAIT_TIMEOUT_MS,
  SANDBOX_PROBES_QUEUE,
} from '@agentport/shared';
import {
  Client,
  StreamableHTTPClientTransport,
  type Transport,
} from '@modelcontextprotocol/client';
import { Cause, Effect } from 'effect';
import { type QueueJobLogger, runQueueJobAndWait } from '../../queue/job-wait.js';

const TIMEOUT_MS = 5000;
const toErr = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

function transportFor(server: Server, self?: { baseUrl: string; token: string }): Transport {
  if (server.kind === 'http') {
    return new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: server.headers, redirect: 'error' },
    });
  }
  if (server.kind === 'generated') {
    if (!self) throw new Error('generated server requires platform MCP endpoint info');
    return new StreamableHTTPClientTransport(
      new URL(`${self.baseUrl}${mcpEndpointPath(server.id)}`),
      {
        requestInit: { headers: { authorization: `Bearer ${self.token}` }, redirect: 'error' },
      },
    );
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
  const program = Effect.gen(function* () {
    if (server.kind === 'http') yield* Effect.promise(() => assertSafeUrl(server.url, nodeEnv));
    if (server.kind === 'generated')
      yield* Effect.promise(() =>
        assertServerEndpoint(server.baseUrl, { nodeEnv, allowlist: privateHostAllowlist }),
      );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const client = new Client({ name: 'agentport', version: '0.1.0' });
        yield* Effect.acquireRelease(
          Effect.sync(() => client),
          (c) => Effect.promise(() => c.close().catch(() => undefined)),
        );
        yield* Effect.tryPromise({
          try: () => client.connect(transportFor(server, self), { timeout: TIMEOUT_MS }),
          catch: toErr,
        }).pipe(Effect.timeout(TIMEOUT_MS));
        const listed = yield* Effect.tryPromise({
          try: () => client.listTools(undefined, { timeout: TIMEOUT_MS }),
          catch: toErr,
        }).pipe(Effect.timeout(TIMEOUT_MS));
        const version = client.getServerVersion();
        const tools = yield* Effect.try({
          try: () => limitToolCatalog(listed.tools),
          catch: toErr,
        });
        return {
          ...(version ? { serverInfo: { name: version.name, version: version.version } } : {}),
          tools,
        };
      }),
    );
  });

  const result = await Effect.runPromiseExit(program);
  const durationMs = Date.now() - startedAt;
  if (result._tag === 'Success') return { ok: true, ...result.value, durationMs };
  const squashed = Cause.squash(result.cause);
  const error = redactSecrets(
    squashed instanceof Error
      ? squashed.message
      : typeof squashed === 'string'
        ? squashed
        : 'connection failed',
  );
  logger?.warn(
    { serverId: server.id, kind: server.kind, durationMs, error },
    'mcp server test failed',
  );
  return { ok: false, tools: [], error, durationMs };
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
