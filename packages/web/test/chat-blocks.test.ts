import type { ChatEvent, ConversationMessage } from '@agentport/shared';
import { describe, expect, it } from 'vitest';
import { applyEvent, type ChatItem, historyToItems } from '../src/lib/chat-state.js';

const fold = (items: ChatItem[], events: ChatEvent[]) => events.reduce(applyEvent, items);

const delta = (text: string, extra: Partial<Extract<ChatEvent, { type: 'text_delta' }>> = {}) =>
  ({ type: 'text_delta', text, ...extra }) as ChatEvent;

describe('streamed assistant blocks', () => {
  it('does not merge deltas from different blocks', () => {
    const items = fold(
      [],
      [
        delta('first ', { blockIndex: 0, sdkUuid: 'u1' }),
        delta('block', { blockIndex: 0, sdkUuid: 'u1' }),
        delta('second', { blockIndex: 2, sdkUuid: 'u1' }),
      ],
    );
    expect(items).toEqual([
      { kind: 'text', text: 'first block', blockIndex: 0, sdkUuid: 'u1' },
      { kind: 'text', text: 'second', blockIndex: 2, sdkUuid: 'u1' },
    ]);
  });

  it('starts a new segment only at a block boundary, not when uuid changes', () => {
    // SDK 的 stream_event.uuid 每帧都不同，不能拿它分段；边界事件才是分段的依据。
    const items = fold(
      [],
      [
        delta('answer a', { blockIndex: 0, sdkUuid: 'u1' }),
        delta(' continues', { blockIndex: 0, sdkUuid: 'u2' }),
        { type: 'assistant_block_stop', blockIndex: 0 },
        { type: 'assistant_block_start', blockIndex: 0, kind: 'text' },
        delta('answer b', { blockIndex: 0, sdkUuid: 'u3' }),
      ],
    );
    expect(items.map((item) => item.kind === 'text' && item.text)).toEqual([
      'answer a continues',
      'answer b',
    ]);
  });

  it('does not merge sub-agent text into the parent segment', () => {
    const items = fold(
      [],
      [
        delta('parent ', { blockIndex: 0, sdkUuid: 'u1' }),
        delta('child', { blockIndex: 0, sdkUuid: 'u2', parentToolUseId: 'toolu_p' }),
        delta('continues', { blockIndex: 2, sdkUuid: 'u1' }),
      ],
    );
    expect(items).toEqual([
      { kind: 'text', text: 'parent ', blockIndex: 0, sdkUuid: 'u1' },
      { kind: 'text', text: 'child', blockIndex: 0, sdkUuid: 'u2', parentToolUseId: 'toolu_p' },
      { kind: 'text', text: 'continues', blockIndex: 2, sdkUuid: 'u1' },
    ]);
  });

  it('keeps legacy deltas merging as before', () => {
    const items = fold([], [delta('a'), delta('b')]);
    expect(items).toEqual([{ kind: 'text', text: 'ab' }]);
  });

  it('ignores block boundary events without touching displayed text', () => {
    const items = fold(
      [],
      [
        delta('kept', { blockIndex: 0, sdkUuid: 'u1' }),
        { type: 'assistant_block_start', blockIndex: 1, kind: 'tool_use', sdkUuid: 'u1' },
        { type: 'assistant_block_stop', blockIndex: 0 },
      ],
    );
    expect(items).toEqual([{ kind: 'text', text: 'kept', blockIndex: 0, sdkUuid: 'u1' }]);
  });
});

