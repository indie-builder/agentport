import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import {
  ApiError,
  api,
  type ConversationDetail,
  type ConversationSearchOptions,
  type OutputShareList,
} from '../api.js';
import type { SharePreviewKind } from '../output-preview.js';
import { mut, pairMut, useCursor, useFlatCursor, useIdQ, useQ } from './client.js';
import { OVERVIEW_QUERY_KEY } from './platform.js';
import { runKeys } from './runs.js';

export const chatKeys = {
  conversations: (...ids: [] | [string | null]) => ['conversations', ...ids] as const,
  conversation: (id: string | null) => ['conversation', id] as const,
  outputs: (id: string | null) => ['conversation-outputs', id] as const,
  runOutputs: (id: string | null, runId: string) => ['run-outputs', id, runId] as const,
  outputContent: (id: string | null, runId: string | null, path: string | null) =>
    ['conversation-output-content', id, runId, path] as const,
  outputFile: (id: string | null, runId: string | null, path: string | null) =>
    ['conversation-output-file', id, runId, path] as const,
  outputBlob: (id: string | null, runId: string | null, path: string | null) =>
    ['conversation-output-blob', id, runId, path] as const,
  search: (o: ConversationSearchOptions) =>
    ['conversation-search', o.q ?? '', o.agentId ?? null, o.limit ?? 20, o.cursor ?? null] as const,
  outputShares: (conversationId: string | null, runId: string | null, path: string | null) =>
    ['output-shares', conversationId, runId, path] as const,
  outputSharesAll: ['output-shares'] as const,
  publicOutputShare: (shareId: string, token: string | null) =>
    ['public-output-share', shareId, token] as const,
  publicOutputSharePreview: (
    shareId: string,
    token: string,
    kind: Exclude<SharePreviewKind, 'none'>,
  ) => ['public-output-share-preview', shareId, token, kind] as const,
};

const k = chatKeys;
const hasTriple = (a: string | null, b: string | null, c: string | null) =>
  a !== null && b !== null && c !== null;

export const useConversations = (agentId: string | null) =>
  useFlatCursor(
    k.conversations(agentId),
    (c, s) =>
      api.conversations(
        { ...(agentId === null ? {} : { agentId }), ...(c === undefined ? {} : { cursor: c }) },
        s,
      ),
    { enabled: agentId !== null, staleTime: 0 },
  );

