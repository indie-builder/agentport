import {
  type ChatEvent,
  chatEventSchema,
  type CursorPage,
  type ErrorCode,
  type ExternalAgent,
  externalRunAcceptedSchema,
  type ExternalRunCancelResult,
  externalRunInputSchema,
  type ExternalRunInstructionResult,
  type ExternalRunStatus,
  type LiveWebhookEvent,
  liveWebhookEventSchema,
  type Problem,
  problemSchema,
  type RunStatus,
  type WebhookEventType,
} from '@agentport/shared';

import { parseSseStream } from './sse.js';
import { parseWebhookSignatureHeader, signWebhookPayload, verifyWebhookSignature } from './webhook.js';

export type ExternalRunInput = typeof externalRunInputSchema._input;
export type ExternalRunAccepted = typeof externalRunAcceptedSchema._output;

export interface AgentportErrorOptions {
  message: string;
  status: number;
  code: ErrorCode | (string & {});
  requestId: string | null;
  retryable: boolean;
  docUrl?: string | undefined;
  hint?: string | undefined;
  path?: string | undefined;
  resource?: string | undefined;
  resourceId?: string | undefined;
  errors?: Problem['errors'] | undefined;
  retryAfterMs?: number | undefined;
  cause?: unknown;
}

/**
 * Structured HTTP/API error parsed from RFC 9457 Problem responses.
 */
export class AgentportError extends Error {
  readonly status: number;
  readonly code: ErrorCode | (string & {});
  readonly requestId: string | null;
  readonly retryable: boolean;
  readonly docUrl: string | undefined;
  readonly hint: string | undefined;
  readonly path: string | undefined;
  readonly resource: string | undefined;
  readonly resourceId: string | undefined;
  readonly errors: Problem['errors'] | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(options: AgentportErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AgentportError';
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
    this.retryable = options.retryable;
    this.docUrl = options.docUrl;
    this.hint = options.hint;
    this.path = options.path;
    this.resource = options.resource;
    this.resourceId = options.resourceId;
    this.errors = options.errors;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export interface AgentportClientOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch | undefined;
  maxRetries?: number | undefined;
  timeoutMs?: number | undefined;
}

export interface RequestOptions {
  signal?: AbortSignal | undefined;
}

export interface PageQueryOptions {
  cursor?: string | undefined;
  limit?: number | undefined;
}

export interface CreateRunOptions extends RequestOptions {
  idempotencyKey?: string | undefined;
}

export interface CreateRunResult {
  data: ExternalRunAccepted;
  requestId: string | null;
  idempotencyKey: string;
  replayed: boolean;
}

export interface RunListQueryOptions extends PageQueryOptions {
  agentId?: string | undefined;
  conversationId?: string | undefined;
  status?: RunStatus | undefined;
}

export interface GetRunOptions extends RequestOptions {
  expand?: readonly ('messages' | 'outputs')[] | undefined;
}

export interface StreamRunEventsOptions extends RequestOptions {
  lastEventId?: string | undefined;
  maxReconnects?: number | undefined;
}

export interface RunEventItem {
  id?: string | undefined;
  event: ChatEvent;
}

export interface DownloadedOutput {
  data: Uint8Array;
  contentType: string;
  filename: string | null;
}

export interface StreamWebhookEventsOptions extends RequestOptions {
  events?: readonly WebhookEventType[] | undefined;
  maxReconnects?: number | undefined;
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RECONNECTS = 5;
const TERMINAL_CHAT_EVENTS = new Set<ChatEvent['type']>(['run_finished', 'error', 'run_unavailable']);

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.max(0, Number(trimmed) * 1000);
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isNaN(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return undefined;
}

function parseFilenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      return utf8Match[1].trim();
    }
  }
  const quotedMatch = /filename\s*=\s*"([^"]+)"/i.exec(header);
  if (quotedMatch?.[1]) return quotedMatch[1];
  const bareMatch = /filename\s*=\s*([^;]+)/i.exec(header);
  return bareMatch?.[1]?.trim() || null;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') || (err instanceof Error && err.name === 'AbortError')
  );
}

function isRetryableStatus(status: number, code: string): boolean {
  return status === 429 || status === 503 || (status === 409 && code === 'IDEMPOTENCY_IN_PROGRESS');
}

