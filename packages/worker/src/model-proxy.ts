import * as core from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import { z } from 'zod';

import { type Config, modelProxyUpstream } from './config.js';
import { checkOutboundPolicy } from './content-policy.js';

const MSG_PATH = '/v1/messages';
const MODELS_PATH = '/v1/models';
const MSG_PATHS = new Set([MSG_PATH, `${MSG_PATH}/count_tokens`]);
const SSE_START = new Set(['error', 'content_block_start', 'content_block_delta', 'message_delta', 'message_stop']);
const modelSchema = z.object({ model: z.string() });
const MAX_BODY = 32 * 1024 * 1024;
const START_MS = 60_000;

type Attempt = { baseUrl: URL; credential: string; providerId?: string };
type ProviderUpstream = Attempt & { providerId: string };
type AttemptRec = repo.platform.ProviderRequestRecord;
type ReqCtx = {
  runId?: string | undefined;
  model?: string | undefined;
  providerId?: string | undefined;
  upstreamRequestId?: string | undefined;
  startedAt?: number | undefined;
};

export type ProviderResolution =
  | { routed: false }
  | { routed: true; blocked: true }
  | { routed: true; blocked: false; providers: [ProviderUpstream, ...ProviderUpstream[]] };

interface SessionRunBinding {
  runId: string;
  conversationId?: string;
  agentId?: string;
}

export interface ModelProxy {
  url: string;
  localUrl: string;
  issueToken: (runId: string) => string;
  revokeToken: (runId: string) => void;
  bindSessionRun: (token: string, binding: SessionRunBinding) => void;
  unbindSessionRun: (token: string, runId?: string) => void;
  revokeSessionToken: (token: string) => void;
  close: () => Promise<void>;
}

const errRes = (status: number, type: string, message: string) =>
  Response.json({ error: { type, message } }, { status });
const abortedRes = () => new Response(null, { status: 499 });

function modelOf(body: Buffer): string | undefined {
  if (!body.length) return undefined;
  try {
    return modelSchema.safeParse(JSON.parse(body.toString('utf8'))).data?.model;
  } catch {
    return undefined;
  }
}

function createSseInspector() {
  const dec = new TextDecoder();
  let [partial, prevCR, event, hasData] = ['', false, '', false];
  const state = { firstEvent: undefined as string | undefined, stopped: false, errored: false };
  return {
    state,
    push(chunk: Uint8Array) {
      const text = dec.decode(chunk, { stream: true });
      if (!text) return;
      const lines = (prevCR ? text.replace(/^\n/, '') : text).split(/\r\n?|\n/);
      prevCR = text.endsWith('\r');
      const tail = lines.pop() ?? '';
      for (const seg of lines) {
        const line = partial + seg;
        partial = '';
        if (!line) {
          if (hasData || event === 'error') {
            if (SSE_START.has(event)) state.firstEvent ??= event;
            if (event === 'message_stop') state.stopped = true;
            if (event === 'error') state.errored = true;
          }
          [event, hasData] = ['', false];
        } else if (line === 'event' || line.startsWith('event:')) event = line.slice(6).replace(/^ /, '');
        else if (line === 'data' || line.startsWith('data:')) hasData = true;
      }
      partial = (partial + tail).slice(0, 32);
    },
  };
}

async function readSsePrefix(body: ReadableStream<Uint8Array> | null, ins: ReturnType<typeof createSseInspector>) {
  const prefix: Uint8Array[] = [];
  const reader = body?.getReader();
  let [readFailed, bytes] = [false, 0];
  if (!reader) return { prefix, readFailed };
  try {
    while (ins.state.firstEvent === undefined && bytes < MAX_BODY) {
      const { done, value } = await reader.read();
      if (done) break;
      prefix.push(value);
      bytes += value.byteLength;
      ins.push(value);
    }
  } catch {
    readFailed = true;
  } finally {
    reader.releaseLock();
  }
  return { prefix, readFailed };
}

function buildProxyStream(
  body: ReadableStream<Uint8Array>,
  prefix: Uint8Array[],
  abort: AbortController,
  ins: ReturnType<typeof createSseInspector> | undefined,
  onDone: () => Promise<void>,
  onError: (err: unknown) => Promise<void>,
) {
  const reader = body.getReader();
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    start: (ctrl) => {
      for (const c of prefix) ctrl.enqueue(c);
    },
    async pull(ctrl) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (!cancelled) {
            await onDone();
            ctrl.close();
          }
          return;
        }
        ins?.push(value);
        if (!cancelled) ctrl.enqueue(value);
      } catch (err) {
        if (cancelled) return;
        if (abort.signal.aborted) return ctrl.close();
        await onError(err);
        ctrl.error(err);
      }
    },
    cancel() {
      cancelled = true;
      abort.abort();
      void reader.cancel().catch(() => undefined);
    },
  });
}

