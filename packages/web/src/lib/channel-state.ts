import type { ChannelMessage } from '@agentport/shared';

import { api } from './api.js';
import type { ChatItem } from './chat-state.js';

export type TimelineEntry = {
  headerAgentId?: string;
  control?: { runId: string; active: boolean };
  detailRunId?: string;
};

export type HistoryTimeline = {
  items: ChatItem[];
  meta: Map<ChatItem, TimelineEntry>;
  persisted: Set<string>;
};

const EMPTY_STREAM_META = new Map<ChatItem, TimelineEntry>();
const PART_REF_CACHE = new WeakMap<ChatItem, { id: string; item: ChatItem }>();
const ANCHOR_REF_CACHE = new Map<string, ChatItem>();

function stableStreamAnchor(runId: string, hasItems: boolean, status: 'running' | 'done'): ChatItem {
  const key = `${runId}|${hasItems ? 1 : 0}|${status}`;
  const hit = ANCHOR_REF_CACHE.get(key);
  if (hit) return hit;
  const anchor: ChatItem = hasItems
    ? { kind: 'text', id: `${runId}:anchor`, text: '', runId }
    : {
        kind: 'notice',
        id: `${runId}:anchor`,
        tone: 'muted',
        text: status === 'running' ? '等待回复…' : '运行已结束',
      };
  if (ANCHOR_REF_CACHE.size >= 64) {
    const oldest = ANCHOR_REF_CACHE.keys().next().value;
    if (oldest !== undefined) ANCHOR_REF_CACHE.delete(oldest);
  }
  ANCHOR_REF_CACHE.set(key, anchor);
  return anchor;
}

function stableStreamPart(part: ChatItem, id: string): ChatItem {
  if (part.id === id) return part;
  const cached = PART_REF_CACHE.get(part);
  if (cached && cached.id === id) return cached.item;
  const item = { ...part, id } as ChatItem;
  PART_REF_CACHE.set(part, { id, item });
  return item;
}

export function buildHistoryTimeline(
  cid: string,
  bizId: string | null,
  messages: readonly ChannelMessage[],
): HistoryTimeline {
  const items: ChatItem[] = [];
  const meta = new Map<ChatItem, TimelineEntry>();
  const persisted = new Set<string>();
  for (const m of messages) {
    if (m.kind === 'human') {
      const attachments = m.attachments.map(({ id, filename, mimeType, size }) => ({
        ...(id ? { id, downloadUrl: api.channelAttachmentDownloadUrl(cid, m.id, id) } : {}),
        filename,
        mimeType,
        size,
      }));
      items.push({
        kind: 'user',
        id: m.id,
        text: m.body,
        self: m.authorBusinessId === bizId,
        ...(m.authorBusinessId ? { authorBusinessId: m.authorBusinessId } : {}),
        ...(attachments.length ? { attachments } : {}),
      });
      continue;
    }
    if (m.kind === 'agent' && m.runId) persisted.add(m.runId);
    const item: ChatItem =
      m.kind === 'agent'
        ? { kind: 'text', id: m.id, text: m.body, ...(m.runId ? { runId: m.runId } : {}) }
        : { kind: 'notice', id: m.id, text: m.body, tone: 'muted' };
    items.push(item);
    if (m.runId || (m.kind === 'agent' && m.agentId))
      meta.set(item, {
        ...(m.agentId ? { headerAgentId: m.agentId } : {}),
        ...(m.runId ? { detailRunId: m.runId } : {}),
      });
  }
  return { items, meta, persisted };
}

export function appendStreamsToTimeline(
  history: HistoryTimeline,
  streams: Record<string, { runId: string; agentId: string; status: 'running' | 'done'; items: ChatItem[] }>,
) {
  const values = Object.values(streams);
  if (!values.length) return { items: history.items, streamMeta: EMPTY_STREAM_META };
  const streamItems: ChatItem[] = [];
  const streamMeta = new Map<ChatItem, TimelineEntry>();
  for (const s of values) {
    if (history.persisted.has(s.runId)) continue;
    const anchor = stableStreamAnchor(s.runId, s.items.length > 0, s.status);
    streamItems.push(anchor);
    streamMeta.set(anchor, {
      headerAgentId: s.agentId,
      control: { runId: s.runId, active: s.status === 'running' },
      detailRunId: s.runId,
    });
    for (let idx = 0; idx < s.items.length; idx += 1) {
      const part = s.items[idx];
      if (part) streamItems.push(stableStreamPart(part, `${s.runId}:${idx}`));
    }
  }
  return streamItems.length
    ? { items: [...history.items, ...streamItems], streamMeta }
    : { items: history.items, streamMeta: EMPTY_STREAM_META };
}

export function mergeChannelMessages(
  existing: readonly ChannelMessage[],
  incoming: readonly ChannelMessage[],
): ChannelMessage[] {
  const byKey = new Map<string, ChannelMessage>();
  for (const m of [...existing, ...incoming]) byKey.set(m.clientMessageId ?? m.id, m);
  return [...byKey.values()].sort((a, b) => a.seq - b.seq || a.createdAt.localeCompare(b.createdAt));
}

export function mentionQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf('@');
  if (start < 0 || (start > 0 && !/\s/.test(before[start - 1] ?? ''))) return null;
  const query = before.slice(start + 1);
  return /\s/.test(query) ? null : { start, query };
}

export function applyMention(text: string, caret: number, name: string): { text: string; caret: number } {
  const tok = mentionQueryAt(text, caret);
  if (!tok) return { text, caret };
  const ins = `@${name} `;
  return { text: text.slice(0, tok.start) + ins + text.slice(caret), caret: tok.start + ins.length };
}

export function pruneMentions(text: string, selected: readonly { agentId: string; name: string }[]): string[] {
  const mentioned = new Set<string>();
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '@' || (i > 0 && !/\s/.test(text[i - 1] ?? ''))) continue;
    const rest = text.slice(i + 1);
    let longest = 0;
    for (const s of selected) {
      const after = rest[s.name.length] ?? '';
      if (s.name.length > longest && rest.startsWith(s.name) && (!after || !/[\p{L}\p{N}_]/u.test(after)))
        longest = s.name.length;
    }
    if (longest)
      for (const s of selected) if (s.name.length === longest && rest.startsWith(s.name)) mentioned.add(s.agentId);
  }
  return selected.filter((s) => mentioned.has(s.agentId)).map((s) => s.agentId);
}

export function visibleReadSeq(
  items: readonly ChatItem[],
  visibleIds: readonly string[],
  seqById: ReadonlyMap<string, number>,
): number {
  const vis = new Set(visibleIds);
  let max = 0;
  let turnVis = false;
  let prevUser = false;
  let started = false;
  for (const it of items) {
    if (!started || it.kind === 'user' || prevUser) {
      turnVis = it.id !== undefined && vis.has(it.id);
      started = true;
    }
    prevUser = it.kind === 'user';
    const seq = turnVis && it.id !== undefined ? seqById.get(it.id) : undefined;
    if (seq !== undefined && seq > max) max = seq;
  }
  return max;
}