function computeRetryDelayMs(attempt: number, retryAfterMs: number | undefined): number {
  if (retryAfterMs !== undefined) return retryAfterMs;
  const base = Math.min(10_000, 250 * 2 ** attempt);
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function buildQueryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : '';
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number | undefined): AbortSignal | undefined {
  const timeoutSignal = timeoutMs !== undefined && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  if (signal && timeoutSignal) return AbortSignal.any([signal, timeoutSignal]);
  return signal ?? timeoutSignal;
}

async function toAgentportError(res: Response): Promise<AgentportError> {
  const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
  const headerReqId = res.headers.get('x-request-id');
  const contentType = res.headers.get('content-type') ?? '';
  let rawText = '';
  try {
    rawText = await res.text();
  } catch {
    rawText = '';
  }

  if (rawText && (contentType.includes('json') || rawText.trimStart().startsWith('{'))) {
    try {
      const json: unknown = JSON.parse(rawText);
      const parsed = problemSchema.safeParse(json);
      if (parsed.success) {
        const p = parsed.data;
        return new AgentportError({
          message: p.message,
          status: p.status,
          code: p.code,
          requestId: p.requestId || headerReqId,
          retryable: p.retryable,
          docUrl: p.docUrl,
          hint: p.hint,
          path: p.path,
          resource: p.resource,
          resourceId: p.resourceId,
          errors: p.errors,
          retryAfterMs,
        });
      }
    } catch {
      // Fall through to generic HTTP error when body is invalid JSON.
    }
  }

  const fallbackCode = res.status === 429 ? 'RATE_LIMITED' : res.status === 503 ? 'SERVICE_UNAVAILABLE' : 'HTTP_ERROR';
  return new AgentportError({
    message: rawText.trim() || res.statusText || `HTTP ${res.status}`,
    status: res.status,
    code: fallbackCode,
    requestId: headerReqId,
    retryable: res.status === 429 || res.status === 503,
    retryAfterMs,
  });
}

/**
 * Official TypeScript client for the Agentport external v1 API, live SSE streams, and webhook signatures.
 */
