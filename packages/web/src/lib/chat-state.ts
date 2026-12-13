import {
  type ChatEvent,
  type ConversationMessage,
  messageAttachments,
  type ProgressTodo,
  type PublicRunQuestion,
  segmentOpenUi,
  streamBlockIdOf,
} from '@agentport/shared';

import type { ConversationDetail } from './api.js';

interface UserAttachment {
  id?: string;
  filename: string;
  mimeType: string;
  size: number;
  downloadUrl?: string;
}

export type ChatItem =
  | {
      id?: string;
      kind: 'user';
      text: string;
      attachments?: UserAttachment[];
      messageId?: string;
      runId?: string;
      authorBusinessId?: string;
      self?: boolean;
    }
  | {
      id?: string;
      kind: 'text';
      text: string;
      runId?: string;
      blockIndex?: number;
      streamBlockId?: string;
      sdkUuid?: string;
      parentToolUseId?: string;
      truncated?: boolean;
      closed?: boolean;
      messageId?: string;
      uiFormat?: 'markdown' | 'openui';
      uiProgram?: string;
      uiState?: unknown;
    }
  | {
      id?: string;
      kind: 'tool';
      toolUseId: string;
      name: string;
      input?: string;
      result?: string;
      resultMessageId?: string;
      parentToolUseId?: string;
      startedAt?: number;
      endedAt?: number;
      runId?: string;
      todos?: ProgressTodo[];
      question?: PublicRunQuestion;
      todoSeq?: number;
    }
  | { id?: string; kind: 'notice'; text: string; tone: 'ok' | 'error' | 'warning' | 'muted' };

export interface HistorySnapshot {
  conversationId: string;
  boundaryId: string | null;
  messages: ConversationMessage[];
  count: number;
}

type PersistedBlock = NonNullable<Extract<ChatEvent, { type: 'run_finished' }>['messageIds']>[number];
export type TextDeltaEvent = Extract<ChatEvent, { type: 'text_delta' }>;

const asRec = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
const asStr = (v: unknown) => (typeof v === 'string' ? v : undefined);
const runStart = (items: ChatItem[]) => items.findLastIndex((x) => x.kind === 'user') + 1;

export const toolFailed = (result: string | undefined): boolean => {
  if (result === undefined) return false;
  const t = result.trimStart();
  return /^(?:需要批准：|upstream \d{3}:|[Ee]rror:|(?:no_online_version|[A-Z][A-Z0-9_]{2,}):)/.test(t);
};

const REPLAY_TEXT: Record<string, string> = {
  terminal_missing: '结束事件未收到，正在读取已保存结果。',
  budget: '增量事件超出回放预算，已跳过部分增量；完整块仍会继续显示。',
  default: '较早事件已截断，运行结束后将读取已保存结果。',
};
const REPLAY_SET = new Set(Object.values(REPLAY_TEXT));
const isReplayNotice = (i: ChatItem) => i.kind === 'notice' && REPLAY_SET.has(i.text);

function findStreamIdx(items: ChatItem[], sid: string | undefined, bi: number | undefined, parent: string | undefined) {
  if (sid !== undefined) {
    const start = runStart(items);
    for (let i = items.length - 1; i >= start; i--) {
      const it = items[i];
      if (it?.kind === 'text' && it.streamBlockId === sid && it.parentToolUseId === parent) return i;
    }
    return -1;
  }
  const last = items.at(-1);
  return last?.kind === 'text' && last.closed !== true && last.blockIndex === bi && last.parentToolUseId === parent
    ? items.length - 1
    : -1;
}

function findToolIdx(items: ChatItem[], toolUseId: string): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it?.kind === 'tool' && it.toolUseId === toolUseId) return i;
  }
  return -1;
}

