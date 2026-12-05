function findSccs(
  nodes: readonly string[],
  adj: ReadonlyMap<string, ReadonlySet<string>>,
): string[][] {
  let idx = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const sccs: string[][] = [];

  const connect = (v: string) => {
    index.set(v, idx);
    low.set(v, idx);
    idx += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of [...(adj.get(v) ?? [])].sort()) {
      if (!index.has(w)) {
        connect(w);
        low.set(v, Math.min(low.get(v) ?? idx, low.get(w) ?? idx));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v) ?? idx, index.get(w) ?? idx));
      }
    }
    if (low.get(v) === index.get(v)) {
      const comp: string[] = [];
      for (let w = stack.pop(); w !== undefined; w = stack.pop()) {
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) sccs.push(comp.sort());
    }
  };

  for (const n of [...nodes].sort()) if (!index.has(n)) connect(n);
  return sccs.sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));
}

function findCyclePath(
  comp: readonly string[],
  adj: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const members = new Set(comp);
  const start = comp[0];
  if (start === undefined) return [];
  const parent = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i];
    if (cur === undefined) continue;
    for (const next of [...(adj.get(cur) ?? [])].filter((n) => members.has(n)).sort()) {
      if (next === start) {
        const cycle = [start];
        for (let c: string | null = cur; c !== null; c = parent.get(c) ?? null) cycle.unshift(c);
        return cycle;
      }
      if (!parent.has(next)) {
        parent.set(next, cur);
        queue.push(next);
      }
    }
  }
  return [...comp, start];
}

export const findCycles = (
  nodes: readonly string[],
  adj: ReadonlyMap<string, ReadonlySet<string>>,
): string[][] => findSccs(nodes, adj).map((comp) => findCyclePath(comp, adj));
