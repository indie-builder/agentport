import {
  type ChatEvent,
  chatEventSchema,
  type CursorPage,
  type ErrorCode,
  type ExternalAgent,
  type ExternalKnowledgeBase,
  type ExternalKnowledgeCreateDocumentInput,
  type ExternalKnowledgeDocument,
  type ExternalKnowledgeSearchAllInput,
  type ExternalKnowledgeSearchInput,
  type ExternalRunAccepted,
  type ExternalRunCancelResult,
  type ExternalRunInput,
  type ExternalRunInstructionResult,
  type ExternalRunStatus,
  isTerminalRunStatus,
  type KnowledgeSearchResult,
  liveWebhookEventSchema,
  type MultiBaseSearchResult,
  parseDispositionFilename,
  parseRetryAfterMs,
  type Problem,
  problemSchema,
  type RunStatus,
  sleepAborted,
  SSE_HEARTBEAT_MS,
  type WebhookEventType,
} from '@agentport/shared';

import { parseSseStream, type SseEvent } from './sse.js';
import { parseWebhookSignatureHeader, signWebhookPayload, verifyWebhookSignature } from './webhook.js';

export type { ExternalRunAccepted, ExternalRunInput };
export type DownloadedOutputStream = {
  stream: ReadableStream<Uint8Array>;
  contentType: string;
  filename: string | null;
  contentLength: number | null;
};
export type RunWaitOptions = RequestOptions & {
  expand?: readonly ('messages' | 'outputs')[] | undefined;
  lastEventId?: string | undefined;
  timeoutMs?: number | undefined;
  pollIntervalMs?: number | undefined;
  onEvent?: ((item: { id?: string | undefined; event: ChatEvent }) => void) | undefined;
};
export type RunCreateAndWaitOptions = RunWaitOptions & {
  idempotencyKey?: string | undefined;
  onAccepted?:
    | ((accepted: {
        data: ExternalRunAccepted;
        requestId: string | null;
        idempotencyKey: string;
        replayed: boolean;
      }) => void)
    | undefined;
};
export type AgentportErrorOptions = Omit<Problem, 'code' | 'requestId'> & {
  code: ErrorCode | (string & {});
  requestId: string | null;
  retryAfterMs?: number | undefined;
  cause?: unknown;
};
export type AgentportClientOptions = {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch | undefined;
  maxRetries?: number | undefined;
  timeoutMs?: number | undefined;
  maxRetryAfterMs?: number | undefined;
};
export type RequestOptions = { signal?: AbortSignal | undefined };
export type SseStreamOptions = RequestOptions & {
  lastEventId?: string | undefined;
  maxReconnects?: number | undefined;
  connectTimeoutMs?: number | undefined;
  idleTimeoutMs?: number | undefined;
};
export type PageQueryOptions = { cursor?: string | undefined; limit?: number | undefined };
export type RunListQueryOptions = PageQueryOptions & {
  agentId?: string | undefined;
  conversationId?: string | undefined;
  status?: RunStatus | undefined;
};
export type KnowledgeDocumentListQueryOptions = PageQueryOptions & {
  q?: string | undefined;
  status?: ExternalKnowledgeDocument['status'] | undefined;
};
export type KnowledgeSearchRequest = Partial<Omit<ExternalKnowledgeSearchInput, 'query'>> & { query: string };
export type KnowledgeSearchAllRequest = Partial<Omit<ExternalKnowledgeSearchAllInput, 'query'>> & { query: string };
export type KnowledgeCreateDocumentRequest = {
  title: string;
  content: string;
  folderId?: string | null | undefined;
  tags?: string[] | undefined;
};
export type KnowledgeCreateDocumentResult = { documentId: string; jobId: string };

type SchemaLike<T> = { safeParse: (v: unknown) => { success: true; data: T } | { success: false } };
type ReqInit = RequestOptions & {
  json?: unknown;
  headers?: Record<string, string> | undefined;
  accept?: string | undefined;
  applyTimeout?: boolean | undefined;
  maxRetries?: number | undefined;
  retry?: boolean | undefined;
};

