import type {
  ContentPolicyAction,
  CursorPage,
  PolicyApprovalStatus,
  PolicySourceKind,
  RuntimeEnvironmentVersionSummary,
  Schedule,
  SearchResponse,
  ViolationCaseStatus,
} from '@agentport/shared';
import { type InfiniteData, queryOptions } from '@tanstack/react-query';
import {
  type AuditQuery,
  api,
  type HealthLive,
  type HealthMetrics,
  type HealthProbe,
  type HealthReady,
  type SecurityEventQuery,
} from '../api.js';
import { toastError } from '../toast.js';
import {
  flatQ,
  mapCursorItems,
  mut,
  optimistic,
  paged,
  pairMut,
  qry,
  scopedMut,
  useCursor,
  useFlatCursor,
  useQ,
} from './client.js';

const PAGE = 50;

// audit & search
export const useAudit = (query: Omit<AuditQuery, 'before' | 'cursor' | 'limit'>) =>
  useCursor(['audit', query], paged(api.audit, 100, query), { staleTime: 0 });

export const searchQuery = (q: string, limit: number) => {
  const normalized = q.trim().slice(0, 128);
  return queryOptions<SearchResponse>({
    queryKey: ['search', normalized, limit],
    queryFn: ({ signal }) => api.search({ q: normalized, limit }, signal),
    enabled: normalized.length > 0,
    staleTime: 15_000,
  });
};

// overview
export const OVERVIEW_QUERY_KEY = ['overview'] as const;
export const useAttention = qry(['attention'], api.attention, { refetchInterval: 15_000 });
export const useOverview = qry(OVERVIEW_QUERY_KEY, api.overview, { staleTime: 15_000 });
export const useOverviewTimeseries = (days = 7, enabled = true) =>
  useQ([...OVERVIEW_QUERY_KEY, 'timeseries', days], () => api.overviewTimeseries(days), {
    enabled,
    staleTime: 15_000,
  });

// integrations
const ik = {
  tokens: ['integrations', 'tokens'] as const,
  webhooks: ['integrations', 'webhooks'] as const,
};
export const useApiTokens = () =>
  useFlatCursor(ik.tokens, paged(api.apiTokens, PAGE), { staleTime: 0 });
export const useWebhookEndpoints = () =>
  useFlatCursor(ik.webhooks, paged(api.webhookEndpoints, PAGE), { staleTime: 0 });
export const useCreateApiToken = mut(api.createApiToken, [ik.tokens], { gcTime: 0 });
export const useRevokeApiToken = mut(api.revokeApiToken, [ik.tokens]);
export const useCreateWebhookEndpoint = mut(api.createWebhookEndpoint, [ik.webhooks], {
  gcTime: 0,
});
export const useRemoveWebhookEndpoint = mut(api.removeWebhookEndpoint, [ik.webhooks]);

// observability & model providers
const obsk = {
  all: ['observability'] as const,
  snapshot: (windowMinutes: number) => ['observability', 'snapshot', windowMinutes] as const,
  slo: ['observability', 'slo'] as const,
};
export const useObservabilitySnapshot = (windowMinutes: number) =>
  useQ(obsk.snapshot(windowMinutes), () => api.observabilitySnapshot(windowMinutes), {
    staleTime: 15_000,
  });
export const useSloSettings = qry(obsk.slo, api.sloSettings, { staleTime: 0 });
export const useUpdateSloSettings = mut(api.updateSloSettings, (settings, _v, client) => {
  client.setQueryData(obsk.slo, settings);
  return [obsk.all];
});

const mpk = { all: ['model-providers'] as const };
const mpInv = [mpk.all, obsk.all];
export const useModelProviders = qry(mpk.all, api.modelProviders, { staleTime: 0 });
export const useCreateModelProvider = mut(api.createModelProvider, mpInv);
export const useUpdateModelProvider = pairMut('id', 'input', api.updateModelProvider, mpInv);
export const useDeleteModelProvider = mut(api.deleteModelProvider, mpInv);
export const useTestModelProvider = mut(api.testModelProvider, mpInv);

