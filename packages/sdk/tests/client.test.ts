import { describe, expect, it } from 'bun:test';

import { AgentportClient, type AgentportClientOptions, AgentportError } from '../src/index.js';

type RecordedRequest = {
  method: string;
  url: string;
  headers: Headers;
  body: string | null;
  signal: AbortSignal | null;
};

function makeFetch(handler: (req: RecordedRequest, attempt: number) => Response | Promise<Response>) {
  const calls: RecordedRequest[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = typeof init?.body === 'string' ? init.body : null;
    const signal = init?.signal ?? null;
    const rec: RecordedRequest = { method, url, headers, body, signal };
    calls.push(rec);
    return handler(rec, calls.length - 1);
  };
  const fetchImpl = Object.assign(fn, { preconnect: fetch.preconnect }) as typeof fetch;
  return { fetchImpl, calls };
}

async function catchErr(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  throw new Error('Expected promise to reject');
}

function makeClient(handler: Parameters<typeof makeFetch>[0], opts?: Partial<Omit<AgentportClientOptions, 'fetch'>>) {
  const { fetchImpl, calls } = makeFetch(handler);
  const client = new AgentportClient({
    baseUrl: 'https://api.agentport.test/',
    apiKey: 'atk_test_secret_token',
    fetch: fetchImpl,
    ...opts,
  });
  return { client, calls };
}

const jsonRes = (body: unknown, status = 200, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const problemRes = (
  body: {
    status: number;
    code: string;
    message: string;
    requestId?: string;
    retryable?: boolean;
    docUrl?: string;
    hint?: string;
    path?: string;
    resource?: string;
    resourceId?: string;
    errors?: { path: string; message: string }[];
  },
  headers?: Record<string, string>,
) =>
  new Response(
    JSON.stringify({
      requestId: 'req_default',
      retryable: false,
      ...body,
    }),
    {
      status: body.status,
      headers: { 'content-type': 'application/problem+json', ...headers },
    },
  );

const sseRes = (chunks: readonly string[], headers?: Record<string, string>) => {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(enc.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', ...headers },
  });
};

describe('AgentportClient constructor & auth', () => {
  it('validates baseUrl and apiKey and trims trailing slashes', async () => {
    expect(() => new AgentportClient({ baseUrl: 'ftp://bad.test', apiKey: 'atk_1' })).toThrow();
    expect(() => new AgentportClient({ baseUrl: 'https://ok.test', apiKey: '   ' })).toThrow();

    const { client, calls } = makeClient(() => jsonRes({ items: [], nextCursor: null }));
    await client.agents.list({ limit: 5 });
    expect(calls[0]?.url).toBe('https://api.agentport.test/api/v1/agents?limit=5');
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer atk_test_secret_token');
  });
});

