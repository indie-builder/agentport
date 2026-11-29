import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../src/lib/api.js';

function mockFetch(response: Response | (() => Promise<Response>)) {
  const impl = typeof response === 'function' ? response : async () => response;
  return vi.spyOn(globalThis, 'fetch').mockImplementation(impl as typeof fetch);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('conversation list contract', () => {
  it('returns the server list as-is for the requested expert', async () => {
    const list = [
      {
        id: 'c1',
        agentId: 'a1',
        title: 'Alpha',
        createdAt: '',
        updatedAt: '',
        lastMessage: null,
      },
    ];
    const page = { items: list, nextCursor: null };
    const fetch = mockFetch(Response.json(page));
    await expect(api.conversations({ agentId: 'agent-a' })).resolves.toEqual(page);
    const [request] = fetch.mock.calls[0] ?? [];
    if (!(request instanceof Request)) throw new Error('Expected fetch to be called with Request');
    const url = new URL(request.url);
    expect(url.pathname + url.search).toBe('/api/conversations?agentId=agent-a');
  });

  it('surfaces a 404 as an error instead of pretending the list is unsupported', async () => {
    mockFetch(
      Response.json(
        { code: 'NOT_FOUND', message: '路由不存在', status: 404, requestId: '', retryable: false },
        { status: 404 },
      ),
    );
    await expect(api.conversations()).rejects.toMatchObject({ status: 404 });
  });
});

describe('overview contract', () => {
  it('rejects a 404 instead of pretending the endpoint is unsupported', async () => {
    mockFetch(
      Response.json(
        { code: 'NOT_FOUND', message: '路由不存在', status: 404, requestId: '', retryable: false },
        { status: 404 },
      ),
    );
    await expect(api.overview()).rejects.toMatchObject({ status: 404 });
  });
});

describe('agent package transfer', () => {
  it('downloads the exported ZIP as a Blob', async () => {
    const fetch = mockFetch(new Response('PK\u0003\u0004zip'));
    const blob = await api.exportAgent('agent-1');
    expect(blob).toBeInstanceOf(Blob);
    expect(await blob.text()).toBe('PK\u0003\u0004zip');
    const [path, init] = fetch.mock.calls[0] ?? [];
    expect(path).toBe('/api/export/agents/agent-1');
    expect(init?.credentials).toBe('include');
  });

  it('sends an expired session back to login on a ZIP download', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', {
      origin: 'http://localhost',
      pathname: '/',
      search: '',
      hash: '',
      assign,
    });
    sessionStorage.setItem('pace.chat.drafts', JSON.stringify({ '': 'unsent' }));
    mockFetch(
      Response.json(
        {
          code: 'UNAUTHORIZED',
          message: '登录已失效',
          status: 401,
          requestId: '',
          retryable: false,
        },
        { status: 401 },
      ),
    );
    await expect(api.exportAgent('agent-1')).rejects.toMatchObject({ status: 401 });
    expect(assign).toHaveBeenCalledWith('/login?returnTo=%2F&reason=expired');
    expect(sessionStorage.getItem('pace.chat.drafts')).toBe(JSON.stringify({ '': 'unsent' }));
    sessionStorage.removeItem('pace.chat.drafts');
  });

  it('keeps the current deep link and marks the session as expired on a 401', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', {
      origin: 'http://localhost',
      pathname: '/plugins/plugin_1',
      search: '?tab=content&file=skills%2Fdemo%2FSKILL.md&mode=source',
      hash: '#top',
      assign,
    });
    mockFetch(
      Response.json(
        {
          code: 'UNAUTHORIZED',
          message: '登录已失效',
          status: 401,
          requestId: '',
          retryable: false,
        },
        { status: 401 },
      ),
    );
    await expect(api.exportAgent('agent-1')).rejects.toMatchObject({ status: 401 });
    const path = assign.mock.calls[0]?.[0] as string;
    const url = new URL(path, 'http://app.local');
    expect(url.pathname).toBe('/login');
    expect(url.searchParams.get('returnTo')).toBe(
      '/plugins/plugin_1?tab=content&file=skills%2Fdemo%2FSKILL.md&mode=source#top',
    );
    expect(url.searchParams.get('reason')).toBe('expired');
  });

  it('keeps 403 responses as plain errors without a login redirect', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', {
      origin: 'http://localhost',
      pathname: '/plugins/plugin_1',
      search: '',
      hash: '',
      assign,
    });
    mockFetch(
      Response.json(
        { code: 'FORBIDDEN', message: '没有权限', status: 403, requestId: '', retryable: false },
        { status: 403 },
      ),
    );
    await expect(api.exportAgent('agent-1')).rejects.toMatchObject({ status: 403 });
    expect(assign).not.toHaveBeenCalled();
  });

  it('redirects from a path that merely starts with login, but not from the login page', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', {
      origin: 'http://localhost',
      pathname: '/login-other',
      search: '',
      hash: '',
      assign,
    });
    mockFetch(
      Response.json(
        {
          code: 'UNAUTHORIZED',
          message: '登录已失效',
          status: 401,
          requestId: '',
          retryable: false,
        },
        { status: 401 },
      ),
    );
    await expect(api.exportAgent('agent-1')).rejects.toMatchObject({ status: 401 });
    expect(assign).toHaveBeenCalledOnce();

    assign.mockClear();
    vi.stubGlobal('location', {
      origin: 'http://localhost',
      pathname: '/login',
      search: '',
      hash: '',
      assign,
    });
    mockFetch(
      Response.json(
        {
          code: 'UNAUTHORIZED',
          message: '登录已失效',
          status: 401,
          requestId: '',
          retryable: false,
        },
        { status: 401 },
      ),
    );
    await expect(api.exportAgent('agent-1')).rejects.toMatchObject({ status: 401 });
    expect(assign).not.toHaveBeenCalled();
  });

  it('keeps the Problem body when the ZIP export fails', async () => {
    mockFetch(
      Response.json(
        {
          code: 'CONFLICT',
          message: '专家包超过 1 MiB',
          status: 409,
          requestId: 'req-1',
          retryable: false,
        },
        { status: 409 },
      ),
    );
    const error = await api.exportAgent('agent-1').catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, code: 'CONFLICT', requestId: 'req-1' });
  });

  it('rethrows an aborted ZIP download unchanged', async () => {
    const controller = new AbortController();
    mockFetch(async () => {
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    const error = await api
      .exportAgent('agent-1', controller.signal)
      .catch((reason: unknown) => reason);
    expect(error).not.toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ name: 'AbortError' });
  });

  it('uploads the ZIP binary with its content type and returns the import result', async () => {
    const result = {
      agent: {
        id: 'agent-2',
        slug: 'imported',
        name: 'Imported',
        role: '通用助手',
        description: '',
        model: 'claude-sonnet-5-5',
        systemPrompt: '',
        serverIds: [],
        skillIds: [],
        subAgentIds: [],
        allowedTools: [],
        disallowedTools: [],
        permissionMode: 'dontAsk',
        maxTurns: 20,
        maxBudgetUsd: 2,
        timeoutMs: 600_000,
        enabled: true,
        parentId: null,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      createdServers: [],
      reusedServers: [],
      createdSkills: [],
      createdSubAgents: [],
      warnings: ['slug 已存在，导入为 "imported-2"'],
    };
    const fetch = mockFetch(Response.json(result, { status: 201 }));
    const file = new File([new Uint8Array([1, 2, 3])], 'expert.zip', {
      type: 'application/zip',
    });
    await expect(api.importAgent(file, undefined, 'rte_default')).resolves.toEqual(result);
    const [path, init] = fetch.mock.calls[0] ?? [];
    expect(path).toBe('/api/import/agents?runtimeEnvironmentId=rte_default');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe(file);
    expect(init?.headers).toMatchObject({ 'content-type': 'application/zip' });
    expect(init?.credentials).toBe('include');
  });

  it('reports an import Problem with its status and message', async () => {
    mockFetch(
      Response.json(
        {
          code: 'INVALID_INPUT',
          message: '不是有效的 ZIP 包',
          status: 400,
          requestId: '',
          retryable: false,
        },
        { status: 400 },
      ),
    );
    const error = await api.importAgent(new Blob(['bad'])).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 400,
      code: 'INVALID_INPUT',
      message: '不是有效的 ZIP 包',
    });
  });

  it('rethrows an aborted ZIP upload unchanged', async () => {
    const controller = new AbortController();
    mockFetch(async () => {
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    const error = await api
      .importAgent(new Blob(['zip']), controller.signal)
      .catch((reason: unknown) => reason);
    expect(error).not.toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ name: 'AbortError' });
  });
});

describe('native fetch signal', () => {
  it('forwards the abort signal for audit and market searches', async () => {
    const fetch = mockFetch(() => Promise.resolve(Response.json({ items: [] })));
    const controller = new AbortController();
    await api.audit({ action: 'auth.' }, controller.signal);
    await api.marketSkills({ view: 'all-time', q: 'pdf' }, controller.signal);
    const auditRequest = fetch.mock.calls[0]?.[0] as Request;
    const marketRequest = fetch.mock.calls[1]?.[0] as Request;
    expect(auditRequest.signal.aborted).toBe(false);
    controller.abort();
    expect(auditRequest.signal.aborted).toBe(true);
    expect(marketRequest.signal.aborted).toBe(true);
  });

  it('rethrows abort unchanged instead of reporting the API unreachable', async () => {
    mockFetch(async () => {
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    const error = await api
      .audit({}, new AbortController().signal)
      .catch((reason: unknown) => reason);
    expect(error).not.toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ name: 'AbortError' });
  });
});
