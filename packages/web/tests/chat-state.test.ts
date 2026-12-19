/// <reference types="bun" />
import { describe, expect, mock, test } from 'bun:test';

import type { ChannelMessage, ConversationMessage, ProgressTodo, PublicRunQuestion } from '@agentport/shared';

import type { ConversationDetail } from '../src/lib/api.js';
import {
  applyEvent,
  applyTextDeltas,
  type ChatItem,
  historyToItems,
  latestTopLevelTodos,
  mergeOlderHistory,
  parseOpenUiStateBlocks,
  questionFromContent,
  reconcileFinishedItems,
  replaceLastUserItem,
  snapshotHistory,
  titleFromDetail,
  toolFailed,
  trimHistoryPrefix,
  uniqueMessages,
} from '../src/lib/chat-state.js';

await mock.module('virtual:orpc-routes', () => ({
  errorCodes: [],
  orpcRoutes: {},
  statusErrorCodes: {},
}));

const { buildHistoryTimeline, mentionQueryAt, mergeChannelMessages, pruneMentions, visibleReadSeq } =
  await import('../src/lib/channel-state.js');

const makeConvMsg = (
  overrides: Partial<ConversationMessage> & Pick<ConversationMessage, 'id' | 'role'>,
): ConversationMessage => ({
  conversationId: 'conv_1',
  content: '',
  runId: null,
  createdAt: '2026-06-01T00:00:00.000Z',
  uiProgram: null,
  uiState: null,
  uiFormat: 'markdown',
  ...overrides,
});

const makeDetail = (messages: ConversationMessage[], title = ''): ConversationDetail => ({
  conversation: { id: 'conv_1', agentId: 'agt_1', title, createdAt: '2026-06-01T00:00:00.000Z' },
  messages,
  runMetrics: [],
  nextCursor: null,
});

const makeQuestion = (overrides: Partial<PublicRunQuestion> = {}): PublicRunQuestion => ({
  requestId: 'q_1',
  runId: 'run_1',
  toolUseId: 'tu_q1',
  createdAt: '2026-06-01T00:00:00.000Z',
  resolvedAt: null,
  expiresAt: '2026-06-01T01:00:00.000Z',
  closeReason: null,
  status: 'pending',
  questions: [
    {
      question: 'Choose mode',
      header: 'Mode',
      multiSelect: false,
      options: [
        { value: '0', label: 'Fast', description: 'Quick pass' },
        { value: '1', label: 'Deep', description: 'Full audit' },
      ],
    },
  ],
  answers: null,
  ...overrides,
});

const makeChannelMsg = (overrides: Partial<ChannelMessage> & Pick<ChannelMessage, 'id' | 'seq'>): ChannelMessage => ({
  channelId: 'chn_1',
  body: 'hello',
  createdAt: '2026-06-01T00:00:00.000Z',
  authorBusinessId: 'u_1',
  agentId: null,
  runId: null,
  clientMessageId: null,
  sourceMessageId: null,
  kind: 'human',
  attachments: [],
  ...overrides,
});

