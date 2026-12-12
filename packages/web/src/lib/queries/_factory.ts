import type { CursorPage, PublicQuestionResponse, PublicRunQuestion } from '@agentport/shared';
import {
  type InfiniteData,
  infiniteQueryOptions,
  type QueryClient,
  type QueryKey,
  queryOptions,
  useInfiniteQuery,
  type UseInfiniteQueryOptions,
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryOptions,
} from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { nativeRequest } from '../api.js';

type S = string;
type Obj = Record<S, unknown>;
type Empty = Record<S, never>;
type Page<T = unknown> = CursorPage<T>;
type Sig = { signal?: AbortSignal };
type Rec<K extends S, V = S> = Record<K, V>;
type IdP = { id: S };
type Fn<A, T> = (a: A) => Promise<T>;
type QFn<A, T> = (a: A, o?: Sig) => Promise<T>;
type PB<P, B, T> = Fn<{ params: P; body: B }, T>;
type PQ<Q extends Obj> = { query: Q & { limit?: number; cursor?: S } };
type Done<T, V> = readonly QKey[] | ((c: QueryClient, d: T, v: V) => void);
type Set<V> = readonly QKey[] | ((c: QueryClient, v: V) => void);
type Ex<V> = { settled?: Set<V>; gcTime?: number; onError?: (e: Error, v: V) => void };
type QO<T, R = T> = Omit<UseQueryOptions<T, Error, R, QKey>, 'queryKey' | 'queryFn'>;
type Cfg<P extends Page, D = InfiniteData<P, S | undefined>> = Omit<
  UseInfiniteQueryOptions<P, Error, D, QKey, S | undefined>,
  'queryKey' | 'queryFn' | 'initialPageParam' | 'getNextPageParam'
>;
type Sc<T, V> = (id: S) => Done<T, V>;
type By<K extends S, B> = Rec<K> & B;
type KV<K extends S, F extends S, V> = By<K, Rec<F, V>>;
export type QKey = readonly unknown[];
export type CursorPages<T> = InfiniteData<Page<T>, S | undefined>;
export type Opt<T> = { [K in keyof T]?: T[K] | undefined };
export type RunQuestionList = { items: PublicRunQuestion[] };

export const AGENTS_QUERY_KEY = ['agents'] as const;
export const AGENT_OPTIONS_QUERY_KEY = ['agent-options'] as const;
export const OVERVIEW_QUERY_KEY = ['overview'] as const;
export const SERVERS_QUERY_KEY = ['servers'] as const;
export const SKILLS_QUERY_KEY = ['skills'] as const;
export const RUNS_QUERY_KEY = ['runs'] as const;
export const [ST0, M1, M5] = [{ staleTime: 0 }, { staleTime: 60_000 }, { staleTime: 5 * 60_000 }] as const;

export const k = (p: S) => (id: S) => [p, id] as const;
export const kn = (p: S) => (id: S | null) => [p, id] as const;
export const sig = (signal?: AbortSignal): Sig => (signal ? { signal } : {});
export const def = <T extends Obj>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
  } & { [K in keyof T as undefined extends T[K] ? never : K]: T[K] };
export const cq = <T extends Obj = Empty>(c: S | undefined, e: T = {} as T) => ({ ...e, ...(c ? { cursor: c } : {}) });
export const pg = <T extends Obj = Empty>(l: number, c: S | undefined, e: T = {} as T) => ({
  ...(l ? { limit: l } : {}),
  ...cq(c, e),
});
export const inv = (c: QueryClient, ...keys: readonly QKey[]) => {
  for (const queryKey of keys) void c.invalidateQueries({ queryKey });
};
export const mapPages = <T>(d: CursorPages<T> | undefined, fn: (it: T[]) => T[]): CursorPages<T> | undefined =>
  d && { ...d, pages: d.pages.map((p) => ({ ...p, items: fn(p.items) })) };