export class AgentportError extends Error {
  declare readonly status: number;
  declare readonly code: ErrorCode | (string & {});
  declare readonly requestId: string | null;
  declare readonly retryable: boolean;
  declare readonly docUrl: string | undefined;
  declare readonly hint: string | undefined;
  declare readonly path: string | undefined;
  declare readonly resource: string | undefined;
  declare readonly resourceId: string | undefined;
  declare readonly errors: Problem['errors'] | undefined;
  declare readonly retryAfterMs: number | undefined;

  constructor({ message, cause, ...fields }: AgentportErrorOptions) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'AgentportError';
    Object.assign(this, fields);
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;
const TERMINAL_CHAT_EVENTS = new Set<ChatEvent['type']>(['run_finished', 'error', 'run_unavailable']);
const isAbort = (err: unknown) => (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
const isRetryable = (status: number, code: string) =>
  status === 429 || status === 503 || (status === 409 && code === 'IDEMPOTENCY_IN_PROGRESS');
const retryDelayMs = (attempt: number, maxRetryAfterMs: number, retryAfterMs?: number) =>
  retryAfterMs !== undefined
    ? Math.min(maxRetryAfterMs, Math.max(0, retryAfterMs))
    : Math.round(Math.min(10_000, 250 * 2 ** attempt) * (0.75 + Math.random() * 0.5));
const runPath = (id: string, sub = '') => `/api/v1/runs/${encodeURIComponent(id)}${sub}`;
const kbPath = (baseId: string, sub = '') => `/api/v1/knowledge-bases/${encodeURIComponent(baseId)}${sub}`;
const csvOpt = (items?: readonly string[]) => (items?.length ? items.join(',') : undefined);

function queryStr(params?: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}

function parseJsonSchema<T>(raw: string, schema: SchemaLike<T>): T | null {
  try {
    const r = schema.safeParse(JSON.parse(raw));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

async function toAgentportError(res: Response, maxRetryAfterMs: number): Promise<AgentportError> {
  const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'), { maxMs: maxRetryAfterMs });
  const requestId = res.headers.get('x-request-id');
  const raw = await res.text().catch(() => '');
  const ct = res.headers.get('content-type') ?? '';
  const p =
    raw && (ct.includes('json') || raw.trimStart().startsWith('{')) ? parseJsonSchema(raw, problemSchema) : null;
  if (p) return new AgentportError({ ...p, requestId: p.requestId || requestId, retryAfterMs });
  const { status } = res;
  return new AgentportError({
    message: raw.trim() || res.statusText || `HTTP ${status}`,
    status,
    code: status === 429 ? 'RATE_LIMITED' : status === 503 ? 'SERVICE_UNAVAILABLE' : 'HTTP_ERROR',
    requestId,
    retryable: status === 429 || status === 503,
    retryAfterMs,
  });
}

export class AgentportClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly maxRetryAfterMs: number;

  readonly webhooks = {
    verifySignature: verifyWebhookSignature,
    signPayload: signWebhookPayload,
    parseSignatureHeader: parseWebhookSignatureHeader,
  };

  readonly agents = {
    list: (query?: PageQueryOptions, opts?: RequestOptions) =>
      this.json<CursorPage<ExternalAgent>>('GET', `/api/v1/agents${queryStr(query)}`, opts),
    listAutoPaging: (query?: PageQueryOptions, opts?: RequestOptions) =>
      this.autoPage((cursor) => this.agents.list({ ...query, cursor }, opts), query?.cursor),
  };

  readonly knowledge = {
    listBases: (query?: PageQueryOptions, opts?: RequestOptions) =>
      this.json<CursorPage<ExternalKnowledgeBase>>('GET', `/api/v1/knowledge-bases${queryStr(query)}`, opts),
    listBasesAutoPaging: (query?: PageQueryOptions, opts?: RequestOptions) =>
      this.autoPage((cursor) => this.knowledge.listBases({ ...query, cursor }, opts), query?.cursor),
    search: (baseId: string, input: KnowledgeSearchRequest, opts?: RequestOptions) =>
      this.json<KnowledgeSearchResult>('POST', kbPath(baseId, '/search'), { ...opts, json: input }),
    searchAll: (input: KnowledgeSearchAllRequest, opts?: RequestOptions) =>
      this.json<MultiBaseSearchResult>('POST', '/api/v1/knowledge/search', { ...opts, json: input }),
    listDocuments: (baseId: string, query?: KnowledgeDocumentListQueryOptions, opts?: RequestOptions) =>
      this.json<CursorPage<ExternalKnowledgeDocument>>(
        'GET',
        `${kbPath(baseId, '/documents')}${queryStr(query)}`,
        opts,
      ),
    listDocumentsAutoPaging: (baseId: string, query?: KnowledgeDocumentListQueryOptions, opts?: RequestOptions) =>
      this.autoPage((cursor) => this.knowledge.listDocuments(baseId, { ...query, cursor }, opts), query?.cursor),
    createDocument: (
      baseId: string,
      input: KnowledgeCreateDocumentRequest | ExternalKnowledgeCreateDocumentInput,
      opts?: RequestOptions,
    ) => this.json<KnowledgeCreateDocumentResult>('POST', kbPath(baseId, '/documents'), { ...opts, json: input }),
  };

  readonly runs = {
    create: (input: ExternalRunInput, opts?: RequestOptions & { idempotencyKey?: string | undefined }) =>
      this.idempotent<ExternalRunAccepted>('POST', '/api/v1/runs', input, opts),
    list: (query?: RunListQueryOptions, opts?: RequestOptions) =>
      this.json<CursorPage<ExternalRunStatus>>('GET', `/api/v1/runs${queryStr(query)}`, opts),
    listAutoPaging: (query?: RunListQueryOptions, opts?: RequestOptions) =>
      this.autoPage((cursor) => this.runs.list({ ...query, cursor }, opts), query?.cursor),
    get: (id: string, opts?: RequestOptions & { expand?: readonly ('messages' | 'outputs')[] | undefined }) =>
      this.json<ExternalRunStatus>('GET', `${runPath(id)}${queryStr({ expand: csvOpt(opts?.expand) })}`, opts),
    cancel: (id: string, opts?: RequestOptions) =>
      this.json<ExternalRunCancelResult>('POST', runPath(id, '/cancel'), opts),
    addInstruction: (id: string, content: string, opts?: RequestOptions & { idempotencyKey?: string | undefined }) =>
      this.idempotent<ExternalRunInstructionResult>('POST', runPath(id, '/instructions'), { content }, opts),
    listOutputs: async (id: string, opts?: RequestOptions) =>
      (await this.runs.get(id, { expand: ['outputs'], signal: opts?.signal })).outputs ?? [],
    createAndWait: async (input: ExternalRunInput, opts?: RunCreateAndWaitOptions) => {
      const created = await this.runs.create(input, {
        idempotencyKey: opts?.idempotencyKey,
        signal: opts?.signal,
      });
      opts?.onAccepted?.(created);
      const run = await this.runs.wait(created.data.runId, opts);
      return { ...created, run };
    },
    streamEvents: (id: string, opts?: SseStreamOptions) => {
      let lastEventId = opts?.lastEventId;
      return this.streamSse(runPath(id, '/events'), chatEventSchema, {
        ...opts,
        headers: () => (lastEventId ? { 'last-event-id': lastEventId } : undefined),
        onSse: (sse) => {
          if (sse.id !== undefined) lastEventId = sse.id;
        },
        map: (event, sse): { id?: string | undefined; event: ChatEvent } => ({
          ...(sse.id !== undefined ? { id: sse.id } : {}),
          event,
        }),
        isTerminal: (event) => TERMINAL_CHAT_EVENTS.has(event.type),
        stopOnEnd: async (received) => {
          if (!lastEventId) return true;
          if (received !== 0) return false;
          const run = await this.runs.get(id, { signal: opts?.signal });
          return isTerminalRunStatus(run.status);
        },
      });
    },
    downloadOutput: async (id: string, path: string, opts?: RequestOptions) => {
      const res = await this.request('GET', `${runPath(id, '/outputs/download')}${queryStr({ path })}`, {
        accept: '*/*',
        signal: opts?.signal,
      });
      return {
        data: new Uint8Array(await res.arrayBuffer()),
        contentType: res.headers.get('content-type') ?? 'application/octet-stream',
        filename: parseDispositionFilename(res.headers.get('content-disposition')),
      };
    },
    downloadOutputStream: async (id: string, path: string, opts?: RequestOptions): Promise<DownloadedOutputStream> => {
      const res = await this.request('GET', `${runPath(id, '/outputs/download')}${queryStr({ path })}`, {
        accept: '*/*',
        signal: opts?.signal,
        applyTimeout: false,
      });
      if (!res.body) throw new Error('Output download response did not include a readable body');
      const rawLength = res.headers.get('content-length');
      const parsedLength = rawLength !== null && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
      return {
        stream: res.body as ReadableStream<Uint8Array>,
        contentType: res.headers.get('content-type') ?? 'application/octet-stream',
        filename: parseDispositionFilename(res.headers.get('content-disposition')),
        contentLength: parsedLength !== null && Number.isSafeInteger(parsedLength) ? parsedLength : null,
      };
    },
    wait: async (id: string, opts?: RunWaitOptions): Promise<ExternalRunStatus> => {
      const timeout =
        opts?.timeoutMs !== undefined && opts.timeoutMs > 0 ? AbortSignal.timeout(opts.timeoutMs) : undefined;
      const signal = opts?.signal && timeout ? AbortSignal.any([opts.signal, timeout]) : (opts?.signal ?? timeout);
      const pollIntervalMs = Math.max(100, opts?.pollIntervalMs ?? 1_000);
      const load = () => this.runs.get(id, { expand: opts?.expand, signal });
      let run = await load();
      if (isTerminalRunStatus(run.status)) return run;
      let callbackErr: { value: unknown } | undefined;
      try {
        for await (const item of this.runs.streamEvents(id, { lastEventId: opts?.lastEventId, signal })) {
          try {
            opts?.onEvent?.(item);
          } catch (err) {
            callbackErr = { value: err };
            throw err;
          }
        }
      } catch (err) {
        if (callbackErr !== undefined) throw callbackErr.value;
        if (signal?.aborted) throw err;
        if (err instanceof AgentportError && !isRetryable(err.status, err.code)) throw err;
      }
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
      }
      run = await load();
      while (!isTerminalRunStatus(run.status)) {
        await sleepAborted(pollIntervalMs, signal);
        run = await load();
      }
      return run;
    },
  };

  readonly events = {
    stream: (opts?: SseStreamOptions & { events?: readonly WebhookEventType[] | undefined }) => {
      let lastEventId = opts?.lastEventId;
      return this.streamSse(
        `/api/v1/events/stream${queryStr({ events: csvOpt(opts?.events) })}`,
        liveWebhookEventSchema,
        {
          ...opts,
          headers: () => (lastEventId ? { 'last-event-id': lastEventId } : undefined),
          onSse: (sse) => {
            if (sse.id !== undefined) lastEventId = sse.id;
          },
          map: (ev) => ev,
        },
      );
    },
  };

  constructor(options: AgentportClientOptions) {
    const baseUrl = options.baseUrl.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(baseUrl)) throw new Error('AgentportClient baseUrl must start with http:// or https://');
    const apiKey = options.apiKey.trim();
    if (!apiKey) throw new Error('AgentportClient apiKey must not be empty');
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
    this.fetchImpl = options.fetch ?? fetch;
    this.maxRetries =
      options.maxRetries !== undefined && Number.isFinite(options.maxRetries) ? Math.max(0, options.maxRetries) : 3;
    this.timeoutMs =
      options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
        ? Math.max(0, options.timeoutMs)
        : DEFAULT_TIMEOUT_MS;
    this.maxRetryAfterMs =
      options.maxRetryAfterMs !== undefined && Number.isFinite(options.maxRetryAfterMs)
        ? Math.max(0, options.maxRetryAfterMs)
        : DEFAULT_MAX_RETRY_AFTER_MS;
  }

  private async idempotent<T>(
    method: string,
    path: string,
    json: unknown,
    opts?: RequestOptions & { idempotencyKey?: string | undefined },
  ): Promise<{ data: T; requestId: string | null; idempotencyKey: string; replayed: boolean }> {
    const idempotencyKey = opts?.idempotencyKey ?? crypto.randomUUID();
    const res = await this.request(method, path, {
      json,
      headers: { 'idempotency-key': idempotencyKey },
      signal: opts?.signal,
    });
    return {
      data: (await res.json()) as T,
      requestId: res.headers.get('x-request-id'),
      idempotencyKey: res.headers.get('idempotency-key') ?? idempotencyKey,
      replayed: res.headers.get('idempotency-replayed') === 'true',
    };
  }

  private async *autoPage<T>(
    fetchPage: (cursor: string | undefined) => Promise<CursorPage<T>>,
    initialCursor: string | undefined,
  ): AsyncGenerator<T> {
    let cursor = initialCursor;
    for (;;) {
      const page = await fetchPage(cursor);
      yield* page.items;
      if (!page.nextCursor) return;
      cursor = page.nextCursor;
    }
  }

  private async json<T>(method: string, path: string, opts?: ReqInit): Promise<T> {
    return (await (await this.request(method, path, opts)).json()) as T;
  }

  private async request(method: string, path: string, opts?: ReqInit): Promise<Response> {
    const { json, headers, accept, signal: userSignal, applyTimeout = true, maxRetries: maxR, retry } = opts ?? {};
    const upper = method.toUpperCase();
    const hasIdem = Object.entries(headers ?? {}).some(([k, v]) => k.toLowerCase() === 'idempotency-key' && v.trim());
    const maxRetries = (retry ?? (upper === 'GET' || upper === 'HEAD' || hasIdem)) ? (maxR ?? this.maxRetries) : 0;
    const url = `${this.baseUrl}${path}`;

    const deadlineMs = applyTimeout && this.timeoutMs > 0 ? this.timeoutMs : 0;
    const deadline = deadlineMs > 0 ? Date.now() + deadlineMs : undefined;
    const timeoutController = deadlineMs > 0 ? new AbortController() : undefined;
    const timeoutReason = () =>
      timeoutController?.signal.reason instanceof Error
        ? timeoutController.signal.reason
        : new DOMException(`Request timed out after ${deadlineMs}ms`, 'TimeoutError');
    const timeoutTimer = timeoutController
      ? setTimeout(() => {
          timeoutController.abort(new DOMException(`Request timed out after ${deadlineMs}ms`, 'TimeoutError'));
        }, deadlineMs)
      : undefined;
    const signal =
      userSignal && timeoutController
        ? AbortSignal.any([userSignal, timeoutController.signal])
        : (userSignal ?? timeoutController?.signal);
    const abortErrorOf = (sig: AbortSignal) =>
      sig.reason instanceof Error ? sig.reason : new DOMException('Aborted', 'AbortError');

    try {
      for (let attempt = 0; ; attempt += 1) {
        if (userSignal?.aborted) throw abortErrorOf(userSignal);
        if (timeoutController?.signal.aborted || (deadline !== undefined && Date.now() >= deadline)) {
          throw timeoutReason();
        }
        let retryAfterWaitMs: number | undefined;
        try {
          const res = await this.fetchImpl(url, {
            method,
            headers: {
              authorization: `Bearer ${this.apiKey}`,
              accept: accept ?? 'application/json',
              ...(json !== undefined ? { 'content-type': 'application/json' } : {}),
              ...headers,
            },
            ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
            ...(signal !== undefined ? { signal } : {}),
          });
          if (res.ok) return res;
          const err = await toAgentportError(res, this.maxRetryAfterMs);
          if (userSignal?.aborted) throw abortErrorOf(userSignal);
          if (timeoutController?.signal.aborted) throw timeoutReason();
          if (attempt >= maxRetries || !isRetryable(err.status, err.code)) throw err;
          retryAfterWaitMs = err.retryAfterMs;
        } catch (err) {
          if (err instanceof AgentportError) throw err;
          if (userSignal?.aborted) throw err;
          if (timeoutController?.signal.aborted) {
            throw err instanceof Error && err.name === 'TimeoutError' ? err : timeoutReason();
          }
          if (isAbort(err) && !applyTimeout) throw err;
          if (attempt >= maxRetries) throw err;
        }
        if (deadline !== undefined && Date.now() >= deadline) throw timeoutReason();
        await sleepAborted(retryDelayMs(attempt, this.maxRetryAfterMs, retryAfterWaitMs), signal);
      }
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    }
  }

  private async *streamSse<T, R>(
    path: string,
    schema: SchemaLike<T>,
    cfg: SseStreamOptions & {
      headers?: () => Record<string, string> | undefined;
      onSse?: (sse: SseEvent) => void;
      map: (parsed: T, sse: SseEvent) => R;
      isTerminal?: (parsed: T) => boolean;
      stopOnEnd?: (received: number) => boolean | Promise<boolean>;
    },
  ): AsyncGenerator<R> {
    const maxReconnects = Math.max(0, cfg.maxReconnects ?? 5);
    const connectTimeoutMs = cfg.connectTimeoutMs ?? this.timeoutMs;
    const idleTimeoutMs = cfg.idleTimeoutMs ?? SSE_HEARTBEAT_MS * 3;
    let serverRetryMs: number | undefined;
    let reconnect = 0;
    for (;;) {
      if (cfg.signal?.aborted) return;
      const attemptController = new AbortController();
      let timedOut = false;
      let received = 0;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const clearConnect = () => {
        if (connectTimer !== undefined) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }
      };
      const clearIdle = () => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };
      const resetIdle = () => {
        clearIdle();
        if (idleTimeoutMs <= 0 || attemptController.signal.aborted) return;
        idleTimer = setTimeout(() => {
          timedOut = true;
          attemptController.abort(
            new DOMException(`SSE stream idle timed out after ${idleTimeoutMs}ms`, 'TimeoutError'),
          );
        }, idleTimeoutMs);
      };
      const onUserAbort = () => attemptController.abort(cfg.signal?.reason);
      cfg.signal?.addEventListener('abort', onUserAbort, { once: true });
      try {
        if (connectTimeoutMs > 0) {
          connectTimer = setTimeout(() => {
            timedOut = true;
            attemptController.abort(
              new DOMException(`SSE connect timed out after ${connectTimeoutMs}ms`, 'TimeoutError'),
            );
          }, connectTimeoutMs);
        }
        const res = await this.request('GET', path, {
          accept: 'text/event-stream',
          headers: cfg.headers?.(),
          signal: attemptController.signal,
          applyTimeout: false,
          maxRetries: this.maxRetries,
        });
        clearConnect();
        if (!res.body) throw new Error('SSE response did not include a readable body');
        resetIdle();
        for await (const sse of parseSseStream(res.body, {
          signal: attemptController.signal,
          onActivity: resetIdle,
          onRetry: (ms) => {
            serverRetryMs = Math.min(this.maxRetryAfterMs, ms);
          },
        })) {
          if (sse.retry !== undefined) serverRetryMs = Math.min(this.maxRetryAfterMs, sse.retry);
          cfg.onSse?.(sse);
          const parsed = parseJsonSchema(sse.data, schema);
          if (!parsed) continue;
          received += 1;
          reconnect = 0;
          yield cfg.map(parsed, sse);
          if (cfg.isTerminal?.(parsed)) return;
        }
        clearIdle();
        if (await cfg.stopOnEnd?.(received)) return;
      } catch (err) {
        if (cfg.signal?.aborted) return;
        if (!timedOut && isAbort(err)) return;
        if (err instanceof AgentportError && !isRetryable(err.status, err.code)) throw err;
        if (reconnect >= maxReconnects) throw timedOut ? (attemptController.signal.reason ?? err) : err;
      } finally {
        clearConnect();
        clearIdle();
        cfg.signal?.removeEventListener('abort', onUserAbort);
      }
      if (cfg.signal?.aborted || reconnect >= maxReconnects) return;
      const delayMs = retryDelayMs(reconnect, this.maxRetryAfterMs, serverRetryMs);
      reconnect += 1;
      try {
        await sleepAborted(delayMs, cfg.signal);
      } catch (err) {
        if (cfg.signal?.aborted || isAbort(err)) return;
        throw err;
      }
    }
  }
}