// notifications
const nk = {
  all: ['notifications'] as const,
  list: (unread: boolean) => ['notifications', 'list', unread ? 'unread' : 'all'] as const,
  unreadCount: ['notifications', 'unread-count'] as const,
};
export const useNotifications = (unreadOnly: boolean) =>
  useCursor(
    nk.list(unreadOnly),
    paged(api.notifications, 20, unreadOnly ? { unreadOnly: true } : {}),
    {
      staleTime: 10_000,
      refetchInterval: 30_000,
      refetchIntervalInBackground: true,
      select: (data) => ({
        items: data.pages.flatMap((page) => page.items),
        unreadCount: data.pages[0]?.unreadCount ?? 0,
      }),
    },
  );
export const useUnreadNotificationCount = qry(
  nk.unreadCount,
  ({ signal }) => api.unreadNotificationCount(signal),
  {
    staleTime: 15_000,
    refetchInterval: 30_000,
  },
);
export const useMarkNotificationRead = mut(api.markNotificationRead, [nk.all], {
  onError: toastError,
});
export const useMarkAllNotificationsRead = mut(api.markAllNotificationsRead, [nk.all], {
  onError: toastError,
});

// ops
export const opsKeys = {
  healthMetrics: ['health-metrics'] as const,
  healthLive: ['health-live'] as const,
  healthReady: ['health-ready'] as const,
  schedules: ['schedules'] as const,
  scheduleRuns: (id: string) => ['schedules', id, 'runs'] as const,
  retention: ['retention'] as const,
};
export const healthMetricsQuery = queryOptions<HealthMetrics>({
  queryKey: opsKeys.healthMetrics,
  // 失败时抛错而不是回退 null，React Query 才会保留上次成功读数。
  queryFn: async () => {
    const data = await api.healthMetrics();
    if (!data) throw new Error('指标端点不可达或返回非 200');
    return data;
  },
  refetchInterval: 30_000,
  staleTime: 0,
});
export const healthLiveQuery = queryOptions<HealthProbe<HealthLive>>({
  queryKey: opsKeys.healthLive,
  queryFn: api.healthLive,
  refetchInterval: 10_000,
  staleTime: 0,
});
export const healthReadyQuery = queryOptions<HealthProbe<HealthReady>>({
  queryKey: opsKeys.healthReady,
  queryFn: api.healthReady,
  refetchInterval: 10_000,
  staleTime: 0,
});
export const useSchedules = () => useCursor(opsKeys.schedules, paged(api.schedules, PAGE));
export const useScheduleRuns = (id: string, enabled = true) =>
  useQ(opsKeys.scheduleRuns(id), () => api.scheduleRuns(id), {
    enabled,
    refetchInterval: (q) =>
      q.state.data?.some((r) => r.status === 'queued' || r.status === 'running') ? 2_000 : 5_000,
  });
export const useRetention = qry(opsKeys.retention, api.retention);
export const useUpdateRetention = mut(api.updateRetention, [opsKeys.retention]);
export const useToggleSchedule = mut(
  ({ id, enabled }: { id: string; enabled: boolean }) => api.updateSchedule(id, { enabled }),
  undefined,
  optimistic<
    InfiniteData<CursorPage<Schedule>, string | undefined>,
    { id: string; enabled: boolean }
  >(
    opsKeys.schedules,
    (o, v) =>
      mapCursorItems(o, (items) =>
        items.map((s) => (s.id === v.id ? { ...s, enabled: v.enabled } : s)),
      ),
    { settle: [opsKeys.schedules] },
  ),
);
export const useCreateSchedule = mut(api.createSchedule, undefined, {
  settle: [opsKeys.schedules],
});
export const useUpdateSchedule = pairMut('id', 'input', api.updateSchedule, undefined, {
  settle: [opsKeys.schedules],
});
export const useDeleteSchedule = mut(api.deleteSchedule, undefined, {
  settle: [opsKeys.schedules],
});
export const useRetryScheduleRun = scopedMut(api.retryScheduleRun, undefined, (id) => ({
  settle: [opsKeys.scheduleRuns(id), opsKeys.schedules],
}));