export const flat = <T>(d: CursorPages<T>) => d.pages.flatMap((p) => p.items ?? []);
export const isActive = (x: { status: S }) => x.status === 'queued' || x.status === 'running';
export const poll =
  <T>(ms: number, fn: (d: T) => boolean) =>
  (q: { state: { data: T | undefined } }) =>
    q.state.data !== undefined && fn(q.state.data) ? ms : false;
export const pollPages =
  <T>(ms: number, fn: (x: T) => boolean) =>
  (q: { state: { data: CursorPages<T> | undefined } }) =>
    q.state.data?.pages.some((p) => p.items.some(fn)) ? ms : false;
export const verBody = <B>({ id, input, expectedUpdatedAt }: { id: S; input: B; expectedUpdatedAt?: S }) => ({
  params: { id },
  body: { ...input, ...def({ expectedUpdatedAt }) },
});

export const qO = <T>(queryKey: QKey, queryFn: (ctx: { signal: AbortSignal }) => Promise<T>, o?: QO<T>) =>
  queryOptions({ queryKey, queryFn, ...o });
export const pageInfO = <P extends Page, Q extends Obj = Empty>(
  queryKey: QKey,
  fn: QFn<PQ<Q>, P>,
  l = 0,
  e: Q = {} as Q,
  o?: { staleTime?: number },
) =>
  infiniteQueryOptions({
    queryKey,
    queryFn: ({ pageParam, signal }) => fn({ query: pg(l, pageParam, e) }, sig(signal)),
    initialPageParam: undefined as S | undefined,
    getNextPageParam: (last) => last?.nextCursor ?? undefined,
    ...o,
  });
export const useQ = <T, R = T>(queryKey: QKey, queryFn: (ctx: { signal: AbortSignal }) => Promise<T>, o?: QO<T, R>) =>
  useQuery({ queryKey, queryFn, ...o });
export const useNat = <T>(
  key: QKey,
  path: S,
  { responseType, ...rest }: { enabled?: boolean; staleTime?: number; responseType?: 'json' | 'blob' | 'text' } = {},
) => useQ(key, ({ signal }) => nativeRequest<T>(path, { signal, ...def({ responseType }) }), rest);
export const useCur = <P extends Page, D = InfiniteData<P, S | undefined>>(
  queryKey: QKey,
  fn: (c: S | undefined, s: AbortSignal) => Promise<P>,
  o?: Cfg<P, D>,
) =>
  useInfiniteQuery({
    ...o,
    queryKey,
    queryFn: ({ pageParam, signal }) => fn(pageParam, signal),
    initialPageParam: undefined as S | undefined,
    getNextPageParam: (last) => last?.nextCursor ?? undefined,
  });
export const usePaged = <T>(
  key: QKey,
  fn: (c: S | undefined, s: AbortSignal) => Promise<Page<T>>,
  o?: Omit<Cfg<Page<T>, { items: T[]; nextCursor: S | null }>, 'select'>,
) =>
  useCur(key, fn, {
    ...o,
    select: (d) => ({ items: d.pages.flatMap((p) => p.items), nextCursor: d.pages.at(-1)?.nextCursor ?? null }),
  });
export const usePage = <P extends Page, Q extends Obj = Empty, D = InfiniteData<P, S | undefined>>(
  key: QKey,
  fn: QFn<PQ<Q>, P>,
  l: number,
  e: Q = {} as Q,
  o?: Cfg<P, D>,
) => useCur(key, (c, s) => fn({ query: pg(l, c, e) }, sig(s)), o);
export const useIdPage = <P extends Page, Q extends Obj = Empty, D = InfiniteData<P, S | undefined>>(
  key: QKey,
  id: S,
  fn: QFn<{ params: IdP } & PQ<Q>, P>,
  l: number,
  e: Q = {} as Q,
  o?: Cfg<P, D>,
) => useCur(key, (c, s) => fn({ params: { id }, query: pg(l, c, e) }, sig(s)), o);