describe('runs.create & runs.addInstruction idempotency and metadata', () => {
  it('auto-generates and honors custom idempotency keys and returns full metadata on runs.create', async () => {
    const { client, calls } = makeClient((req) =>
      jsonRes({ runId: 'run_1', conversationId: 'conv_1', status: 'queued', metadata: { env: 'ci' } }, 202, {
        'x-request-id': 'req_create_1',
        'idempotency-key': req.headers.get('idempotency-key') ?? '',
        'idempotency-replayed': req.headers.get('idempotency-key') === 'custom-k' ? 'true' : 'false',
      }),
    );

    const auto = await client.runs.create({ agentId: 'agt_1', message: 'hello' });
    expect(auto.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
    expect(auto.requestId).toBe('req_create_1');
    expect(auto.replayed).toBe(false);
    expect(auto.data.runId).toBe('run_1');
    expect(calls[0]?.headers.get('idempotency-key')).toBe(auto.idempotencyKey);

    const replay = await client.runs.create({ agentId: 'agt_1', message: 'hello' }, { idempotencyKey: 'custom-k' });
    expect(replay).toEqual({
      data: { runId: 'run_1', conversationId: 'conv_1', status: 'queued', metadata: { env: 'ci' } },
      requestId: 'req_create_1',
      idempotencyKey: 'custom-k',
      replayed: true,
    });
  });

  it('aligns runs.addInstruction response metadata with runs.create', async () => {
    const { client, calls } = makeClient((req) =>
      jsonRes({ id: 'rin_1', runId: 'run_1', createdAt: '2026-01-01T00:00:00.000Z' }, 201, {
        'x-request-id': 'req_instr_1',
        'idempotency-key': req.headers.get('idempotency-key') ?? '',
        ...(req.headers.get('idempotency-key') === 'instr-replay' ? { 'idempotency-replayed': 'true' } : {}),
      }),
    );

    const first = await client.runs.addInstruction('run_1', 'please hurry');
    expect(first.data).toEqual({ id: 'rin_1', runId: 'run_1', createdAt: '2026-01-01T00:00:00.000Z' });
    expect(first.requestId).toBe('req_instr_1');
    expect(first.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
    expect(first.replayed).toBe(false);
    expect(calls[0]?.url).toBe('https://api.agentport.test/api/v1/runs/run_1/instructions');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ content: 'please hurry' });

    const second = await client.runs.addInstruction('run_1', 'please hurry', { idempotencyKey: 'instr-replay' });
    expect(second).toEqual({
      data: { id: 'rin_1', runId: 'run_1', createdAt: '2026-01-01T00:00:00.000Z' },
      requestId: 'req_instr_1',
      idempotencyKey: 'instr-replay',
      replayed: true,
    });
  });
});

