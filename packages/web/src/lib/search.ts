import type { EmptyFilterChip } from '../components/empty-state.js';

export function matchesQuery(values: string[], term: string): boolean {
  return values.some((value) => value.toLocaleLowerCase().includes(term));
}

export function buildFilterChips(
  entries: readonly (EmptyFilterChip | '' | false | null | undefined)[],
): EmptyFilterChip[] {
  return entries.filter((entry): entry is EmptyFilterChip => Boolean(entry));
}

export type SearchPatch<T extends Record<string, unknown>> = {
  [K in keyof T]?: T[K] | undefined;
};

export function patchSearch<T extends Record<string, unknown>>(prev: T, patch: SearchPatch<T>): T {
  const next: Record<string, unknown> = { ...prev };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || value === '' || value === 'all') {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  return next as T;
}