export const useConversation = (conversationId: string | null) =>
  useInfiniteQuery({
    queryKey: k.conversation(conversationId),
    queryFn: ({ pageParam, signal }) =>
      api.conversation(
        conversationId ?? '',
        { limit: 50, ...(pageParam === null ? {} : { cursor: pageParam }) },
        signal,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last?.nextCursor ?? undefined,
    enabled: conversationId !== null,
    staleTime: 0,
    refetchOnMount: 'always',
    select: (data): ConversationDetail => {
      const first = data.pages[0];
      if (!first) throw new Error('会话分页为空');
      return {
        conversation: first.conversation,
        messages: data.pages.toReversed().flatMap((page) => page.messages),
        runMetrics: data.pages.flatMap((page) => page.runMetrics),
        nextCursor: data.pages.at(-1)?.nextCursor ?? null,
      };
    },
  });

export const useConversationOutputs = (
  conversationId: string | null,
  runId: string | null = null,
) =>
  useCursor(
    runId === null ? k.outputs(conversationId) : k.runOutputs(conversationId, runId),
    (c, s) =>
      api.outputs(
        conversationId ?? '',
        {
          limit: 50,
          ...(runId === null ? {} : { runId }),
          ...(c === undefined ? {} : { cursor: c }),
        },
        s,
      ),
    {
      enabled: conversationId !== null,
      staleTime: 0,
      select: (data) => ({
        items: data.pages.flatMap((page) => page.items),
        nextCursor: data.pages.at(-1)?.nextCursor ?? null,
      }),
    },
  );

const useOutputQ = <T>(
  key: readonly unknown[],
  cId: string | null,
  rId: string | null,
  path: string | null,
  fn: (s: AbortSignal) => Promise<T>,
  enabled = true,
  staleTime = 5 * 60_000,
) =>
  useQ(key, ({ signal }) => fn(signal), {
    enabled: hasTriple(cId, rId, path) && enabled,
    staleTime,
  });

export const useOutputContent = (cId: string | null, rId: string | null, path: string | null) =>
  useOutputQ(k.outputContent(cId, rId, path), cId, rId, path, (s) =>
    api.outputContent(cId ?? '', rId ?? '', path ?? '', s),
  );
export const useOutputFile = (
  cId: string | null,
  rId: string | null,
  path: string | null,
  enabled: boolean,
) =>
  useOutputQ(
    k.outputFile(cId, rId, path),
    cId,
    rId,
    path,
    (s) => api.outputFile(cId ?? '', rId ?? '', path ?? '', s),
    enabled,
  );
export const useOutputBlob = (
  cId: string | null,
  rId: string | null,
  path: string | null,
  enabled: boolean,
) =>
  useOutputQ(
    k.outputBlob(cId, rId, path),
    cId,
    rId,
    path,
    (s) => api.outputBlob(cId ?? '', rId ?? '', path ?? '', s),
    enabled,
  );
export const useOutputShares = (cId: string | null, rId: string | null, path: string | null) =>
  useOutputQ(
    k.outputShares(cId, rId, path),
    cId,
    rId,
    path,
    (s) => api.outputShares(cId ?? '', { runId: rId ?? '', path: path ?? '' }, s),
    true,
    0,
  );

export const useCreateOutputShare = mut(
  (i: { conversationId: string; runId: string; path: string }) =>
    api.createOutputShare(i.conversationId, { runId: i.runId, path: i.path }),
  (share, i, client) => {
    const key = k.outputShares(i.conversationId, i.runId, i.path);
    client.setQueryData<OutputShareList>(key, (o) => ({
      items: [share, ...(o?.items ?? []).filter((item) => item.id !== share.id)],
    }));
    return [key];
  },
);
export const useRevokeOutputShare = mut(api.revokeOutputShare, [k.outputSharesAll]);
export const useBranchConversation = mut(
  ({ id, fromMessageId }: { id: string; fromMessageId?: string }) =>
    api.branchConversation(id, fromMessageId),
  [k.conversations()],
);
export const useRenameConversation = pairMut('id', 'title', api.renameConversation, (_c, i) => [
  k.conversations(),
  k.conversation(i.id),
]);
export const useDeleteConversation = mut(api.deleteConversation, (_d, id) => [
  k.conversations(),
  k.conversation(id),
  runKeys.all,
  OVERVIEW_QUERY_KEY,
]);

export function useConversationSearch(q: string, enabled: boolean, limit = 20) {
  const client = useQueryClient();
  const queryKey = useMemo(() => k.search({ ...(q ? { q } : {}), limit }), [q, limit]);
  const prev = useRef(queryKey);
  useEffect(() => {
    if (prev.current === queryKey) return;
    const old = prev.current;
    prev.current = queryKey;
    void client.cancelQueries({ queryKey: old });
  }, [client, queryKey]);

  return useCursor(
    queryKey,
    (c, s) =>
      api.searchConversations(
        { ...(q ? { q } : {}), limit, ...(c === undefined ? {} : { cursor: c }) },
        s,
      ),
    { enabled, staleTime: 0 },
  );
}

export function usePublicOutputShare(shareId: string, token: string | null) {
  const query = useIdQ(
    k.publicOutputShare(shareId, token),
    token,
    (t) => api.publicOutputShare(shareId, t),
    {
      retry: false,
      staleTime: 0,
      gcTime: 0,
    },
  );
  return {
    ...query,
    isInvalid:
      token === null ||
      (query.isError && query.error instanceof ApiError && query.error.status === 404),
  };
}

type PublicOutputSharePreviewData =
  | { kind: 'blob'; blob: Blob }
  | { kind: 'text'; content: string };

export const usePublicOutputSharePreview = (
  shareId: string,
  token: string,
  kind: Exclude<SharePreviewKind, 'none'>,
) =>
  useQ<PublicOutputSharePreviewData>(
    k.publicOutputSharePreview(shareId, token, kind),
    async () =>
      kind === 'image' || kind === 'pdf'
        ? { kind: 'blob', blob: await api.publicOutputShareDownload(shareId, token) }
        : { kind: 'text', content: (await api.publicOutputShareContent(shareId, token)).content },
    { retry: false, staleTime: 0, gcTime: 0 },
  );