describe('retries, Retry-After clamping, and total timeout deadline', () => {
  it('retries on 429, 503, and 409 IDEMPOTENCY_IN_PROGRESS with bounded Retry-After', async () => {
    const { client, calls } = makeClient(
      (_req, attempt) => {
        if (attempt === 0)
          return problemRes(
            { status: 429, code: 'RATE_LIMITED', message: 'slow down', retryable: true },
            { 'retry-after': '0' },
          );
        if (attempt === 1)
          return problemRes(
            { status: 503, code: 'SERVICE_UNAVAILABLE', message: 'busy', retryable: true },
            { 'retry-after': '0' },
          );
        if (attempt === 2)
          return problemRes(
            { status: 409, code: 'IDEMPOTENCY_IN_PROGRESS', message: 'in flight', retryable: true },
            { 'retry-after': '0' },
          );
        return jsonRes({ runId: 'run_ok', conversationId: 'conv_1', status: 'queued', metadata: {} }, 202);
      },
      { maxRetries: 3, maxRetryAfterMs: 10 },
    );

    const out = await client.runs.create({ agentId: 'agt_1', message: 'hi' }, { idempotencyKey: 'k1' });
    expect(out.data.runId).toBe('run_ok');
    expect(calls).toHaveLength(4);
  });

  it('does not retry non-idempotent POST or non-retryable 409/422 errors', async () => {
    const cancel = makeClient(
      () => problemRes({ status: 503, code: 'SERVICE_UNAVAILABLE', message: 'down', retryable: true }),
      {
        maxRetries: 3,
      },
    );
    expect(await catchErr(() => cancel.client.runs.cancel('run_1'))).toBeInstanceOf(AgentportError);
    expect(cancel.calls).toHaveLength(1);

    const conflict = makeClient(() => problemRes({ status: 409, code: 'CONFLICT', message: 'already ended' }), {
      maxRetries: 3,
    });
    expect(
      await catchErr(() => conflict.client.runs.addInstruction('run_1', 'stop', { idempotencyKey: 'k2' })),
    ).toMatchObject({
      status: 409,
      code: 'CONFLICT',
    });
    expect(conflict.calls).toHaveLength(1);
  });

  it('clamps huge numeric and HTTP-date Retry-After headers to maxRetryAfterMs', async () => {
    const t0 = Date.now();
    const numeric = makeClient(
      (_req, attempt) =>
        attempt === 0
          ? problemRes(
              { status: 429, code: 'RATE_LIMITED', message: 'wait', retryable: true },
              { 'retry-after': '3600' },
            )
          : jsonRes({ items: [], nextCursor: null }),
      { maxRetries: 1, maxRetryAfterMs: 20 },
    );
    await numeric.client.agents.list();
    expect(numeric.calls).toHaveLength(2);
    expect(Date.now() - t0).toBeLessThan(500);

    const futureDate = new Date(Date.now() + 3_600_000).toUTCString();
    const t1 = Date.now();
    const dateBased = makeClient(
      (_req, attempt) =>
        attempt === 0
          ? problemRes(
              { status: 503, code: 'SERVICE_UNAVAILABLE', message: 'wait', retryable: true },
              { 'retry-after': futureDate },
            )
          : jsonRes({ items: [], nextCursor: null }),
      { maxRetries: 1, maxRetryAfterMs: 20 },
    );
    await dateBased.client.agents.list();
    expect(dateBased.calls).toHaveLength(2);
    expect(Date.now() - t1).toBeLessThan(500);

    const defaultCap = makeClient(
      () =>
        problemRes(
          { status: 429, code: 'RATE_LIMITED', message: 'wait', retryable: true },
          { 'retry-after': '999999' },
        ),
      { maxRetries: 0 },
    );
    let captured: unknown;
    try {
      await defaultCap.client.agents.list();
    } catch (err) {
      captured = err;
    }
    expect(captured).toBeInstanceOf(AgentportError);
    expect((captured as AgentportError).retryAfterMs).toBe(60_000);
  });

  it('bounds total timeout deadline across retries and aborts in-flight fetch cleanly', async () => {
    const t0 = Date.now();
    let abortedSignals = 0;
    const { client, calls } = makeClient(
      (req) =>
        new Promise<Response>((resolve, reject) => {
          const onAbort = () => {
            abortedSignals += 1;
            clearTimeout(timer);
            reject(req.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
          };
          const timer = setTimeout(() => {
            req.signal?.removeEventListener('abort', onAbort);
            resolve(
              problemRes(
                { status: 503, code: 'SERVICE_UNAVAILABLE', message: 'slow', retryable: true },
                { 'retry-after': '0' },
              ),
            );
          }, 35);
          req.signal?.addEventListener('abort', onAbort, { once: true });
        }),
      { timeoutMs: 85, maxRetries: 6 },
    );

    let caught: unknown;
    try {
      await client.agents.list();
    } catch (err) {
      caught = err;
    }
    const elapsed = Date.now() - t0;
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('TimeoutError');
    expect(elapsed).toBeLessThan(250);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.length).toBeLessThan(6);
    expect(abortedSignals).toBe(1);
  });

  it('aborts in-flight backoff sleep cleanly when overall deadline expires', async () => {
    const t0 = Date.now();
    const { client, calls } = makeClient(
      () => problemRes({ status: 503, code: 'SERVICE_UNAVAILABLE', message: 'retry later', retryable: true }),
      { timeoutMs: 60, maxRetries: 5 },
    );

    let caught: unknown;
    try {
      await client.agents.list();
    } catch (err) {
      caught = err;
    }
    const elapsed = Date.now() - t0;
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('TimeoutError');
    expect(calls).toHaveLength(1);
    expect(elapsed).toBeLessThan(200);
  });

  it('stops immediately without retrying when user AbortSignal aborts', async () => {
    const ac = new AbortController();
    const { client, calls } = makeClient(
      (req) =>
        new Promise<Response>((_, reject) => {
          req.signal?.addEventListener('abort', () => reject(req.signal?.reason), { once: true });
          ac.abort(new DOMException('Cancelled by caller', 'AbortError'));
        }),
      { timeoutMs: 5_000, maxRetries: 4 },
    );

    expect(await catchErr(() => client.agents.list(undefined, { signal: ac.signal }))).toMatchObject({
      name: 'AbortError',
    });
    expect(calls).toHaveLength(1);
  });
});

