import type { OutputContent } from '@agentport/shared';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import {
  ApiError,
  api,
  type ConversationDetail,
  type ConversationSearchOptions,
  nativeRequest,
  type OutputShareList,
} from '../api.js';
import { rpc } from '../orpc.js';
import type { SharePreviewKind } from '../output-preview.js';
import * as F from './_factory.js';
import { useCursorList } from './client.js';

export const chatKeys = {
  conversations: (...ids: [] | [string | null]) => ['conversations', ...ids] as const,
  conversation: F.kn('conversation'),
  outputs: F.kn('conversation-outputs'),
  runOutputs: (id: string | null, r: string) => ['run-outputs', id, r] as const,
  outputContent: (id: string | null, r: string | null, p: string | null) =>
    ['conversation-output-content', id, r, p] as const,
  outputFile: (id: string | null, r: string | null, p: string | null) =>
    ['conversation-output-file', id, r, p] as const,
  outputBlob: (id: string | null, r: string | null, p: string | null) =>
    ['conversation-output-blob', id, r, p] as const,
  search: (o: ConversationSearchOptions) =>
    ['conversation-search', o.q ?? '', o.agentId ?? null, o.limit ?? 20, o.cursor ?? null] as const,
  outputShares: (c: string | null, r: string | null, p: string | null) =>
    ['output-shares', c, r, p] as const,
  outputSharesAll: ['output-shares'] as const,
  publicOutputShare: (id: string, t: string | null) => ['public-output-share', id, t] as const,
  publicOutputSharePreview: (id: string, t: string, k: Exclude<SharePreviewKind, 'none'>) =>
    ['public-output-share-preview', id, t, k] as const,
};

const ch = rpc.chat;
const enc = encodeURIComponent;
const M5 = 5 * 60_000;

export const useConversations = (agentId: string | null) =>
  F.useFlat(
    chatKeys.conversations(agentId),
    (c, s) =>
      ch.listConversations(
        { query: { ...(agentId ? { agentId } : {}), ...(c ? { cursor: c } : {}) } },
        F.sig(s),
      ),
    { enabled: agentId !== null, staleTime: 0 },
  );
