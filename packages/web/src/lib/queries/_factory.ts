import type { CursorPage } from '@agentport/shared';
import {
  type InfiniteData,
  type Query,
  type QueryClient,
  queryOptions,
  type UseQueryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCursorList } from './client.js';

export type QKey = readonly unknown[];
export type CursorPages<T> = InfiniteData<CursorPage<T>, string | undefined>;
type Done<T, V> = readonly QKey[] | ((c: QueryClient, data: T, vars: V) => void);
type Extra<V> = {
  settled?: readonly QKey[] | ((c: QueryClient, vars: V) => void);
  gcTime?: number;
  onError?: (e: Error, vars: V) => void;
};
type QOpts<T, S = T> = Omit<UseQueryOptions<T, Error, S, QKey>, 'queryKey' | 'queryFn'>;
type COpts<P extends CursorPage<unknown>> = {
  enabled?: boolean | undefined;
  staleTime?: number | undefined;
  refetchInterval?:
    | number
    | false
    | ((q: Query<P, Error, InfiniteData<P, string | undefined>>) => number | false | undefined)
    | undefined;
  refetchIntervalInBackground?: boolean | undefined;
};

export const AGENTS_QUERY_KEY = ['agents'] as const;
export const AGENT_OPTIONS_QUERY_KEY = ['agent-options'] as const;
export const OVERVIEW_QUERY_KEY = ['overview'] as const;
export const SERVERS_QUERY_KEY = ['servers'] as const;
export const SKILLS_QUERY_KEY = ['skills'] as const;
export const RUNS_QUERY_KEY = ['runs'] as const;

export const k = (p: string) => (id: string) => [p, id] as const;
export const kn = (p: string) => (id: string | null) => [p, id] as const;
export const sig = (signal?: AbortSignal): { signal?: AbortSignal } =>
  signal === undefined ? {} : { signal };
export const pg = <T extends Record<string, unknown> = Record<string, never>>(
  limit: number,
  cursor: string | undefined,
  extra: T = {} as T,
) => ({ limit, ...(cursor === undefined ? {} : { cursor }), ...extra });
export const inv = (c: QueryClient, ...keys: readonly QKey[]): void => {
  for (const queryKey of keys) void c.invalidateQueries({ queryKey });
};
export const mapPages = <T>(
  data: CursorPages<T> | undefined,
  fn: (items: T[]) => T[],
): CursorPages<T> | undefined =>
  data && { ...data, pages: data.pages.map((p) => ({ ...p, items: fn(p.items) })) };

export const useQ = <T, S = T>(
  queryKey: QKey,
  queryFn: (ctx: { signal: AbortSignal }) => Promise<T>,
  opts?: QOpts<T, S>,
) => useQuery({ queryKey, queryFn, ...opts });
export const useFlat = <T>(
  queryKey: QKey,
  queryFn: (cursor: string | undefined, signal: AbortSignal) => Promise<CursorPage<T>>,
  opts?: COpts<CursorPage<T>>,
) =>
  useCursorList({
    queryKey,
    queryFn,
    ...opts,
    select: (d) => d.pages.flatMap((p) => p.items ?? []),
  });
export const usePaged = <T>(
  queryKey: QKey,
  queryFn: (cursor: string | undefined, signal: AbortSignal) => Promise<CursorPage<T>>,
  opts?: COpts<CursorPage<T>>,
) =>
  useCursorList({
    queryKey,
    queryFn,
    ...opts,
    select: (d) => ({
      items: d.pages.flatMap((p) => p.items),
      nextCursor: d.pages.at(-1)?.nextCursor ?? null,
    }),
  });

export function useMut<T, V = void>(
  fn: (v: V) => Promise<T>,
  onDone?: Done<T, V>,
  extra?: Extra<V>,
) {
  const c = useQueryClient();
  const st = extra?.settled;
  return useMutation({
    mutationFn: fn,
    ...(extra?.gcTime === undefined ? {} : { gcTime: extra.gcTime }),
    ...(extra?.onError === undefined ? {} : { onError: extra.onError }),
    ...(onDone === undefined
      ? {}
      : {
          onSuccess: (d: T, v: V) =>
            typeof onDone === 'function' ? onDone(c, d, v) : inv(c, ...onDone),
        }),
    ...(st === undefined
      ? {}
      : {
          onSettled: (_d: T | undefined, _e: Error | null, v: V) =>
            typeof st === 'function' ? st(c, v) : inv(c, ...st),
        }),
  });
}

