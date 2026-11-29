import type { repo } from '@agentport/db';
import {
  PROVIDER_NETWORK_MESSAGE,
  PROVIDER_TIMEOUT_MESSAGE,
  type ProviderErrorKind,
  providerErrorKindForStatus,
} from '@agentport/shared';
import {
  authorizeProxyRequest,
  errorResponse,
  type ModelProxyOptions,
  type ProviderResolution,
  type ProxyRequestContext,
} from './model-proxy-auth.js';
import {
  createProxyResponseStream,
  createSseInspector,
  readSsePrefix,
  type SseInspector,
} from './model-proxy-sse.js';

export type { ProviderResolution };

const UPSTREAM_START_TIMEOUT_MS = 60_000;
const RETRYABLE_STATUS_CODES = new Set([401, 403, 408, 429]);

type ProviderAttemptRecord = repo.modelProviders.ProviderRequestRecord;

export interface ModelProxy {
  url: string;
  localUrl: string;
  issueToken: (runId: string) => string;
  revokeToken: (runId: string) => void;
  close: () => Promise<void>;
}

function isRetryableStatus(statusCode: number): boolean {
  return (
    RETRYABLE_STATUS_CODES.has(statusCode) ||
    (statusCode >= 300 && statusCode < 400) ||
    statusCode >= 500
  );
}

export async function startModelProxy(options: ModelProxyOptions): Promise<ModelProxy | null> {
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
    const auth = await authorizeProxyRequest(request, ctx, {
      logger,
      upstream,
      ...(upstreamCredential === undefined ? {} : { upstreamCredential }),
      activeRuns,
      resolveRun: options.resolveRun,
      ...(options.checkOutbound === undefined ? {} : { checkOutbound: options.checkOutbound }),
      ...(options.resolveProviders === undefined
        ? {}
        : { resolveProviders: options.resolveProviders }),
    });
    if (auth instanceof Response) return auth;

    const { url, run, generates, body, attempts } = auth;
    const startedAt = ctx.startedAt ?? Date.now();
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
        const headers: Record<string, string> = {
          'content-type': request.headers.get('content-type') ?? 'application/json',
          accept: request.headers.get('accept') ?? 'application/json',
          'x-api-key': attempt.credential,
          authorization: `Bearer ${attempt.credential}`,
          'anthropic-version': request.headers.get('anthropic-version') ?? '2023-06-01',
        };
        const beta = request.headers.get('anthropic-beta');
        if (beta !== null) headers['anthropic-beta'] = beta;

        const attemptStarted = Date.now();
        const recordAttempt = async (
          result: Pick<
            ProviderAttemptRecord,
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
        const startTimer = setTimeout(() => startAbort.abort(), UPSTREAM_START_TIMEOUT_MS);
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
        const inspector: SseInspector | undefined = sse ? createSseInspector() : undefined;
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
        } else {
          clearTimeout(startTimer);
        }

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
            if (abort.signal.aborted) return new Response(null, { status: 499 });
            return errorResponse(502, 'proxy_error', 'provider attribution unavailable');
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
        return new Response(
          createProxyResponseStream({
            upstreamBody,
            prefix,
            inspector,
            abort,
            statusCode,
            providerId,
            ctx,
            logger,
            finalize,
            recordInterrupted: (errorKind, error) =>
              recordAttempt({ statusCode, upstreamRequestId, errorKind, error }),
          }),
          { status: statusCode, headers: responseHeaders },
        );
      }
      logger.warn(
        { runId: ctx.runId, status: 502, lastStatus, lastError },
        'model proxy all providers failed',
      );
      return errorResponse(502, 'proxy_error', 'proxy failed');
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
    issueToken(runId: string): string {
      activeRuns.add(runId);
      return runId;
    },
    revokeToken(runId: string): void {
      activeRuns.delete(runId);
    },
    async close(): Promise<void> {
      activeRuns.clear();
      await server.stop();
    },
  };
}