export async function resolveProviderUpstreams(
  db: Database,
  config: Pick<Config, 'APP_SECRET_KEY' | 'NODE_ENV' | 'MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST'>,
  model: string | undefined,
  runId: string,
  envBaseUrl: string,
  conversationId?: string,
): Promise<ProviderResolution> {
  const convId = conversationId ?? (await repo.runs.getRunConversationId(db, runId));
  if (convId === null) return { routed: true, blocked: true };
  const [approval, conv, history] = await Promise.all([
    repo.security.getApprovedPolicyApprovalForRun(db, runId),
    repo.security.getApprovedPolicyApprovalForConversation(db, convId),
    repo.platform.listHistoricalProviderDestinations(db, convId, runId),
  ]);
  const dest = (conv ?? approval ?? history[0])?.destination;
  const mismatch =
    dest === null ||
    (approval !== null && approval.destination !== dest) ||
    history.some((r) => r.destination !== dest);
  if (mismatch) return { routed: true, blocked: true };
  const envDest = core.providerRouteDestination(core.envProviderDestination(envBaseUrl));
  if (dest === 'env' || dest === envDest) return { routed: false };
  const enabled = await repo.platform.listEnabledModelProviders(db);
  const providers = enabled.filter(
    (p) =>
      (model === undefined || p.models.includes(model)) && (dest === undefined || core.providerRouteMatches(dest, p)),
  );
  if (!providers.length) return dest === undefined ? { routed: false } : { routed: true, blocked: true };

  const now = new Date();
  const month = S.utcMonthStart(now);
  const candidates = await Promise.all(
    providers.map(async (p) => {
      if (p.monthlyBudgetUsd !== null) {
        const costUsd = await repo.platform.providerMonthlyCostUsd(db, p.id, month, now);
        if (costUsd >= Number(p.monthlyBudgetUsd)) return null;
      }
      try {
        await assertServerEndpoint(p.baseUrl, {
          nodeEnv: config.NODE_ENV,
          allowlist: config.MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST,
        });
        const baseUrl = new URL(p.baseUrl);
        const badProto = baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:';
        if (badProto || baseUrl.username || baseUrl.password) return null;
        const { credential } = await core.decryptSecrets(p.credentialEncrypted, config.APP_SECRET_KEY);
        return credential ? { providerId: p.id, baseUrl, credential } : null;
      } catch {
        return null;
      }
    }),
  );
  const [first, ...rest] = candidates.filter((c) => c !== null);
  return first ? { routed: true, blocked: false, providers: [first, ...rest] } : { routed: true, blocked: true };
}

interface StartProxyOpts {
  logger: Logger;
  upstreamBaseUrl: string;
  apiKey?: string;
  authToken?: string;
  port?: number;
  resolveRun: (token: string) => Promise<{ runId: string; conversationId?: string; agentId?: string } | null>;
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
  recordProviderResult?: (input: AttemptRec) => Promise<void> | void;
}

const isFailoverCode = (c: number) => [401, 403, 408, 429].includes(c) || (c >= 300 && c < 400) || c >= 500;

