import * as core from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { isRecord } from '@agentport/core/record';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { type Config, modelProxyUpstream } from './config.js';
import { checkOutboundPolicy, type EnabledContentPolicies } from './content-policy.js';

const { runs: R, chat: C, platform: PL, security: SEC } = repo;
const MSG_PATH = '/v1/messages';
const MSG_PATHS = new Set([MSG_PATH, `${MSG_PATH}/count_tokens`]);
const SSE_START = new Set(['error', 'content_block_start', 'content_block_delta', 'message_delta', 'message_stop']);
const [MAX_BODY, START_MS, STREAM_IDLE_MS, BODY_IDLE_MS] = [32 << 20, 60_000, 120_000, 300_000];
const BLOCKED_MSG =
  'Matching model providers are unavailable: monthly budget exhausted, endpoint validation failed, or credential unavailable';

type Attempt = { baseUrl: URL; credential: string; providerId?: string };
type ProviderUpstream = Attempt & { providerId: string };
type RecPatch = Pick<repo.platform.ProviderRequestRecord, 'statusCode' | 'errorKind' | 'upstreamRequestId' | 'error'>;
type SessionRunBinding = { runId: string; conversationId?: string; agentId?: string };
type ReqCtx = Partial<Record<'runId' | 'model' | 'providerId' | 'upstreamRequestId', string | undefined>> & {
  startedAt?: number | undefined;
};
export type ProviderResolution =
  | { routed: false }
  | { routed: true; blocked: true }
  | { routed: true; blocked: false; providers: [ProviderUpstream, ...ProviderUpstream[]] };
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

const BLOCKED: ProviderResolution = { routed: true, blocked: true };
const errRes = (status: number, type: string, message: string) =>
  Response.json({ error: { type, message } }, { status });
const abortedRes = () => new Response(null, { status: 499 });
const isFailoverCode = (c: number) => [401, 403, 408, 429].includes(c) || (c >= 300 && c < 400) || c >= 500;
const quiet = (p?: Promise<unknown>) => p?.catch(() => undefined);

const ROOT_MODEL_RE = /^\s*\{\s*"model"\s*:\s*("(?:[^"\\]|\\.)*")/;
const BASE64_DATA_RE = /^[A-Za-z0-9+/=\r\n]+$/;

function modelOf(body: Buffer, allowFastPrefix = false): string | undefined {
  if (!body.length) return undefined;
  if (allowFastPrefix && body.length > 65_536) {
    const head = body.subarray(0, 1024).toString('utf8');
    const m = ROOT_MODEL_RE.exec(head);
    if (m?.[1]) {
      const after = Buffer.byteLength(head.slice(0, m.index + m[0].length));
      if (
        body.indexOf('"model"', after) === -1 &&
        body.indexOf('\\u006d', after) === -1 &&
        body.indexOf('\\u006D', after) === -1
      ) {
        try {
          const parsed: unknown = JSON.parse(m[1]);
          if (typeof parsed === 'string') return parsed;
        } catch {}
      }
    }
  }
  try {
    const v: unknown = JSON.parse(body.toString('utf8'));
    return isRecord(v) && typeof v.model === 'string' ? v.model : undefined;
  } catch {
    return undefined;
  }
}

