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

type UnknownRecord = Record<string, unknown>;
type EmptyRecord = Record<string, never>;
type SignalOption = { signal?: AbortSignal };
type IdParams = { id: string };
type AsyncFn<Arg, Result> = (arg: Arg) => Promise<Result>;
type QueryApiFn<Arg, Result> = (arg: Arg, options?: SignalOption) => Promise<Result>;
type ParamsBodyFn<Params, Body, Result> = AsyncFn<{ params: Params; body: Body }, Result>;
type PagedQueryArg<Query extends UnknownRecord> = { query: Query & { limit?: number; cursor?: string } };
type SuccessHandler<Data, Variables> =
  readonly QKey[] | ((client: QueryClient, data: Data, variables: Variables) => void);
type SettledHandler<Variables> = readonly QKey[] | ((client: QueryClient, variables: Variables) => void);
type MutationExtras<Variables> = {
  settled?: SettledHandler<Variables>;
  gcTime?: number;
  onError?: (error: Error, variables: Variables) => void;
};
type QueryOpts<Data, Selected = Data> = Omit<UseQueryOptions<Data, Error, Selected, QKey>, 'queryKey' | 'queryFn'>;
type InfiniteOpts<PageData extends CursorPage<unknown>, Selected = InfiniteData<PageData, string | undefined>> = Omit<
  UseInfiniteQueryOptions<PageData, Error, Selected, QKey, string | undefined>,
  'queryKey' | 'queryFn' | 'initialPageParam' | 'getNextPageParam'
>;
type ScopedKeysFn<Data, Variables> = (id: string) => SuccessHandler<Data, Variables>;
type WithParamKey<Key extends string, Body> = Record<Key, string> & Body;
type KeyedValue<ParamKey extends string, FieldKey extends string, Value> = WithParamKey<
  ParamKey,
  Record<FieldKey, Value>
>;

export type QKey = readonly unknown[];
export type CursorPages<T> = InfiniteData<CursorPage<T>, string | undefined>;
export type Opt<T> = { [K in keyof T]?: T[K] | undefined };
export type RunQuestionList = { items: PublicRunQuestion[] };

export const AGENTS_QUERY_KEY = ['agents'] as const;
export const AGENT_OPTIONS_QUERY_KEY = ['agent-options'] as const;
export const OVERVIEW_QUERY_KEY = ['overview'] as const;
export const SERVERS_QUERY_KEY = ['servers'] as const;
export const SKILLS_QUERY_KEY = ['skills'] as const;
export const RUNS_QUERY_KEY = ['runs'] as const;
export const [ST0, M1, M5] = [{ staleTime: 0 }, { staleTime: 60_000 }, { staleTime: 5 * 60_000 }] as const;