async function forwardAttempts(
  opts: StartProxyOpts,
  req: Request,
  url: URL,
  body: Buffer,
  run: { runId: string },
  attempts: Attempt[],
  generates: boolean,
  startedAt: number,
  ctx: ReqCtx,
): Promise<Response> {
  const { logger } = opts;
  const abort = new AbortController();
  req.signal.addEventListener('abort', () => abort.abort());
  if (req.signal.aborted) return abortedRes();

  let failoverFrom: string | undefined;
  let lastStatus: number | undefined;
  let lastError: S.ProviderErrorKind | undefined;
  const beta = req.headers.get('anthropic-beta');
  const sendBody = body.length && req.method !== 'GET' && req.method !== 'HEAD';

  try {
    for (const attempt of attempts) {
      if (abort.signal.aborted) return abortedRes();
      const { providerId } = attempt;
      const target = new URL(attempt.baseUrl);
      target.pathname = target.pathname.replace(/\/+$/, '') + url.pathname;
      target.search = url.search;
      target.hash = '';
      const headers: Record<string, string> = {
        'content-type': req.headers.get('content-type') ?? 'application/json',
        accept: req.headers.get('accept') ?? 'application/json',
        'x-api-key': attempt.credential,
        authorization: `Bearer ${attempt.credential}`,
        'anthropic-version': req.headers.get('anthropic-version') ?? '2023-06-01',
        ...(beta ? { 'anthropic-beta': beta } : {}),
      };
      const attemptStarted = Date.now();
      const record = async (r: Pick<AttemptRec, 'statusCode' | 'errorKind' | 'upstreamRequestId' | 'error'>) => {
        if (!providerId) return;
        ctx.providerId = providerId;
        try {
          await opts.recordProviderResult?.({
            providerId,
            runId: generates ? run.runId : null,
            logOnly: !generates,
            model: ctx.model ?? null,
            durationMs: Date.now() - attemptStarted,
            failoverFromProviderId: failoverFrom ?? null,
            ...r,
          });
        } catch (err) {
          logger.warn({ err, ...ctx }, 'model proxy provider record failed');
        }
      };

      const startAbort = new AbortController();
      const startTimer = setTimeout(() => startAbort.abort(), START_MS);
      let res: Response;
      try {
        res = await fetch(target, {
          method: req.method,
          headers,
          redirect: 'manual',
          signal: AbortSignal.any([abort.signal, startAbort.signal]),
          ...(sendBody ? { body } : {}),
        });
      } catch {
        clearTimeout(startTimer);
        if (abort.signal.aborted) return abortedRes();
        const timedOut = startAbort.signal.aborted;
        lastError = timedOut ? 'timeout' : 'network';
        const error = timedOut ? S.PROVIDER_TIMEOUT_MESSAGE : S.PROVIDER_NETWORK_MESSAGE;
        await record({ errorKind: lastError, error });
        failoverFrom = providerId;
        continue;
      }

      const reqId = res.headers.get('request-id');
      ctx.upstreamRequestId = reqId ?? undefined;
      const code = res.status;
      if (providerId && isFailoverCode(code)) {
        clearTimeout(startTimer);
        lastStatus = code;
        lastError = S.providerErrorKindForStatus(code);
        await record({ statusCode: code, errorKind: lastError, upstreamRequestId: reqId });
        failoverFrom = providerId;
        await res.body?.cancel().catch(() => undefined);
        continue;
      }

      const ct = res.headers.get('content-type') ?? 'application/json';
      const isSse =
        generates && Boolean(providerId) && res.ok && ct.split(';', 1)[0]?.trim().toLowerCase() === 'text/event-stream';
      const ins = isSse ? createSseInspector() : undefined;
      let prefix: Uint8Array[] = [];
      if (ins) {
        const read = await readSsePrefix(res.body, ins);
        prefix = read.prefix;
        clearTimeout(startTimer);
        if (abort.signal.aborted) return abortedRes();
        if (ins.state.firstEvent === undefined || ins.state.firstEvent === 'error') {
          const timedOut = startAbort.signal.aborted;
          lastStatus = code;
          lastError = timedOut ? 'timeout' : read.readFailed ? 'network' : 'upstream';
          await res.body?.cancel().catch(() => undefined);
          const error = timedOut
            ? S.PROVIDER_TIMEOUT_MESSAGE
            : read.readFailed
              ? '上游响应中断'
              : '上游未能开始流式响应';
          await record({ statusCode: code, upstreamRequestId: reqId, errorKind: lastError, error });
          failoverFrom = providerId;
          continue;
        }
      } else {
        clearTimeout(startTimer);
      }

      const resHeaders: Record<string, string> = {
        'content-type': ct,
        ...(reqId ? { 'request-id': reqId } : {}),
      };
      const finalize = async (servedPromise?: Promise<void>) => {
        await servedPromise?.catch(() => undefined);
        const inc = Boolean(ins && (ins.state.errored || !ins.state.stopped));
        await record({
          statusCode: code,
          upstreamRequestId: reqId,
          errorKind: res.ok && !inc ? null : S.providerErrorKindForStatus(code),
          ...(inc ? { error: '上游未完成流式响应' } : {}),
        });
        const meta = {
          runId: ctx.runId,
          model: ctx.model,
          providerId,
          status: code,
          durationMs: Date.now() - startedAt,
          upstreamRequestId: reqId,
        };
        logger.info(meta, 'model proxy request');
      };
      const startServed = () => {
        if (!generates || !providerId || !res.ok || !opts.recordProviderServed) return undefined;
        return (async () => {
          try {
            await opts.recordProviderServed?.({ runId: run.runId, providerId });
          } catch (err) {
            logger.warn({ err, ...ctx, providerId }, 'model proxy served provider record failed');
            throw err;
          }
        })();
      };
      if (!res.body) {
        try {
          await startServed();
        } catch {
          await record({
            statusCode: code,
            upstreamRequestId: reqId,
            errorKind: 'upstream',
            error: '供应商归属写回失败',
          });
          return abort.signal.aborted ? abortedRes() : errRes(502, 'proxy_error', 'provider attribution unavailable');
        }
        if (abort.signal.aborted) return abortedRes();
        await finalize();
        return new Response(null, { status: code, headers: resHeaders });
      }
      const servedPromise = startServed();
      void servedPromise?.catch(() => undefined);
      const stream = buildProxyStream(
        res.body,
        prefix,
        abort,
        ins,
        () => finalize(servedPromise),
        async (err) => {
          await servedPromise?.catch(() => undefined);
          await record({
            statusCode: code,
            upstreamRequestId: reqId,
            errorKind: 'network',
            error: '上游响应中断',
          });
          logger.warn({ err, ...ctx, providerId, status: code }, 'model upstream response interrupted');
        },
      );
      return new Response(stream, { status: code, headers: resHeaders });
    }
    logger.warn({ runId: ctx.runId, status: 502, lastStatus, lastError }, 'model proxy all providers failed');
    return errRes(502, 'proxy_error', 'proxy failed');
  } catch (err) {
    if (!abort.signal.aborted) throw err;
    return abortedRes();
  }
}