describe('Problem -> AgentportError mapping', () => {
  it('preserves full Problem metadata and Retry-After header', async () => {
    const { client } = makeClient(
      () =>
        problemRes(
          {
            status: 422,
            code: 'INVALID_INPUT',
            message: '校验失败',
            requestId: 'req_body_1',
            retryable: false,
            docUrl: '/api/v1/docs#error-INVALID_INPUT',
            hint: 'Check message field',
            path: '/body/message',
            resource: 'run',
            resourceId: 'run_123',
            errors: [{ path: '/body/message', message: '不能为空' }],
          },
          { 'x-request-id': 'req_hdr_ignored', 'retry-after': '12' },
        ),
      { maxRetries: 0 },
    );

    let err: unknown;
    try {
      await client.runs.get('run_123');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AgentportError);
    expect(err).toMatchObject({
      name: 'AgentportError',
      status: 422,
      code: 'INVALID_INPUT',
      message: '校验失败',
      requestId: 'req_body_1',
      retryable: false,
      docUrl: '/api/v1/docs#error-INVALID_INPUT',
      hint: 'Check message field',
      path: '/body/message',
      resource: 'run',
      resourceId: 'run_123',
      errors: [{ path: '/body/message', message: '不能为空' }],
      retryAfterMs: 12_000,
    });
  });

  it('falls back cleanly for non-Problem plain text error responses', async () => {
    const { client } = makeClient(
      () => new Response('upstream overloaded', { status: 503, headers: { 'x-request-id': 'req_raw_503' } }),
      { maxRetries: 0 },
    );

    expect(await catchErr(() => client.agents.list())).toMatchObject({
      name: 'AgentportError',
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      message: 'upstream overloaded',
      requestId: 'req_raw_503',
      retryable: true,
    });
  });
});

