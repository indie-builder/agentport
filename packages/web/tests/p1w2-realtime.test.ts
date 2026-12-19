/// <reference types="bun" />
import { beforeEach, describe, expect, test } from 'bun:test';

import {
  getAttachmentUploadStatus,
  getAttachmentUploadVersion,
  preuploadChatAttachments,
  resolveChatAttachmentsPayload,
  subscribeAttachmentUploads,
  uploadChatAttachment,
} from '../src/lib/browser-files.js';
import {
  createChatPrewarmer,
  postChatPrewarm,
  PREWARM_COOLDOWN_MS,
  PREWARM_DEBOUNCE_MS,
  PREWARM_MIN_CHARS,
  prewarmKey,
  type PrewarmRequest,
} from '../src/lib/chat-prewarm.js';
import {
  addHitToEvalCases,
  computeEvalDelta,
  formatEvalDelta,
  isHitInEvalCases,
  selectKnowledgeEvalBase,
  summarizeEvalReport,
  useKnowledgeEvalStore,
} from '../src/lib/knowledge-eval.js';
import {
  applyUserEvent,
  computeReconnectDelayMs,
  connectUserEventsStream,
  type EventSourceLike,
  MAX_BACKGROUND_RUN_SLOTS,
  useBackgroundRunsStore,
  USER_EVENTS_URL,
} from '../src/lib/user-events.js';

type FakeTimerEntry = { id: number; at: number; fn: () => void; cleared: boolean };

function createFakeClock(initialNow = 1_000_000) {
  let now = initialNow;
  let seq = 0;
  const timers: FakeTimerEntry[] = [];

  const setTimer = (fn: () => void, ms: number) => {
    const entry: FakeTimerEntry = { id: ++seq, at: now + ms, fn, cleared: false };
    timers.push(entry);
    return entry.id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimer = (id: ReturnType<typeof setTimeout>) => {
    const target = timers.find((t) => t.id === (id as unknown as number));
    if (target) target.cleared = true;
  };

  const advance = (ms: number) => {
    const targetTime = now + ms;
    while (true) {
      const due = timers.filter((t) => !t.cleared && t.at <= targetTime).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.cleared = true;
      now = due.at;
      due.fn();
    }
    now = targetTime;
  };

  return {
    now: () => now,
    setTimer,
    clearTimer,
    advance,
  };
}

describe('P1W2 chat JIT prewarm', () => {
  test('debounces >= 3 non-whitespace chars, skips while running, and enforces 10s per-(agent, conversation) cooldown', () => {
    const clock = createFakeClock();
    const sent: PrewarmRequest[] = [];
    const prewarmer = createChatPrewarmer({
      debounceMs: PREWARM_DEBOUNCE_MS,
      cooldownMs: PREWARM_COOLDOWN_MS,
      minChars: PREWARM_MIN_CHARS,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      send: (req) => {
        sent.push(req);
      },
    });

    expect(prewarmKey('agent_1', 'conv_1')).toBe('agent_1:conv_1');

    // < 3 non-whitespace chars should never trigger
    prewarmer.schedule({ text: '  ab  ', agentId: 'agent_1', conversationId: 'conv_1' });
    clock.advance(500);
    expect(sent).toHaveLength(0);

    // Running conversation must be skipped
    prewarmer.schedule({ text: '帮我分析一下数据', agentId: 'agent_1', conversationId: 'conv_1', running: true });
    clock.advance(500);
    expect(sent).toHaveLength(0);

    // Rapid typing collapses into a single debounced call at 400ms
    prewarmer.schedule({ text: '帮我分', agentId: 'agent_1', conversationId: 'conv_1' });
    clock.advance(200);
    prewarmer.schedule({ text: '帮我分析报表', agentId: 'agent_1', conversationId: 'conv_1' });
    clock.advance(399);
    expect(sent).toHaveLength(0);
    clock.advance(1);
    expect(sent).toEqual([{ agentId: 'agent_1', conversationId: 'conv_1' }]);

    // Within 10s cooldown for same (agentId, conversationId), skipped
    clock.advance(5_000);
    prewarmer.schedule({ text: '继续补充内容', agentId: 'agent_1', conversationId: 'conv_1' });
    clock.advance(500);
    expect(sent).toHaveLength(1);

    // Different conversationId bypasses cooldown immediately
    prewarmer.schedule({ text: '另一个会话问题', agentId: 'agent_1', conversationId: 'conv_2' });
    clock.advance(400);
    expect(sent).toEqual([
      { agentId: 'agent_1', conversationId: 'conv_1' },
      { agentId: 'agent_1', conversationId: 'conv_2' },
    ]);

    // After 10s cooldown expires for conv_1, prewarm fires again
    clock.advance(5_000);
    prewarmer.schedule({ text: '冷却结束后继续输入', agentId: 'agent_1', conversationId: 'conv_1' });
    clock.advance(400);
    expect(sent).toHaveLength(3);

    // Cancel clears scheduled timer
    prewarmer.reset();
    prewarmer.schedule({ text: '准备取消的输入', agentId: 'agent_2' });
    prewarmer.cancel();
    clock.advance(500);
    expect(sent).toHaveLength(3);
  });

  test('postChatPrewarm sends JSON payload and silently returns false on 404 or network error', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const okFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });
      return new Response(JSON.stringify({ accepted: true }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    };

    expect(await postChatPrewarm({ agentId: 'agent_1', conversationId: 'conv_1' }, okFetch)).toBe(true);
    expect(calls[0]?.url).toBe('/api/chat/prewarm');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ agentId: 'agent_1', conversationId: 'conv_1' }));

    const notFoundFetch = async () => new Response('Not Found', { status: 404 });
    expect(await postChatPrewarm({ agentId: 'agent_1' }, notFoundFetch)).toBe(false);

    const errFetch = async () => {
      throw new Error('offline');
    };
    expect(await postChatPrewarm({ agentId: 'agent_1' }, errFetch)).toBe(false);
  });
});

