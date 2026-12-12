import type * as S from '@agentport/shared';
import { infiniteQueryOptions, type QueryClient } from '@tanstack/react-query';

import { api } from '../api.js';
import { mergeChannelMessages } from '../channel-state.js';
import { type ApiClient, rpc } from '../orpc.js';
import * as F from './_factory.js';

type AG = ApiClient['agents'];
type RunQuery = Omit<Parameters<ApiClient['runs']['list']>[0]['query'], 'limit'> & { limit?: number };

export const CHANNEL_MESSAGES_PAGE_SIZE = 200;
const S15 = { staleTime: 15_000 } as const;
const H10 = { refetchInterval: 10_000, staleTime: 0 } as const;

// --- Agents ---
export const agentsQuery = F.qO(F.AGENTS_QUERY_KEY, ({ signal }) => rpc.agents.reference({}, F.sig(signal)));
export const agentDetailQuery = (id: string, enabled = true) =>
  F.qO(['agent-detail', id] as const, ({ signal }) => rpc.agents.get({ params: { id } }, F.sig(signal)), {
    enabled,
    staleTime: 0,
  });
export const agentAccessQuery = F.qOpt(F.k('agent-access'), rpc.agents.access, F.ST0);
export const agentTagsQuery = F.qO(['agent-tags'] as const, () => rpc.agents.tags({}));
export const agentsBrowseInfiniteQuery = (filters: Omit<Parameters<AG['list']>[0]['query'], 'cursor' | 'limit'>) =>
  infiniteQueryOptions({
    queryKey: [...F.AGENTS_QUERY_KEY, 'list', filters] as const,
    queryFn: ({ pageParam, signal }) => rpc.agents.list({ query: F.pg(0, pageParam, filters) }, F.sig(signal)),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last?.nextCursor ?? undefined,
  });

// --- Chat ---
export const chatKeys = {
  conversations: (...ids: [] | [string | null]) => ['conversations', ...ids] as const,
  conversation: F.kn('conversation'),
  outputs: F.kn('conversation-outputs'),
  runOutputs: (id: string | null, r: string) => ['run-outputs', id, r] as const,
  outputShares: (c: string | null, r: string | null, p: string | null) => ['output-shares', c, r, p] as const,
  outputSharesAll: ['output-shares'] as const,
};
export const conversationsInfiniteQuery = (agentId: string | null) =>
  infiniteQueryOptions({
    queryKey: chatKeys.conversations(agentId),
    queryFn: ({ pageParam, signal }) =>
      rpc.chat.listConversations({ query: F.pg(0, pageParam, agentId ? { agentId } : {}) }, F.sig(signal)),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last?.nextCursor ?? undefined,
    staleTime: 0,
  });
export const conversationInfiniteQuery = (id: string | null) =>
  infiniteQueryOptions({
    queryKey: chatKeys.conversation(id),
    queryFn: ({ pageParam, signal }) =>
      rpc.chat.conversation({ params: { id: id ?? '' }, query: F.pg(50, pageParam ?? undefined) }, F.sig(signal)),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last?.nextCursor ?? undefined,
    staleTime: 0,
  });

// --- Runs ---
export const runsInfiniteQuery = (q: RunQuery = {}) =>
  infiniteQueryOptions({
    queryKey: ['runs', q.agentId ?? null, q.status ?? null, q.trigger ?? null, q.since ?? null, q.limit ?? 50] as const,
    queryFn: ({ pageParam, signal }) => rpc.runs.list({ query: F.pg(0, pageParam, q) }, F.sig(signal)),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last?.nextCursor ?? undefined,
    staleTime: 5_000,
  });
export const runQuery = F.qOpt(F.k('run'), rpc.runs.detail, { staleTime: 5_000 });
export const runApprovalsQuery = (runId: string) =>
  F.qO(['run-approvals', runId] as const, () => rpc.runs.approvals({ params: { id: runId } }));

// --- Knowledge ---
export const knowledgeBaseQuery = F.qOpt(
  (id: string) => ['knowledge', 'base', id] as const,
  rpc.knowledge.bases.get,
  F.ST0,
);
export const knowledgeFoldersQuery = F.qOpt(
  (id: string) => ['knowledge', 'folders', id] as const,
  rpc.knowledge.bases.folders,
);
export const knowledgeTagsQuery = F.qOpt((id: string) => ['knowledge', 'tags', id] as const, rpc.knowledge.bases.tags);

// --- Channels ---
export const channelKeys = {
  all: ['channels'] as const,
  detail: F.k('channel'),
  messages: F.k('channel-messages'),
  runs: F.k('channel-runs'),
  approvals: F.k('channel-approvals'),
  runQuestions: (c: string, r: string) => ['channel-run-questions', c, r] as const,
  runOutputs: (c: string, r: string | null) => ['channel-run-outputs', c, r] as const,
};
export const channelDetailQuery = F.qOpt(channelKeys.detail, rpc.channels.detail, F.ST0);
export const channelMessagesQuery = (id: string, c: QueryClient) => {
  const key = channelKeys.messages(id);
  const query = { before: Number.MAX_SAFE_INTEGER, limit: CHANNEL_MESSAGES_PAGE_SIZE };
  return F.qO(
    key,
    async ({ signal }) =>
      mergeChannelMessages(
        c.getQueryData<S.ChannelMessage[]>(key) ?? [],
        await rpc.channels.messages({ params: { id }, query }, F.sig(signal)),
      ),
    F.ST0,
  );
};
export const channelRunsQuery = (id: string) =>
  F.qO(
    channelKeys.runs(id),
    async ({ signal }) =>
      (await rpc.channels.activeRuns({ params: { id }, query: { status: 'active' } }, F.sig(signal))).items,
  );
export const channelApprovalsQuery = (id: string) =>
  F.qO(
    channelKeys.approvals(id),
    async ({ signal }) => (await rpc.channels.approvals({ params: { id } }, F.sig(signal))).items,
  );

// --- Operations / Overview / Health ---
export const attentionQuery = F.qO(['attention'], () => rpc.ops.attention());
export const overviewQuery = F.qO(F.OVERVIEW_QUERY_KEY, () => rpc.overview.snapshot({ query: {} }), S15);
export const overviewTimeseriesQuery = (days = 7) =>
  F.qO([...F.OVERVIEW_QUERY_KEY, 'timeseries', days], () => rpc.overview.timeseries({ query: { days } }), S15);
export const observabilitySnapshotQuery = (w: number) =>
  F.qO(['observability', 'snapshot', w], () => rpc.observability.snapshot({ query: { windowMinutes: w } }), S15);
export const healthMetricsQuery = F.qO(
  ['health-metrics'],
  async () => {
    const data = await api.healthMetrics();
    if (!data) throw new Error('指标端点不可达或返回非 200');
    return data;
  },
  { refetchInterval: 30_000, staleTime: 0 },
);
export const healthLiveQuery = F.qO(['health-live'], api.healthLive, H10);
export const healthReadyQuery = F.qO(['health-ready'], api.healthReady, H10);

// --- Plugins ---
export const pluginQuery = (id: string) =>
  F.qO<S.PluginWithAgentCount>(['plugins', id], () => rpc.plugins.get({ params: { id } }));