const toDone = <T, V>(c: QueryClient, d?: Done<T, V>) =>
  d === undefined ? {} : { onSuccess: (data: T, v: V) => (typeof d === 'function' ? d(c, data, v) : inv(c, ...d)) };
const toSet = <V>(c: QueryClient, s?: Set<V>) =>
  s === undefined
    ? {}
    : { onSettled: (_d: unknown, _e: Error | null, v: V) => (typeof s === 'function' ? s(c, v) : inv(c, ...s)) };

export function useMut<T, V = void>(fn: Fn<V, T>, onDone?: Done<T, V>, ex?: Ex<V>) {
  const c = useQueryClient();
  return useMutation({
    mutationFn: fn,
    ...def({ gcTime: ex?.gcTime, onError: ex?.onError }),
    ...toDone(c, onDone),
    ...toSet(c, ex?.settled),
  });
}
export function useOptMut<T, V, C>(
  fn: Fn<V, T>,
  keyOf: QKey | ((v: V) => QKey),
  patch: (old: C | undefined, v: V) => C | undefined,
  o: { onSuccess?: Done<T, V>; onSettled?: Set<V>; invErr?: boolean } = {},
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
    ...toDone(c, o.onSuccess),
    ...toSet(c, o.onSettled),
  });
}
export const optPagesM =
  <T, V, I>(fn: Fn<V, T>, key: QKey, patch: (it: I[], v: V) => I[], settled: readonly QKey[]) =>
  () =>
    useOptMut<T, V, CursorPages<I>>(fn, key, (o, v) => mapPages(o, (it) => patch(it, v)), { onSettled: settled });

export const qOpt =
  <T>(key: (id: S) => QKey, fn: QFn<{ params: IdP }, T>, o?: QO<T>) =>
  (id: S) =>
    qO(key(id), ({ signal }) => fn({ params: { id } }, sig(signal)), o);
export const sQ =
  <T>(key: QKey, fn: (o?: Sig) => Promise<T>, o?: QO<T>) =>
  (enabled = true) =>
    useQ(key, ({ signal }) => fn(sig(signal)), { ...o, enabled });
export const flatQ =
  <T>(
    key: QKey,
    fn: QFn<{ query: { cursor?: S; limit?: number } }, Page<T>>,
    l = 0,
    o?: Omit<Cfg<Page<T>, T[]>, 'select'>,
  ) =>
  (enabled = true) =>
    usePage(key, fn, l, {}, { ...o, enabled, select: flat });
export const idFlatQ =
  <T>(
    key: (id: S) => QKey,
    fn: QFn<{ params: IdP; query: { cursor?: S } }, Page<T>>,
    o?: Omit<Cfg<Page<T>, T[]>, 'select'>,
  ) =>
  (id: S) =>
    useIdPage(key(id), id, fn, 0, {}, { ...o, select: flat });
export const idQ =
  <T>(key: (id: S) => QKey, fn: QFn<{ params: IdP }, T>, o?: QO<T>) =>
  (id: S) =>
    useQ(key(id), ({ signal }) => fn({ params: { id } }, sig(signal)), o);
export const nPQ =
  <K extends S, T>(pk: K, key: (id: S) => QKey, fn: QFn<{ params: Rec<K> }, T>, o?: QO<T>) =>
  (id: S | null, enabled = true) =>
    useQ(key(id ?? ''), ({ signal }) => fn({ params: kv(pk, id ?? '') }, sig(signal)), {
      ...o,
      enabled: id !== null && enabled,
    });

const kv = <K extends S, V>(pk: K, v: V) => ({ [pk]: v }) as Rec<K, V>;
const sc =
  <T, V>(mk: (id: S) => Fn<V, T>, keys?: Sc<T, V>) =>
  (id: S) =>
    useMut(mk(id), keys?.(id));
export const mut =
  <T, V = void>(fn: Fn<V, T>, d?: Done<T, V>, ex?: Ex<V>) =>
  () =>
    useMut(fn, d, ex);