function maskMediaBase64(text: string): { scanText: string; restore: (out: string) => string } | null {
  if (!text.includes('"base64"')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let nonce = '';
  for (const b of bytes) nonce += String.fromCharCode(97 + (b >> 4), 97 + (b & 0xf));
  const replacements: Array<[string, string]> = [];
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isRecord(node)) return;
    if (
      (node.type === 'image' || node.type === 'document') &&
      isRecord(node.source) &&
      node.source.type === 'base64' &&
      typeof node.source.data === 'string' &&
      node.source.data.length >= 64 &&
      BASE64_DATA_RE.test(node.source.data)
    ) {
      const idx = replacements.length
        .toString(16)
        .replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + Number.parseInt(c, 16)));
      const token = `apb${nonce}${idx}z`;
      // 保存 JSON 转义后的字符串内容，确保含 \r/\n 的 MIME base64 回填后仍为合法 JSON。
      replacements.push([token, JSON.stringify(node.source.data).slice(1, -1)]);
      node.source.data = token;
      return;
    }
    for (const v of Object.values(node)) visit(v);
  };
  visit(parsed);
  if (!replacements.length) return null;
  return {
    scanText: JSON.stringify(parsed),
    restore: (out: string) => {
      let restored = out;
      for (const [token, raw] of replacements) restored = restored.replace(token, () => raw);
      return restored;
    },
  };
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
            state.stopped ||= event === 'message_stop';
            state.errored ||= event === 'error';
          }
          [event, hasData] = ['', false];
        } else if (line === 'event' || line.startsWith('event:')) event = line.slice(6).replace(/^ /, '');
        else if (line === 'data' || line.startsWith('data:')) hasData = true;
      }
      partial = (partial + tail).slice(0, 32);
    },
  };
}
type SseInspector = ReturnType<typeof createSseInspector>;

async function readSsePrefix(body: ReadableStream<Uint8Array> | null, ins: SseInspector) {
  const [prefix, reader] = [[] as Uint8Array[], body?.getReader()];
  let [readFailed, bytes] = [false, 0];
  if (!reader) return { prefix, readFailed };
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      prefix.push(r.value);
      ins.push(r.value);
      if (ins.state.firstEvent !== undefined || (bytes += r.value.byteLength) >= MAX_BODY) break;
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
  ins: SseInspector | undefined,
  onDone: () => Promise<void>,
  onError: (err: unknown, timedOut: boolean) => Promise<void>,
  onAbort: () => Promise<void>,
  idleMs?: number,
) {
  const reader = body.getReader();
  let [cancelled, settled] = [false, false];
  let idleTimer: NodeJS.Timeout | undefined;
  const clearIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = undefined;
  };
  const settle = (fn: () => Promise<void>) => {
    if (settled) return Promise.resolve();
    settled = true;
    return fn();
  };
  return new ReadableStream<Uint8Array>({
    start: (ctrl) => prefix.forEach((c) => ctrl.enqueue(c)),
    async pull(ctrl) {
      let timedOut = false;
      try {
        const res =
          idleMs === undefined
            ? await reader.read()
            : await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
                idleTimer = setTimeout(() => {
                  timedOut = true;
                  reject(new Error(`upstream ${ins ? 'SSE ' : ''}stream idle timeout after ${idleMs}ms`));
                  abort.abort();
                  void quiet(reader.cancel());
                }, idleMs);
                idleTimer.unref();
                reader.read().then(resolve, reject);
              }).finally(clearIdle);
        if (cancelled) return;
        if (res.done) return (await settle(onDone), ctrl.close());
        ins?.push(res.value);
        ctrl.enqueue(res.value);
      } catch (err) {
        clearIdle();
        if (cancelled) return;
        if (abort.signal.aborted && !timedOut) {
          await quiet(settle(onAbort));
          return ctrl.close();
        }
        await settle(() => onError(err, timedOut));
        ctrl.error(err);
      }
    },
    cancel: async () => {
      cancelled = true;
      clearIdle();
      abort.abort();
      await quiet(reader.cancel());
      await quiet(settle(onAbort));
    },
  });
}