describe('P1W2 background runs 4-slot LRU & multiplexed user SSE bus', () => {
  beforeEach(() => {
    useBackgroundRunsStore.getState().reset();
  });

  test('enforces strict 4-slot LRU cap and refreshes recency on update', () => {
    for (let i = 1; i <= MAX_BACKGROUND_RUN_SLOTS; i += 1) {
      applyUserEvent(
        'run_status',
        { conversationId: `conv_${i}`, runId: `run_${i}`, status: 'running' },
        undefined,
        i * 100,
      );
    }
    expect(Object.keys(useBackgroundRunsStore.getState().slots)).toHaveLength(4);

    // Touch conv_1 so conv_2 becomes the least recently updated
    applyUserEvent('approval_pending', { conversationId: 'conv_1', runId: 'run_1' }, undefined, 500);
    expect(useBackgroundRunsStore.getState().slots.conv_1?.pendingAction).toBe('approval');

    // Insert 5th conversation -> must evict conv_2, keeping conv_1, conv_3, conv_4, conv_5
    applyUserEvent('run_status', { conversationId: 'conv_5', runId: 'run_5', status: 'queued' }, undefined, 600);
    const keys = Object.keys(useBackgroundRunsStore.getState().slots).sort();
    expect(keys).toEqual(['conv_1', 'conv_3', 'conv_4', 'conv_5']);

    // Question pending updates slot badge
    applyUserEvent('question_pending', { conversationId: 'conv_3', runId: 'run_3' }, undefined, 700);
    expect(useBackgroundRunsStore.getState().slots.conv_3?.pendingAction).toBe('question');

    // Terminal run_status removes slot
    applyUserEvent('run_status', { conversationId: 'conv_1', runId: 'run_1', status: 'succeeded' }, undefined, 800);
    expect(useBackgroundRunsStore.getState().slots.conv_1).toBeUndefined();
    expect(Object.keys(useBackgroundRunsStore.getState().slots)).toHaveLength(3);
  });

  test('applyUserEvent updates notification unread cache and invalidates relevant query keys', () => {
    const invalidated: unknown[][] = [];
    const setDataCalls: Array<{ key: unknown[]; data: unknown }> = [];
    const fakeQueryClient = {
      invalidateQueries: (opts?: { queryKey?: readonly unknown[] }) => {
        if (opts?.queryKey) invalidated.push([...opts.queryKey]);
        return Promise.resolve();
      },
      setQueryData: (key: readonly unknown[], updater: unknown) => {
        setDataCalls.push({ key: [...key], data: updater });
        return updater;
      },
    };

    applyUserEvent('notification_unread', JSON.stringify({ count: 7 }), fakeQueryClient as never);
    expect(setDataCalls).toEqual([{ key: ['notifications', 'unread-count'], data: { unreadCount: 7 } }]);
    expect(invalidated).toContainEqual(['notifications', 'list']);
    expect(invalidated).toContainEqual(['attention']);

    invalidated.length = 0;
    applyUserEvent('approval_pending', { conversationId: 'conv_a', runId: 'run_a' }, fakeQueryClient as never, 100);
    expect(invalidated).toContainEqual(['run-approvals', 'run_a']);
    expect(invalidated).toContainEqual(['security', 'approvals']);
    expect(invalidated).toContainEqual(['conversations']);

    invalidated.length = 0;
    applyUserEvent('question_pending', { conversationId: 'conv_b', runId: 'run_b' }, fakeQueryClient as never, 200);
    expect(invalidated).toContainEqual(['run-questions', 'run_b']);

    invalidated.length = 0;
    applyUserEvent(
      'run_status',
      { conversationId: 'conv_a', runId: 'run_a', status: 'succeeded' },
      fakeQueryClient as never,
      300,
    );
    expect(invalidated).toContainEqual(['conversation', 'conv_a']);
    expect(invalidated).toContainEqual(['conversation-outputs', 'conv_a']);
    expect(invalidated).toContainEqual(['run', 'run_a']);
  });

  test('connectUserEventsStream uses single EventSource, exponential backoff reconnect, and hidden-page downgrade', () => {
    expect(computeReconnectDelayMs(0)).toBe(1_000);
    expect(computeReconnectDelayMs(1)).toBe(2_000);
    expect(computeReconnectDelayMs(5)).toBe(30_000);

    const clock = createFakeClock();
    const sources: Array<{
      url: string;
      closed: boolean;
      listeners: Map<string, (ev: MessageEvent) => void>;
      es: EventSourceLike;
    }> = [];

    const visibilityListeners = new Set<() => void>();
    let visibilityState = 'visible';
    const visibilityTarget = {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (_: string, fn: () => void) => {
        visibilityListeners.add(fn);
      },
      removeEventListener: (_: string, fn: () => void) => {
        visibilityListeners.delete(fn);
      },
    };
    const emitVisibility = (next: string) => {
      visibilityState = next;
      for (const fn of visibilityListeners) fn();
    };

    const invalidated: unknown[][] = [];
    const fakeQueryClient = {
      invalidateQueries: (opts?: { queryKey?: readonly unknown[] }) => {
        if (opts?.queryKey) invalidated.push([...opts.queryKey]);
        return Promise.resolve();
      },
      setQueryData: () => undefined,
    };

    const handle = connectUserEventsStream({
      queryClient: fakeQueryClient as never,
      visibilityTarget,
      baseReconnectMs: 1_000,
      maxReconnectMs: 8_000,
      hiddenDisconnectMs: 5_000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
      createEventSource: (url) => {
        const listeners = new Map<string, (ev: MessageEvent) => void>();
        const record = {
          url,
          closed: false,
          listeners,
          es: {
            addEventListener: (type: string, listener: (ev: MessageEvent) => void) => {
              listeners.set(type, listener);
            },
            close: () => {
              record.closed = true;
            },
            onopen: null as ((ev: Event) => unknown) | null,
            onerror: null as ((ev: Event) => unknown) | null,
          },
        };
        sources.push(record);
        return record.es;
      },
    });

    expect(sources).toHaveLength(1);
    expect(sources[0]?.url).toBe(USER_EVENTS_URL);

    // Emit named SSE event
    sources[0]?.listeners.get('run_status')?.({
      data: JSON.stringify({ conversationId: 'conv_live', runId: 'run_live', status: 'running' }),
    } as MessageEvent);
    expect(useBackgroundRunsStore.getState().slots.conv_live?.status).toBe('running');

    // Error triggers exponential backoff: 1s then 2s
    sources[0]?.es.onerror?.(new Event('error'));
    expect(sources[0]?.closed).toBe(true);
    clock.advance(999);
    expect(sources).toHaveLength(1);
    clock.advance(1);
    expect(sources).toHaveLength(2);

    sources[1]?.es.onerror?.(new Event('error'));
    clock.advance(1_999);
    expect(sources).toHaveLength(2);
    clock.advance(1);
    expect(sources).toHaveLength(3);

    // Page hidden disconnects after grace period
    emitVisibility('hidden');
    clock.advance(4_999);
    expect(sources[2]?.closed).toBe(false);
    clock.advance(1);
    expect(sources[2]?.closed).toBe(true);

    // Returning visible reconnects immediately and triggers catch-up invalidations
    invalidated.length = 0;
    emitVisibility('visible');
    expect(sources).toHaveLength(4);
    expect(invalidated).toContainEqual(['notifications', 'unread-count']);
    expect(invalidated).toContainEqual(['conversations']);

    handle.close();
    expect(sources[3]?.closed).toBe(true);
  });
});