export const bodyM = <T, B>(fn: Fn<{ body: B }, T>, d?: Done<T, B>, ex?: Ex<B>) =>
  mut((body: B) => fn({ body }), d, ex);
export const paramsM = <P, T>(fn: Fn<{ params: P }, T>, d?: Done<T, P>, ex?: Ex<P>) =>
  mut((params: P) => fn({ params }), d, ex);
export const pM = <K extends S, T>(pk: K, fn: Fn<{ params: Rec<K> }, T>, d?: Done<T, S>, ex?: Ex<S>) =>
  mut((v: S) => fn({ params: kv(pk, v) }), d, ex);
export const idM = <T>(fn: Fn<{ params: IdP }, T>, d?: Done<T, S>, ex?: Ex<S>) => pM('id', fn, d, ex);
export const wrapM = <FK extends S, V, T>(fk: FK, fn: Fn<{ body: Rec<FK, V> }, T>, d?: Done<T, V>) =>
  mut((v: V) => fn({ body: kv(fk, v) }), d);
export const pBM = <PK extends S, AK extends S, BK extends S, T, B>(
  pk: PK,
  ak: AK,
  bk: BK,
  fn: PB<Rec<PK>, B, T>,
  d?: Done<T, KV<AK, BK, B>>,
  ex?: Ex<KV<AK, BK, B>>,
) => mut((v: KV<AK, BK, B>) => fn({ params: kv(pk, (v as Rec<AK>)[ak]), body: v[bk] }), d, ex);
export const idInM = <T, B>(fn: PB<IdP, B, T>, d?: Done<T, IdP & { input: B }>, ex?: Ex<IdP & { input: B }>) =>
  pBM('id', 'id', 'input', fn, d, ex);
export const idPatM = <T, B>(fn: PB<IdP, B, T>, d?: Done<T, IdP & { patch: B }>, ex?: Ex<IdP & { patch: B }>) =>
  pBM('id', 'id', 'patch', fn, d, ex);
export const pFieldM = <PK extends S, FK extends S, V, T>(
  pk: PK,
  fk: FK,
  fn: PB<Rec<PK>, Rec<FK, V>, T>,
  d?: Done<T, KV<PK, FK, V>>,
) => mut((v: KV<PK, FK, V>) => fn({ params: kv(pk, (v as Rec<PK>)[pk]), body: kv(fk, v[fk]) }), d);
export const asIdBodyM = <PK extends S, B, T>(pk: PK, fn: PB<IdP, B, T>, d?: Done<T, By<PK, B>>, ex?: Ex<By<PK, B>>) =>
  mut(({ [pk]: id, ...body }: By<PK, B>) => fn({ params: { id }, body: body as B }), d, ex);
export const p2BodyM = <P1 extends S, P2 extends S, B, T>(
  p1: P1,
  p2: P2,
  fn: PB<Rec<P1> & Rec<P2>, B, T>,
  d?: Done<T, By<P1, By<P2, B>>>,
) =>
  mut(
    ({ [p1]: a, [p2]: b, ...body }: By<P1, By<P2, B>>) =>
      fn({ params: { ...kv(p1, a), ...kv(p2, b) } as Rec<P1> & Rec<P2>, body: body as B }),
    d,
  );
export const sBodyM = <T, B>(fn: PB<IdP, B, T>, keys?: Sc<T, B>) =>
  sc((id) => (body: B) => fn({ params: { id }, body }), keys);
export const sFieldM = <FK extends S, V, T>(fk: FK, fn: PB<IdP, Rec<FK, V>, T>, keys?: Sc<T, V>) =>
  sc((id) => (v: V) => fn({ params: { id }, body: kv(fk, v) }), keys);
export const sPatchM = <PK extends S, B, T>(pk: PK, fn: PB<Rec<PK>, B, T>, keys: Sc<T, By<PK, { patch: B }>>) =>
  sc(() => (v: By<PK, { patch: B }>) => fn({ params: kv(pk, (v as Rec<PK>)[pk]), body: v.patch }), keys);
