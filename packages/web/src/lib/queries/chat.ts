import type { PublicQuestionResponse, PublicRunQuestion } from '@agentport/shared';
import {
  type QueryClient,
  type QueryKey,
  queryOptions,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import {
  ApiError,
  api,
  type ConversationDetail,
  type ConversationSearchOptions,
  type OutputShareList,
  type RunDetail,
  type RunList,
  type RunQuery,
  type SubmitRunFeedback,
} from '../api.js';
import type { SharePreviewKind } from '../output-preview.js';
import {
  argQ,
  mut,
  OVERVIEW_QUERY_KEY,
  pairMut,
  useCursor,
  useFlatCursor,
  useIdQ,
  useQ,
} from './client.js';

// run-questions shared helpers
export function useRefetchWhenRunEnds(identity: string, active: boolean, queryKey: QueryKey): void {
  const client = useQueryClient();
  const previous = useRef({ identity, active });
  useEffect(() => {
    const wasActive = previous.current.identity === identity && previous.current.active;
    previous.current = { identity, active };
    if (!identity || active || !wasActive) return;
    void client.cancelQueries({ queryKey }).then(() => client.invalidateQueries({ queryKey }));
  }, [identity, active, client, queryKey]);
}

const mergeRunQuestion = (previous: PublicRunQuestion, incoming: PublicRunQuestion) =>
  previous.status !== 'pending' && incoming.status === 'pending' ? previous : incoming;

export function withRunQuestion(
  items: PublicRunQuestion[] | undefined,
  question: PublicRunQuestion,
): PublicRunQuestion[] {
  if (items === undefined) return [question];
  const index = items.findIndex((item) => item.requestId === question.requestId);
  if (index < 0) return [...items, question];
  const current = items[index];
  return current === undefined ? items : items.with(index, mergeRunQuestion(current, question));
}

export function mergeRunQuestions(
  previous: PublicRunQuestion[] | undefined,
  incoming: PublicRunQuestion[],
): PublicRunQuestion[] {
  const merged = [...incoming];
  for (const item of previous ?? []) {
    const index = merged.findIndex((q) => q.requestId === item.requestId);
    if (index < 0) merged.push(item);
    else {
      const current = merged[index];
      if (current !== undefined) merged[index] = mergeRunQuestion(item, current);
    }
  }
  return merged;
}

export async function applyRunQuestion(
  client: QueryClient,
  queryKey: QueryKey,
  question: PublicRunQuestion,
): Promise<void> {
  await client.cancelQueries({ queryKey });
  client.setQueryData<{ items: PublicRunQuestion[] }>(queryKey, (prev) => ({
    items: withRunQuestion(prev?.items, question),
  }));
}

// runs
export const runKeys = {
  all: ['runs'] as const,
  list: (q: RunQuery = {}) =>
    [
      'runs',
      q.agentId ?? null,
      q.status ?? null,
      q.trigger ?? null,
      q.since ?? null,
      q.limit ?? 50,
    ] as const,
  detail: (runId: string) => ['run', runId] as const,
  approvals: (runId: string | null) => ['run-approvals', runId] as const,
  feedback: (runId: string) => ['run-feedback', runId] as const,
  feedbackAll: ['run-feedback'] as const,
  questions: (runId: string) => ['run-questions', runId] as const,
};

export interface RunQuestionList {
  items: PublicRunQuestion[];
}
export const runQuestionsQueryKey = (runId: string) => runKeys.questions(runId);

export const useRuns = (query: RunQuery = {}, enabled = true) =>
  useCursor<RunList>(
    runKeys.list(query),
    (c, s) => api.runs({ ...query, ...(c === undefined ? {} : { cursor: c }) }, s),
    {
      enabled,
      staleTime: 5_000,
      refetchInterval: (q) =>
        q.state.data?.pages.some((p) =>
          p.items.some((r) => r.status === 'queued' || r.status === 'running'),
        )
          ? 5_000
          : false,
    },
  );

export const runQuery = (runId: string) =>
  queryOptions<RunDetail>({
    queryKey: runKeys.detail(runId),
    queryFn: ({ signal }) => api.run(runId, signal),
    staleTime: 5_000,
  });

export const useRun = (runId: string, poll = true) =>
  useQuery({
    ...runQuery(runId),
    refetchInterval: (q) =>
      poll && (q.state.data?.run.status === 'running' || q.state.data?.run.status === 'queued')
        ? 2_000
        : false,
  });

export function useRunApprovals(runId: string | null, active = true) {
  const queryKey = useMemo(() => runKeys.approvals(runId), [runId]);
  useRefetchWhenRunEnds(runId ?? '', active, queryKey);
  return useIdQ(queryKey, runId, api.runApprovals, { refetchInterval: active ? 2_000 : false });
}

export const useApproveRun = pairMut('runId', 'approvalId', api.approveRun, (_d, i) => [
  runKeys.approvals(i.runId),
]);
export const useDenyRun = pairMut('runId', 'approvalId', api.denyRun, (_d, i) => [
  runKeys.approvals(i.runId),
]);
export const useCancelRun = mut(api.cancelRun, (_d, id) => [runKeys.detail(id), runKeys.all]);
export const useRunFeedback = argQ(runKeys.feedback, api.runFeedback, { staleTime: 5_000 });
export const useSubmitRunFeedback = mut(
  ({ runId, ...body }: { runId: string } & SubmitRunFeedback) => api.submitRunFeedback(runId, body),
  (_f, i) => [runKeys.feedback(i.runId)],
);

export function useRunQuestions(runId: string | null, active = true) {
  const client = useQueryClient();
  const queryKey = useMemo(() => runKeys.questions(runId ?? ''), [runId]);
  useRefetchWhenRunEnds(runId ?? '', active, queryKey);
  return useIdQ(
    queryKey,
    runId,
    async (id) => ({
      items: mergeRunQuestions(
        client.getQueryData<RunQuestionList>(queryKey)?.items,
        (await api.runQuestions(id)).items,
      ),
    }),
    { staleTime: 5_000, refetchInterval: active ? 2_000 : false },
  );
}

export const useRespondToQuestion = mut(
  (i: { runId: string; requestId: string; response: PublicQuestionResponse }) =>
    api.respondToQuestion(i.runId, i.requestId, i.response),
  undefined,
  { onSuccess: (q, _v, _c, client) => applyRunQuestion(client, runKeys.questions(q.runId), q) },
);

export const useRerun = mut(api.sendChat, [runKeys.all]);

// chat & outputs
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
        items: data.pages.flatMap((p) => p.items),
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
    { retry: false, staleTime: 0, gcTime: 0 },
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
