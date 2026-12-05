import type { ChannelMessage } from '@agentport/shared';
import type { ChatItem } from './chat-state.js';

export function mergeChannelMessages(
  existing: readonly ChannelMessage[],
  incoming: readonly ChannelMessage[],
): ChannelMessage[] {
  const byKey = new Map<string, ChannelMessage>();
  for (const m of [...existing, ...incoming]) byKey.set(m.clientMessageId ?? m.id, m);
  return [...byKey.values()].sort(
    (a, b) => a.seq - b.seq || a.createdAt.localeCompare(b.createdAt),
  );
}

export function mentionQueryAt(
  text: string,
  caret: number,
): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf('@');
  if (start < 0 || (start > 0 && !/\s/.test(before[start - 1] ?? ''))) return null;
  const query = before.slice(start + 1);
  return /\s/.test(query) ? null : { start, query };
}

export function applyMention(
  text: string,
  caret: number,
  name: string,
): { text: string; caret: number } {
  const tok = mentionQueryAt(text, caret);
  if (!tok) return { text, caret };
  const ins = `@${name} `;
  return {
    text: text.slice(0, tok.start) + ins + text.slice(caret),
    caret: tok.start + ins.length,
  };
}

export function pruneMentions(
  text: string,
  selected: readonly { agentId: string; name: string }[],
): string[] {
  const mentioned = new Set<string>();
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '@' || (i > 0 && !/\s/.test(text[i - 1] ?? ''))) continue;
    const rest = text.slice(i + 1);
    let longest = 0;
    for (const s of selected) {
      if (s.name.length > longest && rest.startsWith(s.name)) {
        const after = rest[s.name.length] ?? '';
        if (!after || !/[\p{L}\p{N}_]/u.test(after)) longest = s.name.length;
      }
    }
    if (longest)
      for (const s of selected)
        if (s.name.length === longest && rest.startsWith(s.name)) mentioned.add(s.agentId);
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