export function useOptMut<T, V, C>(
  fn: (v: V) => Promise<T>,
  keyOf: QKey | ((v: V) => QKey),
  patch: (old: C | undefined, v: V) => C | undefined,
  o: {
    onSuccess?: Done<T, V>;
    onSettled?: readonly QKey[] | ((c: QueryClient, v: V) => void);
    invErr?: boolean;
  } = {},
) {
  const c = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onMutate: async (v: V) => {
      const queryKey = typeof keyOf === 'function' ? keyOf(v) : keyOf;
      await c.cancelQueries({ queryKey });
      const prev = c.getQueryData<C>(queryKey);
      c.setQueryData<C>(queryKey, (old) => patch(old, v));
      return { prev, queryKey };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev !== undefined) c.setQueryData<C>(ctx.queryKey, ctx.prev);
      if (o.invErr && ctx) void c.invalidateQueries({ queryKey: ctx.queryKey });
    },
    ...(o.onSuccess === undefined
      ? {}
      : {
          onSuccess: (d: T, v: V) =>
            typeof o.onSuccess === 'function' ? o.onSuccess(c, d, v) : inv(c, ...o.onSuccess),
        }),
    ...(o.onSettled === undefined
      ? {}
      : {
          onSettled: (_d: T | undefined, _e: Error | null, v: V) =>
            typeof o.onSettled === 'function' ? o.onSettled(c, v) : inv(c, ...o.onSettled),
        }),
  });
}

export const qOpt =
  <T>(
    key: (id: string) => QKey,
    fn: (a: { params: { id: string } }, o?: { signal?: AbortSignal }) => Promise<T>,
    o?: QOpts<T>,
  ) =>
  (id: string) =>
    queryOptions({
      queryKey: key(id),
      queryFn: ({ signal }) => fn({ params: { id } }, sig(signal)),
      ...o,
    });
export const sQ =
  <T>(key: QKey, fn: (o?: { signal?: AbortSignal }) => Promise<T>, o?: QOpts<T>) =>
  (enabled = true) =>
    useQ(key, ({ signal }) => fn(sig(signal)), { ...o, enabled });
export const flatQ =
  <T>(
    key: QKey,
    fn: (
      a: { query: { cursor?: string; limit?: number } },
      o?: { signal?: AbortSignal },
    ) => Promise<CursorPage<T>>,
    limit?: number,
    o?: COpts<CursorPage<T>>,
  ) =>
  (enabled = true) =>
    useFlat(key, (c, s) => fn({ query: limit ? pg(limit, c) : c ? { cursor: c } : {} }, sig(s)), {
      ...o,
      enabled,
    });
export const idFlatQ =
  <T>(
    key: (id: string) => QKey,
    fn: (
      a: { params: { id: string }; query: { cursor?: string } },
      o?: { signal?: AbortSignal },
    ) => Promise<CursorPage<T>>,
    o?: COpts<CursorPage<T>>,
  ) =>
  (id: string) =>
    useFlat(key(id), (c, s) => fn({ params: { id }, query: c ? { cursor: c } : {} }, sig(s)), o);
export const idQ =
  <T>(
    key: (id: string) => QKey,
    fn: (a: { params: { id: string } }, o?: { signal?: AbortSignal }) => Promise<T>,
    o?: QOpts<T>,
  ) =>
  (id: string) =>
    useQ(key(id), ({ signal }) => fn({ params: { id } }, sig(signal)), o);
export const nPQ =
  <K extends string, T>(
    k: K,
    key: (id: string | null) => QKey,
    fn: (a: { params: Record<K, string> }, o?: { signal?: AbortSignal }) => Promise<T>,
    o?: QOpts<T>,
  ) =>
  (id: string | null, enabled = true) =>
    useQ(
      key(id),
      ({ signal }) => fn({ params: { [k]: id ?? '' } as Record<K, string> }, sig(signal)),
      { ...o, enabled: id !== null && enabled },
    );

export const mut =
  <T, V = void>(fn: (v: V) => Promise<T>, d?: Done<T, V>, ex?: Extra<V>) =>
  () =>
    useMut(fn, d, ex);
export const idM =
  <T>(fn: (a: { params: { id: string } }) => Promise<T>, d?: Done<T, string>, ex?: Extra<string>) =>
  () =>
    useMut((id: string) => fn({ params: { id } }), d, ex);
export const bodyM =
  <T, B>(fn: (a: { body: B }) => Promise<T>, d?: Done<T, B>, ex?: Extra<B>) =>
  () =>
    useMut((body: B) => fn({ body }), d, ex);
export const wrapM =
  <FK extends string, V, T>(
    fk: FK,
    fn: (a: { body: Record<FK, V> }) => Promise<T>,
    d?: Done<T, V>,
  ) =>
  () =>
    useMut((v: V) => fn({ body: { [fk]: v } as Record<FK, V> }), d);