const mkText = (
  ev: {
    blockIndex?: number | undefined;
    sdkUuid?: string | undefined;
    parentToolUseId?: string | undefined;
    truncated?: boolean | undefined;
  },
  text: string,
  streamBlockId: string | undefined,
  closed?: boolean,
): ChatItem => ({
  kind: 'text',
  text,
  ...(closed ? { closed: true } : {}),
  ...(ev.blockIndex !== undefined ? { blockIndex: ev.blockIndex } : {}),
  ...(streamBlockId !== undefined ? { streamBlockId } : {}),
  ...(ev.sdkUuid !== undefined ? { sdkUuid: ev.sdkUuid } : {}),
  ...(ev.parentToolUseId !== undefined ? { parentToolUseId: ev.parentToolUseId } : {}),
  ...(ev.truncated === true ? { truncated: true } : {}),
});

export function applyEvent(items: ChatItem[], ev: ChatEvent): ChatItem[] {
  const sid = streamBlockIdOf(ev);
  switch (ev.type) {
    case 'text_delta':
    case 'assistant_text': {
      const idx = findStreamIdx(items, sid, ev.blockIndex, ev.parentToolUseId);
      const prev = idx >= 0 ? items[idx] : undefined;
      if (ev.type === 'text_delta') {
        if (prev?.kind === 'text') return prev.closed ? items : items.with(idx, { ...prev, text: prev.text + ev.text });
        return [...items, mkText(ev, ev.text, sid)];
      }
      const next = mkText(ev, ev.text, sid, true);
      return prev?.kind === 'text' ? items.with(idx, { ...prev, ...next }) : [...items, next];
    }
    case 'assistant_block_start': {
      const last = sid === undefined ? items.at(-1) : undefined;
      return last?.kind === 'text' && last.blockIndex === ev.blockIndex
        ? items.with(-1, { ...last, closed: true })
        : items;
    }
    case 'tool_start':
      return [
        ...items,
        {
          kind: 'tool',
          toolUseId: ev.toolUseId,
          name: ev.name,
          startedAt: Date.now(),
          ...(ev.parentToolUseId !== undefined ? { parentToolUseId: ev.parentToolUseId } : {}),
        },
      ];
    case 'tool_input': {
      const idx = findToolIdx(items, ev.toolUseId);
      if (idx < 0) return items;
      const prev = items[idx] as Extract<ChatItem, { kind: 'tool' }>;
      return items.with(idx, { ...prev, input: ev.json });
    }
    case 'tool_result': {
      const idx = findToolIdx(items, ev.toolUseId);
      if (idx < 0) return items;
      const prev = items[idx] as Extract<ChatItem, { kind: 'tool' }>;
      let seq: { todos: ProgressTodo[]; todoSeq: number } | undefined;
      if (ev.todos !== undefined) {
        let maxSeq = 0;
        for (const x of items) if (x.kind === 'tool' && (x.todoSeq ?? 0) > maxSeq) maxSeq = x.todoSeq ?? 0;
        seq = { todos: ev.todos, todoSeq: maxSeq + 1 };
      }
      return items.with(idx, { ...prev, result: ev.content, endedAt: Date.now(), ...seq });
    }
    case 'replay_truncated':
      return items.slice(runStart(items)).some(isReplayNotice)
        ? items
        : [...items, { kind: 'notice', tone: 'muted', text: REPLAY_TEXT[ev.reason] ?? REPLAY_TEXT.default ?? '' }];
    case 'run_finished': {
      const start = runStart(items);
      let next: ChatItem[] | null = null;
      const now = Date.now();
      for (let i = start; i < items.length; i++) {
        const x = items[i];
        if (x?.kind === 'tool' && x.result === undefined && x.endedAt === undefined) {
          next ??= [...items];
          next[i] = { ...x, endedAt: now };
        }
      }
      return next ?? items;
    }
    case 'run_warning':
      return [...items, { kind: 'notice', tone: 'warning', text: ev.message }];
    case 'error':
    case 'run_unavailable':
      return [...items, { kind: 'notice', tone: 'error', text: ev.message }];
    case 'run_started': {
      const start = runStart(items);
      if (start === 0) return items;
      const notice = items.slice(start).findLast(isReplayNotice);
      return notice ? [...items.slice(0, start), notice] : items.slice(0, start);
    }
    case 'assistant_block_stop':
    case 'question_closed':
    case 'question_requested':
    case 'question_updated':
    case 'session_forked':
    default:
      return items;
  }
}