async function startModelProxy(opts: StartProxyOpts): Promise<ModelProxy | null> {
  const { logger, upstreamBaseUrl } = opts;
  const cred = opts.apiKey ?? opts.authToken;
  if (!cred && !opts.resolveProviders) return null;

  const activeRuns = new Set<string>();
  const sessionBindings = new Map<string, SessionRunBinding | null>();
  const upstream = new URL(upstreamBaseUrl);

  async function handle(req: Request, ctx: ReqCtx): Promise<Response> {
    const startedAt = Date.now();
    const url = new URL(req.url);
    const isMsg = MSG_PATHS.has(url.pathname);
    const generates = req.method === 'POST' && url.pathname === MSG_PATH;
    if (!isMsg && url.pathname !== MODELS_PATH && !url.pathname.startsWith(`${MODELS_PATH}/`)) {
      logger.warn({ path: url.pathname, status: 404 }, 'model proxy rejected path');
      return errRes(404, 'not_found', 'path not proxied');
    }

    const token = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
    if (!token) {
      logger.warn({ path: url.pathname, status: 401 }, 'model proxy rejected token: missing');
      return errRes(401, 'unauthorized', 'missing token');
    }
    let run: SessionRunBinding | null;
    if (sessionBindings.has(token)) {
      run = sessionBindings.get(token) ?? null;
      if (!run) {
        logger.warn({ path: url.pathname, status: 401 }, 'model proxy rejected session token: no active run');
        return errRes(401, 'unauthorized', 'invalid token');
      }
    } else {
      const resolved = await opts.resolveRun(token);
      if (!resolved || !activeRuns.has(resolved.runId)) {
        logger.warn(
          { path: url.pathname, status: 401, ...(resolved ? { runId: resolved.runId } : {}) },
          'model proxy rejected token: invalid or revoked',
        );
        return errRes(401, 'unauthorized', 'invalid token');
      }
      run = resolved;
    }
    ctx.runId = run.runId;
    ctx.startedAt = startedAt;

    let body: Buffer;
    try {
      body = await core.readCappedBytes(req, MAX_BODY, 'model proxy request');
    } catch {
      return errRes(413, 'payload_too_large', 'body too large');
    }

    const validates = isMsg && Boolean(opts.resolveProviders || opts.checkOutbound);
    ctx.model = validates ? modelOf(body) : undefined;
    if (validates && ctx.model === undefined) return errRes(400, 'invalid_request_error', 'missing or invalid model');
    if (isMsg && opts.checkOutbound) {
      const checked = await opts.checkOutbound({
        runId: run.runId,
        ...(run.agentId ? { agentId: run.agentId } : {}),
        ...(ctx.model ? { model: ctx.model } : {}),
        body,
      });
      if (checked.blocked || (!checked.body.equals(body) && modelOf(checked.body) !== ctx.model)) {
        return errRes(403, 'content_blocked', core.CONTENT_BLOCKED_MESSAGE);
      }
      body = checked.body;
    }

    const resolved = await opts.resolveProviders?.(run, ctx.model);
    const attempts: Attempt[] = resolved?.routed
      ? resolved.blocked
        ? []
        : resolved.providers
      : cred
        ? [{ baseUrl: upstream, credential: cred }]
        : [];
    if (!attempts.length) {
      const blocked = resolved?.routed === true && resolved.blocked;
      logger.warn({ runId: ctx.runId, model: ctx.model, status: 502, blocked }, 'model proxy has no upstream provider');
      const msg = blocked
        ? 'Matching model providers are unavailable: monthly budget exhausted, endpoint validation failed, or credential unavailable'
        : 'no provider';
      return errRes(502, 'proxy_error', msg);
    }
    return forwardAttempts(opts, req, url, body, run, attempts, generates, startedAt, ctx);
  }

  const server = Bun.serve({
    port: opts.port ?? 0,
    hostname: '0.0.0.0',
    idleTimeout: 0,
    fetch: (request) => {
      const ctx: ReqCtx = {};
      return handle(request, ctx).catch((err: unknown) => {
        logger.error({ err, ...ctx }, 'model proxy request failed');
        return errRes(500, 'proxy_error', 'proxy failed');
      });
    },
  });
  const [url, localUrl] = [`http://host.docker.internal:${server.port}`, `http://127.0.0.1:${server.port}`];
  logger.info({ url, upstream: upstream.origin }, 'model proxy listening');
  return {
    url,
    localUrl,
    issueToken: (runId) => {
      activeRuns.add(runId);
      return runId;
    },
    revokeToken: (runId) => {
      activeRuns.delete(runId);
    },
    bindSessionRun: (token, binding) => {
      sessionBindings.set(token, binding);
    },
    unbindSessionRun: (token, runId) => {
      const cur = sessionBindings.get(token);
      if (cur !== undefined && (runId === undefined || cur?.runId === runId)) {
        sessionBindings.set(token, null);
      }
    },
    revokeSessionToken: (token) => {
      sessionBindings.delete(token);
    },
    async close() {
      activeRuns.clear();
      sessionBindings.clear();
      await server.stop();
    },
  };
}

