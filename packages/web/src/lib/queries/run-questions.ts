import type { PublicRunQuestion } from '@agentport/shared';
import { type QueryKey, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

export function useRefetchWhenRunEnds(identity: string, active: boolean, queryKey: QueryKey): void {
  const client = useQueryClient();
  const prev = useRef({ identity, active });
  useEffect(() => {
    const wasActive = prev.current.identity === identity && prev.current.active;
    prev.current = { identity, active };
    if (!identity || active || !wasActive) return;
    void client.cancelQueries({ queryKey }).then(() => client.invalidateQueries({ queryKey }));
  }, [identity, active, client, queryKey]);
}

const pick = (prev: PublicRunQuestion, next: PublicRunQuestion) =>
  prev.status !== 'pending' && next.status === 'pending' ? prev : next;

export function withRunQuestion(
  items: PublicRunQuestion[] | undefined,
  q: PublicRunQuestion,
): PublicRunQuestion[] {
  if (!items) return [q];
  const i = items.findIndex((x) => x.requestId === q.requestId);
  const cur = i < 0 ? undefined : items[i];
  return cur ? items.with(i, pick(cur, q)) : [...items, q];
}

export function mergeRunQuestions(
  prev: PublicRunQuestion[] | undefined,
  incoming: PublicRunQuestion[],
): PublicRunQuestion[] {
  const out = [...incoming];
  for (const item of prev ?? []) {
    const i = out.findIndex((q) => q.requestId === item.requestId);
    const cur = i < 0 ? undefined : out[i];
    if (cur) out[i] = pick(item, cur);
    else out.push(item);
  }
  return out;
}