describe('runs.streamEvents SSE clean EOF vs resumable reconnect', () => {
  it('stops cleanly without reconnecting on empty clean EOF when lastEventId is absent', async () => {
    const { client, calls } = makeClient(() => sseRes(['retry: 3000\n\n', ': keep-alive\n\n']));

    const items = [];
    for await (const ev of client.runs.streamEvents('run_1')) items.push(ev);

    expect(items).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('reconnects with Last-Event-ID after resumable stream closure until terminal event', async () => {
    const { client, calls } = makeClient((req, attempt) => {
      if (attempt === 0) {
        return sseRes(['retry: 1\n\n', 'id: 1-0\ndata: {"type":"text_delta","text":"hi"}\n\n']);
      }
      expect(req.headers.get('last-event-id')).toBe('1-0');
      return sseRes(['id: 2-0\ndata: {"type":"run_finished","status":"succeeded"}\n\n']);
    });

    const items = [];
    for await (const ev of client.runs.streamEvents('run_1')) items.push(ev);

    expect(items).toEqual([
      { id: '1-0', event: { type: 'text_delta', text: 'hi' } },
      { id: '2-0', event: { type: 'run_finished', status: 'succeeded' } },
    ]);
    expect(calls).toHaveLength(2);
  });

  it('checks run status when resuming with lastEventId receives 0 events and stops if terminal', async () => {
    const { client, calls } = makeClient((req) => {
      if (req.url.endsWith('/events')) {
        expect(req.headers.get('last-event-id')).toBe('9-0');
        return sseRes([': keep-alive\n\n']);
      }
      return jsonRes({
        id: 'run_1',
        agentId: 'agt_1',
        conversationId: 'conv_1',
        createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: null,
        endedAt: '2026-01-01T00:01:00.000Z',
        error: null,
        outputText: 'done',
        costUsd: 0.01,
        turns: 1,
        inputTokens: 10,
        outputTokens: 5,
        status: 'succeeded',
        trigger: 'event',
        errorKind: null,
        pendingAction: null,
        metadata: {},
      });
    });

    const items = [];
    for await (const ev of client.runs.streamEvents('run_1', { lastEventId: '9-0' })) items.push(ev);

    expect(items).toEqual([]);
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.agentport.test/api/v1/runs/run_1/events',
      'https://api.agentport.test/api/v1/runs/run_1',
    ]);
  });

  it('reconnects when resuming with lastEventId receives 0 events and run is still active', async () => {
    let sseAttempts = 0;
    const { client, calls } = makeClient((req) => {
      if (req.url.endsWith('/events')) {
        sseAttempts += 1;
        if (sseAttempts === 1) return sseRes(['retry: 1\n\n']);
        expect(req.headers.get('last-event-id')).toBe('5-0');
        return sseRes(['id: 6-0\ndata: {"type":"run_finished","status":"succeeded"}\n\n']);
      }
      return jsonRes({
        id: 'run_1',
        agentId: 'agt_1',
        conversationId: 'conv_1',
        createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: '2026-01-01T00:00:01.000Z',
        endedAt: null,
        error: null,
        outputText: null,
        costUsd: null,
        turns: null,
        inputTokens: null,
        outputTokens: null,
        status: 'running',
        trigger: 'event',
        errorKind: null,
        pendingAction: null,
        metadata: {},
      });
    });

    const items = [];
    for await (const ev of client.runs.streamEvents('run_1', { lastEventId: '5-0' })) items.push(ev);

    expect(items).toEqual([{ id: '6-0', event: { type: 'run_finished', status: 'succeeded' } }]);
    expect(sseAttempts).toBe(2);
    expect(calls.filter((c) => c.url.endsWith('/runs/run_1'))).toHaveLength(1);
  });

  it('reconnects on transport error during stream and stops on non-retryable HTTP errors', async () => {
    let attempts = 0;
    const transient = makeClient(
      () => {
        attempts += 1;
        if (attempts === 1) throw new TypeError('network reset');
        return sseRes(['id: 1-0\ndata: {"type":"run_finished","status":"succeeded"}\n\n']);
      },
      { maxRetries: 0 },
    );

    const out = [];
    for await (const ev of transient.client.runs.streamEvents('run_1')) out.push(ev);
    expect(out).toHaveLength(1);
    expect(attempts).toBe(2);

    const denied = makeClient(() => problemRes({ status: 403, code: 'FORBIDDEN', message: 'nope' }), { maxRetries: 3 });
    const collect = async () => {
      for await (const _ of denied.client.runs.streamEvents('run_1')) {
        // unreachable
      }
    };
    expect(await catchErr(collect)).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(denied.calls).toHaveLength(1);
  });
});