export function applyTextDeltas(items: ChatItem[], deltas: readonly TextDeltaEvent[]): ChatItem[] {
  let next = items;
  for (let i = 0; i < deltas.length; i += 1) {
    const first = deltas[i] as TextDeltaEvent;
    const sid = streamBlockIdOf(first);
    let text = first.text;
    while (i + 1 < deltas.length) {
      const peek = deltas[i + 1] as TextDeltaEvent;
      if (
        streamBlockIdOf(peek) !== sid ||
        peek.blockIndex !== first.blockIndex ||
        peek.parentToolUseId !== first.parentToolUseId
      )
        break;
      text += peek.text;
      i += 1;
    }
    next = applyEvent(next, text === first.text ? first : { ...first, text });
  }
  return next;
}

type OpenUiSegment = ReturnType<typeof segmentOpenUi>[number];
const segmentCache = new Map<string, readonly OpenUiSegment[]>();

export function cachedSegmentOpenUi(text: string, cacheable = true): readonly OpenUiSegment[] {
  if (!cacheable) {
    return text.length === 0 ? [] : text.includes('```') ? segmentOpenUi(text) : [{ kind: 'markdown', text }];
  }
  const hit = segmentCache.get(text);
  if (hit !== undefined) {
    segmentCache.delete(text);
    segmentCache.set(text, hit);
    return hit;
  }
  const segs: readonly OpenUiSegment[] =
    text.length === 0 ? [] : text.includes('```') ? segmentOpenUi(text) : [{ kind: 'markdown', text }];
  if (segmentCache.size >= 128) {
    const oldest = segmentCache.keys().next().value;
    if (oldest !== undefined) segmentCache.delete(oldest);
  }
  segmentCache.set(text, segs);
  return segs;
}

const blockText = (b: unknown): string | null => {
  if (typeof b === 'string') return b;
  const r = asRec(b);
  return r?.type === 'text' ? (asStr(r.text) ?? null) : null;
};

const QUESTION_STATUSES = new Set(['pending', 'answered', 'declined', 'closed', 'expired']);
const TODO_STATUSES = new Set(['pending', 'in_progress', 'completed']);
const Q_IDX_RE = /^[0-3]$/;
const isOptNullStr = (v: unknown, max?: number): v is string | null =>
  v === null || (typeof v === 'string' && (max === undefined || v.length <= max));
const isNonEmptyStr = (v: unknown, max?: number): v is string =>
  typeof v === 'string' && v.length > 0 && (max === undefined || v.length <= max);