describe('chat-state streaming assembly and tool tracking', () => {
  test('assembles contiguous text deltas, respects block closures, and ignores late deltas for closed streamBlockIds', () => {
    const user: ChatItem = { kind: 'user', text: 'Analyze logs' };
    let items: ChatItem[] = [user];

    items = applyTextDeltas(items, [
      { type: 'text_delta', text: 'Part ', blockIndex: 0, streamBlockId: 'sb_1' },
      { type: 'text_delta', text: 'one.', blockIndex: 0, streamBlockId: 'sb_1' },
      { type: 'text_delta', text: 'Subagent', blockIndex: 0, streamBlockId: 'sb_2', parentToolUseId: 'tu_sub' },
    ]);
    expect(items).toEqual([
      user,
      { kind: 'text', text: 'Part one.', blockIndex: 0, streamBlockId: 'sb_1' },
      { kind: 'text', text: 'Subagent', blockIndex: 0, streamBlockId: 'sb_2', parentToolUseId: 'tu_sub' },
    ]);

    // Finalizing sb_1 via assistant_text marks it closed and ignores subsequent delta for sb_1
    items = applyEvent(items, {
      type: 'assistant_text',
      text: 'Part one complete.',
      blockIndex: 0,
      streamBlockId: 'sb_1',
      truncated: true,
    });
    const afterLate = applyEvent(items, {
      type: 'text_delta',
      text: ' STALE',
      blockIndex: 0,
      streamBlockId: 'sb_1',
    });
    expect(afterLate).toBe(items);
    expect(afterLate[1]).toMatchObject({ text: 'Part one complete.', closed: true, truncated: true });

    // Distinct streamBlockIds with the same blockIndex start separate text items
    let multi: ChatItem[] = [user];
    multi = applyEvent(multi, { type: 'text_delta', text: 'First', blockIndex: 0, streamBlockId: 'sb_a' });
    multi = applyEvent(multi, { type: 'assistant_block_start', blockIndex: 0, kind: 'text', streamBlockId: 'sb_b' });
    multi = applyEvent(multi, { type: 'text_delta', text: 'Second', blockIndex: 0, streamBlockId: 'sb_b' });
    expect(multi).toHaveLength(3);
    expect(multi[1]).toMatchObject({ text: 'First', streamBlockId: 'sb_a' });
    expect(multi[2]).toMatchObject({ text: 'Second', streamBlockId: 'sb_b' });
  });

  test('tracks TodoWrite snapshots monotonically and selects latest top-level todos', () => {
    const t1: ProgressTodo[] = [{ content: 'Step 1', activeForm: 'Doing 1', status: 'in_progress' }];
    const t2: ProgressTodo[] = [
      { content: 'Step 1', activeForm: 'Doing 1', status: 'completed' },
      { content: 'Step 2', activeForm: 'Doing 2', status: 'in_progress' },
    ];
    const subTodos: ProgressTodo[] = [{ content: 'Sub step', activeForm: 'Subbing', status: 'pending' }];

    let items: ChatItem[] = [{ kind: 'user', text: 'Build feature' }];
    items = applyEvent(items, { type: 'tool_start', toolUseId: 'tu_1', name: 'TodoWrite' });
    items = applyEvent(items, { type: 'tool_input', toolUseId: 'tu_1', json: '{"todos":[]}' });
    items = applyEvent(items, { type: 'tool_result', toolUseId: 'tu_1', content: 'ok', todos: t1 });
    items = applyEvent(items, { type: 'tool_start', toolUseId: 'tu_2', name: 'TodoWrite' });
    items = applyEvent(items, { type: 'tool_result', toolUseId: 'tu_2', content: 'ok', todos: t2 });
    // Subagent todo update must not override top-level progress
    items = applyEvent(items, {
      type: 'tool_start',
      toolUseId: 'tu_sub',
      name: 'TodoWrite',
      parentToolUseId: 'tu_parent',
    });
    items = applyEvent(items, {
      type: 'tool_result',
      toolUseId: 'tu_sub',
      content: 'ok',
      parentToolUseId: 'tu_parent',
      todos: subTodos,
    });

    expect(latestTopLevelTodos(items)).toEqual(t2);
    // Unmatched tool_input / tool_result are safely ignored
    expect(applyEvent(items, { type: 'tool_input', toolUseId: 'missing', json: '{}' })).toBe(items);
    expect(applyEvent(items, { type: 'tool_result', toolUseId: 'missing', content: 'x' })).toBe(items);
  });

  test('handles run_finished, notices, replay_truncated deduplication, and run_started retry cleanup', () => {
    const priorTool: ChatItem = { kind: 'tool', toolUseId: 'tu_old', name: 'Bash', startedAt: 1 };
    let items: ChatItem[] = [{ kind: 'user', text: 'Turn 1' }, priorTool, { kind: 'user', text: 'Turn 2' }];
    items = applyEvent(items, { type: 'tool_start', toolUseId: 'tu_curr', name: 'Read' });
    items = applyEvent(items, { type: 'replay_truncated', reason: 'budget' });
    items = applyEvent(items, { type: 'replay_truncated', reason: 'retention' });
    expect(items.filter((i) => i.kind === 'notice')).toHaveLength(1);

    // run_finished ends unfinished tools in current turn only
    items = applyEvent(items, { type: 'run_finished', status: 'cancelled' });
    expect((items[1] as Extract<ChatItem, { kind: 'tool' }>).endedAt).toBeUndefined();
    expect((items[3] as Extract<ChatItem, { kind: 'tool' }>).endedAt).toBeNumber();

    items = applyEvent(items, { type: 'run_warning', message: 'Slow tool' });
    items = applyEvent(items, { type: 'error', message: 'Run aborted' });
    expect(items.at(-2)).toEqual({ kind: 'notice', tone: 'warning', text: 'Slow tool' });
    expect(items.at(-1)).toEqual({ kind: 'notice', tone: 'error', text: 'Run aborted' });

    // Retrying run_started clears current turn items except the replay notice
    const restarted = applyEvent(items, { type: 'run_started', runId: 'run_2', conversationId: 'conv_1' });
    expect(restarted.map((i) => i.kind)).toEqual(['user', 'tool', 'user', 'notice']);
  });
});