describe('runs.createAndWait, runs.listOutputs & runs.wait lastEventId', () => {
  const baseRun = {
    id: 'run_dev_1',
    agentId: 'agt_1',
    conversationId: 'conv_1',
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:01.000Z',
    endedAt: null,
    error: null,
    outputText: null,
    costUsd: 0.01,
    turns: 2,
    inputTokens: 100,
    outputTokens: 50,
    status: 'running' as const,
    trigger: 'event' as const,
    errorKind: null,
    pendingAction: null,
    metadata: {},
  };

  it('creates run, invokes onAccepted & onEvent, streams SSE, and returns expanded outputs via createAndWait', async () => {
    let getCount = 0;
    const { client, calls } = makeClient((req) => {
      if (req.method === 'POST' && req.url.endsWith('/api/v1/runs')) {
        return jsonRes({ runId: 'run_dev_1', conversationId: 'conv_1', status: 'queued', metadata: {} }, 202, {
          'x-request-id': 'req_cw_1',
          'idempotency-key': req.headers.get('idempotency-key') ?? '',
        });
      }
      if (req.method === 'GET' && req.url.includes('/api/v1/runs/run_dev_1?expand=outputs')) {
        getCount += 1;
        return jsonRes(
          getCount === 1
            ? baseRun
            : {
                ...baseRun,
                status: 'succeeded',
                endedAt: '2026-01-01T00:00:05.000Z',
                outputText: 'done!',
                outputs: [{ path: 'report.md', mediaType: 'text/markdown', size: 12, sha256: 'abc123' }],
              },
        );
      }
      if (req.method === 'GET' && req.url.endsWith('/api/v1/runs/run_dev_1/events')) {
        return sseRes([
          'id: 1-0\ndata: {"type":"text_delta","text":"done!"}\n\n',
          'id: 2-0\ndata: {"type":"run_finished","status":"succeeded","turns":2,"costUsd":0.01}\n\n',
        ]);
      }
      return problemRes({ status: 404, code: 'NOT_FOUND', message: 'not found' });
    });

    const acceptedIds: string[] = [];
    const seenEvents: string[] = [];
    const res = await client.runs.createAndWait(
      { agentId: 'agt_1', message: 'generate report' },
      {
        idempotencyKey: 'idem-trial-1',
        expand: ['outputs'],
        onAccepted: (a) => acceptedIds.push(a.data.runId),
        onEvent: (item) => seenEvents.push(item.event.type),
      },
    );

    expect(acceptedIds).toEqual(['run_dev_1']);
    expect(seenEvents).toEqual(['text_delta', 'run_finished']);
    expect(res.idempotencyKey).toBe('idem-trial-1');
    expect(res.run.status).toBe('succeeded');
    expect(res.run.outputs).toEqual([{ path: 'report.md', mediaType: 'text/markdown', size: 12, sha256: 'abc123' }]);
    expect(calls[0]?.headers.get('idempotency-key')).toBe('idem-trial-1');
  });

  it('forwards lastEventId in runs.wait and lists outputs via listOutputs', async () => {
    let getCount = 0;
    const { client } = makeClient((req) => {
      if (req.method === 'GET' && req.url.endsWith('/api/v1/runs/run_dev_1/events')) {
        expect(req.headers.get('last-event-id')).toBe('9-0');
        return sseRes(['id: 10-0\ndata: {"type":"run_finished","status":"succeeded"}\n\n']);
      }
      if (req.method === 'GET' && req.url.includes('/api/v1/runs/run_dev_1')) {
        getCount += 1;
        return jsonRes(
          getCount === 1
            ? baseRun
            : {
                ...baseRun,
                status: 'succeeded',
                outputs: [{ path: 'charts/a.png', mediaType: 'image/png', size: 42, sha256: 'def456' }],
              },
        );
      }
      return problemRes({ status: 404, code: 'NOT_FOUND', message: 'not found' });
    });

    const waited = await client.runs.wait('run_dev_1', { lastEventId: '9-0', expand: ['outputs'] });
    expect(waited.status).toBe('succeeded');

    const outputs = await client.runs.listOutputs('run_dev_1');
    expect(outputs).toEqual([{ path: 'charts/a.png', mediaType: 'image/png', size: 42, sha256: 'def456' }]);
  });
});

