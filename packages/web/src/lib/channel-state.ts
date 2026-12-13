import type { ChannelMessage } from '@agentport/shared';

import { api } from './api.js';
import type { ChatItem } from './chat-state.js';

type TimelineEntry = {
  headerAgentId?: string;
  detailRunId?: string;
};

export type HistoryTimeline = {
  items: ChatItem[];
  meta: Map<ChatItem, TimelineEntry>;
  persisted: Set<string>;
};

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

export function mergeChannelMessages(
  existing: readonly ChannelMessage[],
  incoming: readonly ChannelMessage[],
): ChannelMessage[] {
  const byKey = new Map<string, ChannelMessage>();
  for (const m of [...existing, ...incoming]) byKey.set(m.clientMessageId ?? m.id, m);
  return [...byKey.values()].sort((a, b) => a.seq - b.seq || a.createdAt.localeCompare(b.createdAt));
}

export const MENTION_ALL_ID = '__all__';
export const CHANNEL_CONFIRM_ALL_THRESHOLD = 3;

const MENTION_ALL_RE = /(?:^|\s)@all(?=$|[^\p{L}\p{N}_])/iu;

export function hasMentionAllToken(text: string): boolean {
  return MENTION_ALL_RE.test(text);
}

export function matchesMentionAllQuery(query: string): boolean {
  const q = query.trim().toLowerCase();
  return q === '' || 'all'.startsWith(q) || '全部'.includes(q);
}

export function buildMentionOptions<T extends { agentId: string; name: string; autoWakeOnAll: boolean }>(
  bound: readonly T[],
  query: string,
): Array<{ agentId: string; name: string }> {
  const autoWakeCount = bound.filter((a) => a.autoWakeOnAll).length;
  const q = query.toLowerCase();
  const agents = bound
    .filter((a) => a.name.toLowerCase().includes(q))
    .map((a) => ({ agentId: a.agentId, name: a.name }));
  if (autoWakeCount > 0 && matchesMentionAllQuery(query)) {
    return [{ agentId: MENTION_ALL_ID, name: `@all（全部已绑定专家 · ${autoWakeCount}）` }, ...agents];
  }
  return agents;
}

export function shouldConfirmMentionAll(targetCount: number): boolean {
  return targetCount > CHANNEL_CONFIRM_ALL_THRESHOLD;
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