export class AgentportClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;

  readonly agents: {
    list: (query?: PageQueryOptions, opts?: RequestOptions) => Promise<CursorPage<ExternalAgent>>;
    listAutoPaging: (query?: PageQueryOptions, opts?: RequestOptions) => AsyncGenerator<ExternalAgent>;
  };

  readonly runs: {
    create: (input: ExternalRunInput, opts?: CreateRunOptions) => Promise<CreateRunResult>;
    list: (query?: RunListQueryOptions, opts?: RequestOptions) => Promise<CursorPage<ExternalRunStatus>>;
    listAutoPaging: (query?: RunListQueryOptions, opts?: RequestOptions) => AsyncGenerator<ExternalRunStatus>;
    get: (id: string, opts?: GetRunOptions) => Promise<ExternalRunStatus>;
    cancel: (id: string, opts?: RequestOptions) => Promise<ExternalRunCancelResult>;
    addInstruction: (id: string, content: string, opts?: RequestOptions) => Promise<ExternalRunInstructionResult>;
    streamEvents: (id: string, opts?: StreamRunEventsOptions) => AsyncGenerator<RunEventItem>;
    downloadOutput: (id: string, path: string, opts?: RequestOptions) => Promise<DownloadedOutput>;
  };

  readonly events: {
    stream: (opts?: StreamWebhookEventsOptions) => AsyncGenerator<LiveWebhookEvent>;
  };

  readonly webhooks = {
    verifySignature: verifyWebhookSignature,
    signPayload: signWebhookPayload,
    parseSignatureHeader: parseWebhookSignatureHeader,
  };

  constructor(options: AgentportClientOptions) {
    const baseUrl = options.baseUrl.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(baseUrl)) {
      throw new Error('AgentportClient baseUrl must start with http:// or https://');
    }
    const apiKey = options.apiKey.trim();
    if (!apiKey) {
      throw new Error('AgentportClient apiKey must not be empty');
    }
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
    this.fetchImpl = options.fetch ?? fetch;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    this.agents = {
      list: (query, opts) =>
        this.requestJson<CursorPage<ExternalAgent>>(
          'GET',
          `/api/v1/agents${buildQueryString({ cursor: query?.cursor, limit: query?.limit })}`,
          { signal: opts?.signal },
        ),
      listAutoPaging: (query, opts) => this.autoPage((cursor) => this.agents.list({ ...query, cursor }, opts)),
    };

    this.runs = {
      create: async (input, opts) => {
        const idempotencyKey = opts?.idempotencyKey ?? crypto.randomUUID();
        const res = await this.request('POST', '/api/v1/runs', {
          body: JSON.stringify(input),
          headers: {
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
          },
          signal: opts?.signal,
        });
        const data = (await res.json()) as ExternalRunAccepted;
        return {
          data,
          requestId: res.headers.get('x-request-id'),
          idempotencyKey: res.headers.get('idempotency-key') ?? idempotencyKey,
          replayed: res.headers.get('idempotency-replayed') === 'true',
        };
      },
      list: (query, opts) =>
        this.requestJson<CursorPage<ExternalRunStatus>>(
          'GET',
          `/api/v1/runs${buildQueryString({
            agentId: query?.agentId,
            conversationId: query?.conversationId,
            status: query?.status,
            cursor: query?.cursor,
            limit: query?.limit,
          })}`,
          { signal: opts?.signal },
        ),
      listAutoPaging: (query, opts) => this.autoPage((cursor) => this.runs.list({ ...query, cursor }, opts)),
      get: (id, opts) =>
        this.requestJson<ExternalRunStatus>(
          'GET',
          `/api/v1/runs/${encodeURIComponent(id)}${buildQueryString({
            expand: opts?.expand?.length ? opts.expand.join(',') : undefined,
          })}`,
          { signal: opts?.signal },
        ),
      cancel: (id, opts) =>
        this.requestJson<ExternalRunCancelResult>('POST', `/api/v1/runs/${encodeURIComponent(id)}/cancel`, {
          signal: opts?.signal,
        }),
      addInstruction: (id, content, opts) =>
        this.requestJson<ExternalRunInstructionResult>('POST', `/api/v1/runs/${encodeURIComponent(id)}/instructions`, {
          body: JSON.stringify({ content }),
          headers: { 'content-type': 'application/json' },
          signal: opts?.signal,
        }),
      streamEvents: (id, opts) => this.streamRunEvents(id, opts),
      downloadOutput: async (id, path, opts) => {
        const res = await this.request(
          'GET',
          `/api/v1/runs/${encodeURIComponent(id)}/outputs/download${buildQueryString({ path })}`,
          { accept: '*/*', signal: opts?.signal },
        );
        const buffer = await res.arrayBuffer();
        return {
          data: new Uint8Array(buffer),
          contentType: res.headers.get('content-type') ?? 'application/octet-stream',
          filename: parseFilenameFromDisposition(res.headers.get('content-disposition')),
        };
      },
    };

    this.events = {
      stream: (opts) => this.streamWebhookEvents(opts),
    };
  }

  private async *autoPage<T>(fetchPage: (cursor: string | undefined) => Promise<CursorPage<T>>): AsyncGenerator<T> {
    let cursor: string | undefined;
    while (true) {
      const page = await fetchPage(cursor);
      for (const item of page.items) {
        yield item;
      }
      if (!page.nextCursor) return;
      cursor = page.nextCursor;
    }
  }

  private async requestJson<T>(
    method: string,
    path: string,
    opts?: {
      body?: string | undefined;
      headers?: Record<string, string> | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<T> {
    const res = await this.request(method, path, opts);
    return (await res.json()) as T;
  }

  private async request(
    method: string,
    path: string,
    opts?: {
      body?: string | undefined;
      headers?: Record<string, string> | undefined;
      accept?: string | undefined;
      signal?: AbortSignal | undefined;
      applyTimeout?: boolean | undefined;
      maxRetries?: number | undefined;
      retry?: boolean | undefined;
    },
  ): Promise<Response> {
    const upperMethod = method.toUpperCase();
    const hasIdempotencyKey = Object.entries(opts?.headers ?? {}).some(
      ([k, v]) => k.toLowerCase() === 'idempotency-key' && v.trim().length > 0,
    );
    const canRetry = opts?.retry ?? (upperMethod === 'GET' || upperMethod === 'HEAD' || hasIdempotencyKey);
    const maxRetries = canRetry ? (opts?.maxRetries ?? this.maxRetries) : 0;
    const applyTimeout = opts?.applyTimeout ?? true;
    const url = `${this.baseUrl}${path}`;

    for (let attempt = 0; ; attempt += 1) {
      const signal = combineSignals(opts?.signal, applyTimeout ? this.timeoutMs : undefined);
      try {
        const res = await this.fetchImpl(url, {
          method,
          headers: {
            authorization: `Bearer ${this.apiKey}`,
            accept: opts?.accept ?? 'application/json',
            ...opts?.headers,
          },
          ...(opts?.body !== undefined ? { body: opts.body } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
        if (res.ok) return res;
        const err = await toAgentportError(res);
        if (attempt < maxRetries && isRetryableStatus(err.status, err.code)) {
          await sleepWithSignal(computeRetryDelayMs(attempt, err.retryAfterMs), opts?.signal);
          continue;
        }
        throw err;
      } catch (err) {
        if (err instanceof AgentportError) throw err;
        if (opts?.signal?.aborted || (isAbortError(err) && !applyTimeout)) throw err;
        if (attempt < maxRetries) {
          await sleepWithSignal(computeRetryDelayMs(attempt, undefined), opts?.signal);
          continue;
        }
        throw err;
      }
    }
  }

  private async *streamRunEvents(id: string, opts?: StreamRunEventsOptions): AsyncGenerator<RunEventItem> {
    const maxReconnects = Math.max(0, opts?.maxReconnects ?? DEFAULT_MAX_RECONNECTS);
    const path = `/api/v1/runs/${encodeURIComponent(id)}/events`;
    let lastEventId = opts?.lastEventId;

    for (let reconnect = 0; ; reconnect += 1) {
      if (opts?.signal?.aborted) return;
      let receivedEvents = 0;
      try {
        const res = await this.request('GET', path, {
          accept: 'text/event-stream',
          headers: lastEventId ? { 'last-event-id': lastEventId } : undefined,
          signal: opts?.signal,
          applyTimeout: false,
          maxRetries: this.maxRetries,
        });
        if (!res.body) {
          throw new Error('SSE response did not include a readable body');
        }
        for await (const sse of parseSseStream(res.body)) {
          if (sse.id !== undefined) lastEventId = sse.id;
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(sse.data);
          } catch {
            continue;
          }
          const parsed = chatEventSchema.safeParse(parsedJson);
          if (!parsed.success) continue;
          const event = parsed.data;
          receivedEvents += 1;
          yield { ...(sse.id !== undefined ? { id: sse.id } : {}), event };
          if (TERMINAL_CHAT_EVENTS.has(event.type)) return;
        }
        if (receivedEvents === 0 && Boolean(lastEventId)) return;
      } catch (err) {
        if (opts?.signal?.aborted || isAbortError(err)) return;
        if (err instanceof AgentportError && !isRetryableStatus(err.status, err.code)) throw err;
        if (reconnect >= maxReconnects) throw err;
      }
      if (opts?.signal?.aborted || reconnect >= maxReconnects) return;
      try {
        await sleepWithSignal(computeRetryDelayMs(reconnect, undefined), opts?.signal);
      } catch (err) {
        if (opts?.signal?.aborted || isAbortError(err)) return;
        throw err;
      }
    }
  }

  private async *streamWebhookEvents(opts?: StreamWebhookEventsOptions): AsyncGenerator<LiveWebhookEvent> {
    const maxReconnects = Math.max(0, opts?.maxReconnects ?? DEFAULT_MAX_RECONNECTS);
    const path = `/api/integrations/events/stream${buildQueryString({
      events: opts?.events?.length ? opts.events.join(',') : undefined,
    })}`;

    for (let reconnect = 0; ; reconnect += 1) {
      if (opts?.signal?.aborted) return;
      try {
        const res = await this.request('GET', path, {
          accept: 'text/event-stream',
          signal: opts?.signal,
          applyTimeout: false,
          maxRetries: this.maxRetries,
        });
        if (!res.body) {
          throw new Error('SSE response did not include a readable body');
        }
        for await (const sse of parseSseStream(res.body)) {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(sse.data);
          } catch {
            continue;
          }
          const parsed = liveWebhookEventSchema.safeParse(parsedJson);
          if (!parsed.success) continue;
          yield parsed.data;
        }
      } catch (err) {
        if (opts?.signal?.aborted || isAbortError(err)) return;
        if (err instanceof AgentportError && !isRetryableStatus(err.status, err.code)) throw err;
        if (reconnect >= maxReconnects) throw err;
      }
      if (opts?.signal?.aborted || reconnect >= maxReconnects) return;
      try {
        await sleepWithSignal(computeRetryDelayMs(reconnect, undefined), opts?.signal);
      } catch (err) {
        if (opts?.signal?.aborted || isAbortError(err)) return;
        throw err;
      }
    }
  }
}