// runtime environments
export const runtimeEnvironmentKeys = {
  all: ['runtime-environments'] as const,
  detail: (id: string) => ['runtime-environments', id] as const,
  versions: (id: string) => ['runtime-environments', id, 'versions'] as const,
  version: (id: string, versionId: string) =>
    ['runtime-environments', id, 'versions', versionId] as const,
};
const rek = runtimeEnvironmentKeys;
const buildShouldPoll = (
  versions: Array<Pick<RuntimeEnvironmentVersionSummary, 'status'>> | undefined,
) => versions?.some((v) => v.status === 'queued' || v.status === 'building') ?? false;
export const useRuntimeEnvironments = flatQ(rek.all, api.runtimeEnvironments);
export const useRuntimeEnvironment = (id: string) =>
  useQ(rek.detail(id), () => api.runtimeEnvironment(id));
export const useRuntimeEnvironmentVersions = (id: string) =>
  useQ(rek.versions(id), () => api.runtimeEnvironmentVersions(id), {
    refetchInterval: (q) => (buildShouldPoll(q.state.data) ? 2_000 : false),
  });
export const useRuntimeEnvironmentVersion = (id: string, versionId: string) =>
  useQ(rek.version(id, versionId), () => api.runtimeEnvironmentVersion(id, versionId), {
    enabled: Boolean(versionId),
    refetchInterval: (q) =>
      buildShouldPoll(q.state.data ? [q.state.data] : undefined) ? 2_000 : false,
  });
export const useCreateRuntimeEnvironment = mut(api.createRuntimeEnvironment, [rek.all]);
export const useUpdateRuntimeEnvironment = pairMut('id', 'patch', api.updateRuntimeEnvironment, [
  rek.all,
]);
export const useDeleteRuntimeEnvironment = mut(api.deleteRuntimeEnvironment, [rek.all]);
export const useBuildRuntimeEnvironment = mut(api.buildRuntimeEnvironment, [rek.all]);
export const usePublishRuntimeEnvironment = pairMut(
  'id',
  'versionId',
  api.publishRuntimeEnvironment,
  [rek.all],
);

// security
const sk = {
  policies: ['security', 'policies'] as const,
  events: (filters: Pick<SecurityEventQuery, 'sourceKind' | 'action'>) =>
    ['security', 'events', filters] as const,
  approvalsAll: ['security', 'approvals'] as const,
  approvals: (status: PolicyApprovalStatus) => ['security', 'approvals', status] as const,
  violationsAll: ['security', 'violations'] as const,
  violations: (status: ViolationCaseStatus | 'all') => ['security', 'violations', status] as const,
};
export const useSecurityPolicies = qry(sk.policies, api.securityPolicies, { staleTime: 0 });
export const useSecurityEvents = (filters: {
  sourceKind?: PolicySourceKind;
  action?: ContentPolicyAction;
}) => useCursor(sk.events(filters), paged(api.securityEvents, PAGE, filters), { staleTime: 0 });
export const useSecurityApprovals = (status: PolicyApprovalStatus) =>
  useCursor(sk.approvals(status), paged(api.securityApprovals, PAGE, { status }), { staleTime: 0 });
export const useSecurityViolations = (status: ViolationCaseStatus | 'all') =>
  useCursor(
    sk.violations(status),
    paged(api.securityViolations, PAGE, status === 'all' ? {} : { status }),
    {
      staleTime: 0,
    },
  );
export const useCreateSecurityPolicy = mut(api.createSecurityPolicy, [sk.policies]);
export const useUpdateSecurityPolicy = pairMut('id', 'input', api.updateSecurityPolicy, [
  sk.policies,
]);
export const useDeleteSecurityPolicy = mut(api.deleteSecurityPolicy, [sk.policies]);
export const useDecideSecurityApproval = pairMut('id', 'input', api.decideSecurityApproval, [
  sk.approvalsAll,
]);
export const useUpdateSecurityViolation = pairMut('id', 'input', api.updateSecurityViolation, [
  sk.violationsAll,
]);