function parsePublicRunQuestion(v: unknown): PublicRunQuestion | undefined {
  const r = asRec(v);
  if (
    !r ||
    !isNonEmptyStr(r.requestId, 256) ||
    !isNonEmptyStr(r.runId) ||
    !isNonEmptyStr(r.toolUseId, 256) ||
    typeof r.createdAt !== 'string' ||
    !isOptNullStr(r.resolvedAt) ||
    typeof r.expiresAt !== 'string' ||
    !isOptNullStr(r.closeReason, 1000) ||
    typeof r.status !== 'string' ||
    !QUESTION_STATUSES.has(r.status) ||
    !Array.isArray(r.questions)
  )
    return undefined;
  const questions: PublicRunQuestion['questions'] = [];
  for (const rawQ of r.questions) {
    const q = asRec(rawQ);
    if (
      !q ||
      typeof q.question !== 'string' ||
      typeof q.header !== 'string' ||
      typeof q.multiSelect !== 'boolean' ||
      !Array.isArray(q.options)
    )
      return undefined;
    const options: PublicRunQuestion['questions'][number]['options'] = [];
    for (const rawO of q.options) {
      const o = asRec(rawO);
      if (
        !o ||
        typeof o.value !== 'string' ||
        !Q_IDX_RE.test(o.value) ||
        typeof o.label !== 'string' ||
        typeof o.description !== 'string'
      )
        return undefined;
      options.push({ value: o.value, label: o.label, description: o.description });
    }
    questions.push({ question: q.question, header: q.header, multiSelect: q.multiSelect, options });
  }
  let answers: Record<string, string> | null = null;
  if (r.answers !== null) {
    const a = asRec(r.answers);
    if (!a || Array.isArray(a)) return undefined;
    answers = {};
    for (const [k, val] of Object.entries(a)) {
      if (!Q_IDX_RE.test(k) || typeof val !== 'string') return undefined;
      answers[k] = val;
    }
  }
  return {
    requestId: r.requestId,
    runId: r.runId,
    toolUseId: r.toolUseId,
    createdAt: r.createdAt,
    resolvedAt: r.resolvedAt,
    expiresAt: r.expiresAt,
    closeReason: r.closeReason,
    status: r.status as PublicRunQuestion['status'],
    questions,
    answers,
  };
}

function parseProgressTodos(v: unknown): ProgressTodo[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: ProgressTodo[] = [];
  for (const item of v) {
    const r = asRec(item);
    if (
      !r ||
      typeof r.content !== 'string' ||
      typeof r.activeForm !== 'string' ||
      typeof r.status !== 'string' ||
      !TODO_STATUSES.has(r.status)
    )
      return undefined;
    out.push({ content: r.content, activeForm: r.activeForm, status: r.status as ProgressTodo['status'] });
  }
  return out;
}

export const parseOpenUiStateBlocks = (v: unknown): Record<string, unknown> | null => {
  const r = asRec(v);
  if (!r || r.version !== 1) return null;
  const blocks = asRec(r.blocks);
  return blocks && !Array.isArray(blocks) ? blocks : null;
};

export const questionFromContent = (content: unknown): PublicRunQuestion | undefined => {
  const r = asRec(content);
  return r ? parsePublicRunQuestion(r.question) : undefined;
};

export const attachmentDownloadUrl = (cid: string, aid: string): string =>
  `/api/conversations/${encodeURIComponent(cid)}/attachments/${encodeURIComponent(aid)}/download`;