describe('chat-state reconciliation and history hydration', () => {
  test('reconcileFinishedItems binds messageIds, preserves openui fields, and attaches questions without mutating prior runs', () => {
    const prev: ChatItem[] = [
      { kind: 'user', text: 'Old turn' },
      { kind: 'text', text: 'Old reply', runId: 'run_old', id: 'msg_old' },
      { kind: 'user', text: 'New turn' },
      { kind: 'text', text: 'Live text', streamBlockId: 'sb_ui', blockIndex: 0 },
      { kind: 'text', text: 'Unkeyed text', blockIndex: 1 },
      { kind: 'tool', toolUseId: 'tu_q1', name: 'AskUserQuestion' },
    ];
    const q = makeQuestion();
    const uiProps = {
      uiFormat: 'openui' as const,
      uiProgram: 'root = Text("hi")',
      uiState: { version: 1, blocks: { s0: { open: true } } },
    };
    const reconciled = reconcileFinishedItems(
      prev,
      'run_new',
      [
        { id: 'msg_ui', blockIndex: 0, streamBlockId: 'sb_ui', ...uiProps },
        { id: 'msg_no_sid', blockIndex: 1 },
      ],
      [q],
    );

    expect(reconciled[1]).toEqual(prev[1]);
    expect(reconciled[3]).toMatchObject({ id: 'msg_ui', messageId: 'msg_ui', runId: 'run_new', ...uiProps });
    expect(reconciled[4]).toEqual({ kind: 'text', text: 'Unkeyed text', blockIndex: 1, runId: 'run_new' });
    expect(reconciled[5]).toMatchObject({ runId: 'run_new', question: q });
  });

  test('historyToItems pairs tools, attaches attachments/openui metadata, and mergeOlderHistory preserves live tail', () => {
    const q = makeQuestion();
    const oldMsg = makeConvMsg({
      id: 'm_0',
      role: 'user',
      content: 'Earlier question',
      createdAt: '2026-05-31T00:00:00.000Z',
    });
    const att = {
      id: '00000000-0000-4000-8000-000000000001',
      filename: 'a b.txt',
      mimeType: 'text/plain',
      size: 12,
      sha256: 'a'.repeat(64),
    };
    const userMsg = makeConvMsg({
      id: 'm_1',
      role: 'user',
      content: [{ type: 'text', text: 'Check file', attachments: [att] }],
    });
    const assistantTool = makeConvMsg({
      id: 'm_2',
      role: 'assistant',
      runId: 'run_1',
      createdAt: '2026-06-01T00:00:01.000Z',
      content: [
        { type: 'tool_use', id: 'tu_q1', name: 'AskUserQuestion', input: { q: 1 } },
        {
          type: 'tool_result',
          toolUseId: 'tu_q1',
          content: 'done',
          question: q,
          todos: [{ content: 'Item', activeForm: 'Working', status: 'completed' }],
        },
        { type: 'text', text: '```openui-lang\nroot = Text("ok")\n```', blockIndex: 0 },
      ],
      uiFormat: 'openui',
      uiProgram: 'root = Text("ok")',
      uiState: { version: 1, blocks: {} },
    });

    const initialItems = historyToItems([userMsg, assistantTool]);
    expect(initialItems).toHaveLength(3);
    expect(initialItems[0]).toMatchObject({
      kind: 'user',
      text: 'Check file',
      attachments: [{ filename: 'a b.txt', downloadUrl: `/api/conversations/conv_1/attachments/${att.id}/download` }],
    });
    expect(initialItems[1]).toMatchObject({
      kind: 'tool',
      toolUseId: 'tu_q1',
      result: 'done',
      resultMessageId: 'm_2',
      question: q,
    });
    expect(initialItems[2]).toMatchObject({
      kind: 'text',
      messageId: 'm_2',
      uiFormat: 'openui',
      uiProgram: 'root = Text("ok")',
    });

    const snap = snapshotHistory(makeDetail([userMsg, assistantTool]), initialItems);
    const liveItems: ChatItem[] = [...initialItems, { kind: 'user', text: 'Live follow-up' }];
    const merged = mergeOlderHistory(snap, makeDetail([oldMsg, userMsg]), liveItems);
    expect(merged).not.toBeNull();
    expect(merged?.items.map((i) => i.kind)).toEqual(['user', 'user', 'tool', 'text', 'user']);
    expect(merged?.items.at(-1)).toEqual({ kind: 'user', text: 'Live follow-up' });

    // No new older messages -> null
    expect(mergeOlderHistory(snap, makeDetail([userMsg]), liveItems)).toBeNull();

    // trimHistoryPrefix & helper utilities
    const trimmed = trimHistoryPrefix(snap);
    expect(trimmed).toBeNull();
    const multiSnap = snapshotHistory(makeDetail([oldMsg, userMsg]), historyToItems([oldMsg, userMsg]));
    expect(trimHistoryPrefix(multiSnap)?.messages.map((m) => m.id)).toEqual(['m_0']);
    expect(uniqueMessages([oldMsg, oldMsg, userMsg]).map((m) => m.id)).toEqual(['m_0', 'm_1']);
    expect(titleFromDetail(makeDetail([oldMsg]))).toBe('Earlier question');
    expect(titleFromDetail(makeDetail([userMsg]))).toBe('未命名会话');
    expect(titleFromDetail(makeDetail([], 'Custom Title'))).toBe('Custom Title');
    expect(replaceLastUserItem(liveItems, { kind: 'user', text: 'Edited' }).at(-1)).toEqual({
      kind: 'user',
      text: 'Edited',
    });
  });

  test('validates toolFailed, parseOpenUiStateBlocks, and questionFromContent boundaries', () => {
    expect(toolFailed(undefined)).toBe(false);
    expect(toolFailed('All checks passed')).toBe(false);
    expect(toolFailed('  Error: ENOENT')).toBe(true);
    expect(toolFailed('upstream 502: bad gateway')).toBe(true);
    expect(toolFailed('需要批准：Bash')).toBe(true);
    expect(toolFailed('no_online_version: missing')).toBe(true);

    expect(parseOpenUiStateBlocks({ version: 1, blocks: { s0: { a: 1 } } })).toEqual({ s0: { a: 1 } });
    expect(parseOpenUiStateBlocks({ version: 2, blocks: {} })).toBeNull();
    expect(parseOpenUiStateBlocks({ version: 1, blocks: [] })).toBeNull();

    const q = makeQuestion();
    expect(questionFromContent({ question: q })).toEqual(q);
    expect(questionFromContent({ question: { ...q, status: 'bogus' } })).toBeUndefined();
  });
});

