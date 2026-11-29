import { existsSync } from 'node:fs';
import {
  ANTHROPIC_DEFAULT_BASE_URL,
  CONTENT_BLOCKED_MESSAGE,
  decryptSecrets,
  envProviderDestination,
  providerRouteDestination,
  providerRouteMatches,
  readCappedBytes,
} from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { type Database, repo } from '@agentport/db';
import {
  PROVIDER_NETWORK_MESSAGE,
  PROVIDER_TIMEOUT_MESSAGE,
  type ProviderErrorKind,
  providerErrorKindForStatus,
  utcMonthStart,
} from '@agentport/shared';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Config } from './config.js';

const MESSAGE_PATH = '/v1/messages';
const MODELS_PATH = '/v1/models';
const MESSAGE_PATHS = new Set([MESSAGE_PATH, `${MESSAGE_PATH}/count_tokens`]);
const modelRequestSchema = z.object({ model: z.string() });
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const RETRYABLE_STATUS_CODES = new Set([401, 403, 408, 429]);
const FIRST_SSE_EVENTS = new Set([
  'error',
  'content_block_start',
  'content_block_delta',
  'message_delta',
  'message_stop',
]);

export const toDockerHostUrl = (value: string): string =>
  value.replace(/\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)(?=[:/]|$)/, '//host.docker.internal');

export const modelProxyUpstream = (
  baseUrl: string | undefined,
  inContainer: boolean = existsSync('/.dockerenv'),
): string => {
  const value = baseUrl ?? ANTHROPIC_DEFAULT_BASE_URL;
  return inContainer ? toDockerHostUrl(value) : value;
};

export function sdkEnv(cwd: string, anthropicBaseUrl: string | undefined): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: cwd,
    CLAUDE_CONFIG_DIR: cwd,
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  };
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  if (anthropicBaseUrl) env.ANTHROPIC_BASE_URL = modelProxyUpstream(anthropicBaseUrl);
  return env;
}