export const useConversation = (id: string | null) =>
  useInfiniteQuery({
    queryKey: chatKeys.conversation(id),
    queryFn: ({ pageParam, signal }) =>
      ch.conversation(
        { params: { id: id ?? '' }, query: F.pg(50, pageParam ?? undefined) },
        F.sig(signal),
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last?.nextCursor ?? undefined,
    enabled: id !== null,
    staleTime: 0,
    refetchOnMount: 'always',
    select: (d): ConversationDetail => {
      const first = d.pages[0];
      if (!first) throw new Error('会话分页为空');
      return {
        conversation: first.conversation,
        messages: d.pages.toReversed().flatMap((p) => p.messages),
        runMetrics: d.pages.flatMap((p) => p.runMetrics),
        nextCursor: d.pages.at(-1)?.nextCursor ?? null,
      };
    },
  });
export const useConversationOutputs = (id: string | null, runId: string | null = null) =>
  F.usePaged(
    runId === null ? chatKeys.outputs(id) : chatKeys.runOutputs(id, runId),
    (c, s) =>
      ch.listOutputs(
        { params: { id: id ?? '' }, query: F.pg(50, c, runId ? { runId } : {}) },
        F.sig(s),
      ),
    { enabled: id !== null, staleTime: 0 },
  );
export const useOutputContent = (id: string | null, r: string | null, p: string | null) =>
  F.useQ(
    chatKeys.outputContent(id, r, p),
    ({ signal }) =>
      nativeRequest<OutputContent>(
        `/conversations/${id ?? ''}/outputs/${enc(r ?? '')}/content?path=${enc(p ?? '')}`,
        { signal },
      ),
    { enabled: id !== null && r !== null && p !== null, staleTime: M5 },
  );
export const useOutputFile = (
  id: string | null,
  r: string | null,
  p: string | null,
  enabled: boolean,
) =>
  F.useQ(
    chatKeys.outputFile(id, r, p),
    ({ signal }) =>
      ch.output(
        { params: { id: id ?? '', runId: r ?? '' }, query: { path: p ?? '' } },
        F.sig(signal),
      ),
    { enabled: id !== null && r !== null && p !== null && enabled, staleTime: M5 },
  );
export const useOutputBlob = (
  id: string | null,
  r: string | null,
  p: string | null,
  enabled: boolean,
) =>
  F.useQ(
    chatKeys.outputBlob(id, r, p),
    ({ signal }) =>
      nativeRequest<Blob>(
        `/conversations/${id ?? ''}/outputs/${enc(r ?? '')}/download?path=${enc(p ?? '')}`,
        { signal, responseType: 'blob' },
      ),
    { enabled: id !== null && r !== null && p !== null && enabled, staleTime: M5 },
  );
export const useOutputShares = (id: string | null, r: string | null, p: string | null) =>
  F.useQ(
    chatKeys.outputShares(id, r, p),
    ({ signal }) =>
      rpc.outputShares.list(
        { params: { id: id ?? '' }, query: { runId: r ?? '', path: p ?? '' } },
        F.sig(signal),
      ),
    { enabled: id !== null && r !== null && p !== null, staleTime: 0 },
  );
export const useCreateOutputShare = F.mut(
  (v: { conversationId: string; runId: string; path: string }) =>
    rpc.outputShares.create({
      params: { id: v.conversationId },
      body: { runId: v.runId, path: v.path },
    }),
  (c, share, v) => {
    const key = chatKeys.outputShares(v.conversationId, v.runId, v.path);
    c.setQueryData<OutputShareList>(key, (o) => ({
      items: [share, ...(o?.items ?? []).filter((x) => x.id !== share.id)],
    }));
    F.inv(c, key);
  },
);
export const useRevokeOutputShare = F.idM(rpc.outputShares.revoke, [chatKeys.outputSharesAll]);
export const useBranchConversation = F.mut(
  ({ id, fromMessageId }: { id: string; fromMessageId?: string }) =>
    ch.branchConversation({ params: { id }, body: fromMessageId ? { fromMessageId } : {} }),
  [chatKeys.conversations()],
);
export const useRenameConversation = F.pFieldM('id', 'title', ch.renameConversation, (c, _, v) =>
  F.inv(c, chatKeys.conversations(), chatKeys.conversation(v.id)),
);
export const useDeleteConversation = F.idM(ch.deleteConversation, (c, _, id) =>
  F.inv(
    c,
    chatKeys.conversations(),
    chatKeys.conversation(id),
    F.RUNS_QUERY_KEY,
    F.OVERVIEW_QUERY_KEY,
  ),
);
export function useConversationSearch(q: string, enabled: boolean, limit = 20) {
  const client = useQueryClient();
  const queryKey = useMemo(() => chatKeys.search({ ...(q ? { q } : {}), limit }), [q, limit]);
  const prev = useRef(queryKey);
  useEffect(() => {
    if (prev.current === queryKey) return;
    const old = prev.current;
    prev.current = queryKey;
    void client.cancelQueries({ queryKey: old });
  }, [client, queryKey]);
  return useCursorList({
    queryKey,
    queryFn: (c, s) => ch.searchConversations({ query: F.pg(limit, c, q ? { q } : {}) }, F.sig(s)),
    enabled,
    staleTime: 0,
  });
}
export function usePublicOutputShare(shareId: string, token: string | null) {
  const query = F.useQ(
    chatKeys.publicOutputShare(shareId, token),
    () => api.publicOutputShare(shareId, token ?? ''),
    { enabled: token !== null, retry: false, staleTime: 0, gcTime: 0 },
  );
  return {
    ...query,
    isInvalid:
      token === null ||
      (query.isError && query.error instanceof ApiError && query.error.status === 404),
  };
}
export const usePublicOutputSharePreview = (
  id: string,
  token: string,
  kind: Exclude<SharePreviewKind, 'none'>,
) =>
  F.useQ<{ kind: 'blob'; blob: Blob } | { kind: 'text'; content: string }>(
    chatKeys.publicOutputSharePreview(id, token, kind),
    async () =>
      kind === 'image' || kind === 'pdf'
        ? { kind: 'blob', blob: await api.publicOutputShareDownload(id, token) }
        : { kind: 'text', content: (await api.publicOutputShareContent(id, token)).content },
    { retry: false, staleTime: 0, gcTime: 0 },
  );
