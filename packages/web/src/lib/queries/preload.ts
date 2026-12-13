import type * as S from '@agentport/shared';
import { infiniteQueryOptions, type QueryClient } from '@tanstack/react-query';

import { api, type AuditQuery } from '../api.js';
import { mergeChannelMessages } from '../channel-state.js';
import { type ApiClient, rpc } from '../orpc.js';
import * as F from './_factory.js';

type AG = ApiClient['agents'];
type RunQuery = Omit<Parameters<ApiClient['runs']['list']>[0]['query'], 'limit'> & { limit?: number };
export type AccountsQuery = { q: string; status?: S.Account['status']; roleId?: string; limit: number; offset: number };

export const CHANNEL_MESSAGES_PAGE_SIZE = 200;
const S10 = { staleTime: 10_000 } as const;
const S15 = { staleTime: 15_000 } as const;
const H10 = { refetchInterval: 10_000, staleTime: 0 } as const;
export const utcWindowIso = (days: number) => {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (days - 1) * 86_400_000,
  ).toISOString();
};

// --- Agents ---
export const agentsQuery = F.qO(F.AGENTS_QUERY_KEY, ({ signal }) => rpc.agents.reference({}, F.sig(signal)));
export const agentDetailQuery = (id: string, enabled = true) =>
  F.qO(['agent-detail', id] as const, ({ signal }) => rpc.agents.get({ params: { id } }, F.sig(signal)), {
    enabled,
    staleTime: 0,
  });
export const agentAccessQuery = F.qOpt(F.k('agent-access'), rpc.agents.access, F.ST0);
export const agentTagsQuery = F.qO(['agent-tags'] as const, ({ signal }) => rpc.agents.tags({}, F.sig(signal)));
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
    staleTime: 15_000,
    gcTime: 60_000,
    maxPages: 6,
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
  F.qO(['run-approvals', runId] as const, ({ signal }) => rpc.runs.approvals({ params: { id: runId } }, F.sig(signal)));

// --- Knowledge ---
export const knowledgeBasesInfiniteQuery = F.pageInfO(['knowledge', 'bases'] as const, rpc.knowledge.bases.list);
export const knowledgeBasePinsQuery = F.qO(
  ['knowledge', 'base-pins'] as const,
  ({ signal }) => rpc.knowledge.bases.pins({}, F.sig(signal)),
  { retry: false },
);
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
export const channelsInfiniteQuery = F.pageInfO(channelKeys.all, rpc.channels.list, 0, {}, F.ST0);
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
export const attentionQuery = F.qO(['attention'], ({ signal }) => rpc.ops.attention(undefined, F.sig(signal)));
export const overviewQuery = F.qO(
  F.OVERVIEW_QUERY_KEY,
  ({ signal }) => rpc.overview.snapshot({ query: {} }, F.sig(signal)),
  S15,
);
export const overviewTimeseriesQuery = (days = 7) =>
  F.qO(
    [...F.OVERVIEW_QUERY_KEY, 'timeseries', days],
    ({ signal }) => rpc.overview.timeseries({ query: { days } }, F.sig(signal)),
    S15,
  );
export const observabilitySnapshotQuery = (w: number) =>
  F.qO(
    ['observability', 'snapshot', w],
    ({ signal }) => rpc.observability.snapshot({ query: { windowMinutes: w } }, F.sig(signal)),
    S15,
  );
export const healthMetricsQuery = F.qO(
  ['health-metrics'],
  async ({ signal }) => {
    const data = await api.healthMetrics(signal);
    if (!data) throw new Error('指标端点不可达或返回非 200');
    return data;
  },
  { refetchInterval: 30_000, staleTime: 0 },
);
export const healthLiveQuery = F.qO(['health-live'], ({ signal }) => api.healthLive(signal), H10);
export const healthReadyQuery = F.qO(['health-ready'], ({ signal }) => api.healthReady(signal), H10);

// --- Plugins, Resources & Eval ---
export const pluginsInfiniteQuery = F.pageInfO(['plugins'] as const, rpc.plugins.list);
export const pluginQuery = (id: string) =>
  F.qO<S.PluginWithAgentCount>(['plugins', id], ({ signal }) => rpc.plugins.get({ params: { id } }, F.sig(signal)));
export const connectorCatalogQuery = F.qO(
  ['connector-catalog'],
  ({ signal }) => rpc.servers.catalog(undefined, F.sig(signal)),
  F.M5,
);
export const serversInfiniteQuery = F.pageInfO(F.SERVERS_QUERY_KEY, rpc.servers.list);
export const skillsInfiniteQuery = (status?: S.Skill['status']) =>
  F.pageInfO([...F.SKILLS_QUERY_KEY, status ?? 'all'], rpc.skills.list, 0, status ? { status } : {});
