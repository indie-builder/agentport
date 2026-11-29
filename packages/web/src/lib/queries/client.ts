import type { CursorPage } from '@agentport/shared';
import {
  type InfiniteData,
  type Query,
  QueryClient,
  type QueryKey,
  type UseMutationResult,
  type UseQueryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect } from 'react';

export const AGENTS_QUERY_KEY = ['agents'] as const;
export const AGENT_OPTIONS_QUERY_KEY = ['agent-options'] as const;
export const ME_QUERY_KEY = ['me'] as const;
export const OVERVIEW_QUERY_KEY = ['overview'] as const;
export const SERVERS_QUERY_KEY = ['servers'] as const;
export const SKILLS_QUERY_KEY = ['skills'] as const;

export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 5_000 } },
});

type CursorOpts<TPage extends CursorPage<unknown>, TData> = {
  enabled?: boolean | undefined;
  staleTime?: number | undefined;
  refetchInterval?:
    | number
    | false
    | ((
        q: Query<TPage, Error, InfiniteData<TPage, string | undefined>>,
      ) => number | false | undefined)
    | undefined;
  refetchIntervalInBackground?: boolean | undefined;
  select?: ((data: InfiniteData<TPage, string | undefined>) => TData) | undefined;
};

function useCursorList<
  TPage extends CursorPage<unknown>,
  TData = InfiniteData<TPage, string | undefined>,