describe('P1W2 multipart attachment single-track upload', () => {
  test('uploadChatAttachment posts multipart FormData field "file" and parses 201 payload', async () => {
    const file = new File(['hello binary'], 'report.txt', { type: 'text/plain' });
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedFile: FormDataEntryValue | null = null;

    const okFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      capturedMethod = init?.method ?? '';
      if (init?.body instanceof FormData) capturedFile = init.body.get('file');
      return new Response(
        JSON.stringify({ attachmentId: 'att_123', name: 'report.txt', mediaType: 'text/plain', size: 12 }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    };

    const uploaded = await uploadChatAttachment(file, { fetchImpl: okFetch });
    expect(capturedUrl).toBe('/api/chat/attachments');
    expect(capturedMethod).toBe('POST');
    expect(capturedFile).toBeInstanceOf(File);
    expect(uploaded).toEqual({
      attachmentId: 'att_123',
      name: 'report.txt',
      mediaType: 'text/plain',
      size: 12,
    });
  });

  test('preuploadChatAttachments transitions uploading -> done and resolveChatAttachmentsPayload returns attachmentIds only', async () => {
    const file = new File(['preuploaded'], 'spec.md', { type: 'text/markdown' });
    let resolveFetch!: (res: Response) => void;
    const deferredFetch = () =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });

    const versions: number[] = [];
    const unsubscribe = subscribeAttachmentUploads(() => versions.push(getAttachmentUploadVersion()));

    preuploadChatAttachments([file], { fetchImpl: deferredFetch });
    expect(getAttachmentUploadStatus(file)).toBe('uploading');

    resolveFetch(
      new Response(
        JSON.stringify({ attachmentId: 'att_pre_1', name: 'spec.md', mediaType: 'text/markdown', size: 11 }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      ),
    );

    const resolved = await resolveChatAttachmentsPayload([file]);
    unsubscribe();

    expect(getAttachmentUploadStatus(file)).toBe('done');
    expect(versions.length).toBeGreaterThanOrEqual(2);
    expect(resolved).toEqual({ attachmentIds: ['att_pre_1'] });
  });

  test('surfaces explicit error state on upload failure without base64 fallback and retries cleanly on next submit', async () => {
    const fFail = new File(['fail-content'], 'notes.txt', { type: 'text/plain' });
    const fOk = new File(['fast-content'], 'fast.txt', { type: 'text/plain' });
    const errors: string[] = [];
    let shouldFail = true;

    const flakyFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData;
      const entry = form.get('file') as File;
      if (entry.name === 'fast.txt') {
        return new Response(
          JSON.stringify({ attachmentId: 'att_fast', name: 'fast.txt', mediaType: 'text/plain', size: entry.size }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (shouldFail) {
        return new Response(JSON.stringify({ message: '附件超过大小限制' }), {
          status: 413,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ attachmentId: 'att_retry_ok', name: 'notes.txt', mediaType: 'text/plain', size: entry.size }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    };

    preuploadChatAttachments([fFail, fOk], {
      fetchImpl: flakyFetch,
      onError: (err) => errors.push(err.message),
    });

    await expect(resolveChatAttachmentsPayload([fFail, fOk], { fetchImpl: flakyFetch })).rejects.toThrow(
      '上传「notes.txt」失败：附件超过大小限制',
    );
    expect(getAttachmentUploadStatus(fFail)).toBe('error');
    expect(getAttachmentUploadStatus(fOk)).toBe('done');
    expect(errors).toEqual(['上传「notes.txt」失败：附件超过大小限制']);

    shouldFail = false;
    const retried = await resolveChatAttachmentsPayload([fFail, fOk], { fetchImpl: flakyFetch });
    expect(getAttachmentUploadStatus(fFail)).toBe('done');
    expect(retried).toEqual({ attachmentIds: ['att_retry_ok', 'att_fast'] });
  });
});

describe('P1W2 knowledge batch evaluation & A/B parameter delta', () => {
  beforeEach(() => {
    useKnowledgeEvalStore.getState().resetAll();
  });

  test('builds and merges batch eval cases from search hits without duplicate targets or chunks', () => {
    const hit1 = {
      target: { kind: 'document' as const, id: 'doc_1' },
      documentId: 'doc_1',
      chunkId: 'chk_1',
      title: '请假制度',
    };
    const hit2 = {
      target: { kind: 'faq' as const, id: 'faq_2' },
      documentId: 'doc_faq_2',
      chunkId: 'chk_2',
      title: '年假计算 FAQ',
    };

    const r1 = addHitToEvalCases([], '年假怎么申请', hit1);
    expect(r1.added).toBe(true);
    expect(r1.merged).toBe(false);
    expect(r1.cases).toHaveLength(1);
    expect(r1.cases[0]?.expectedTargets).toEqual([{ kind: 'document', id: 'doc_1' }]);
    expect(r1.cases[0]?.expectedChunkIds).toEqual(['chk_1']);
    expect(isHitInEvalCases(r1.cases, '年假怎么申请', hit1)).toBe(true);

    // Duplicate hit is ignored
    const dup = addHitToEvalCases(r1.cases, '年假怎么申请', hit1);
    expect(dup.added).toBe(false);

    // Same query + different hit merges into the same case
    const r2 = addHitToEvalCases(r1.cases, '年假怎么申请', hit2);
    expect(r2.added).toBe(true);
    expect(r2.merged).toBe(true);
    expect(r2.cases).toHaveLength(1);
    expect(r2.cases[0]?.expectedTargets).toEqual([
      { kind: 'document', id: 'doc_1' },
      { kind: 'faq', id: 'faq_2' },
    ]);
    expect(r2.cases[0]?.expectedChunkIds).toEqual(['chk_1', 'chk_2']);
    expect(isHitInEvalCases(r2.cases, '年假怎么申请', hit2)).toBe(true);

    // Different query creates a second case
    const r3 = addHitToEvalCases(r2.cases, '报销审批流', hit1);
    expect(r3.added).toBe(true);
    expect(r3.merged).toBe(false);
    expect(r3.cases).toHaveLength(2);
  });

  test('computes Hit Rate / MRR summary and A/B run delta across consecutive parameter runs', () => {
    const store = useKnowledgeEvalStore.getState();
    const reportA = {
      results: [
        { hit: true, elapsedMs: 120 },
        { hit: false, elapsedMs: 140 },
      ],
      recallAtK: 0.5,
      mrr: 0.5,
      chunkRecallAtK: 0.4,
    };
    const reportB = {
      results: [
        { hit: true, elapsedMs: 90 },
        { hit: true, elapsedMs: 110 },
      ],
      recallAtK: 1.0,
      mrr: 0.75,
      chunkRecallAtK: 0.8,
    };

    const sumA = summarizeEvalReport(reportA);
    expect(sumA).toEqual({
      hitRate: 0.5,
      hitCount: 1,
      totalCount: 2,
      recallAtK: 0.5,
      mrr: 0.5,
      chunkRecallAtK: 0.4,
      avgElapsedMs: 130,
    });

    store.recordRun('kb_1', { limit: 10, rerank: false, minVectorScore: 0.3 }, reportA, 1_000);
    store.recordRun('kb_1', { limit: 10, rerank: true, minVectorScore: 0.35 }, reportB, 2_000);

    const state = selectKnowledgeEvalBase(useKnowledgeEvalStore.getState(), 'kb_1');
    expect(state.previousRun?.params).toEqual({ limit: 10, rerank: false, minVectorScore: 0.3 });
    expect(state.currentRun?.params).toEqual({ limit: 10, rerank: true, minVectorScore: 0.35 });

    const delta = computeEvalDelta(state.currentRun!.summary, state.previousRun!.summary);
    expect(delta).not.toBeNull();
    expect(delta!.hitRateDelta).toBeCloseTo(0.5, 6);
    expect(delta!.mrrDelta).toBeCloseTo(0.25, 6);
    expect(delta!.recallAtKDelta).toBeCloseTo(0.5, 6);
    expect(delta!.chunkRecallAtKDelta).toBeCloseTo(0.4, 6);
    expect(delta!.avgElapsedMsDelta).toBe(-30);

    expect(formatEvalDelta(delta!.hitRateDelta, 'percent')).toEqual({ text: '+50.0%', tone: 'positive' });
    expect(formatEvalDelta(delta!.mrrDelta, 'score')).toEqual({ text: '+0.250', tone: 'positive' });
    expect(formatEvalDelta(-0.1, 'percent')).toEqual({ text: '-10.0%', tone: 'negative' });
    expect(formatEvalDelta(0, 'percent')).toEqual({ text: '0.0%', tone: 'neutral' });
    expect(formatEvalDelta(delta!.avgElapsedMsDelta, 'ms')).toEqual({ text: '-30 ms', tone: 'positive' });
  });
});