type EnabledProviders = Awaited<ReturnType<typeof PL.listEnabledModelProviders>>;
type RouteLock = {
  approval: Awaited<ReturnType<typeof SEC.getApprovedPolicyApprovalForRun>>;
  conv: Awaited<ReturnType<typeof SEC.getApprovedPolicyApprovalForConversation>>;
  history: Awaited<ReturnType<typeof PL.listHistoricalProviderDestinations>>;
};
type ProxyCache = {
  tokens: core.LRUCache<string, SessionRunBinding>;
  runConvIds: core.LRUCache<string, string>;
  routeLock: core.LRUCache<string, RouteLock>;
  policies: core.LRUCache<string, EnabledContentPolicies>;
  providers: core.LRUCache<string, EnabledProviders>;
  monthlyCost: core.LRUCache<string, number>;
  credentials: core.LRUCache<string, string>;
  evictRouteLock: (runId: string, convId?: string) => void;
  evictRun: (runId: string) => void;
  clear: () => void;
};
function createProxyCache(): ProxyCache {
  const tokens = new core.LRUCache<string, SessionRunBinding>({ max: 512, ttl: 30_000 });
  const runConvIds = new core.LRUCache<string, string>({ max: 512, ttl: 30_000 });
  const routeLock = new core.LRUCache<string, RouteLock>({ max: 512, ttl: 5_000 });
  const policies = new core.LRUCache<string, EnabledContentPolicies>({ max: 256, ttl: 15_000 });
  const providers = new core.LRUCache<string, EnabledProviders>({ max: 256, ttl: 15_000 });
  const monthlyCost = new core.LRUCache<string, number>({ max: 512, ttl: 15_000 });
  const credentials = new core.LRUCache<string, string>({ max: 256, ttl: 30_000 });
  const evictRouteLock = (runId: string, convId?: string) => {
    const runPrefix = `${runId}\0`;
    const convSuffix = convId === undefined ? null : `\0${convId}`;
    for (const k of routeLock.keys())
      if (k.startsWith(runPrefix) || (convSuffix !== null && k.endsWith(convSuffix))) routeLock.delete(k);
  };
  const evictRun = (runId: string) => {
    const prefix = `${runId}\0`;
    for (const [k, v] of tokens.entries()) if (v.runId === runId) tokens.delete(k);
    const convId = runConvIds.get(runId);
    runConvIds.delete(runId);
    evictRouteLock(runId, convId);
    for (const k of policies.keys()) if (k.startsWith(prefix)) policies.delete(k);
    providers.delete(runId);
  };
  return {
    tokens,
    runConvIds,
    routeLock,
    policies,
    providers,
    monthlyCost,
    credentials,
    evictRouteLock,
    evictRun,
    clear: () => {
      tokens.clear();
      runConvIds.clear();
      routeLock.clear();
      policies.clear();
      providers.clear();
      monthlyCost.clear();
      credentials.clear();
    },
  };
}