export const sPFieldM = <PK extends S, FK extends S, V, T>(
  pk: PK,
  fk: FK,
  fn: PB<Rec<PK>, Rec<FK, V>, T>,
  keys: Sc<T, KV<PK, FK, V>>,
) => sc(() => (v: KV<PK, FK, V>) => fn({ params: kv(pk, (v as Rec<PK>)[pk]), body: kv(fk, v[fk]) }), keys);
export const sPM = <K extends S, T>(pk: K, fn: Fn<{ params: Rec<K> }, T>, keys: Sc<T, S>) =>
  sc(() => (v: S) => fn({ params: kv(pk, v) }), keys);
export const sIdPM =
  <K extends S, T>(pk: K, fn: Fn<{ params: IdP & Rec<K> }, T>, keys: Sc<T, S>, settle?: boolean) =>
  (id: S) =>
    useMut(
      (v: S) => fn({ params: { id, ...kv(pk, v) } }),
      settle ? undefined : keys(id),
      settle ? { settled: keys(id) as readonly QKey[] } : undefined,
    );
export const sIdBodyM = <PK extends S, B, T>(pk: PK, fn: PB<IdP & Rec<PK>, B, T>, keys?: Sc<T, By<PK, B>>) =>
  sc(
    (id) =>
      ({ [pk]: pv, ...body }: By<PK, B>) =>
        fn({ params: { id, ...kv(pk, pv) }, body: body as B }),
    keys,
  );

// --- Run Questions ---
export function useRefetchWhenRunEnds(identity: S, active: boolean, queryKey: QueryKey): void {
  const client = useQueryClient();
  const prev = useRef({ identity, active });
  useEffect(() => {
    const was = prev.current.identity === identity && prev.current.active;
    prev.current = { identity, active };
    if (identity && !active && was)
      void client.cancelQueries({ queryKey }).then(() => client.invalidateQueries({ queryKey }));
  }, [identity, active, client, queryKey]);
}
const pickQ = (a: PublicRunQuestion, b: PublicRunQuestion) =>
  a.status !== 'pending' && b.status === 'pending' ? a : b;
export const withRunQuestion = (items: PublicRunQuestion[] | undefined, q: PublicRunQuestion): PublicRunQuestion[] => {
  if (!items) return [q];
  const i = items.findIndex((x) => x.requestId === q.requestId);
  return items[i] ? items.with(i, pickQ(items[i], q)) : [...items, q];
};
export function useRunQuestionsBase(
  id: S,
  active: boolean,
  key: QKey,
  load: (signal?: AbortSignal) => Promise<RunQuestionList>,
  o: { enabled?: boolean; staleTime: number; poll?: boolean },
) {
  const c = useQueryClient();
  const { poll = active, ...rest } = o;
  useRefetchWhenRunEnds(id, active, key);
  return useQ<RunQuestionList>(
    key,
    async ({ signal }) => ({
      items: (c.getQueryData<RunQuestionList>(key)?.items ?? []).reduce(
        (out, item) => {
          const i = out.findIndex((q) => q.requestId === item.requestId);
          if (out[i]) out[i] = pickQ(item, out[i]);
          else out.push(item);
          return out;
        },
        [...(await load(signal)).items],
      ),
    }),
    { ...rest, refetchInterval: poll ? 2_000 : false },
  );
}
export const useRespondQuestionBase = <T extends PublicRunQuestion>(
  send: (v: { runId: S; requestId: S; response: PublicQuestionResponse }) => Promise<T>,
  keyOf: (runId: S) => QKey,
) =>
  useMut(send, async (c, q) => {
    const queryKey = keyOf(q.runId);
    await c.cancelQueries({ queryKey });
    c.setQueryData<RunQuestionList>(queryKey, (p) => ({ items: withRunQuestion(p?.items, q) }));
  });