>(
  opts: CursorOpts<TPage, TData> & {
    queryKey: readonly unknown[];
    queryFn: (cursor: string | undefined, signal: AbortSignal) => Promise<TPage>;
  },
) {
  return useInfiniteQuery({
    queryKey: opts.queryKey,
    queryFn: ({ pageParam, signal }) => opts.queryFn(pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last?.nextCursor ?? undefined,
    ...(opts.enabled === undefined ? {} : { enabled: opts.enabled }),
    ...(opts.staleTime === undefined ? {} : { staleTime: opts.staleTime }),
    ...(opts.refetchInterval === undefined ? {} : { refetchInterval: opts.refetchInterval }),
    ...(opts.refetchIntervalInBackground === undefined
      ? {}
      : { refetchIntervalInBackground: opts.refetchIntervalInBackground }),
    ...(opts.select === undefined ? {} : { select: opts.select }),
  });
}

export const useCursor = <
  TPage extends CursorPage<unknown>,
  TData = InfiniteData<TPage, string | undefined>,
>(
  queryKey: QueryKey,
  queryFn: (cursor: string | undefined, signal: AbortSignal) => Promise<TPage>,
  opts?: CursorOpts<TPage, TData>,
) => useCursorList({ queryKey, queryFn, ...opts });

export const useFlatCursor = <TPage extends CursorPage<unknown>>(
  queryKey: QueryKey,
  queryFn: (cursor: string | undefined, signal: AbortSignal) => Promise<TPage>,
  opts?: Omit<CursorOpts<TPage, TPage['items'][number][]>, 'select'>,
) =>
  useCursorList({
    queryKey,
    queryFn,
    select: (data): TPage['items'][number][] => data.pages.flatMap((page) => page.items ?? []),
    ...opts,
  });

export const flatQ =
  <TPage extends CursorPage<unknown>>(
    queryKey: QueryKey,
    queryFn: (cursor: string | undefined, signal: AbortSignal) => Promise<TPage>,
    opts?: Omit<CursorOpts<TPage, TPage['items'][number][]>, 'select'>,
  ) =>
  (enabled = true) =>
    useFlatCursor(queryKey, queryFn, { ...opts, enabled: enabled && (opts?.enabled ?? true) });

export const scopedFlatQ =
  <S, TPage extends CursorPage<unknown>>(
    keyFn: (scope: S) => QueryKey,
    fn: (scope: S, cursor: string | undefined, signal: AbortSignal) => Promise<TPage>,
  ) =>
  (scope: S, enabled = true) =>
    useFlatCursor(keyFn(scope), (c, s) => fn(scope, c, s), { enabled });

export const paged =
  <Q extends object, R>(
    fn: (query: Q & { limit: number; cursor?: string }, signal: AbortSignal) => Promise<R>,
    limit: number,
    query = {} as Q,
  ) =>
  (cursor: string | undefined, signal: AbortSignal) =>
    fn({ ...query, limit, ...(cursor === undefined ? {} : { cursor }) }, signal);

export const mapCursorItems = <T>(
  data: InfiniteData<CursorPage<T>, string | undefined> | undefined,
  map: (items: T[]) => T[],
): InfiniteData<CursorPage<T>, string | undefined> | undefined =>
  data && { ...data, pages: data.pages.map((p) => ({ ...p, items: map(p.items) })) };

type QOpts<TData, TSelected = TData> = Omit<
  UseQueryOptions<TData, Error, TSelected>,
  'queryKey' | 'queryFn'
>;

export const useQ = <TData, TSelected = TData>(
  queryKey: QueryKey,
  queryFn: (ctx: { signal: AbortSignal }) => Promise<TData>,
  opts?: QOpts<TData, TSelected>,
) => useQuery({ queryKey, queryFn, ...opts });

export const useIdQ = <TData, TSelected = TData>(
  queryKey: QueryKey,
  id: string | null,
  queryFn: (id: string, signal: AbortSignal) => Promise<TData>,
  opts?: QOpts<TData, TSelected>,
) =>
  useQuery({
    queryKey,
    queryFn: ({ signal }) => queryFn(id ?? '', signal),
    ...opts,
    enabled: id !== null && (opts?.enabled ?? true),
  });

export const idQ =
  <TData>(
    keyFn: (id: string) => QueryKey,
    queryFn: (id: string, signal: AbortSignal) => Promise<TData>,
    opts?: QOpts<TData>,
  ) =>
  (id: string | null, enabled = true) =>
    useIdQ(keyFn(id ?? ''), id, queryFn, { ...opts, enabled: enabled && (opts?.enabled ?? true) });

export const qry =
  <TData, TSelected = TData>(
    queryKey: QueryKey,
    queryFn: (ctx: { signal: AbortSignal }) => Promise<TData>,
    opts?: QOpts<TData, TSelected>,
  ) =>
  (enabled = true) =>
    useQ(queryKey, queryFn, { ...opts, enabled: enabled && (opts?.enabled ?? true) });

export const argQ =
  <A, TData, TSelected = TData>(
    keyFn: (arg: A) => QueryKey,
    fn: (arg: A, signal: AbortSignal) => Promise<TData>,
    opts?: QOpts<TData, TSelected>,
  ) =>
  (arg: A, enabled = true) =>
    useQ(keyFn(arg), ({ signal }) => fn(arg, signal), {
      ...opts,
      enabled: enabled && (opts?.enabled ?? true),
    });

export const pairQ =
  <A, B, TData, TSelected = TData>(
    keyFn: (a: A, b: B) => QueryKey,
    fn: (a: A, b: B, signal: AbortSignal) => Promise<TData>,
    opts?: QOpts<TData, TSelected>,
  ) =>
  (a: A, b: B, enabled = true) =>
    useQ(keyFn(a, b), ({ signal }) => fn(a, b, signal), {
      ...opts,
      enabled: enabled && (opts?.enabled ?? true),
    });

type KeysOrFn<A extends unknown[]> =
  | readonly QueryKey[]
  | ((...args: A) => readonly QueryKey[] | undefined);
type MutOpts<TData, TVars, TContext = unknown> = {
  gcTime?: number;
  onMutate?: (vars: TVars, client: QueryClient) => Promise<TContext> | TContext;
  onSuccess?: (data: TData, vars: TVars, ctx: TContext | undefined, client: QueryClient) => unknown;
  onError?: (err: Error, vars: TVars, ctx: TContext | undefined, client: QueryClient) => unknown;
  onSettled?: (
    data: TData | undefined,
    err: Error | null,
    vars: TVars,
    ctx: TContext | undefined,
    client: QueryClient,
  ) => unknown;
  settle?: KeysOrFn<[TData | undefined, Error | null, TVars, QueryClient]>;
};

function runKeys<A extends unknown[]>(
  client: QueryClient,
  spec: KeysOrFn<A> | undefined,
  ...args: A
): void {
  const keys = typeof spec === 'function' ? spec(...args) : spec;
  if (keys) for (const queryKey of keys) void client.invalidateQueries({ queryKey });
}

export function useMut<TData, TVars = void, TContext = unknown>(
  mutationFn: (vars: TVars) => Promise<TData>,
  invalidate?: KeysOrFn<[TData, TVars, QueryClient]>,
  opts?: MutOpts<TData, TVars, TContext>,
): UseMutationResult<TData, Error, TVars, TContext> {
  const client = useQueryClient();
  const { gcTime, onMutate, onSuccess, onError, onSettled, settle } = opts ?? {};
  return useMutation<TData, Error, TVars, TContext>({
    mutationFn: (vars) => mutationFn(vars),
    ...(gcTime === undefined ? {} : { gcTime }),
    ...(onMutate ? { onMutate: (vars) => onMutate(vars, client) } : {}),
    ...(invalidate || onSuccess
      ? {
          onSuccess: (data, vars, ctx) => {
            runKeys(client, invalidate, data, vars, client);
            return onSuccess?.(data, vars, ctx, client);
          },
        }
      : {}),
    ...(onError ? { onError: (err, vars, ctx) => onError(err, vars, ctx, client) } : {}),
    ...(settle || onSettled
      ? {
          onSettled: (data, err, vars, ctx) => {
            runKeys(client, settle, data, err, vars, client);
            return onSettled?.(data, err, vars, ctx, client);
          },
        }
      : {}),
  });
}

export function mut<TData, TVars = void, TContext = unknown>(
  mutationFn: (vars: TVars) => Promise<TData>,
  invalidate?: KeysOrFn<[TData, TVars, QueryClient]>,
  opts?: MutOpts<TData, TVars, TContext>,
): () => UseMutationResult<TData, Error, TVars, TContext> {
  return () => useMut(mutationFn, invalidate, opts);
}

export const pairMut = <A extends string, B extends string, T1, T2, TData, TContext = unknown>(
  k1: A,
  k2: B,
  fn: (a: T1, b: T2) => Promise<TData>,
  inv?: KeysOrFn<[TData, Record<A, T1> & Record<B, T2>, QueryClient]>,
  opts?: MutOpts<TData, Record<A, T1> & Record<B, T2>, TContext>,
) => mut((v: Record<A, T1> & Record<B, T2>) => fn(v[k1], v[k2]), inv, opts);

export const scopedMut =
  <TScope, TVars, TData, TContext = unknown>(
    fn: (scope: TScope, vars: TVars) => Promise<TData>,
    inv?: (scope: TScope) => KeysOrFn<[TData, TVars, QueryClient]>,
    opts?: (scope: SScope<TScope>) => MutOpts<TData, TVars, TContext>,
  ) =>
  (scope: TScope) =>
    useMut((vars: TVars) => fn(scope, vars), inv?.(scope), opts?.(scope));

type SScope<T> = T;

export const invMut =
  <S, TData, TVars = void, TContext = unknown>(
    fn: (vars: TVars) => Promise<TData>,
    inv: (scope: S) => KeysOrFn<[TData, TVars, QueryClient]>,
    opts?: (scope: S) => MutOpts<TData, TVars, TContext>,
  ) =>
  (scope: S) =>
    useMut(fn, inv(scope), opts?.(scope));

export const scopedPairMut =
  <S, A extends string, B extends string, T1, T2, TData>(
    k1: A,
    k2: B,
    fn: (a: T1, b: T2) => Promise<TData>,
    inv: (scope: S) => KeysOrFn<[TData, Record<A, T1> & Record<B, T2>, QueryClient]>,
  ) =>
  (scope: S) =>
    useMut((v: Record<A, T1> & Record<B, T2>) => fn(v[k1], v[k2]), inv(scope));

export const updateMut = <TInput, TData, TContext = unknown>(
  fn: (id: string, input: TInput, expectedUpdatedAt?: string) => Promise<TData>,
  inv?: KeysOrFn<[TData, { id: string; input: TInput; expectedUpdatedAt?: string }, QueryClient]>,
  opts?: MutOpts<TData, { id: string; input: TInput; expectedUpdatedAt?: string }, TContext>,
) =>
  mut<TData, { id: string; input: TInput; expectedUpdatedAt?: string }, TContext>(
    (v) => fn(v.id, v.input, v.expectedUpdatedAt),
    inv,
    opts,
  );

export const optimistic = <TCache, TVars, TData = unknown>(
  key: QueryKey | ((vars: TVars) => QueryKey),
  update: (old: TCache | undefined, vars: TVars) => TCache | undefined,
  extra?: Pick<MutOpts<TData, TVars, { prev: TCache | undefined }>, 'settle'> & {
    invalidateOnError?: boolean;
  },
): Pick<MutOpts<TData, TVars, { prev: TCache | undefined }>, 'onMutate' | 'onError' | 'settle'> => {
  const resolveKey = (vars: TVars) => (typeof key === 'function' ? key(vars) : key);
  return {
    onMutate: async (vars, client) => {
      const queryKey = resolveKey(vars);
      await client.cancelQueries({ queryKey });
      const prev = client.getQueryData<TCache>(queryKey);
      client.setQueryData<TCache>(queryKey, (old) => update(old, vars));
      return { prev };
    },
    onError: (_err, vars, ctx, client) => {
      const queryKey = resolveKey(vars);
      if (ctx?.prev !== undefined) client.setQueryData(queryKey, ctx.prev);
      if (extra?.invalidateOnError) void client.invalidateQueries({ queryKey });
    },
    ...(extra?.settle ? { settle: extra.settle } : {}),
  };
};

export function useDrainPages(query: {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  fetchNextPage: () => Promise<unknown>;
}): void {
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);
}