export async function resolveProviderUpstreams(
  db: Database,
  config: Pick<Config, 'APP_SECRET_KEY' | 'NODE_ENV' | 'MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST'>,
  model: string | undefined,
  runId: string,
  envBaseUrl: string,
  conversationId?: string,
): Promise<ProviderResolution> {
  const resolvedConversationId =
    conversationId ?? (await repo.runs.getRunConversationId(db, runId));
  if (resolvedConversationId === null) return { routed: true, blocked: true };
  const [approval, conversation, history] = await Promise.all([
    repo.security.getApprovedPolicyApprovalForRun(db, runId),
    repo.security.getApprovedPolicyApprovalForConversation(db, resolvedConversationId),
    repo.modelProviders.listHistoricalProviderDestinations(db, resolvedConversationId, runId),
  ]);
  const destination = (conversation ?? approval ?? history[0])?.destination;
  if (
    destination === null ||
    (approval !== null && approval.destination !== destination) ||
    history.some((r) => r.destination !== destination)
  ) {
    return { routed: true, blocked: true };
  }
  if (
    destination === 'env' ||
    destination === providerRouteDestination(envProviderDestination(envBaseUrl))
  )
    return { routed: false };
  const providers = (await repo.modelProviders.listEnabledModelProviders(db)).filter(
    (p) =>
      (model === undefined || p.models.includes(model)) &&
      (destination === undefined || providerRouteMatches(destination, p)),
  );
  if (providers.length === 0)
    return destination === undefined ? { routed: false } : { routed: true, blocked: true };
  const month = utcMonthStart();
  const candidates = await Promise.all(
    providers.map(async (provider) => {
      if (provider.monthlyBudgetUsd !== null) {
        const usage = await repo.modelProviders.providerUsageForModel(db, provider.id, month);
        if (usage.costUsd >= Number(provider.monthlyBudgetUsd)) return null;
      }
      try {
        await assertServerEndpoint(provider.baseUrl, {
          nodeEnv: config.NODE_ENV,
          allowlist: config.MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST,
        });
        const baseUrl = new URL(provider.baseUrl);
        if (
          (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') ||
          baseUrl.username ||
          baseUrl.password
        )
          return null;
        const credential = (
          await decryptSecrets(provider.credentialEncrypted, config.APP_SECRET_KEY)
        ).credential;
        return credential ? { providerId: provider.id, baseUrl, credential } : null;
      } catch {
        return null;
      }
    }),
  );
  const [first, ...rest] = candidates.filter((c) => c !== null);
  return first === undefined
    ? { routed: true, blocked: true }
    : { routed: true, blocked: false, providers: [first, ...rest] };
}

type ProviderResolution =
  | { routed: false }
  | { routed: true; blocked: true }
  | {
      routed: true;
      blocked: false;
      providers: [
        { baseUrl: URL; credential: string; providerId: string },
        ...{ baseUrl: URL; credential: string; providerId: string }[],
      ];
    };

export interface ModelProxy {
  url: string;
  localUrl: string;
  issueToken: (runId: string) => string;
  revokeToken: (runId: string) => void;
  close: () => Promise<void>;
}

interface ProxyRequestContext {
  runId?: string | undefined;
  model?: string | undefined;
  providerId?: string | undefined;
  upstreamRequestId?: string | undefined;
  startedAt?: number | undefined;
}

const errorResponse = (status: number, type: string, message: string): Response =>
  new Response(JSON.stringify({ error: { type, message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function modelOf(body: Buffer): string | undefined {
  if (body.length === 0) return undefined;
  try {
    return modelRequestSchema.safeParse(JSON.parse(body.toString('utf8'))).data?.model;
  } catch {
    return undefined;
  }
}

function createSseInspector() {
  const decoder = new TextDecoder();
  let firstEvent: string | undefined;
  let messageStopped = false;
  let streamError = false;
  let partialLine = '';
  let previousCR = false;
  let event = '';
  let hasData = false;
  return {
    inspectChunk(chunk: Uint8Array) {
      const text = decoder.decode(chunk, { stream: true });
      if (!text) return;
      const lines = (previousCR ? text.replace(/^\n/, '') : text).split(/\r\n?|\n/);
      previousCR = text.endsWith('\r');
      const tail = lines.pop() ?? '';
      for (const segment of lines) {
        const line = partialLine + segment;
        partialLine = '';
        if (line === '') {
          if (hasData || event === 'error') {
            if (FIRST_SSE_EVENTS.has(event)) firstEvent ??= event;
            if (event === 'message_stop') messageStopped = true;
            if (event === 'error') streamError = true;
          }
          event = '';
          hasData = false;
        } else if (line === 'event' || line.startsWith('event:'))
          event = line.slice(6).replace(/^ /, '');
        else if (line === 'data' || line.startsWith('data:')) hasData = true;
      }
      partialLine = (partialLine + tail).slice(0, 32);
    },
    firstEvent: () => firstEvent,
    incomplete: () => streamError || !messageStopped,
  };
}

async function readSsePrefix(
  upstreamBody: ReadableStream<Uint8Array> | null,
  inspector: ReturnType<typeof createSseInspector>,
) {
  const prefix: Uint8Array[] = [];
  const reader = upstreamBody?.getReader();
  let prefixBytes = 0;
  let readFailed = false;
  if (reader) {
    try {
      while (inspector.firstEvent() === undefined && prefixBytes < MAX_BODY_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        prefix.push(value);
        prefixBytes += value.byteLength;
        inspector.inspectChunk(value);
      }
    } catch {
      readFailed = true;
    } finally {
      reader.releaseLock();
    }
  }
  return { prefix, readFailed };
}

const isRetryableStatus = (code: number) =>
  RETRYABLE_STATUS_CODES.has(code) || (code >= 300 && code < 400) || code >= 500;

export async function startModelProxy(options: {
  logger: Logger;
  upstreamBaseUrl: string;
  apiKey?: string;
  authToken?: string;
  port?: number;
  resolveRun: (
    token: string,
  ) => Promise<{ runId: string; conversationId?: string; agentId?: string } | null>;
  checkOutbound?: (input: {
    runId: string;
    agentId?: string;
    model?: string;
    body: Buffer;
  }) => Promise<{ blocked: boolean; body: Buffer }>;
  resolveProviders?: (
    run: { runId: string; conversationId?: string },
    model: string | undefined,
  ) => Promise<ProviderResolution>;
  recordProviderServed?: (input: { runId: string; providerId: string }) => Promise<void> | void;
  recordProviderResult?: (input: repo.modelProviders.ProviderRequestRecord) => Promise<void> | void;
}): Promise<ModelProxy | null> {
  const { logger, upstreamBaseUrl } = options;
  const upstreamCredential = options.apiKey ?? options.authToken;
  if (!upstreamCredential && !options.resolveProviders) return null;
  const activeRuns = new Set<string>();
  const upstream = new URL(upstreamBaseUrl);

  const server = Bun.serve({
    port: options.port ?? 0,
    hostname: '0.0.0.0',
    idleTimeout: 0,
    fetch(request) {
      const ctx: ProxyRequestContext = {};
      return handle(request, ctx).catch((err: unknown) => {
        logger.error({ err, ...ctx }, 'model proxy request failed');
        return errorResponse(500, 'proxy_error', 'proxy failed');
      });
    },
  });

  async function handle(request: Request, ctx: ProxyRequestContext): Promise<Response> {
    const startedAt = Date.now();
    const url = new URL(request.url);
    const messageRequest = MESSAGE_PATHS.has(url.pathname);
    const generates = request.method === 'POST' && url.pathname === MESSAGE_PATH;
    const reject = (
      status: number,
      type: string,
      message: string,
      logObj?: Record<string, unknown>,
      logMsg?: string,
    ) => {
      if (logMsg) logger.warn({ status, ...logObj }, logMsg);
      return errorResponse(status, type, message);
    };
    if (
      !messageRequest &&
      url.pathname !== MODELS_PATH &&
      !url.pathname.startsWith(`${MODELS_PATH}/`)
    ) {
      return reject(
        404,
        'not_found',
        'path not proxied',
        { path: url.pathname },
        'model proxy rejected path',
      );
    }
    const token = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!token)
      return reject(
        401,
        'unauthorized',
        'missing token',
        { path: url.pathname },
        'model proxy rejected token: missing',
      );
    const run = await options.resolveRun(token);
    if (!run || !activeRuns.has(run.runId)) {
      return reject(
        401,
        'unauthorized',
        'invalid token',
        { path: url.pathname, ...(run ? { runId: run.runId } : {}) },
        'model proxy rejected token: invalid or revoked',
      );
    }
    ctx.runId = run.runId;
    let body: Buffer;
    try {
      body = await readCappedBytes(request, MAX_BODY_BYTES, 'model proxy request');
    } catch {
      return errorResponse(413, 'payload_too_large', 'body too large');
    }
    ctx.startedAt = startedAt;
    const validatesModel = messageRequest && (options.resolveProviders || options.checkOutbound);
    ctx.model = validatesModel ? modelOf(body) : undefined;
    if (validatesModel && ctx.model === undefined)
      return errorResponse(400, 'invalid_request_error', 'missing or invalid model');
    if (messageRequest && options.checkOutbound) {
      const checked = await options.checkOutbound({
        runId: run.runId,
        ...(run.agentId === undefined ? {} : { agentId: run.agentId }),
        ...(ctx.model === undefined ? {} : { model: ctx.model }),
        body,
      });
      if (checked.blocked || (!checked.body.equals(body) && modelOf(checked.body) !== ctx.model))
        return errorResponse(403, 'content_blocked', CONTENT_BLOCKED_MESSAGE);
      body = checked.body;
    }
    const resolved = await options.resolveProviders?.(run, ctx.model);
    const attempts: Array<{ baseUrl: URL; credential: string; providerId?: string }> =
      resolved?.routed
        ? resolved.blocked
          ? []
          : resolved.providers
        : upstreamCredential
          ? [{ baseUrl: upstream, credential: upstreamCredential }]
          : [];
    if (attempts.length === 0) {
      const blocked = resolved?.routed === true && resolved.blocked;
      return reject(
        502,
        'proxy_error',
        blocked
          ? 'Matching model providers are unavailable: monthly budget exhausted, endpoint validation failed, or credential unavailable'
          : 'no provider',
        { runId: ctx.runId, model: ctx.model, blocked },
        'model proxy has no upstream provider',
      );
    }

    const abort = new AbortController();
    request.signal.addEventListener('abort', () => abort.abort());
    if (request.signal.aborted) return new Response(null, { status: 499 });
    let failoverFrom: string | undefined;
    let lastStatus: number | undefined;
    let lastError: ProviderErrorKind | undefined;

    try {
      for (const attempt of attempts) {
        if (abort.signal.aborted) return new Response(null, { status: 499 });
        const { providerId } = attempt;
        const target = new URL(attempt.baseUrl);
        target.pathname = target.pathname.replace(/\/+$/, '') + url.pathname;
        target.search = url.search;
        target.hash = '';
        const beta = request.headers.get('anthropic-beta');
        const headers: Record<string, string> = {
          'content-type': request.headers.get('content-type') ?? 'application/json',
          accept: request.headers.get('accept') ?? 'application/json',
          'x-api-key': attempt.credential,
          authorization: `Bearer ${attempt.credential}`,
          'anthropic-version': request.headers.get('anthropic-version') ?? '2023-06-01',
          ...(beta !== null ? { 'anthropic-beta': beta } : {}),
        };
        const attemptStarted = Date.now();
        const recordAttempt = async (
          result: Pick<
            repo.modelProviders.ProviderRequestRecord,
            'statusCode' | 'errorKind' | 'upstreamRequestId' | 'error'
          >,
        ) => {
          if (providerId === undefined) return;
          ctx.providerId = providerId;
          try {
            await options.recordProviderResult?.({
              providerId,
              runId: generates ? run.runId : null,
              logOnly: !generates,
              model: ctx.model ?? null,
              durationMs: Date.now() - attemptStarted,
              failoverFromProviderId: failoverFrom ?? null,
              ...result,
            });
          } catch (err) {
            logger.warn({ err, ...ctx }, 'model proxy provider record failed');
          }
        };

        const startAbort = new AbortController();
        const startTimer = setTimeout(() => startAbort.abort(), 60_000);
        let upstreamRes: Response;
        try {
          upstreamRes = await fetch(target, {
            method: request.method,
            headers,
            redirect: 'manual',
            signal: AbortSignal.any([abort.signal, startAbort.signal]),
            ...(body.length > 0 && request.method !== 'GET' && request.method !== 'HEAD'
              ? { body }
              : {}),
          });
        } catch {
          clearTimeout(startTimer);
          if (abort.signal.aborted) return new Response(null, { status: 499 });
          const timedOut = startAbort.signal.aborted;
          lastError = timedOut ? 'timeout' : 'network';
          await recordAttempt({
            errorKind: lastError,
            error: timedOut ? PROVIDER_TIMEOUT_MESSAGE : PROVIDER_NETWORK_MESSAGE,
          });
          failoverFrom = providerId;
          continue;
        }

        const upstreamRequestId = upstreamRes.headers.get('request-id');
        ctx.upstreamRequestId = upstreamRequestId ?? undefined;
        const statusCode = upstreamRes.status;
        if (providerId !== undefined && isRetryableStatus(statusCode)) {
          clearTimeout(startTimer);
          lastStatus = statusCode;
          lastError = providerErrorKindForStatus(statusCode);
          await recordAttempt({ statusCode, errorKind: lastError, upstreamRequestId });
          failoverFrom = providerId;
          await upstreamRes.body?.cancel().catch(() => undefined);
          continue;
        }

        const contentType = upstreamRes.headers.get('content-type') ?? 'application/json';
        const sse =
          generates &&
          providerId !== undefined &&
          upstreamRes.ok &&
          contentType.split(';', 1)[0]?.trim().toLowerCase() === 'text/event-stream';
        const inspector = sse ? createSseInspector() : undefined;
        const upstreamBody = upstreamRes.body;
        let prefix: Uint8Array[] = [];
        if (inspector !== undefined) {
          const read = await readSsePrefix(upstreamBody, inspector);
          prefix = read.prefix;
          clearTimeout(startTimer);
          if (abort.signal.aborted) return new Response(null, { status: 499 });
          if (inspector.firstEvent() === undefined || inspector.firstEvent() === 'error') {
            const timedOut = startAbort.signal.aborted;
            lastStatus = statusCode;
            lastError = timedOut ? 'timeout' : read.readFailed ? 'network' : 'upstream';
            await upstreamBody?.cancel().catch(() => undefined);
            await recordAttempt({
              statusCode,
              upstreamRequestId,
              errorKind: lastError,
              error: timedOut
                ? PROVIDER_TIMEOUT_MESSAGE
                : read.readFailed
                  ? '上游响应中断'
                  : '上游未能开始流式响应',
            });
            failoverFrom = providerId;
            continue;
          }
        } else clearTimeout(startTimer);

        if (
          generates &&
          providerId !== undefined &&
          upstreamRes.ok &&
          options.recordProviderServed
        ) {
          try {
            await options.recordProviderServed({ runId: run.runId, providerId });
          } catch (err) {
            logger.warn({ err, ...ctx, providerId }, 'model proxy served provider record failed');
            await upstreamBody?.cancel().catch(() => undefined);
            await recordAttempt({
              statusCode,
              upstreamRequestId,
              errorKind: 'upstream',
              error: '供应商归属写回失败',
            });
            return abort.signal.aborted
              ? new Response(null, { status: 499 })
              : errorResponse(502, 'proxy_error', 'provider attribution unavailable');
          }
          if (abort.signal.aborted) return new Response(null, { status: 499 });
        }

        const responseHeaders: Record<string, string> = {
          'content-type': contentType,
          ...(upstreamRequestId ? { 'request-id': upstreamRequestId } : {}),
        };
        const finalize = async (): Promise<void> => {
          const incompleteStream = inspector?.incomplete() ?? false;
          await recordAttempt({
            statusCode,
            upstreamRequestId,
            errorKind:
              upstreamRes.ok && !incompleteStream ? null : providerErrorKindForStatus(statusCode),
            ...(incompleteStream ? { error: '上游未完成流式响应' } : {}),
          });
          logger.info(
            {
              runId: ctx.runId,
              model: ctx.model,
              providerId,
              status: statusCode,
              durationMs: Date.now() - startedAt,
              upstreamRequestId,
            },
            'model proxy request',
          );
        };
        if (!upstreamBody) {
          await finalize();
          return new Response(null, { status: statusCode, headers: responseHeaders });
        }
        const reader = upstreamBody.getReader();
        let downstreamCancelled = false;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of prefix) controller.enqueue(chunk);
            },
            async pull(controller) {
              try {
                const { done, value } = await reader.read();
                if (done) {
                  if (!downstreamCancelled) {
                    await finalize();
                    controller.close();
                  }
                  return;
                }
                inspector?.inspectChunk(value);
                if (!downstreamCancelled) controller.enqueue(value);
              } catch (err) {
                if (downstreamCancelled) return;
                if (abort.signal.aborted) return controller.close();
                await recordAttempt({
                  statusCode,
                  upstreamRequestId,
                  errorKind: 'network',
                  error: '上游响应中断',
                });
                logger.warn(
                  { err, ...ctx, providerId, status: statusCode },
                  'model upstream response interrupted',
                );
                controller.error(err);
              }
            },
            cancel() {
              downstreamCancelled = true;
              abort.abort();
              void reader.cancel().catch(() => undefined);
            },
          }),
          { status: statusCode, headers: responseHeaders },
        );
      }
      return reject(
        502,
        'proxy_error',
        'proxy failed',
        { runId: ctx.runId, lastStatus, lastError },
        'model proxy all providers failed',
      );
    } catch (err) {
      if (!abort.signal.aborted) throw err;
      return new Response(null, { status: 499 });
    }
  }

  const url = `http://host.docker.internal:${server.port}`;
  const localUrl = `http://127.0.0.1:${server.port}`;
  logger.info({ url, upstream: upstream.origin }, 'model proxy listening');
  return {
    url,
    localUrl,
    issueToken: (runId: string) => {
      activeRuns.add(runId);
      return runId;
    },
    revokeToken: (runId: string) => void activeRuns.delete(runId),
    async close() {
      activeRuns.clear();
      await server.stop();
    },
  };
}
