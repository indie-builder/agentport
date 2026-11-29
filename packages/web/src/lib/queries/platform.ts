import type {
  ContentPolicyAction,
  CostGroupBy,
  CursorPage,
  PolicyApprovalStatus,
  PolicySourceKind,
  ResourceGrant,
  ResourceKind,
  RuntimeEnvironmentVersionSummary,
  Schedule,
  SearchResponse,
  ViolationCaseStatus,
} from '@agentport/shared';
import { type InfiniteData, queryOptions } from '@tanstack/react-query';
import {
  type AuditQuery,
  api,
  type DataDomainQueryApprovalListQuery,
  type DataDomainQueryApprovalPage,
  type DataDomainQueryLogListQuery,
  type DataDomainVersion,
  type EvalSampleCandidate,
  type EvalTarget,
  type HealthLive,
  type HealthMetrics,
  type HealthProbe,
  type HealthReady,
  type SecurityEventQuery,
} from '../api.js';
import { toastError } from '../toast.js';
import { runKeys } from './chat.js';
import {
  AGENTS_QUERY_KEY,
  argQ,
  flatQ,
  idQ,
  mapCursorItems,
  mut,
  OVERVIEW_QUERY_KEY,
  optimistic,
  paged,
  pairMut,
  pairQ,
  qry,
  SERVERS_QUERY_KEY,
  SKILLS_QUERY_KEY,
  scopedMut,
  useCursor,
  useFlatCursor,
  useQ,
} from './client.js';
import { pluginKeys } from './plugins.js';

export { OVERVIEW_QUERY_KEY };

const PAGE = 50;

// audit & search & overview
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
export const useApiTokens = flatQ(ik.tokens, paged(api.apiTokens, PAGE), { staleTime: 0 });
export const useWebhookEndpoints = flatQ(ik.webhooks, paged(api.webhookEndpoints, PAGE), {
  staleTime: 0,
});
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
export const useObservabilitySnapshot = argQ(obsk.snapshot, api.observabilitySnapshot, {
  staleTime: 15_000,
});
export const useSloSettings = qry(obsk.slo, api.sloSettings, { staleTime: 0 });
export const useUpdateSloSettings = mut(api.updateSloSettings, (settings, _v, client) => {
  client.setQueryData(obsk.slo, settings);
  return [obsk.all];
});

const mpInv = [['model-providers'] as const, obsk.all];
export const useModelProviders = qry(['model-providers'], api.modelProviders, { staleTime: 0 });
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
  { staleTime: 15_000, refetchInterval: 30_000 },
);
export const useMarkNotificationRead = mut(api.markNotificationRead, [nk.all], {
  onError: toastError,
});
export const useMarkAllNotificationsRead = mut(api.markAllNotificationsRead, [nk.all], {
  onError: toastError,
});

