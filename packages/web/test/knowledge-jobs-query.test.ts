import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  knowledgeKeys,
  useKnowledgeDocuments,
  useKnowledgeFaqImportJobs,
  useKnowledgeJobs,
  useRetryKnowledgeJob,
} from '../src/lib/queries.js';

const now = '2026-01-02T00:00:00Z';

function job(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    type: 'ingest',
    status: 'succeeded',
    step: null,
    progress: 100,
    attempts: 1,
    error: null,
    documentId: null,
    sourceId: null,
    documentTitle: null,
    sourceName: null,
    createdAt: now,
    startedAt: now,
    endedAt: now,
    ...overrides,
  };
}

type JobQuery = {
  baseId: string | null;
  documentId: string | null;
  cursor: string | null;
};

type Call = {
  path: string;
  documentId: string | null;
  cursor: string | null;
};

const state = {
  calls: [] as Call[],
  jobs: (_query: JobQuery): unknown => ({ items: [], nextCursor: null }),
  jobDetailStatus: null as number | null,
};

function jobCalls() {
  return state.calls.filter((call) => call.path === '/api/knowledge/jobs');
}

beforeEach(() => {
  state.calls.length = 0;
  state.jobs = () => ({ items: [], nextCursor: null });
  state.jobDetailStatus = null;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request =
      input instanceof Request
        ? input
        : new Request(new URL(String(input), 'http://localhost'), init);
    const url = new URL(request.url);
    state.calls.push({
      path: url.pathname,
      documentId: url.searchParams.get('documentId'),
      cursor: url.searchParams.get('cursor'),
    });
    if (
      state.jobDetailStatus !== null &&
      (url.pathname === '/api/knowledge/jobs' || url.pathname.startsWith('/api/knowledge/jobs/'))
    ) {
      return new Response(JSON.stringify({ code: 'NOT_FOUND', message: '任务不存在' }), {
        status: state.jobDetailStatus,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/api/knowledge/jobs') {
      return Response.json(
        state.jobs({
          baseId: url.searchParams.get('baseId'),
          documentId: url.searchParams.get('documentId'),
          cursor: url.searchParams.get('cursor'),
        }),
      );
    }
    return Response.json({ items: [], nextCursor: null });
  });
});

let client: QueryClient | undefined;
let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  client?.clear();
  host?.remove();
  vi.restoreAllMocks();
});

async function mount(children: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  client = queryClient;
  host = document.createElement('div');
  document.body.append(host);
  const mountedRoot = createRoot(host);
  root = mountedRoot;
  await act(async () =>
    mountedRoot.render(createElement(QueryClientProvider, { client: queryClient }, children)),
  );
}

describe('useKnowledgeJobs', () => {
  it('保留扁平数组调用，分页逐页加载且无重复遗漏', async () => {
    state.jobs = ({ cursor }) =>
      cursor === 'cursor_1'
        ? { items: [job('kjob_2')], nextCursor: null }
        : { items: [job('kjob_1')], nextCursor: 'cursor_1' };

    let latest: ReturnType<typeof useKnowledgeJobs> | undefined;
    function Probe() {
      latest = useKnowledgeJobs('kb_1');
      return null;
    }
    await mount(createElement(Probe));
    await vi.waitFor(() => expect(latest?.data?.length).toBe(1));

    expect(latest?.data?.find((item) => item.id === 'kjob_1')?.id).toBe('kjob_1');
    expect(latest?.hasNextPage).toBe(true);

    await act(async () => {
      await latest?.fetchNextPage();
    });
    await vi.waitFor(() => expect(latest?.data?.length).toBe(2));

    expect(latest?.data?.map((item) => item.id)).toEqual(['kjob_1', 'kjob_2']);
    expect(latest?.hasNextPage).toBe(false);
    expect(jobCalls().map((call) => call.cursor)).toEqual([null, 'cursor_1']);
  });

  it('不同文档过滤各自缓存，前缀失效同时刷新所有过滤', async () => {
    state.jobs = ({ documentId }) => ({
      items: [job(documentId ? `job_${documentId}` : 'job_all', { documentId })],
      nextCursor: null,
    });

    let first: ReturnType<typeof useKnowledgeJobs> | undefined;
    let second: ReturnType<typeof useKnowledgeJobs> | undefined;
    let unfiltered: ReturnType<typeof useKnowledgeJobs> | undefined;
    function Probe() {
      first = useKnowledgeJobs('kb_1', { documentId: 'kdoc_1' });
      second = useKnowledgeJobs('kb_1', { documentId: 'kdoc_2' });
      unfiltered = useKnowledgeJobs('kb_1');
      return null;
    }
    await mount(createElement(Probe));
    await vi.waitFor(() => {
      expect(first?.data?.map((item) => item.id)).toEqual(['job_kdoc_1']);
      expect(second?.data?.map((item) => item.id)).toEqual(['job_kdoc_2']);
      expect(unfiltered?.data?.map((item) => item.id)).toEqual(['job_all']);
    });

    expect(new Set(jobCalls().map((call) => call.documentId))).toEqual(
      new Set(['kdoc_1', 'kdoc_2', null]),
    );

    const before = jobCalls().length;
    await act(async () => {
      await client?.invalidateQueries({ queryKey: knowledgeKeys.jobs('kb_1') });
    });
    await vi.waitFor(() => expect(jobCalls().length).toBe(before + 3));
  });

  it('FAQ 导入任务在 404 后停止轮询', async () => {
    vi.useFakeTimers();
    try {
      state.jobDetailStatus = 404;
      let latest: ReturnType<typeof useKnowledgeFaqImportJobs> | undefined;
      function Probe() {
        latest = useKnowledgeFaqImportJobs('kb_1', ['kjob_gone']);
        return null;
      }
      await mount(createElement(Probe));
      for (let tick = 0; tick < 20 && !latest?.results[0]?.isError; tick += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
      }
      expect(latest?.results[0]?.isError).toBe(true);
      const batchCalls = () =>
        state.calls.filter((call) => call.path === '/api/knowledge/jobs').length;
      expect(batchCalls()).toBe(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_300);
      });
      expect(batchCalls()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('任务重试成功刷新任务与文档查询', async () => {
    let retry: ReturnType<typeof useRetryKnowledgeJob> | undefined;
    function Probe() {
      retry = useRetryKnowledgeJob('kb_1');
      useKnowledgeDocuments('kb_1', {});
      return createElement(
        'button',
        { type: 'button', onClick: () => retry?.mutate('kjob_old') },
        'retry',
      );
    }
    await mount(createElement(Probe));
    await vi.waitFor(() =>
      expect(state.calls.filter((call) => call.path.endsWith('/documents')).length).toBe(1),
    );

    const button = document.querySelector('button');
    if (!button) throw new Error('missing retry button');
    await act(async () => button.click());
    await vi.waitFor(() =>
      expect(state.calls.filter((call) => call.path.endsWith('/documents')).length).toBe(2),
    );
  });
});
