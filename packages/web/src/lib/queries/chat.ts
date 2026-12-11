import type { ConversationDetail, OutputContent } from '@agentport/shared';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';

import { api, ApiError } from '../api.js';
import { type ApiClient, rpc } from '../orpc.js';
import type { SharePreviewKind } from '../output-preview.js';
import * as F from './_factory.js';

export const chatKeys = {
  conversations: (...ids: [] | [string | null]) => ['conversations', ...ids] as const,
  conversation: F.kn('conversation'),
  outputs: F.kn('conversation-outputs'),
  runOutputs: (id: string | null, r: string) => ['run-outputs', id, r] as const,
  outputShares: (c: string | null, r: string | null, p: string | null) => ['output-shares', c, r, p] as const,
  outputSharesAll: ['output-shares'] as const,
};

type OutputShareList = Awaited<ReturnType<ApiClient['outputShares']['list']>>;
const ch = rpc.chat;
const enc = encodeURIComponent;
const outPath = (id: string | null, r: string | null, p: string | null, kind: 'content' | 'download') =>
  `/conversations/${id ?? ''}/outputs/${enc(r ?? '')}/${kind}?path=${enc(p ?? '')}`;
const pubOpts = { retry: false, staleTime: 0, gcTime: 0 } as const;
const hasAll = (a: string | null, b: string | null, c: string | null) => a !== null && b !== null && c !== null;

export const useConversations = (agentId: string | null) =>
  F.usePage(chatKeys.conversations(agentId), ch.listConversations, 0, agentId ? { agentId } : {}, {
    enabled: agentId !== null,
    staleTime: 0,
    select: F.flat,
  });
export const useConversation = (id: string | null) =>
  useInfiniteQuery({
    queryKey: chatKeys.conversation(id),
    queryFn: ({ pageParam, signal }) =>
      ch.conversation({ params: { id: id ?? '' }, query: F.pg(50, pageParam ?? undefined) }, F.sig(signal)),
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
    (c, s) => ch.listOutputs({ params: { id: id ?? '' }, query: F.pg(50, c, runId ? { runId } : {}) }, F.sig(s)),
    { enabled: id !== null, staleTime: 0 },
  );
export const useOutputContent = (id: string | null, r: string | null, p: string | null) =>
  F.useNat<OutputContent>(['conversation-output-content', id, r, p], outPath(id, r, p, 'content'), {
    enabled: hasAll(id, r, p),
    ...F.M5,
  });
export const useOutputFile = (id: string | null, r: string | null, p: string | null, enabled: boolean) =>
  F.useQ(
    ['conversation-output-file', id, r, p],
    ({ signal }) => ch.output({ params: { id: id ?? '', runId: r ?? '' }, query: { path: p ?? '' } }, F.sig(signal)),
    { enabled: hasAll(id, r, p) && enabled, ...F.M5 },
  );
export const useOutputBlob = (id: string | null, r: string | null, p: string | null, enabled: boolean) =>
  F.useNat<Blob>(['conversation-output-blob', id, r, p], outPath(id, r, p, 'download'), {
    enabled: hasAll(id, r, p) && enabled,
    ...F.M5,
    responseType: 'blob',
  });
export const useOutputShares = (id: string | null, r: string | null, p: string | null) =>
  F.useQ(
    chatKeys.outputShares(id, r, p),
    ({ signal }) =>
      rpc.outputShares.list({ params: { id: id ?? '' }, query: { runId: r ?? '', path: p ?? '' } }, F.sig(signal)),
    { enabled: hasAll(id, r, p), staleTime: 0 },
  );
export const useCreateOutputShare = F.asIdBodyM('conversationId', rpc.outputShares.create, (c, share, v) => {
  const key = chatKeys.outputShares(v.conversationId, v.runId, v.path);
  c.setQueryData<OutputShareList>(key, (o) => ({
    items: [share, ...(o?.items ?? []).filter((x) => x.id !== share.id)],
  }));
  F.inv(c, key);
});
export const useRevokeOutputShare = F.idM(rpc.outputShares.revoke, [chatKeys.outputSharesAll]);
export const useBranchConversation = F.mut(
  ({ id, fromMessageId }: { id: string; fromMessageId?: string }) =>
    ch.branchConversation({ params: { id }, body: F.def({ fromMessageId }) }),
  [chatKeys.conversations()],
);
export const useRenameConversation = F.pFieldM('id', 'title', ch.renameConversation, (c, _, v) =>
  F.inv(c, chatKeys.conversations(), chatKeys.conversation(v.id)),
);
export const useDeleteConversation = F.idM(ch.deleteConversation, (c, _, id) =>
  F.inv(c, chatKeys.conversations(), chatKeys.conversation(id), F.RUNS_QUERY_KEY, F.OVERVIEW_QUERY_KEY),
);
export function useConversationSearch(q: string, enabled: boolean, limit = 20) {
  const client = useQueryClient();
  const key = useMemo(() => ['conversation-search', q, null, limit, null] as const, [q, limit]);
  const prev = useRef(key);
  useEffect(() => {
    if (prev.current !== key) {
      void client.cancelQueries({ queryKey: prev.current });
      prev.current = key;
    }
  }, [client, key]);
  return F.usePage(key, ch.searchConversations, limit, q ? { q } : {}, { enabled, staleTime: 0 });
}
export function usePublicOutputShare(id: string, token: string | null) {
  const q = F.useQ(['public-output-share', id, token], () => api.publicOutputShare(id, token ?? ''), {
    ...pubOpts,
    enabled: token !== null,
  });
  return { ...q, isInvalid: token === null || (q.isError && q.error instanceof ApiError && q.error.status === 404) };
}
export const usePublicOutputSharePreview = (id: string, token: string, kind: Exclude<SharePreviewKind, 'none'>) =>
  F.useQ<{ kind: 'blob'; blob: Blob } | { kind: 'text'; content: string }>(
    ['public-output-share-preview', id, token, kind],
    async () =>
      kind === 'image' || kind === 'pdf'
        ? { kind: 'blob', blob: await api.publicOutputShareDownload(id, token) }
        : { kind: 'text', content: (await api.publicOutputShareContent(id, token)).content },
    pubOpts,
  );
