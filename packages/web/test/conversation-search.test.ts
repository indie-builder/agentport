import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/lib/api.js';

function mockFetch(response: Response) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response);
}

afterEach(() => {
  vi.restoreAllMocks();
});

const response = {
  items: [
    {
      id: 'conv_1',
      agentId: 'agt_1',
      agentName: '研究员',
      title: '标题',
      updatedAt: '2026-10-29T00:00:00.000Z',
      match: { kind: 'message' as const, excerpt: '正文' },
    },
  ],
  nextCursor: 'cursor-1',
};

describe('conversation search client', () => {
  it('passes every option through the query string and returns the response as-is', async () => {
    const fetch = mockFetch(Response.json(response));
    const controller = new AbortController();
    await expect(
      api.searchConversations(
        { q: '项目 进度', agentId: 'agt_1', limit: 5, cursor: 'cursor-0' },
        controller.signal,
      ),
    ).resolves.toEqual(response);

    const [request] = fetch.mock.calls[0] ?? [];
    const url = new URL((request as Request).url);
    expect(url.pathname + url.search).toBe(
      '/api/conversations/search?q=%E9%A1%B9%E7%9B%AE+%E8%BF%9B%E5%BA%A6&agentId=agt_1&limit=5&cursor=cursor-0',
    );
    expect((request as Request).signal.aborted).toBe(false);
    controller.abort();
    expect((request as Request).signal.aborted).toBe(true);
  });

  it('omits undefined options', async () => {
    const fetch = mockFetch(Response.json({ items: [], nextCursor: null }));
    await api.searchConversations({});
    const [request] = fetch.mock.calls[0] ?? [];
    if (!(request instanceof Request)) throw new Error('Expected Request');
    expect(new URL(request.url).pathname).toBe('/api/conversations/search');
    expect(new URL(request.url).search).toBe('');
  });
});
