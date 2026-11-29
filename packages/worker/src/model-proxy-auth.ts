import { CONTENT_BLOCKED_MESSAGE, readCappedBytes } from '@agentport/core';
import type { repo } from '@agentport/db';
import type { Logger } from 'pino';
import { z } from 'zod';

const MESSAGE_PATH = '/v1/messages';
const MODELS_PATH = '/v1/models';
const MESSAGE_PATHS = new Set([MESSAGE_PATH, `${MESSAGE_PATH}/count_tokens`]);
const modelRequestSchema = z.object({ model: z.string() });
const MAX_BODY_BYTES = 32 * 1024 * 1024;

type ProxyAttempt = {
  baseUrl: URL;
  credential: string;
  providerId?: string;
};

export type ProviderResolution =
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

export interface ModelProxyOptions {
  logger: Logger;
  upstreamBaseUrl: string;
  apiKey?: string;
  authToken?: string;
  port?: number;
  resolveRun: (token: string) => Promise<{
    runId: string;
    conversationId?: string;
    agentId?: string;
  } | null>;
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
}

export interface ProxyRequestContext {
  runId?: string | undefined;
  model?: string | undefined;
  providerId?: string | undefined;
  upstreamRequestId?: string | undefined;
  startedAt?: number | undefined;
}

export interface AuthorizedProxyRequest {
  url: URL;
  run: { runId: string; conversationId?: string; agentId?: string };
  generates: boolean;
  body: Buffer;
  attempts: ProxyAttempt[];
}

export function errorResponse(status: number, type: string, message: string): Response {
  return new Response(JSON.stringify({ error: { type, message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function modelOf(body: Buffer): string | undefined {
  if (body.length === 0) return undefined;
  try {
    return modelRequestSchema.safeParse(JSON.parse(body.toString('utf8'))).data?.model;
  } catch {
    return undefined;
  }
}

export async function authorizeProxyRequest(
  request: Request,
  ctx: ProxyRequestContext,
  options: Pick<
    ModelProxyOptions,
    'logger' | 'resolveRun' | 'checkOutbound' | 'resolveProviders'
  > & {
    upstream: URL;
    upstreamCredential?: string;
    activeRuns: Set<string>;
  },
): Promise<AuthorizedProxyRequest | Response> {
  const { logger } = options;
  const startedAt = Date.now();
  const url = new URL(request.url);
  const messageRequest = MESSAGE_PATHS.has(url.pathname);
  const generates = request.method === 'POST' && url.pathname === MESSAGE_PATH;
  if (
    !messageRequest &&
    url.pathname !== MODELS_PATH &&
    !url.pathname.startsWith(`${MODELS_PATH}/`)
  ) {
    logger.warn({ path: url.pathname, status: 404 }, 'model proxy rejected path');
    return errorResponse(404, 'not_found', 'path not proxied');
  }

  const token = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!token) {
    logger.warn({ path: url.pathname, status: 401 }, 'model proxy rejected token: missing');
    return errorResponse(401, 'unauthorized', 'missing token');
  }

  const run = await options.resolveRun(token);
  if (!run || !options.activeRuns.has(run.runId)) {
    logger.warn(
      { path: url.pathname, status: 401, ...(run ? { runId: run.runId } : {}) },
      'model proxy rejected token: invalid or revoked',
    );
    return errorResponse(401, 'unauthorized', 'invalid token');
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
  if (validatesModel && ctx.model === undefined) {
    return errorResponse(400, 'invalid_request_error', 'missing or invalid model');
  }
  if (messageRequest && options.checkOutbound) {
    const checked = await options.checkOutbound({
      runId: run.runId,
      ...(run.agentId === undefined ? {} : { agentId: run.agentId }),
      ...(ctx.model === undefined ? {} : { model: ctx.model }),
      body,
    });
    if (checked.blocked || (!checked.body.equals(body) && modelOf(checked.body) !== ctx.model)) {
      return errorResponse(403, 'content_blocked', CONTENT_BLOCKED_MESSAGE);
    }
    body = checked.body;
  }

  const resolved = await options.resolveProviders?.(run, ctx.model);
  const attempts: ProxyAttempt[] = resolved?.routed
    ? resolved.blocked
      ? []
      : resolved.providers
    : options.upstreamCredential
      ? [{ baseUrl: options.upstream, credential: options.upstreamCredential }]
      : [];
  if (attempts.length === 0) {
    const blocked = resolved?.routed === true && resolved.blocked;
    const message = blocked
      ? 'Matching model providers are unavailable: monthly budget exhausted, endpoint validation failed, or credential unavailable'
      : 'no provider';
    logger.warn(
      { runId: ctx.runId, model: ctx.model, status: 502, blocked },
      'model proxy has no upstream provider',
    );
    return errorResponse(502, 'proxy_error', message);
  }

  return { url, run, generates, body, attempts };
}