export async function resolveProviderUpstreams(
  db: Database,
  config: Pick<Config, 'APP_SECRET_KEY' | 'NODE_ENV' | 'MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST'>,
  model: string | undefined,
  runId: string,
  envBaseUrl: string,
  conversationId?: string,
  cache?: ProxyCache,
): Promise<ProviderResolution> {
  let convId: string | null | undefined = conversationId ?? cache?.runConvIds.get(runId);
  if (convId === undefined) {
    convId = await R.getRunConversationId(db, runId);
    if (convId !== null) cache?.runConvIds.set(runId, convId);
  }
  if (convId === null) return BLOCKED;
  const rk = `${runId}\0${convId}`;
  let lock = cache?.routeLock.get(rk);
  const fromCache = lock !== undefined;
  if (!lock) {
    const [approval, conv, history] = await Promise.all([
      SEC.getApprovedPolicyApprovalForRun(db, runId),
      SEC.getApprovedPolicyApprovalForConversation(db, convId),
      PL.listHistoricalProviderDestinations(db, convId, runId),
    ]);
    lock = { approval, conv, history };
  }
  const { approval, conv, history } = lock;
  const dest = (conv ?? approval ?? history[0])?.destination;
  if (dest === null || (approval && approval.destination !== dest) || history.some((r) => r.destination !== dest))
    return BLOCKED;
  // 仅缓存已锁定的有效目标；未锁定态（dest === undefined）不缓存，避免首请求落库后 5s 窗口内跨目标 failover。
  if (!fromCache && dest !== undefined) cache?.routeLock.set(rk, lock);
  const envDest = core.providerRouteDestination(core.envProviderDestination(envBaseUrl));
  if (dest === 'env' || dest === envDest) return { routed: false };
  let allProviders = cache?.providers.get(runId);
  if (!allProviders) {
    allProviders = await PL.listEnabledModelProviders(db);
    cache?.providers.set(runId, allProviders);
  }
  const providers = allProviders.filter(
    (p) =>
      (model === undefined || p.models.includes(model)) && (dest === undefined || core.providerRouteMatches(dest, p)),
  );
  if (!providers.length) return dest === undefined ? { routed: false } : BLOCKED;

  const now = new Date();
  const month = S.utcMonthStart(now);
  const monthKey = month.getTime();
  const { APP_SECRET_KEY: key, NODE_ENV: nodeEnv, MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST: allowlist } = config;
  const candidates = await Promise.all(
    providers.map(async (p) => {
      const cap = p.monthlyBudgetUsd;
      if (cap !== null) {
        const ck = `${p.id}\0${monthKey}`;
        let cost = cache?.monthlyCost.get(ck);
        if (cost === undefined) {
          cost = await PL.providerMonthlyCostUsd(db, p.id, month, now);
          cache?.monthlyCost.set(ck, cost);
        }
        if (cost >= Number(cap)) return null;
      }
      try {
        await assertServerEndpoint(p.baseUrl, { nodeEnv, allowlist });
        const baseUrl = new URL(p.baseUrl);
        if ((baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') || baseUrl.username || baseUrl.password)
          return null;
        const sk = `${p.id}\0${p.credentialEncrypted}`;
        let credential = cache?.credentials.get(sk);
        if (credential === undefined) {
          credential = (await core.decryptSecrets(p.credentialEncrypted, key)).credential ?? '';
          if (credential) cache?.credentials.set(sk, credential);
        }
        return credential ? { providerId: p.id, baseUrl, credential } : null;
      } catch {
        return null;
      }
    }),
  );
  const [first, ...rest] = candidates.filter((c) => c !== null);
  return first ? { routed: true, blocked: false, providers: [first, ...rest] } : BLOCKED;
}

export async function startWorkerModelProxy(
  db: Database,
  config: Config,
  logger: Logger,
  opts?: { bodyIdleMs?: number; streamIdleMs?: number },
): Promise<ModelProxy> {
  const [streamIdleMs, bodyIdleMs] = [opts?.streamIdleMs ?? STREAM_IDLE_MS, opts?.bodyIdleMs ?? BODY_IDLE_MS];
  const envUpstream = config.ANTHROPIC_BASE_URL || undefined;
  const [upstream, envDestUrl] = [new URL(modelProxyUpstream(envUpstream)), modelProxyUpstream(envUpstream, false)];
  const cred = config.ANTHROPIC_API_KEY || config.ANTHROPIC_AUTH_TOKEN || undefined;
  const [activeTokens, runToToken, sessionBindings, cache] = [
    new Map<string, string>(),
    new Map<string, string>(),
    new Map<string, SessionRunBinding | null>(),
    createProxyCache(),
  ];

  async function forwardAttempts(
    req: Request,
    url: URL,
    body: Buffer,
    runId: string,
    attempts: Attempt[],
    startedAt: number,
    ctx: ReqCtx,
    conversationId?: string,
  ): Promise<Response> {
    const abort = new AbortController();
    const { signal } = abort;
    req.signal.addEventListener('abort', () => abort.abort(), { once: true });
    if (req.signal.aborted) return abortedRes();

    const { method, headers: reqHeaders } = req;
    const generates = method === 'POST' && url.pathname === MSG_PATH;
    const sendBody = body.length > 0 && method !== 'GET' && method !== 'HEAD';
    const h = (k: string, d: string) => reqHeaders.get(k) ?? d;
    const beta = reqHeaders.get('anthropic-beta');
    const baseHeaders = {
      'content-type': h('content-type', 'application/json'),
      accept: h('accept', 'application/json'),
      'anthropic-version': h('anthropic-version', '2023-06-01'),
      ...(beta && { 'anthropic-beta': beta }),
    };
    let failoverFrom: string | undefined;
    let lastStatus: number | undefined;
    let lastError: S.ProviderErrorKind | undefined;

    try {
      for (const attempt of attempts) {
        if (signal.aborted) return abortedRes();
        const { providerId } = attempt;
        const target = new URL(attempt.baseUrl);
        target.pathname = target.pathname.replace(/\/+$/, '') + url.pathname;
        [target.search, target.hash] = [url.search, ''];
        const attemptStarted = Date.now();
        const record = async (r: RecPatch) => {
          if (!providerId) return;
          ctx.providerId = providerId;
          const row = {
            providerId,
            runId: generates ? runId : null,
            logOnly: !generates,
            model: ctx.model ?? null,
            durationMs: Date.now() - attemptStarted,
            failoverFromProviderId: failoverFrom ?? null,
            ...r,
          };
          await PL.recordProviderRequest(db, row)
            .then(() => cache.evictRouteLock(runId, conversationId ?? cache.runConvIds.get(runId)))
            .catch((err: unknown) => logger.warn({ err, ...ctx }, 'model proxy provider record failed'));
        };
        const fail = async (r: RecPatch, resBody?: ReadableStream<Uint8Array> | null) => {
          if (r.statusCode != null) lastStatus = r.statusCode;
          if (r.errorKind) lastError = r.errorKind;
          await quiet(resBody?.cancel());
          await record(r);
          failoverFrom = providerId;
        };

        const startAbort = new AbortController();
        const startTimer = setTimeout(() => startAbort.abort(), START_MS);
        let res: Response;
        try {
          const headers = {
            ...baseHeaders,
            'x-api-key': attempt.credential,
            authorization: `Bearer ${attempt.credential}`,
          };
          res = await fetch(target, {
            method,
            headers,
            redirect: 'manual',
            signal: AbortSignal.any([signal, startAbort.signal]),
            ...(sendBody && { body }),
          });
        } catch {
          clearTimeout(startTimer);
          if (signal.aborted) return abortedRes();
          const to = startAbort.signal.aborted;
          await fail({
            errorKind: to ? 'timeout' : 'network',
            error: to ? S.PROVIDER_TIMEOUT_MESSAGE : S.PROVIDER_NETWORK_MESSAGE,
          });
          continue;
        }

        const [code, reqId, ct] = [
          res.status,
          res.headers.get('request-id'),
          res.headers.get('content-type') ?? 'application/json',
        ];
        const baseRec = { statusCode: code, upstreamRequestId: reqId };
        ctx.upstreamRequestId = reqId ?? undefined;
        if (providerId && isFailoverCode(code)) {
          clearTimeout(startTimer);
          await fail({ ...baseRec, errorKind: S.providerErrorKindForStatus(code) }, res.body);
          continue;
        }
        let ins: SseInspector | undefined;
        let prefix: Uint8Array[] = [];
        const isEventStream = ct.split(';', 1)[0]?.trim().toLowerCase() === 'text/event-stream';
        const isSse = generates && Boolean(providerId) && res.ok && isEventStream;
        if (isSse) {
          ins = createSseInspector();
          const read = await readSsePrefix(res.body, ins);
          clearTimeout(startTimer);
          prefix = read.prefix;
          if (signal.aborted) {
            await quiet(res.body?.cancel());
            await record({ ...baseRec, statusCode: 499, errorKind: null, error: '客户端中止请求' });
            return abortedRes();
          }
          if (ins.state.firstEvent === undefined || ins.state.firstEvent === 'error') {
            const to = startAbort.signal.aborted;
            const errorKind = to ? 'timeout' : read.readFailed ? 'network' : 'upstream';
            const error = to ? S.PROVIDER_TIMEOUT_MESSAGE : read.readFailed ? '上游响应中断' : '上游未能开始流式响应';
            await fail({ ...baseRec, errorKind, error }, res.body);
            continue;
          }
        } else clearTimeout(startTimer);

        const resHeaders = { 'content-type': ct, ...(reqId && { 'request-id': reqId }) };
        const served =
          generates && providerId && res.ok
            ? PL.markRunServedProvider(db, runId, providerId).then(() =>
                cache.evictRouteLock(runId, conversationId ?? cache.runConvIds.get(runId)),
              )
            : undefined;
        const onAbort = async () => {
          await quiet(served);
          await record({ ...baseRec, statusCode: 499, errorKind: null, error: '客户端中止请求' });
          logger.info(
            {
              runId: ctx.runId,
              model: ctx.model,
              providerId,
              status: 499,
              upstreamStatus: code,
              aborted: true,
              durationMs: Date.now() - startedAt,
              upstreamRequestId: reqId,
            },
            'model proxy request aborted',
          );
        };
        const finalize = async () => {
          await quiet(served);
          const inc = Boolean(ins && (ins.state.errored || !ins.state.stopped));
          const errorKind = res.ok && !inc ? null : S.providerErrorKindForStatus(code);
          await record({ ...baseRec, errorKind, ...(inc && { error: '上游未完成流式响应' }) });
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
        if (!res.body) {
          try {
            await served;
          } catch (err) {
            logger.warn({ err, ...ctx, providerId }, 'model proxy served provider record failed');
            await record({ ...baseRec, errorKind: 'upstream', error: '供应商归属写回失败' });
            return signal.aborted ? abortedRes() : errRes(502, 'proxy_error', 'provider attribution unavailable');
          }
          if (signal.aborted) {
            await onAbort();
            return abortedRes();
          }
          await finalize();
          return new Response(null, { status: code, headers: resHeaders });
        }
        void served?.catch((err: unknown) =>
          logger.warn({ err, ...ctx, providerId }, 'model proxy served provider record failed'),
        );
        const onErr = async (err: unknown, timedOut: boolean) => {
          await quiet(served);
          await record({
            ...baseRec,
            errorKind: timedOut ? 'timeout' : 'network',
            error: timedOut ? S.PROVIDER_TIMEOUT_MESSAGE : '上游响应中断',
          });
          logger.warn(
            { err, ...ctx, providerId, status: code, timedOut },
            timedOut
              ? isEventStream
                ? 'model upstream SSE stream timed out'
                : 'model upstream response idle timed out'
              : 'model upstream response interrupted',
          );
        };
        return new Response(
          buildProxyStream(
            res.body,
            prefix,
            abort,
            ins,
            finalize,
            onErr,
            onAbort,
            isEventStream ? streamIdleMs : bodyIdleMs,
          ),
          {
            status: code,
            headers: resHeaders,
          },
        );
      }
      logger.warn({ runId: ctx.runId, status: 502, lastStatus, lastError }, 'model proxy all providers failed');
      return errRes(502, 'proxy_error', 'proxy failed');
    } catch (err) {
      if (!signal.aborted) throw err;
      return abortedRes();
    }
  }

  async function handle(req: Request, ctx: ReqCtx): Promise<Response> {
    const startedAt = Date.now();
    const url = new URL(req.url);
    const { pathname } = url;
    const isMsg = MSG_PATHS.has(pathname);
    if (!isMsg && pathname !== '/v1/models' && !pathname.startsWith('/v1/models/')) {
      logger.warn({ path: pathname, status: 404 }, 'model proxy rejected path');
      return errRes(404, 'not_found', 'path not proxied');
    }
    const rejectAuth = (msg: string, resMsg = 'invalid token', extra?: Record<string, unknown>) => (
      logger.warn({ path: pathname, status: 401, ...extra }, `model proxy rejected ${msg}`),
      errRes(401, 'unauthorized', resMsg)
    );
    const token = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
    if (!token) return rejectAuth('token: missing', 'missing token');
    let run: SessionRunBinding | null;
    if (sessionBindings.has(token)) {
      run = sessionBindings.get(token) ?? null;
      if (!run) return rejectAuth('session token: no active run');
    } else {
      const boundRunId = activeTokens.get(token);
      if (!boundRunId) return rejectAuth('token: invalid or revoked');
      const tokenHash = core.hashMcpToken(token);
      const cached = cache.tokens.get(tokenHash);
      const resolved = cached ?? (await R.findRunByModelToken(db, tokenHash));
      if (!resolved || resolved.runId !== boundRunId) {
        if (cached) cache.tokens.delete(tokenHash);
        return rejectAuth('token: invalid or revoked', 'invalid token', { runId: resolved?.runId ?? boundRunId });
      }
      if (!cached) cache.tokens.set(tokenHash, resolved);
      run = resolved;
    }
    const { runId } = run;
    [ctx.runId, ctx.startedAt] = [runId, startedAt];

    let body: Buffer;
    try {
      body = await core.readCappedBytes(req, MAX_BODY, 'model proxy request');
    } catch {
      return errRes(413, 'payload_too_large', 'body too large');
    }

    ctx.model = isMsg ? modelOf(body, true) : undefined;
    if (isMsg) {
      if (ctx.model === undefined) return errRes(400, 'invalid_request_error', 'missing or invalid model');
      const agentId = run.agentId ?? (await C.getRun(db, runId))?.agentId;
      if (agentId == null) return errRes(403, 'content_blocked', core.CONTENT_BLOCKED_MESSAGE);
      const pk = `${runId}\0${agentId}`;
      let policies = cache.policies.get(pk);
      if (!policies) {
        policies = await SEC.listEnabledContentPolicies(db, agentId);
        cache.policies.set(pk, policies);
      }
      const outboundPolicies = policies.filter((p) => p.direction === 'outbound');
      if (outboundPolicies.length > 0) {
        const text = body.toString('utf8');
        const masked = maskMediaBase64(text);
        const scanText = masked ? masked.scanText : text;
        const checked = await checkOutboundPolicy(db, logger, {
          agentId,
          runId,
          text: scanText,
          sourceId: runId,
          policies: outboundPolicies,
        });
        const next =
          checked.text === scanText ? body : Buffer.from(masked ? masked.restore(checked.text) : checked.text);
        if (checked.blocked || (!next.equals(body) && modelOf(next) !== ctx.model))
          return errRes(403, 'content_blocked', core.CONTENT_BLOCKED_MESSAGE);
        body = next;
      }
    }

    const resolved = await resolveProviderUpstreams(
      db,
      config,
      ctx.model,
      runId,
      envDestUrl,
      run.conversationId,
      cache,
    );
    const fallback: Attempt[] = cred ? [{ baseUrl: upstream, credential: cred }] : [];
    const attempts = resolved.routed ? (resolved.blocked ? [] : resolved.providers) : fallback;
    if (!attempts.length) {
      const blocked = resolved.routed && resolved.blocked;
      logger.warn({ runId, model: ctx.model, status: 502, blocked }, 'model proxy has no upstream provider');
      return errRes(502, 'proxy_error', blocked ? BLOCKED_MSG : 'no provider');
    }
    return forwardAttempts(req, url, body, runId, attempts, startedAt, ctx, run.conversationId);
  }

  const server = Bun.serve({
    port: config.MODEL_PROXY_PORT,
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
  logger.info('model credentials stay in the worker; sandbox gets a per-run proxy token');
  return {
    url,
    localUrl,
    issueToken: (runId) => {
      const prev = runToToken.get(runId);
      if (prev !== undefined) activeTokens.delete(prev);
      cache.evictRun(runId);
      const token = `mpk_${crypto.getRandomValues(new Uint8Array(32)).toHex()}`;
      activeTokens.set(token, runId);
      runToToken.set(runId, token);
      return token;
    },
    revokeToken: (runId) => {
      const token = runToToken.get(runId);
      if (token !== undefined) {
        activeTokens.delete(token);
        runToToken.delete(runId);
      }
      cache.evictRun(runId);
    },
    bindSessionRun: (token, binding) => void sessionBindings.set(token, binding),
    unbindSessionRun: (token, runId) => {
      const cur = sessionBindings.get(token);
      if (cur !== undefined && (runId === undefined || cur?.runId === runId)) {
        if (cur?.runId) cache.evictRun(cur.runId);
        sessionBindings.set(token, null);
      }
    },
    revokeSessionToken: (token) => {
      const cur = sessionBindings.get(token);
      if (cur?.runId) cache.evictRun(cur.runId);
      sessionBindings.delete(token);
    },
    close: async () => (
      activeTokens.clear(),
      runToToken.clear(),
      sessionBindings.clear(),
      cache.clear(),
      await server.stop()
    ),
  };
}