export async function startWorkerModelProxy(db: Database, config: Config, logger: Logger): Promise<ModelProxy> {
  const envUpstream = config.ANTHROPIC_BASE_URL || undefined;
  const proxy = await startModelProxy({
    logger,
    port: config.MODEL_PROXY_PORT,
    upstreamBaseUrl: modelProxyUpstream(envUpstream),
    ...(config.ANTHROPIC_API_KEY ? { apiKey: config.ANTHROPIC_API_KEY } : {}),
    ...(config.ANTHROPIC_AUTH_TOKEN ? { authToken: config.ANTHROPIC_AUTH_TOKEN } : {}),
    resolveRun: (token) => repo.runs.findRunByModelToken(db, core.hashMcpToken(token)),
    checkOutbound: async ({ runId, agentId, body }) => {
      const effId = agentId ?? (await repo.chat.getRun(db, runId).then((r) => r?.agentId));
      if (effId == null) return { blocked: true, body: Buffer.alloc(0) };
      const text = body.toString('utf8');
      const checked = await checkOutboundPolicy(db, logger, {
        agentId: effId,
        runId,
        text,
        sourceId: runId,
      });
      return {
        blocked: checked.blocked,
        body: checked.text === text ? body : Buffer.from(checked.text),
      };
    },
    resolveProviders: (run, model) =>
      resolveProviderUpstreams(
        db,
        config,
        model,
        run.runId,
        modelProxyUpstream(envUpstream, false),
        run.conversationId,
      ),
    recordProviderServed: ({ runId, providerId }) => repo.platform.markRunServedProvider(db, runId, providerId),
    recordProviderResult: (result) => repo.platform.recordProviderRequest(db, result),
  });
  if (!proxy) throw new Error('model proxy failed to start');
  logger.info('model credentials stay in the worker; sandbox gets a per-run proxy token');
  return proxy;
}