describe('channel-state cursor merging, timeline, mentions, and read visibility', () => {
  test('mergeChannelMessages deduplicates by clientMessageId or id and keeps monotonic seq order', () => {
    const optimistic = makeChannelMsg({ id: 'tmp_1', seq: 0, clientMessageId: 'cid_1', body: 'sending...' });
    const m2 = makeChannelMsg({ id: 'chm_2', seq: 2, body: 'second' });
    const confirmed = makeChannelMsg({ id: 'chm_3', seq: 3, clientMessageId: 'cid_1', body: 'confirmed' });
    const m1 = makeChannelMsg({ id: 'chm_1', seq: 1, body: 'first' });

    const merged = mergeChannelMessages([optimistic, m2], [m1, confirmed, m2]);
    expect(merged.map((m) => ({ id: m.id, seq: m.seq, body: m.body }))).toEqual([
      { id: 'chm_1', seq: 1, body: 'first' },
      { id: 'chm_2', seq: 2, body: 'second' },
      { id: 'chm_3', seq: 3, body: 'confirmed' },
    ]);
  });

  test('buildHistoryTimeline and visibleReadSeq map roles, persisted runs, and turn-level visibility', () => {
    const messages: ChannelMessage[] = [
      makeChannelMsg({ id: 'm1', seq: 1, kind: 'human', authorBusinessId: 'me', body: 'hi' }),
      makeChannelMsg({
        id: 'm2',
        seq: 2,
        kind: 'agent',
        authorBusinessId: null,
        agentId: 'agt_1',
        runId: 'run_1',
        body: 'reply',
      }),
      makeChannelMsg({ id: 'm3', seq: 3, kind: 'system', authorBusinessId: null, body: 'joined' }),
      makeChannelMsg({ id: 'm4', seq: 4, kind: 'human', authorBusinessId: 'other', body: 'next' }),
    ];

    const timeline = buildHistoryTimeline('chn_1', 'me', messages);
    expect(timeline.persisted.has('run_1')).toBe(true);
    expect(timeline.items[0]).toMatchObject({ kind: 'user', self: true });
    expect(timeline.items[1]).toMatchObject({ kind: 'text', runId: 'run_1' });
    expect(timeline.meta.get(timeline.items[1]!)).toEqual({ headerAgentId: 'agt_1', detailRunId: 'run_1' });
    expect(timeline.items[2]).toMatchObject({ kind: 'notice', tone: 'muted' });

    const seqById = new Map(messages.map((m) => [m.id, m.seq]));
    // Human item only updates its own seq; agent reply anchor (m2) propagates visibility to trailing system notice (m3)
    expect(visibleReadSeq(timeline.items, ['m1'], seqById)).toBe(1);
    expect(visibleReadSeq(timeline.items, ['m2'], seqById)).toBe(3);
    expect(visibleReadSeq(timeline.items, ['m4'], seqById)).toBe(4);
  });

  test('mentionQueryAt and pruneMentions handle caret placement, boundaries, and longest prefix matches', () => {
    expect(mentionQueryAt('@al', 3)).toEqual({ start: 0, query: 'al' });
    expect(mentionQueryAt('hi @专家', 6)).toEqual({ start: 3, query: '专家' });
    expect(mentionQueryAt('user@example.com', 10)).toBeNull();
    expect(mentionQueryAt('@one two', 8)).toBeNull();

    const selected = [
      { agentId: 'a_short', name: '专家' },
      { agentId: 'a_long', name: '专家助手' },
      { agentId: 'a_other', name: '审计' },
    ];
    expect(pruneMentions('请 @专家助手 核对，email@审计.com 忽略', selected)).toEqual(['a_long']);
    expect(pruneMentions('@专家 @审计', selected)).toEqual(['a_short', 'a_other']);
  });
});