describe('client.knowledge resource', () => {
  it('supports listBases, listBasesAutoPaging, search, searchAll, listDocuments, and createDocument', async () => {
    const { client, calls } = makeClient((req) => {
      const url = new URL(req.url);
      if (req.method === 'GET' && url.pathname === '/api/v1/knowledge-bases') {
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          return jsonRes({
            items: [
              {
                id: 'kb_1',
                slug: 'product-docs',
                name: '产品手册',
                description: '官方文档',
                status: 'active',
                updatedAt: '2026-01-01T00:00:00.000Z',
              },
            ],
            nextCursor: 'kb_1',
          });
        }
        return jsonRes({
          items: [
            {
              id: 'kb_2',
              slug: 'faq-base',
              name: '常见问题',
              description: '',
              status: 'active',
              updatedAt: '2026-01-02T00:00:00.000Z',
            },
          ],
          nextCursor: null,
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/knowledge-bases/kb_1/search') {
        return jsonRes({
          hits: [
            {
              chunkId: 'kchk_1',
              documentId: 'kdoc_1',
              versionId: 'kver_1',
              target: { kind: 'document', id: 'kdoc_1' },
              targetVersionId: 'kver_1',
              title: '快速入门',
              heading: '安装',
              quote: '使用 bun install 安装依赖',
              pageFrom: null,
              pageTo: null,
              locator: null,
              parentContent: null,
              sourceUrl: null,
              score: 0.92,
              scoreKind: 'rrf',
              scores: { keyword: 0.8, vector: 0.9, rrf: 0.92, rerank: null },
              image: null,
              faq: null,
            },
          ],
          degraded: false,
          warnings: [],
          directAnswer: null,
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/knowledge/search') {
        return jsonRes({
          degraded: false,
          warnings: [],
          hits: [
            {
              baseId: 'kb_1',
              baseName: '产品手册',
              documentId: 'kdoc_1',
              documentTitle: '快速入门',
              chunkId: 'kchk_1',
              content: '使用 bun install 安装依赖',
              score: 0.91,
              locator: null,
              kind: 'document',
            },
          ],
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/knowledge-bases/kb_1/documents') {
        return jsonRes({
          items: [
            {
              id: 'kdoc_1',
              baseId: 'kb_1',
              folderId: null,
              title: '快速入门',
              contentKind: 'document',
              status: 'ready',
              tags: ['guide'],
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          nextCursor: null,
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/knowledge-bases/kb_1/documents') {
        return jsonRes({ documentId: 'kdoc_new', jobId: 'kjob_new' }, 202);
      }
      return problemRes({ status: 404, code: 'NOT_FOUND', message: 'not found' });
    });

    const paged: string[] = [];
    for await (const kb of client.knowledge.listBasesAutoPaging({ limit: 1 })) paged.push(kb.id);
    expect(paged).toEqual(['kb_1', 'kb_2']);

    const single = await client.knowledge.search('kb_1', { query: '如何安装', topK: 5 });
    expect(single.hits).toHaveLength(1);
    expect(JSON.parse(calls[2]?.body ?? '{}')).toEqual({ query: '如何安装', topK: 5 });

    const multi = await client.knowledge.searchAll({ query: '如何安装', baseIds: ['kb_1'], topK: 3 });
    expect(multi.hits[0]?.baseName).toBe('产品手册');

    const docs = await client.knowledge.listDocuments('kb_1', { q: '入门', status: 'ready', limit: 10 });
    expect(docs.items[0]?.id).toBe('kdoc_1');
    expect(calls[4]?.url).toContain('q=%E5%85%A5%E9%97%A8');
    expect(calls[4]?.url).toContain('status=ready');

    const created = await client.knowledge.createDocument('kb_1', {
      title: '发布说明',
      content: '# v1.0',
      tags: ['release'],
    });
    expect(created).toEqual({ documentId: 'kdoc_new', jobId: 'kjob_new' });
    expect(JSON.parse(calls[5]?.body ?? '{}')).toEqual({ title: '发布说明', content: '# v1.0', tags: ['release'] });
  });

  it('propagates 403 AgentportError when API token lacks knowledge scope', async () => {
    const { client } = makeClient(() =>
      problemRes({ status: 403, code: 'FORBIDDEN', message: 'API token 缺少 knowledge.read 权限' }),
    );
    const err = await catchErr(() => client.knowledge.listBases());
    expect(err).toBeInstanceOf(AgentportError);
    expect((err as AgentportError).status).toBe(403);
    expect((err as AgentportError).code).toBe('FORBIDDEN');
  });
});