export function historyToItems(messages: ConversationMessage[]): ChatItem[] {
  const items: ChatItem[] = [];
  const toolIdx = new Map<string, number>();
  let todoSeq = 0;
  for (const msg of messages) {
    const run = msg.runId ? { runId: msg.runId } : {};
    if (msg.role === 'user') {
      const atts: UserAttachment[] = messageAttachments(msg.content).map((a) => ({
        ...a,
        ...(msg.conversationId ? { downloadUrl: attachmentDownloadUrl(msg.conversationId, a.id) } : {}),
      }));
      const text =
        blockText(msg.content) ??
        (Array.isArray(msg.content)
          ? msg.content
              .map(blockText)
              .filter((p): p is string => p !== null)
              .join('\n')
          : null);
      if (text !== null && (text !== '' || atts.length > 0 || !Array.isArray(msg.content)))
        items.push({
          id: `${msg.id}:0`,
          kind: 'user',
          text,
          ...run,
          ...(atts.length ? { attachments: atts } : {}),
          ...(msg.conversationId ? { messageId: msg.id } : {}),
        });
      continue;
    }
    const blocks = Array.isArray(msg.content) ? msg.content : [msg.content];
    const anchor = msg.conversationId && msg.uiFormat === 'openui' ? { messageId: msg.id } : {};
    for (const [bi, block] of blocks.entries()) {
      const id = `${msg.id}:${bi}`;
      const text = blockText(block);
      const r = asRec(block);
      if (text !== null) {
        const parent = asStr(r?.parentToolUseId);
        items.push({
          id,
          kind: 'text',
          text,
          ...run,
          ...anchor,
          ...(typeof r?.blockIndex === 'number' ? { blockIndex: r.blockIndex } : {}),
          ...(parent ? { parentToolUseId: parent } : {}),
          ...(r?.truncated === true ? { truncated: true } : {}),
          ...(msg.uiFormat ? { uiFormat: msg.uiFormat } : {}),
          ...(typeof msg.uiProgram === 'string' ? { uiProgram: msg.uiProgram } : {}),
          ...(msg.uiState != null ? { uiState: msg.uiState } : {}),
        });
        continue;
      }
      if (!r) continue;
      const pId = asStr(r.parentToolUseId);
      const q = questionFromContent(r);
      const extra = { ...(pId ? { parentToolUseId: pId } : {}), ...(q ? { question: q } : {}) };
      if (r.type === 'tool_use' && (typeof r.name === 'string' || r.id)) {
        const tid = asStr(r.id) ?? asStr(r.toolUseId) ?? crypto.randomUUID();
        if (!toolIdx.has(tid)) toolIdx.set(tid, items.length);
        items.push({
          id,
          kind: 'tool',
          toolUseId: tid,
          name: asStr(r.name) ?? '未知工具',
          input: JSON.stringify(r.input ?? {}, null, 2),
          ...run,
          ...extra,
        });
      } else if (r.type === 'tool_result') {
        const tid = asStr(r.toolUseId) ?? asStr(r.tool_use_id) ?? '';
        const result = blockText(r.content) ?? '';
        const todos = r.todos === undefined ? undefined : parseProgressTodos(r.todos);
        const todoProps = todos !== undefined ? { todos, todoSeq: ++todoSeq } : {};
        const idx = toolIdx.get(tid);
        const ex = idx === undefined ? undefined : items[idx];
        if (idx !== undefined && ex?.kind === 'tool') {
          items[idx] = { ...ex, result, ...todoProps, ...extra, resultMessageId: msg.id };
        } else {
          items.push({ id, kind: 'tool', toolUseId: tid, name: '未知工具', result, ...todoProps, ...extra });
          if (!toolIdx.has(tid)) toolIdx.set(tid, items.length - 1);
        }
      }
    }
  }
  return items;
}

export function latestTopLevelTodos(items: ChatItem[]): ProgressTodo[] | undefined {
  let latest: Extract<ChatItem, { kind: 'tool' }> | undefined;
  for (const x of items)
    if (
      x.kind === 'tool' &&
      x.parentToolUseId === undefined &&
      x.todos !== undefined &&
      (!latest || (x.todoSeq ?? 0) >= (latest.todoSeq ?? 0))
    )
      latest = x;
  return latest?.todos?.length ? latest.todos : undefined;
}

export const snapshotHistory = (data: ConversationDetail, items: ChatItem[]): HistorySnapshot => ({
  conversationId: data.conversation.id,
  boundaryId: data.messages.at(-1)?.id ?? null,
  messages: data.messages,
  count: items.length,
});

export function mergeOlderHistory(
  snap: HistorySnapshot,
  data: ConversationDetail,
  items: ChatItem[],
): { items: ChatItem[]; snapshot: HistorySnapshot } | null {
  if (snap.conversationId !== data.conversation.id || snap.boundaryId === null || snap.count > items.length)
    return null;
  const b = snap.messages.findLast((m) => m.id === snap.boundaryId);
  if (!b) return null;
  const msgs = new Map(snap.messages.map((m) => [m.id, m]));
  let added = false;
  for (const m of data.messages) {
    if (!msgs.has(m.id) && (m.createdAt !== b.createdAt ? m.createdAt < b.createdAt : m.id <= b.id)) {
      msgs.set(m.id, m);
      added = true;
    }
  }
  if (!added) return null;
  const ordered = [...msgs.values()].sort((a, c) => a.createdAt.localeCompare(c.createdAt) || a.id.localeCompare(c.id));
  const hist = historyToItems(ordered);
  return { items: [...hist, ...items.slice(snap.count)], snapshot: { ...snap, messages: ordered, count: hist.length } };
}