export const dataDomainsInfiniteQuery = F.pageInfO(['data-domains', 'list'] as const, rpc.dataDomains.list);
export const dataDomainQuery = F.qOpt(F.k('data-domains'), rpc.dataDomains.detail);
export const dataDomainVersionsQuery = F.qOpt(
  (id: string) => ['data-domains', id, 'versions'] as const,
  rpc.dataDomains.versions,
);
export const runtimeEnvironmentsInfiniteQuery = F.pageInfO(
  ['runtime-environments'] as const,
  rpc.runtimeEnvironments.list,
);
export const runtimeEnvironmentQuery = F.qOpt(F.k('runtime-environments'), rpc.runtimeEnvironments.detail);
export const runtimeEnvironmentVersionsQuery = F.qOpt(
  (id: string) => ['runtime-environments', id, 'versions'] as const,
  rpc.runtimeEnvironments.versions,
);
export const searchQuery = (q: string, limit: number) => {
  const n = q.trim().slice(0, 128);
  return F.qO(['search', n, limit], ({ signal }) => rpc.search.search({ query: { q: n, limit } }, F.sig(signal)), {
    enabled: n.length > 0,
    ...S15,
  });
};
export const evalCasesInfiniteQuery = (agentId: string | null) =>
  F.pageInfO(['eval-cases', agentId, 50], rpc.eval.cases.list, 50, agentId ? { agentId } : {}, F.ST0);
export const evalRunsInfiniteQuery = (agentId: string | null) =>
  F.pageInfO(['eval-runs', agentId, 50], rpc.eval.runs.list, 50, agentId ? { agentId } : {});

// --- Admin, Ops, Governance, Security & Notifications ---
export const accountQuery = ({ q, limit, offset, status, roleId }: AccountsQuery) => {
  const query: AccountsQuery = { q, limit, offset, ...(status ? { status } : {}), ...(roleId ? { roleId } : {}) };
  return F.qO(['accounts', query], ({ signal }) => rpc.auth.accounts.list({ query }, F.sig(signal)), F.ST0);
};
export const permissionCatalogQuery = F.qO(
  ['permission-catalog'],
  ({ signal }) => rpc.auth.permissions(undefined, F.sig(signal)),
  F.M5,
);
export const roleMatrixQuery = F.qO(
  ['role-matrix'] as const,
  ({ signal }) => rpc.auth.roles.list(undefined, F.sig(signal)),
  F.ST0,
);
export const modelProvidersQuery = F.qO(
  ['model-providers'] as const,
  ({ signal }) => rpc.modelProviders.list(undefined, F.sig(signal)),
  F.ST0,
);
export const auditInfiniteQuery = (q: Omit<AuditQuery, 'before' | 'cursor' | 'limit'>) =>
  F.pageInfO(['audit', q], rpc.audit.list, 100, q, F.ST0);
export const schedulesInfiniteQuery = F.pageInfO(['schedules'] as const, rpc.ops.schedules.list, 50);
export const notificationsInfiniteQuery = (unreadOnly: boolean) =>
  F.pageInfO(
    ['notifications', 'list', unreadOnly ? 'unread' : 'all'],
    rpc.notifications.list,
    20,
    { unreadOnly: (unreadOnly ? 'true' : 'false') as 'true' | 'false' },
    S10,
  );
export const apiTokensInfiniteQuery = F.pageInfO(
  ['integrations', 'tokens'] as const,
  rpc.integrations.tokens.list,
  50,
  {},
  F.ST0,
);
export const webhookEndpointsInfiniteQuery = F.pageInfO(
  ['integrations', 'webhooks'] as const,
  rpc.integrations.webhooks.list,
  50,
  {},
  F.ST0,
);
export const departmentsInfiniteQuery = F.pageInfO(
  ['governance', 'departments'] as const,
  rpc.governance.departments.list,
  50,
  {},
  F.ST0,
);
export const budgetsInfiniteQuery = F.pageInfO(
  ['governance', 'budgets'] as const,
  rpc.governance.budgets.list,
  50,
  {},
  F.ST0,
);
export const costSummaryQuery = (days: number, groupBy: S.CostGroupBy) =>
  F.qO(
    ['governance', 'cost', days, groupBy],
    ({ signal }) => rpc.governance.costSummary({ query: { days, groupBy } }, F.sig(signal)),
    { staleTime: 30_000 },
  );
export const alertSettingsQuery = F.qO(
  ['governance', 'alerts'] as const,
  ({ signal }) => rpc.governance.alerts.get(undefined, F.sig(signal)),
  F.ST0,
);
export const securityPoliciesQuery = F.qO(
  ['security', 'policies'] as const,
  ({ signal }) => rpc.security.policies.list(undefined, F.sig(signal)),
  F.ST0,
);
export const securityEventsInfiniteQuery = (f: { sourceKind?: S.PolicySourceKind; action?: S.ContentPolicyAction }) =>
  F.pageInfO(['security', 'events', f], rpc.security.events.list, 50, f, F.ST0);
export const securityApprovalsInfiniteQuery = (status: S.PolicyApprovalStatus) =>
  F.pageInfO(['security', 'approvals', status], rpc.security.approvals.list, 50, { status }, F.ST0);
export const securityViolationsInfiniteQuery = (st: S.ViolationCaseStatus | 'all') =>
  F.pageInfO(
    ['security', 'violations', st],
    rpc.security.violations.list,
    50,
    st === 'all' ? {} : { status: st },
    F.ST0,
  );