const createIdKey = (prefix: string) => (id: string) => [prefix, id] as const;
const createNullableIdKey = (prefix: string) => (id: string | null) => [prefix, id] as const;
const withSignal = (signal?: AbortSignal): SignalOption => (signal ? { signal } : {});
const definedOnly = <T extends UnknownRecord>(obj: T) =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined)) as {
    [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
  } & { [K in keyof T as undefined extends T[K] ? never : K]: T[K] };
const cursorQuery = <T extends UnknownRecord = EmptyRecord>(cursor: string | undefined, extra: T = {} as T) => ({
  ...extra,
  ...(cursor ? { cursor } : {}),
});
const pagedQuery = <T extends UnknownRecord = EmptyRecord>(
  limit: number,
  cursor: string | undefined,
  extra: T = {} as T,
) => ({
  ...(limit ? { limit } : {}),
  ...cursorQuery(cursor, extra),
});
const invalidateKeys = (client: QueryClient, ...keys: readonly QKey[]) => {
  for (const queryKey of keys) void client.invalidateQueries({ queryKey });
};
const mapCursorPages = <T>(
  data: CursorPages<T> | undefined,
  transform: (items: T[]) => T[],
): CursorPages<T> | undefined =>
  data && { ...data, pages: data.pages.map((page) => ({ ...page, items: transform(page.items) })) };
const flattenPages = <T>(data: CursorPages<T>) => data.pages.flatMap((page) => page.items ?? []);
const isRunActive = (item: { status: string }) => item.status === 'queued' || item.status === 'running';
const pollWhen =
  <T>(intervalMs: number, predicate: (data: T) => boolean) =>
  (query: { state: { data: T | undefined } }) =>
    query.state.data !== undefined && predicate(query.state.data) ? intervalMs : false;
const pollPagesWhen =
  <T>(intervalMs: number, predicate: (item: T) => boolean) =>
  (query: { state: { data: CursorPages<T> | undefined } }) =>
    query.state.data?.pages.some((page) => page.items.some(predicate)) ? intervalMs : false;
const versionedBody = <Body>({
  id,
  input,
  expectedUpdatedAt,
}: {
  id: string;
  input: Body;
  expectedUpdatedAt?: string;
}) => ({
  params: { id },
  body: { ...input, ...definedOnly({ expectedUpdatedAt }) },
});

const buildQueryOptions = <Data>(
  queryKey: QKey,
  queryFn: (ctx: { signal: AbortSignal }) => Promise<Data>,
  options?: QueryOpts<Data>,
) => queryOptions({ queryKey, queryFn, ...options });

const buildInfinitePageOptions = <PageData extends CursorPage<unknown>, Query extends UnknownRecord = EmptyRecord>(
  queryKey: QKey,
  fetcher: QueryApiFn<PagedQueryArg<Query>, PageData>,
  limit = 0,
  extra: Query = {} as Query,
  options?: { staleTime?: number },
) =>
  infiniteQueryOptions({
    queryKey,
    queryFn: ({ pageParam, signal }) => fetcher({ query: pagedQuery(limit, pageParam, extra) }, withSignal(signal)),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last?.nextCursor ?? undefined,
    ...options,
  });

const useQueryHook = <Data, Selected = Data>(
  queryKey: QKey,
  queryFn: (ctx: { signal: AbortSignal }) => Promise<Data>,
  options?: QueryOpts<Data, Selected>,
) => useQuery({ queryKey, queryFn, ...options });

const useNativeQuery = <Data>(
  key: QKey,
  path: string,
  {
    responseType,
    ...rest
  }: { enabled?: boolean; staleTime?: number; gcTime?: number; responseType?: 'json' | 'blob' | 'text' } = {},
) => useQueryHook(key, ({ signal }) => nativeRequest<Data>(path, { signal, ...definedOnly({ responseType }) }), rest);

const useCursorInfiniteQuery = <
  PageData extends CursorPage<unknown>,
  Selected = InfiniteData<PageData, string | undefined>,
>(
  queryKey: QKey,
  fetcher: (cursor: string | undefined, signal: AbortSignal) => Promise<PageData>,
  options?: InfiniteOpts<PageData, Selected>,
) =>
  useInfiniteQuery({
    ...options,
    queryKey,
    queryFn: ({ pageParam, signal }) => fetcher(pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last?.nextCursor ?? undefined,
  });

const usePagedQuery = <T>(
  key: QKey,
  fetcher: (cursor: string | undefined, signal: AbortSignal) => Promise<CursorPage<T>>,
  options?: Omit<InfiniteOpts<CursorPage<T>, { items: T[]; nextCursor: string | null }>, 'select'>,
) =>
  useCursorInfiniteQuery(key, fetcher, {
    ...options,
    select: (data) => ({
      items: data.pages.flatMap((page) => page.items),
      nextCursor: data.pages.at(-1)?.nextCursor ?? null,
    }),
  });

const usePageQuery = <
  PageData extends CursorPage<unknown>,
  Query extends UnknownRecord = EmptyRecord,
  Selected = InfiniteData<PageData, string | undefined>,
>(
  key: QKey,
  fetcher: QueryApiFn<PagedQueryArg<Query>, PageData>,
  limit: number,
  extra: Query = {} as Query,
  options?: InfiniteOpts<PageData, Selected>,
) =>
  useCursorInfiniteQuery(
    key,
    (cursor, signal) => fetcher({ query: pagedQuery(limit, cursor, extra) }, withSignal(signal)),
    options,
  );

const useIdPageQuery = <
  PageData extends CursorPage<unknown>,
  Query extends UnknownRecord = EmptyRecord,
  Selected = InfiniteData<PageData, string | undefined>,
>(
  key: QKey,
  id: string,
  fetcher: QueryApiFn<{ params: IdParams } & PagedQueryArg<Query>, PageData>,
  limit: number,
  extra: Query = {} as Query,
  options?: InfiniteOpts<PageData, Selected>,
) =>
  useCursorInfiniteQuery(
    key,
    (cursor, signal) => fetcher({ params: { id }, query: pagedQuery(limit, cursor, extra) }, withSignal(signal)),
    options,
  );

const buildSuccessOption = <Data, Variables>(client: QueryClient, onSuccess?: SuccessHandler<Data, Variables>) =>
  onSuccess === undefined
    ? {}
    : {
        onSuccess: (data: Data, variables: Variables) =>
          typeof onSuccess === 'function' ? onSuccess(client, data, variables) : invalidateKeys(client, ...onSuccess),
      };

const buildSettledOption = <Variables>(client: QueryClient, onSettled?: SettledHandler<Variables>) =>
  onSettled === undefined
    ? {}
    : {
        onSettled: (_data: unknown, _error: Error | null, variables: Variables) =>
          typeof onSettled === 'function' ? onSettled(client, variables) : invalidateKeys(client, ...onSettled),
      };

const useMutationHook = <Data, Variables = void>(
  mutationFn: AsyncFn<Variables, Data>,
  onSuccess?: SuccessHandler<Data, Variables>,
  extras?: MutationExtras<Variables>,
) => {
  const client = useQueryClient();
  return useMutation({
    mutationFn,
    ...definedOnly({ gcTime: extras?.gcTime, onError: extras?.onError }),
    ...buildSuccessOption(client, onSuccess),
    ...buildSettledOption(client, extras?.settled),
  });
};

const useOptimisticMutation = <Data, Variables, Cache>(
  mutationFn: AsyncFn<Variables, Data>,
  keyOf: QKey | ((variables: Variables) => QKey),
  patch: (old: Cache | undefined, variables: Variables) => Cache | undefined,
  options: {
    onSuccess?: SuccessHandler<Data, Variables>;
    onSettled?: SettledHandler<Variables>;
    invErr?: boolean;
  } = {},
) => {
  const client = useQueryClient();
  return useMutation({
    mutationFn,
    onMutate: async (variables: Variables) => {
      const queryKey = typeof keyOf === 'function' ? keyOf(variables) : keyOf;
      await client.cancelQueries({ queryKey });
      const prev = client.getQueryData<Cache>(queryKey);
      client.setQueryData<Cache>(queryKey, (old) => patch(old, variables));
      return { prev, queryKey };
    },
    onError: (_error, _variables, ctx) => {
      if (ctx?.prev !== undefined) client.setQueryData<Cache>(ctx.queryKey, ctx.prev);
      if (options.invErr && ctx) void client.invalidateQueries({ queryKey: ctx.queryKey });
    },
    ...buildSuccessOption(client, options.onSuccess),
    ...buildSettledOption(client, options.onSettled),
  });
};

const createOptimisticPagesMutation =
  <Data, Variables, Item>(
    mutationFn: AsyncFn<Variables, Data>,
    key: QKey,
    patch: (items: Item[], variables: Variables) => Item[],
    settled: readonly QKey[],
  ) =>
  () =>
    useOptimisticMutation<Data, Variables, CursorPages<Item>>(
      mutationFn,
      key,
      (old, variables) => mapCursorPages(old, (items) => patch(items, variables)),
      { onSettled: settled },
    );

const createIdQueryOptions =
  <Data>(keyOf: (id: string) => QKey, fetcher: QueryApiFn<{ params: IdParams }, Data>, options?: QueryOpts<Data>) =>
  (id: string) =>
    buildQueryOptions(keyOf(id), ({ signal }) => fetcher({ params: { id } }, withSignal(signal)), options);

const createSimpleQueryHook =
  <Data>(key: QKey, fetcher: (options?: SignalOption) => Promise<Data>, options?: QueryOpts<Data>) =>
  (enabled = true) =>
    useQueryHook(key, ({ signal }) => fetcher(withSignal(signal)), { ...options, enabled });

const createFlatPageQueryHook =
  <T>(
    key: QKey,
    fetcher: QueryApiFn<{ query: { cursor?: string; limit?: number } }, CursorPage<T>>,
    limit = 0,
    options?: Omit<InfiniteOpts<CursorPage<T>, T[]>, 'select'>,
  ) =>
  (enabled = true) =>
    usePageQuery(key, fetcher, limit, {}, { ...options, enabled, select: flattenPages });

const createIdFlatPageQueryHook =
  <T>(
    keyOf: (id: string) => QKey,
    fetcher: QueryApiFn<{ params: IdParams; query: { cursor?: string } }, CursorPage<T>>,
    options?: Omit<InfiniteOpts<CursorPage<T>, T[]>, 'select'>,
  ) =>
  (id: string) =>
    useIdPageQuery(keyOf(id), id, fetcher, 0, {}, { ...options, select: flattenPages });

const createIdQueryHook =
  <Data>(keyOf: (id: string) => QKey, fetcher: QueryApiFn<{ params: IdParams }, Data>, options?: QueryOpts<Data>) =>
  (id: string) =>
    useQueryHook(keyOf(id), ({ signal }) => fetcher({ params: { id } }, withSignal(signal)), options);

const createNullableParamQueryHook =
  <ParamKey extends string, Data>(
    paramKey: ParamKey,
    keyOf: (id: string) => QKey,
    fetcher: QueryApiFn<{ params: Record<ParamKey, string> }, Data>,
    options?: QueryOpts<Data>,
  ) =>
  (id: string | null, enabled = true) =>
    useQueryHook(
      keyOf(id ?? ''),
      ({ signal }) => fetcher({ params: keyValueRecord(paramKey, id ?? '') }, withSignal(signal)),
      {
        ...options,
        enabled: id !== null && enabled,
      },
    );

const keyValueRecord = <Key extends string, Value>(key: Key, value: Value) => ({ [key]: value }) as Record<Key, Value>;

const createScopedMutation =
  <Data, Variables>(buildFn: (id: string) => AsyncFn<Variables, Data>, keys?: ScopedKeysFn<Data, Variables>) =>
  (id: string) =>
    useMutationHook(buildFn(id), keys?.(id));

const createMutationHook =
  <Data, Variables = void>(
    mutationFn: AsyncFn<Variables, Data>,
    onSuccess?: SuccessHandler<Data, Variables>,
    extras?: MutationExtras<Variables>,
  ) =>
  () =>
    useMutationHook(mutationFn, onSuccess, extras);

const createBodyMutation = <Data, Body>(
  mutationFn: AsyncFn<{ body: Body }, Data>,
  onSuccess?: SuccessHandler<Data, Body>,
  extras?: MutationExtras<Body>,
) => createMutationHook((body: Body) => mutationFn({ body }), onSuccess, extras);

const createParamsMutation = <Params, Data>(
  mutationFn: AsyncFn<{ params: Params }, Data>,
  onSuccess?: SuccessHandler<Data, Params>,
  extras?: MutationExtras<Params>,
) => createMutationHook((params: Params) => mutationFn({ params }), onSuccess, extras);

const createParamMutation = <ParamKey extends string, Data>(
  paramKey: ParamKey,
  mutationFn: AsyncFn<{ params: Record<ParamKey, string> }, Data>,
  onSuccess?: SuccessHandler<Data, string>,
  extras?: MutationExtras<string>,
) => createMutationHook((value: string) => mutationFn({ params: keyValueRecord(paramKey, value) }), onSuccess, extras);

const createIdMutation = <Data>(
  mutationFn: AsyncFn<{ params: IdParams }, Data>,
  onSuccess?: SuccessHandler<Data, string>,
  extras?: MutationExtras<string>,
) => createParamMutation('id', mutationFn, onSuccess, extras);

const createWrapMutation = <FieldKey extends string, Value, Data>(
  fieldKey: FieldKey,
  mutationFn: AsyncFn<{ body: Record<FieldKey, Value> }, Data>,
  onSuccess?: SuccessHandler<Data, Value>,
) => createMutationHook((value: Value) => mutationFn({ body: keyValueRecord(fieldKey, value) }), onSuccess);

const createParamBodyMutation = <ParamKey extends string, ArgKey extends string, BodyKey extends string, Data, Body>(
  paramKey: ParamKey,
  argKey: ArgKey,
  bodyKey: BodyKey,
  mutationFn: ParamsBodyFn<Record<ParamKey, string>, Body, Data>,
  onSuccess?: SuccessHandler<Data, KeyedValue<ArgKey, BodyKey, Body>>,
  extras?: MutationExtras<KeyedValue<ArgKey, BodyKey, Body>>,
) =>
  createMutationHook(
    (variables: KeyedValue<ArgKey, BodyKey, Body>) =>
      mutationFn({
        params: keyValueRecord(paramKey, (variables as Record<ArgKey, string>)[argKey]),
        body: variables[bodyKey],
      }),
    onSuccess,
    extras,
  );

const createIdInputMutation = <Data, Body>(
  mutationFn: ParamsBodyFn<IdParams, Body, Data>,
  onSuccess?: SuccessHandler<Data, IdParams & { input: Body }>,
  extras?: MutationExtras<IdParams & { input: Body }>,
) => createParamBodyMutation('id', 'id', 'input', mutationFn, onSuccess, extras);

const createIdPatchMutation = <Data, Body>(
  mutationFn: ParamsBodyFn<IdParams, Body, Data>,
  onSuccess?: SuccessHandler<Data, IdParams & { patch: Body }>,
  extras?: MutationExtras<IdParams & { patch: Body }>,
) => createParamBodyMutation('id', 'id', 'patch', mutationFn, onSuccess, extras);

const createParamFieldMutation = <ParamKey extends string, FieldKey extends string, Value, Data>(
  paramKey: ParamKey,
  fieldKey: FieldKey,
  mutationFn: ParamsBodyFn<Record<ParamKey, string>, Record<FieldKey, Value>, Data>,
  onSuccess?: SuccessHandler<Data, KeyedValue<ParamKey, FieldKey, Value>>,
) =>
  createMutationHook(
    (variables: KeyedValue<ParamKey, FieldKey, Value>) =>
      mutationFn({
        params: keyValueRecord(paramKey, (variables as Record<ParamKey, string>)[paramKey]),
        body: keyValueRecord(fieldKey, variables[fieldKey]),
      }),
    onSuccess,
  );

const createAsIdBodyMutation = <ParamKey extends string, Body, Data>(
  paramKey: ParamKey,
  mutationFn: ParamsBodyFn<IdParams, Body, Data>,
  onSuccess?: SuccessHandler<Data, WithParamKey<ParamKey, Body>>,
  extras?: MutationExtras<WithParamKey<ParamKey, Body>>,
) =>
  createMutationHook(
    ({ [paramKey]: id, ...body }: WithParamKey<ParamKey, Body>) => mutationFn({ params: { id }, body: body as Body }),
    onSuccess,
    extras,
  );

const createTwoParamBodyMutation = <Param1 extends string, Param2 extends string, Body, Data>(
  param1: Param1,
  param2: Param2,
  mutationFn: ParamsBodyFn<Record<Param1, string> & Record<Param2, string>, Body, Data>,
  onSuccess?: SuccessHandler<Data, WithParamKey<Param1, WithParamKey<Param2, Body>>>,
) =>
  createMutationHook(
    ({ [param1]: firstParam, [param2]: secondParam, ...body }: WithParamKey<Param1, WithParamKey<Param2, Body>>) =>
      mutationFn({
        params: {
          ...keyValueRecord(param1, firstParam),
          ...keyValueRecord(param2, secondParam),
        } as Record<Param1, string> & Record<Param2, string>,
        body: body as Body,
      }),
    onSuccess,
  );

const createScopedBodyMutation = <Data, Body>(
  mutationFn: ParamsBodyFn<IdParams, Body, Data>,
  keys?: ScopedKeysFn<Data, Body>,
) => createScopedMutation((id) => (body: Body) => mutationFn({ params: { id }, body }), keys);

const createScopedFieldMutation = <FieldKey extends string, Value, Data>(
  fieldKey: FieldKey,
  mutationFn: ParamsBodyFn<IdParams, Record<FieldKey, Value>, Data>,
  keys?: ScopedKeysFn<Data, Value>,
) =>
  createScopedMutation(
    (id) => (value: Value) => mutationFn({ params: { id }, body: keyValueRecord(fieldKey, value) }),
    keys,
  );

const createScopedPatchMutation = <ParamKey extends string, Body, Data>(
  paramKey: ParamKey,
  mutationFn: ParamsBodyFn<Record<ParamKey, string>, Body, Data>,
  keys: ScopedKeysFn<Data, WithParamKey<ParamKey, { patch: Body }>>,
) =>
  createScopedMutation(
    () => (variables: WithParamKey<ParamKey, { patch: Body }>) =>
      mutationFn({
        params: keyValueRecord(paramKey, (variables as Record<ParamKey, string>)[paramKey]),
        body: variables.patch,
      }),
    keys,
  );

const createScopedParamFieldMutation = <ParamKey extends string, FieldKey extends string, Value, Data>(
  paramKey: ParamKey,
  fieldKey: FieldKey,
  mutationFn: ParamsBodyFn<Record<ParamKey, string>, Record<FieldKey, Value>, Data>,
  keys: ScopedKeysFn<Data, KeyedValue<ParamKey, FieldKey, Value>>,
) =>
  createScopedMutation(
    () => (variables: KeyedValue<ParamKey, FieldKey, Value>) =>
      mutationFn({
        params: keyValueRecord(paramKey, (variables as Record<ParamKey, string>)[paramKey]),
        body: keyValueRecord(fieldKey, variables[fieldKey]),
      }),
    keys,
  );

const createScopedParamMutation = <ParamKey extends string, Data>(
  paramKey: ParamKey,
  mutationFn: AsyncFn<{ params: Record<ParamKey, string> }, Data>,
  keys: ScopedKeysFn<Data, string>,
) => createScopedMutation(() => (value: string) => mutationFn({ params: keyValueRecord(paramKey, value) }), keys);

const createScopedIdParamMutation =
  <ParamKey extends string, Data>(
    paramKey: ParamKey,
    mutationFn: AsyncFn<{ params: IdParams & Record<ParamKey, string> }, Data>,
    keys: ScopedKeysFn<Data, string>,
    settle?: boolean,
  ) =>
  (id: string) =>
    useMutationHook(
      (value: string) => mutationFn({ params: { id, ...keyValueRecord(paramKey, value) } }),
      settle ? undefined : keys(id),
      settle ? { settled: keys(id) as readonly QKey[] } : undefined,
    );

const createScopedIdBodyMutation = <ParamKey extends string, Body, Data>(
  paramKey: ParamKey,
  mutationFn: ParamsBodyFn<IdParams & Record<ParamKey, string>, Body, Data>,
  keys?: ScopedKeysFn<Data, WithParamKey<ParamKey, Body>>,
) =>
  createScopedMutation(
    (id) =>
      ({ [paramKey]: paramValue, ...body }: WithParamKey<ParamKey, Body>) =>
        mutationFn({ params: { id, ...keyValueRecord(paramKey, paramValue) }, body: body as Body }),
    keys,
  );

// --- Run Questions ---
export function useRefetchWhenRunEnds(identity: string, active: boolean, queryKey: QueryKey): void {
  const client = useQueryClient();
  const prev = useRef({ identity, active });
  useEffect(() => {
    const wasActive = prev.current.identity === identity && prev.current.active;
    prev.current = { identity, active };
    if (identity && !active && wasActive)
      void client.cancelQueries({ queryKey }).then(() => client.invalidateQueries({ queryKey }));
  }, [identity, active, client, queryKey]);
}

const preferResolvedQuestion = (existing: PublicRunQuestion, incoming: PublicRunQuestion) =>
  existing.status !== 'pending' && incoming.status === 'pending' ? existing : incoming;

export const withRunQuestion = (
  items: PublicRunQuestion[] | undefined,
  question: PublicRunQuestion,
): PublicRunQuestion[] => {
  if (!items) return [question];
  const index = items.findIndex((item) => item.requestId === question.requestId);
  return items[index] ? items.with(index, preferResolvedQuestion(items[index], question)) : [...items, question];
};

export function useRunQuestionsBase(
  id: string,
  active: boolean,
  key: QKey,
  load: (signal?: AbortSignal) => Promise<RunQuestionList>,
  options: { enabled?: boolean; staleTime: number; poll?: boolean },
) {
  const client = useQueryClient();
  const { poll = active, ...rest } = options;
  useRefetchWhenRunEnds(id, active, key);
  return useQueryHook<RunQuestionList>(
    key,
    async ({ signal }) => ({
      items: (client.getQueryData<RunQuestionList>(key)?.items ?? []).reduce(
        (out, item) => {
          const index = out.findIndex((q) => q.requestId === item.requestId);
          if (out[index]) out[index] = preferResolvedQuestion(item, out[index]);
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
  send: (variables: { runId: string; requestId: string; response: PublicQuestionResponse }) => Promise<T>,
  keyOf: (runId: string) => QKey,
) =>
  useMutationHook(send, async (client, question) => {
    const queryKey = keyOf(question.runId);
    await client.cancelQueries({ queryKey });
    client.setQueryData<RunQuestionList>(queryKey, (prev) => ({ items: withRunQuestion(prev?.items, question) }));
  });

export {
  buildInfinitePageOptions as pageInfO,
  buildQueryOptions as qO,
  createAsIdBodyMutation as asIdBodyM,
  createBodyMutation as bodyM,
  createFlatPageQueryHook as flatQ,
  createIdFlatPageQueryHook as idFlatQ,
  createIdInputMutation as idInM,
  createIdKey as k,
  createIdMutation as idM,
  createIdPatchMutation as idPatM,
  createIdQueryHook as idQ,
  createIdQueryOptions as qOpt,
  createMutationHook as mut,
  createNullableIdKey as kn,
  createNullableParamQueryHook as nPQ,
  createOptimisticPagesMutation as optPagesM,
  createParamBodyMutation as pBM,
  createParamFieldMutation as pFieldM,
  createParamMutation as pM,
  createParamsMutation as paramsM,
  createScopedBodyMutation as sBodyM,
  createScopedFieldMutation as sFieldM,
  createScopedIdBodyMutation as sIdBodyM,
  createScopedIdParamMutation as sIdPM,
  createScopedParamFieldMutation as sPFieldM,
  createScopedParamMutation as sPM,
  createScopedPatchMutation as sPatchM,
  createSimpleQueryHook as sQ,
  createTwoParamBodyMutation as p2BodyM,
  createWrapMutation as wrapM,
  cursorQuery as cq,
  definedOnly as def,
  flattenPages as flat,
  invalidateKeys as inv,
  isRunActive as isActive,
  mapCursorPages as mapPages,
  pagedQuery as pg,
  pollPagesWhen as pollPages,
  pollWhen as poll,
  useCursorInfiniteQuery as useCur,
  useIdPageQuery as useIdPage,
  useMutationHook as useMut,
  useNativeQuery as useNat,
  useOptimisticMutation as useOptMut,
  usePagedQuery as usePaged,
  usePageQuery as usePage,
  useQueryHook as useQ,
  versionedBody as verBody,
  withSignal as sig,
};