// ops & health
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
export const useScheduleRuns = argQ(opsKeys.scheduleRuns, api.scheduleRuns, {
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
const runtimeEnvironmentKeys = {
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
export const useRuntimeEnvironment = argQ(rek.detail, api.runtimeEnvironment);
export const useRuntimeEnvironmentVersions = argQ(rek.versions, api.runtimeEnvironmentVersions, {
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
    { staleTime: 0 },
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

// data domains
const dataDomainKeys = {
  all: ['data-domains'] as const,
  list: ['data-domains', 'list'] as const,
  detail: (id: string) => ['data-domains', id] as const,
  versions: (id: string) => ['data-domains', id, 'versions'] as const,
  version: (id: string, versionId: string) => ['data-domains', id, 'versions', versionId] as const,
  enrichmentProposals: (id: string) => ['data-domains', id, 'enrichment-proposals'] as const,
  enrichmentProposal: (id: string, proposalId: string) =>
    ['data-domains', id, 'enrichment-proposals', proposalId] as const,
  identities: (id: string) => ['data-domains', id, 'identities'] as const,
  queryLogs: (id: string, query: DataDomainQueryLogListQuery) =>
    ['data-domains', id, 'query-logs', query] as const,
  approvals: (id: string, query: DataDomainQueryApprovalListQuery) =>
    ['data-domains', id, 'approvals', query] as const,
  approvalsAll: (id: string) => ['data-domains', id, 'approvals'] as const,
};
const ddk = dataDomainKeys;

export const dataDomainBuildShouldPoll = (
  versions: Array<Pick<DataDomainVersion, 'status'>> | undefined,
): boolean =>
  versions?.some((version) => version.status === 'queued' || version.status === 'building') ??
  false;
const dataDomainApprovalsShouldPoll = (
  query: DataDomainQueryApprovalListQuery,
  pages: DataDomainQueryApprovalPage[] | undefined,
) =>
  query.status === 'pending' ||
  (pages?.some((page) => page.items.some((item) => item.status === 'pending')) ?? false);

export const useDataDomains = flatQ(ddk.list, (c) => api.dataDomainPage(c));
export const useDataDomain = argQ(ddk.detail, api.dataDomain);
export const useDataDomainVersions = argQ(ddk.versions, api.dataDomainVersions, {
  refetchInterval: (q) => (dataDomainBuildShouldPoll(q.state.data) ? 2_000 : false),
});
export const useDataDomainVersion = (id: string, versionId: string) =>
  useQ(ddk.version(id, versionId), () => api.dataDomainVersion(id, versionId), {
    enabled: Boolean(versionId),
    refetchInterval: (q) =>
      dataDomainBuildShouldPoll(q.state.data ? [q.state.data] : undefined) ? 2_000 : false,
  });
export const useDataDomainEnrichmentProposals = argQ(
  ddk.enrichmentProposals,
  api.dataDomainEnrichmentProposals,
  {
    refetchInterval: (q) => (q.state.data?.some((p) => p.status === 'generating') ? 2_000 : false),
  },
);
export const useDataDomainEnrichmentProposal = (id: string, proposalId: string, enabled: boolean) =>
  useQ(
    ddk.enrichmentProposal(id, proposalId),
    () => api.dataDomainEnrichmentProposal(id, proposalId),
    { enabled: Boolean(proposalId) && enabled },
  );
export const useDataDomainIdentities = argQ(ddk.identities, api.dataDomainIdentities);
export const useDataDomainQueryLogs = (id: string, query: DataDomainQueryLogListQuery) =>
  useCursor(ddk.queryLogs(id, query), (c) =>
    api.dataDomainQueryLogs(id, { ...query, ...(c === undefined ? {} : { cursor: c }) }),
  );
export const useDataDomainQueryApprovals = (id: string, query: DataDomainQueryApprovalListQuery) =>
  useCursor(
    ddk.approvals(id, query),
    (c) =>
      api.dataDomainQueryApprovals(id, { ...query, ...(c === undefined ? {} : { cursor: c }) }),
    {
      refetchInterval: ({ state }) =>
        dataDomainApprovalsShouldPoll(query, state.data?.pages) ? 8_000 : false,
    },
  );
export const useCreateDataDomain = mut(api.createDataDomain, [ddk.all]);
export const useUpdateDataDomain = pairMut('id', 'patch', api.updateDataDomain, [ddk.all]);
export const useDeleteDataDomain = mut(api.deleteDataDomain, [ddk.all]);
export const useCreateDataDomainVersion = pairMut(
  'id',
  'projectFiles',
  api.createDataDomainVersion,
  [ddk.all],
);
export const useGenerateDataDomainMdl = mut(api.generateDataDomainMdl, [ddk.all]);
export const usePublishDataDomain = pairMut('id', 'versionId', api.publishDataDomain, [ddk.all]);
export const useTestDataDomainConnection = pairMut(
  'datasource',
  'connection',
  api.testDataDomainConnection,
);
export const useEnrichDataDomain = pairMut('id', 'input', api.enrichDataDomain, [ddk.all]);
export const useDecideDataDomainEnrichmentProposal = mut(
  (v: { id: string; proposalId: string; decision: 'approve' | 'reject' }) =>
    api.decideDataDomainEnrichmentProposal(v.id, v.proposalId, v.decision),
  [ddk.all],
);
export const useUpsertDataDomainIdentity = mut(
  (v: { id: string; businessId: string; properties: Record<string, string> }) =>
    api.upsertDataDomainIdentity(v.id, v.businessId, v.properties),
  (_, v) => [ddk.identities(v.id)],
);
export const useRemoveDataDomainIdentity = pairMut(
  'id',
  'businessId',
  api.removeDataDomainIdentity,
  (_, v) => [ddk.identities(v.id)],
);
export const useDecideDataDomainApproval = mut(
  (v: { id: string; approvalId: string; decision: 'approve' | 'reject'; note: string }) =>
    api.decideDataDomainApproval(v.id, v.approvalId, v.decision, v.note),
  (_, v) => [ddk.approvalsAll(v.id)],
);

// governance
const gk = {
  departments: ['governance', 'departments'] as const,
  budgets: ['governance', 'budgets'] as const,
  grantsAll: ['governance', 'grants'] as const,
  grants: (resourceKind: ResourceKind, resourceId: string) =>
    ['governance', 'grants', resourceKind, resourceId] as const,
  resources: (resourceKind: ResourceKind, q: string) =>
    ['governance', 'resources', resourceKind, q] as const,
  identities: (q: string) => ['governance', 'identities', q] as const,
  handoverAll: ['governance', 'handover'] as const,
  handover: (businessId: string) => ['governance', 'handover', businessId] as const,
  cost: (days: number, groupBy: CostGroupBy) => ['governance', 'cost', days, groupBy] as const,
  alerts: ['governance', 'alerts'] as const,
};
const deptKeys = [gk.departments, gk.budgets, gk.handoverAll];

export const useDepartments = flatQ(gk.departments, paged(api.departments, PAGE), { staleTime: 0 });
export const useBudgets = flatQ(gk.budgets, paged(api.budgets, PAGE), { staleTime: 0 });
export const useResourceGrants = (resourceKind: ResourceKind, resourceId: string) =>
  useQ(
    gk.grants(resourceKind, resourceId),
    () => api.resourceGrants({ resourceKind, resourceId }),
    { enabled: resourceId.length > 0, staleTime: 0 },
  );
export const useGovernanceResources = (resourceKind: ResourceKind, q: string, enabled = true) =>
  useFlatCursor(
    gk.resources(resourceKind, q),
    paged(api.governanceResources, PAGE, { resourceKind, ...(q.trim() ? { q: q.trim() } : {}) }),
    { enabled, staleTime: 10_000 },
  );
export const useGovernanceIdentities = (q: string, enabled = true) =>
  useFlatCursor(
    gk.identities(q),
    paged(api.governanceIdentities, PAGE, q.trim() ? { q: q.trim() } : {}),
    { enabled, staleTime: 10_000 },
  );
export const useHandover = (businessId: string) =>
  useQ(gk.handover(businessId), () => api.handoverChecklist(businessId), {
    enabled: businessId.length > 0,
    staleTime: 0,
  });
export const useCostSummary = pairQ(gk.cost, api.costSummary, { staleTime: 30_000 });
export const useAlertSettings = qry(gk.alerts, api.alertSettings, { staleTime: 0 });
export const useCreateDepartment = mut(api.createDepartment, [gk.departments]);
export const useUpdateDepartment = pairMut('id', 'name', api.updateDepartment, deptKeys);
export const useDeleteDepartment = mut(api.deleteDepartment, deptKeys);
export const useSetDepartmentMembers = pairMut('id', 'members', api.setDepartmentMembers, [
  gk.departments,
  gk.handoverAll,
]);
export const useUpsertBudget = mut(api.upsertBudget, [gk.budgets]);
export const useDeleteBudget = mut(api.deleteBudget, [gk.budgets]);
export const useUpsertResourceGrant = mut(api.upsertResourceGrant, [gk.grantsAll]);
export const useDeleteResourceGrant = mut(
  (v: ResourceGrant) =>
    api.deleteResourceGrant({
      resourceKind: v.resourceKind,
      resourceId: v.resourceId,
      businessId: v.businessId,
    }),
  [gk.grantsAll],
);
export const useTransferHandover = pairMut('businessId', 'toBusinessId', api.transferHandover, [
  ['governance'],
  [AGENTS_QUERY_KEY[0]],
  ['knowledge'],
  [ddk.all[0]],
  [SKILLS_QUERY_KEY[0]],
  [SERVERS_QUERY_KEY[0]],
  [pluginKeys.all[0]],
  [rek.all[0]],
  ['schedules'],
]);
export const useUpdateAlertSettings = mut(api.updateAlertSettings, (settings, _v, client) => {
  client.setQueryData(gk.alerts, settings);
});

// eval
const evk = {
  cases: (agentId: string | null) => ['eval-cases', agentId, PAGE] as const,
  casesAll: ['eval-cases'] as const,
  casesByAgent: (agentId: string) => ['eval-cases', agentId] as const,
  samples: (agentId: string) => ['eval-samples', agentId] as const,
  runs: (agentId: string | null) => ['eval-runs', agentId, PAGE] as const,
  runsAll: ['eval-runs'] as const,
  run: (id: string | null) => ['eval-run', id] as const,
  runAll: ['eval-run'] as const,
  comparison: (baseId: string | null, headId: string | null) =>
    ['eval-comparison', baseId, headId] as const,
};
export const useEvalCases = (agentId: string | null) =>
  useCursor(
    evk.cases(agentId),
    (c, s) =>
      api.evalCases(
        {
          ...(agentId === null ? {} : { agentId }),
          limit: PAGE,
          ...(c === undefined ? {} : { cursor: c }),
        },
        s,
      ),
    { enabled: agentId !== null, staleTime: 0 },
  );
export const useCreateEvalCase = mut(api.createEvalCase, [evk.casesAll]);
export const useCreateEvalCaseFromRun = mut(api.createEvalCaseFromRun, undefined, {
  onSuccess: async (created, input, _c, client) => {
    const key = evk.samples(created.agentId);
    await client.cancelQueries({ queryKey: key });
    client.setQueryData<EvalSampleCandidate[]>(key, (old) =>
      old?.filter((c) => c.runId !== input.runId),
    );
    void client.invalidateQueries({ queryKey: key });
    void client.invalidateQueries({ queryKey: evk.casesAll });
    void client.invalidateQueries({ queryKey: runKeys.feedbackAll });
  },
});
export const useSampleEvalCandidates = (agentId: string) =>
  useQ(evk.samples(agentId), () => api.sampleEvalCandidates({ agentId }), {
    enabled: Boolean(agentId),
    staleTime: 0,
  });
export const useImportEvalDataset = pairMut(
  'agentId',
  'dataset',
  api.importEvalDataset,
  (_r, i) => [evk.casesByAgent(i.agentId)],
);
export const useUpdateEvalCase = pairMut('id', 'input', api.updateEvalCase, [evk.casesAll]);
export const useDeleteEvalCase = mut(api.deleteEvalCase, [evk.casesAll]);
export const useEvalRuns = (agentId: string | null) =>
  useCursor(
    evk.runs(agentId),
    (c, s) =>
      api.evalRuns(
        {
          ...(agentId === null ? {} : { agentId }),
          limit: PAGE,
          ...(c === undefined ? {} : { cursor: c }),
        },
        s,
      ),
    {
      enabled: agentId !== null,
      refetchInterval: (q) =>
        q.state.data?.pages.flatMap((p) => p.items).some((r) => r.status === 'running')
          ? 3_000
          : false,
    },
  );
export const useStartEvalRun = mut(
  (v: { agentId: string; target?: EvalTarget }) => api.startEvalRun(v.agentId, v.target),
  [evk.runsAll],
);
export const useCancelEvalRun = mut(api.cancelEvalRun, [evk.runsAll, evk.runAll]);
export const useEvalRun = idQ(evk.run, api.evalRun, {
  refetchInterval: (q) => (q.state.data?.evalRun.status === 'running' ? 2_000 : false),
});
export const useEvalComparison = (baseId: string | null, headId: string | null) =>
  useQ(evk.comparison(baseId, headId), () => api.compareEvalRuns(baseId ?? '', headId ?? ''), {
    enabled: baseId !== null && headId !== null && baseId !== headId,
  });
