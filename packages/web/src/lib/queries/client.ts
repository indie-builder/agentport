import type { CursorPage } from '@agentport/shared';
import {
  type InfiniteData,
  type Query,
  QueryClient,
  useInfiniteQuery,
} from '@tanstack/react-query';
import { useEffect } from 'react';

export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 5_000 } },
});

export function useCursorList<
  TPage extends CursorPage<unknown>,
  TData = InfiniteData<TPage, string | undefined>,
>(o: {
  queryKey: readonly unknown[];
  queryFn: (cursor: string | undefined, signal: AbortSignal) => Promise<TPage>;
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
}) {
  return useInfiniteQuery({
    queryKey: o.queryKey,
    queryFn: ({ pageParam, signal }) => o.queryFn(pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last?.nextCursor ?? undefined,
    ...(o.enabled === undefined ? {} : { enabled: o.enabled }),
    ...(o.staleTime === undefined ? {} : { staleTime: o.staleTime }),
    ...(o.refetchInterval === undefined ? {} : { refetchInterval: o.refetchInterval }),
    ...(o.refetchIntervalInBackground === undefined
      ? {}
      : { refetchIntervalInBackground: o.refetchIntervalInBackground }),
    ...(o.select === undefined ? {} : { select: o.select }),
  });
}

export function useDrainPages(q: {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  fetchNextPage: () => Promise<unknown>;
}): void {
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = q;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);
}