export const idInM =
  <T, B>(
    fn: (a: { params: { id: string }; body: B }) => Promise<T>,
    d?: Done<T, { id: string; input: B }>,
    ex?: Extra<{ id: string; input: B }>,
  ) =>
  () =>
    useMut((v: { id: string; input: B }) => fn({ params: { id: v.id }, body: v.input }), d, ex);
export const idPatM =
  <T, B>(
    fn: (a: { params: { id: string }; body: B }) => Promise<T>,
    d?: Done<T, { id: string; patch: B }>,
    ex?: Extra<{ id: string; patch: B }>,
  ) =>
  () =>
    useMut((v: { id: string; patch: B }) => fn({ params: { id: v.id }, body: v.patch }), d, ex);
export const pM =
  <K extends string, T>(
    k: K,
    fn: (a: { params: Record<K, string> }) => Promise<T>,
    d?: Done<T, string>,
    ex?: Extra<string>,
  ) =>
  () =>
    useMut((v: string) => fn({ params: { [k]: v } as Record<K, string> }), d, ex);
const kv = <K extends string, V>(k: K, v: V) => ({ [k]: v }) as Record<K, V>;
export const pFieldM =
  <PK extends string, FK extends string, V, T>(
    pk: PK,
    fk: FK,
    fn: (a: { params: Record<PK, string>; body: Record<FK, V> }) => Promise<T>,
    d?: Done<T, Record<PK, string> & Record<FK, V>>,
  ) =>
  () =>
    useMut(
      (v: Record<PK, string> & Record<FK, V>) =>
        fn({ params: kv(pk, (v as Record<PK, string>)[pk]), body: kv(fk, v[fk]) }),
      d,
    );
export const sBodyM =
  <T, B>(
    fn: (a: { params: { id: string }; body: B }) => Promise<T>,
    keys?: (id: string) => Done<T, B>,
  ) =>
  (id: string) =>
    useMut((body: B) => fn({ params: { id }, body }), keys?.(id));
export const sFieldM =
  <FK extends string, V, T>(
    fk: FK,
    fn: (a: { params: { id: string }; body: Record<FK, V> }) => Promise<T>,
    keys?: (id: string) => Done<T, V>,
  ) =>
  (id: string) =>
    useMut((v: V) => fn({ params: { id }, body: { [fk]: v } as Record<FK, V> }), keys?.(id));
export const sPatchM =
  <PK extends string, B, T>(
    pk: PK,
    fn: (a: { params: Record<PK, string>; body: B }) => Promise<T>,
    keys: (id: string) => Done<T, Record<PK, string> & { patch: B }>,
  ) =>
  (id: string) =>
    useMut(
      (v: Record<PK, string> & { patch: B }) =>
        fn({ params: kv(pk, (v as Record<PK, string>)[pk]), body: v.patch }),
      keys(id),
    );
export const sPFieldM =
  <PK extends string, FK extends string, V, T>(
    pk: PK,
    fk: FK,
    fn: (a: { params: Record<PK, string>; body: Record<FK, V> }) => Promise<T>,
    keys: (id: string) => Done<T, Record<PK, string> & Record<FK, V>>,
  ) =>
  (id: string) =>
    useMut(
      (v: Record<PK, string> & Record<FK, V>) =>
        fn({ params: kv(pk, (v as Record<PK, string>)[pk]), body: kv(fk, v[fk]) }),
      keys(id),
    );
export const sPM =
  <K extends string, T>(
    k: K,
    fn: (a: { params: Record<K, string> }) => Promise<T>,
    keys: (id: string) => Done<T, string>,
    asVoid?: boolean,
  ) =>
  (id: string) =>
    useMut(async (v: string) => {
      const r = await fn({ params: { [k]: v } as Record<K, string> });
      return (asVoid ? undefined : r) as T;
    }, keys(id));
export const sIdPM =
  <K extends string, T>(
    k: K,
    fn: (a: { params: { id: string } & Record<K, string> }) => Promise<T>,
    keys: (id: string) => Done<T, string>,
    settle?: boolean,
  ) =>
  (id: string) =>
    useMut(
      (v: string) => fn({ params: { id, [k]: v } as { id: string } & Record<K, string> }),
      settle ? undefined : keys(id),
      settle ? { settled: keys(id) as readonly QKey[] } : undefined,
    );
export const sIdBodyM =
  <PK extends string, B, T>(
    pk: PK,
    fn: (a: { params: { id: string } & Record<PK, string>; body: B }) => Promise<T>,
    keys?: (id: string) => Done<T, Record<PK, string> & B>,
  ) =>
  (id: string) =>
    useMut((v: Record<PK, string> & B) => {
      const { [pk]: pv, ...body } = v;
      return fn({
        params: { id, [pk]: pv } as { id: string } & Record<PK, string>,
        body: body as B,
      });
    }, keys?.(id));