describe('run_started replay attempts', () => {
  const started = (runId = 'r1') =>
    ({ type: 'run_started', runId, conversationId: 'c1' }) as ChatEvent;

  it('keeps only the latest attempt when a retried run reuses block ids', () => {
    const history: ChatItem[] = [
      { kind: 'user', text: 'old question' },
      { kind: 'text', text: 'old answer' },
      { kind: 'user', text: 'current question', runId: 'r1' },
    ];
    const items = fold(history, [
      started(),
      delta('first attempt', { blockIndex: 0, streamBlockId: 'b0', sdkUuid: 'u1' }),
      { type: 'tool_start', toolUseId: 'tool-first', name: 'first_tool' },
      started(),
      delta('second attempt', { blockIndex: 0, streamBlockId: 'b0', sdkUuid: 'u2' }),
      { type: 'tool_start', toolUseId: 'tool-second', name: 'second_tool' },
    ]);

    expect(items).toEqual([
      { kind: 'user', text: 'old question' },
      { kind: 'text', text: 'old answer' },
      { kind: 'user', text: 'current question', runId: 'r1' },
      {
        kind: 'text',
        text: 'second attempt',
        blockIndex: 0,
        streamBlockId: 'b0',
        sdkUuid: 'u2',
      },
      {
        kind: 'tool',
        toolUseId: 'tool-second',
        name: 'second_tool',
        startedAt: expect.any(Number),
      },
    ]);
  });

  it('keeps the current prompt and clears only this turn on the first start', () => {
    const items = fold(
      [
        { kind: 'user', text: 'old question' },
        { kind: 'text', text: 'old answer' },
        { kind: 'user', text: 'current question', runId: 'r1' },
        { kind: 'text', text: 'partial' },
        { kind: 'notice', tone: 'error', text: 'boom' },
      ],
      [started()],
    );

    expect(items).toEqual([
      { kind: 'user', text: 'old question' },
      { kind: 'text', text: 'old answer' },
      { kind: 'user', text: 'current question', runId: 'r1' },
    ]);
  });

  it('does not wipe history when no prompt owns the attempt', () => {
    const history: ChatItem[] = [
      { kind: 'text', text: 'saved answer' },
      { kind: 'notice', tone: 'muted', text: 'kept' },
    ];
    expect(fold(history, [started()])).toEqual(history);
  });

  it('shows one budget notice and keeps it across a full replay', () => {
    const budget = { type: 'replay_truncated', reason: 'budget' } as ChatEvent;
    const items = fold(
      [{ kind: 'user', text: 'current question', runId: 'r1' }],
      [budget, budget, started(), delta('replayed block', { blockIndex: 0, streamBlockId: 'b0' })],
    );

    expect(items).toEqual([
      { kind: 'user', text: 'current question', runId: 'r1' },
      {
        kind: 'notice',
        tone: 'muted',
        text: '增量事件超出回放预算，已跳过部分增量；完整块仍会继续显示。',
      },
      { kind: 'text', text: 'replayed block', blockIndex: 0, streamBlockId: 'b0' },
    ]);
  });
});

describe('history block reconstruction', () => {
  const message = (content: unknown): ConversationMessage => ({
    id: 'm1',
    conversationId: 'c1',
    role: 'assistant',
    content,
    runId: null,
    createdAt: '',
    uiFormat: 'markdown',
    uiProgram: null,
    uiState: null,
  });

  it('keeps blockIndex and sub-agent attribution on text rows', () => {
    expect(
      historyToItems([
        message({ type: 'text', text: 'a', blockIndex: 0 }),
        message({ type: 'text', text: 'b', blockIndex: 2, parentToolUseId: 'toolu_p' }),
      ]),
    ).toEqual([
      { id: 'm1:0', kind: 'text', text: 'a', blockIndex: 0, uiFormat: 'markdown' },
      {
        id: 'm1:0',
        kind: 'text',
        text: 'b',
        blockIndex: 2,
        parentToolUseId: 'toolu_p',
        uiFormat: 'markdown',
      },
    ]);
  });

  it('leaves legacy rows without block fields unchanged', () => {
    expect(historyToItems([message({ type: 'text', text: 'old' })])).toEqual([
      { id: 'm1:0', kind: 'text', text: 'old', uiFormat: 'markdown' },
    ]);
  });
});
