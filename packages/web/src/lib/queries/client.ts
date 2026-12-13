import { QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import { ApiError } from '../orpc.js';

export const DEFAULT_MAX_DRAIN_PAGES = 10;

export type DrainState = {
  count: number;
  epoch: number;
  prevEnabled: boolean;
  prevResetKey: unknown;
};

export type DrainStatus = {
  capped: boolean;
  draining: boolean;
};

export function createDrainState(enabled: boolean, resetKey?: unknown): DrainState {
  return { count: 0, epoch: 0, prevEnabled: enabled, prevResetKey: resetKey };
}

export function reconcileDrainState(
  state: DrainState,
  enabled: boolean,
  resetKey?: unknown,
): { nextState: DrainState; reset: boolean } {
  const reset = state.prevEnabled !== enabled || !Object.is(state.prevResetKey, resetKey);
  if (!reset) return { nextState: state, reset: false };
  return {
    nextState: { count: 0, epoch: state.epoch + 1, prevEnabled: enabled, prevResetKey: resetKey },
    reset: true,
  };
}

export function getDrainStatus(params: {
  enabled: boolean;
  hasNextPage: boolean;
  isFetchNextPageError: boolean;
  pagesFetched: number;
  maxPages?: number;
}): DrainStatus {
  const limit = Math.max(0, params.maxPages ?? DEFAULT_MAX_DRAIN_PAGES);
  const activeMore = params.enabled && params.hasNextPage && !params.isFetchNextPageError;
  return {
    capped: activeMore && params.pagesFetched >= limit,
    draining: activeMore && params.pagesFetched < limit,
  };
}

export function shouldDrainNextPage(params: {
  enabled: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  pagesFetched: number;
  maxPages?: number;
}): boolean {
  return !params.isFetchingNextPage && getDrainStatus(params).draining;
}

function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1) return false;
  if (error instanceof ApiError) {
    if (error.retryable) return true;
    return error.status === 0 || error.status >= 500;
  }
  return true;
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: shouldRetryQuery, refetchOnWindowFocus: false, staleTime: 5_000, gcTime: 90_000 },
  },
});

export function useDrainPages(
  q: {
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    fetchNextPage: () => Promise<unknown>;
  },
  enabled = true,
  maxPages = DEFAULT_MAX_DRAIN_PAGES,
  resetKey?: unknown,
): DrainStatus {
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = q;
  const [drainState, setDrainState] = useState(() => createDrainState(enabled, resetKey));
  const { nextState, reset } = reconcileDrainState(drainState, enabled, resetKey);
  if (reset) setDrainState(nextState);

  const mountedRef = useRef(true);
  const trackerRef = useRef({ epoch: -1, started: 0, inFlight: false });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const tracker = trackerRef.current;
    if (tracker.epoch !== nextState.epoch) {
      tracker.epoch = nextState.epoch;
      tracker.started = 0;
      tracker.inFlight = false;
    }
    if (
      !tracker.inFlight &&
      shouldDrainNextPage({
        enabled,
        hasNextPage,
        isFetchingNextPage,
        isFetchNextPageError,
        pagesFetched: tracker.started,
        maxPages,
      })
    ) {
      tracker.started += 1;
      tracker.inFlight = true;
      const capturedEpoch = nextState.epoch;
      const finish = () => {
        if (trackerRef.current.epoch === capturedEpoch) trackerRef.current.inFlight = false;
        if (!mountedRef.current) return;
        setDrainState((prev) => (prev.epoch === capturedEpoch ? { ...prev, count: prev.count + 1 } : prev));
      };
      void Promise.resolve(fetchNextPage()).then(finish, finish);
    }
  }, [enabled, nextState.epoch, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage, maxPages]);

  return getDrainStatus({
    enabled,
    hasNextPage,
    isFetchNextPageError,
    pagesFetched: nextState.count,
    maxPages,
  });
}