export const titleFromDetail = (detail: ConversationDetail): string =>
  (
    detail.conversation.title ||
    blockText(detail.messages.find((m) => m.role === 'user')?.content) ||
    '未命名会话'
  ).slice(0, 80);

export const uniqueMessages = (msgs: ConversationMessage[]) => {
  const seen = new Set<string>();
  return msgs.filter((m) => !seen.has(m.id) && Boolean(seen.add(m.id)));
};

export const replaceLastUserItem = (items: ChatItem[], prompt: ChatItem) => {
  const i = items.findLastIndex((x) => x.kind === 'user');
  return i < 0 ? items : items.with(i, prompt);
};

export function trimHistoryPrefix(s: HistorySnapshot): HistorySnapshot | null {
  const i = s.messages.findLastIndex((m) => m.role === 'user');
  const kept = i > 0 ? s.messages.slice(0, i) : [];
  return kept.length
    ? {
        conversationId: s.conversationId,
        boundaryId: kept.at(-1)?.id ?? null,
        messages: kept,
        count: historyToItems(kept).length,
      }
    : null;
}

export function reconcileFinishedItems(
  prev: ChatItem[],
  runId: string,
  blocks: PersistedBlock[],
  questions: readonly PublicRunQuestion[],
): ChatItem[] {
  const ui = prev.findLastIndex((x) => x.kind === 'user');
  if (ui < 0) return prev;
  const used = new Set<number>();
  const matched = new Map<number, PersistedBlock>();
  const queues = new Map<string, PersistedBlock[]>();
  const live = new Map<string, number[]>();
  const add = <T>(m: Map<string, T[]>, k: string, v: T) => m.set(k, [...(m.get(k) ?? []), v]);
  for (const [i, it] of prev.entries()) {
    if (i <= ui || it.kind !== 'text' || it.streamBlockId === undefined) continue;
    const f = blocks.findIndex(
      (b, bi) => !used.has(bi) && b.streamBlockId === it.streamBlockId && b.parentToolUseId === it.parentToolUseId,
    );
    if (f >= 0) {
      used.add(f);
      matched.set(i, blocks[f] as PersistedBlock);
    }
  }
  for (const [i, b] of blocks.entries())
    if (!used.has(i) && b.streamBlockId === undefined) add(queues, `${b.blockIndex}|${b.parentToolUseId ?? ''}`, b);
  for (const [i, it] of prev.entries())
    if (i > ui && it.kind === 'text' && it.streamBlockId === undefined && !matched.has(i))
      add(live, `${it.blockIndex ?? 0}|${it.parentToolUseId ?? ''}`, i);
  for (const [k, idxs] of live) {
    const q = queues.get(k);
    if (q?.length === idxs.length) for (const [p, idx] of idxs.entries()) matched.set(idx, q[p] as PersistedBlock);
  }
  const qs = new Map(questions.map((q) => [q.toolUseId, q]));
  return prev.map((it, idx) => {
    if (idx <= ui || (it.kind !== 'text' && it.kind !== 'tool')) return it;
    const b = matched.get(idx);
    if (it.runId !== undefined && !b) return it;
    const q = it.kind === 'tool' && !it.question ? qs.get(it.toolUseId) : undefined;
    return {
      ...it,
      ...(it.runId === undefined ? { runId } : {}),
      ...(q ? { question: q } : {}),
      ...(b
        ? {
            id: b.id,
            messageId: b.id,
            ...(b.uiFormat !== undefined ? { uiFormat: b.uiFormat } : {}),
            ...(b.uiProgram != null ? { uiProgram: b.uiProgram } : {}),
            ...(b.uiState !== undefined ? { uiState: b.uiState } : {}),
          }
        : {}),
    };
  });
}
