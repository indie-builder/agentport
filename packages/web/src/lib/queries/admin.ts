import type * as S from '@agentport/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';

import {
  type Account,
  api,
  ApiError,
  type AuditQuery,
  type CreateAccountInput,
  type SecurityEventQuery,
} from '../api.js';
import { rpc } from '../orpc.js';
import { toastError } from '../toast.js';
import * as F from './_factory.js';
import { useCursorList } from './client.js';
import { ME_QUERY_KEY, meQuery } from './session.js';

// --- Audit, Search & Overview ---
export const OVERVIEW_QUERY_KEY = F.OVERVIEW_QUERY_KEY;
export const useAudit = (q: Omit<AuditQuery, 'before' | 'cursor' | 'limit'>) =>
  useCursorList({
    queryKey: ['audit', q],
    queryFn: (c, s) => rpc.audit.list({ query: F.pg(100, c, q) }, F.sig(s)),
    staleTime: 0,
  });
export const searchQuery = (q: string, limit: number) => {
  const n = q.trim().slice(0, 128);
  return queryOptions({
    queryKey: ['search', n, limit],
    queryFn: ({ signal }) => rpc.search.search({ query: { q: n, limit } }, F.sig(signal)),
    enabled: n.length > 0,
    staleTime: 15_000,
  });
};
export const useAttention = F.sQ(['attention'], () => rpc.ops.attention(), {
  refetchInterval: 15_000,
});
export const useOverview = F.sQ(OVERVIEW_QUERY_KEY, () => rpc.overview.snapshot({ query: {} }), {
  staleTime: 15_000,
});
export const useOverviewTimeseries = (days = 7, enabled = true) =>
  F.useQ([...OVERVIEW_QUERY_KEY, 'timeseries', days], () => rpc.overview.timeseries({ query: { days } }), {
    enabled,
    staleTime: 15_000,
  });

// --- Auth, Accounts & Roles ---
type AccountsQuery = {
  q: string;
  status?: Account['status'];
  roleId?: string;
  limit: number;
  offset: number;
};
const AK = {
  all: ['accounts'] as const,
  list: (q: AccountsQuery) => ['accounts', q] as const,
  perms: ['permission-catalog'] as const,
  roles: ['role-matrix'] as const,
  ids: (id: string | null, q: { q?: string; limit?: number; offset?: number }) => ['identities', id, q] as const,
};
export const accountQuery = (q: AccountsQuery) => {
  const query: AccountsQuery = {
    q: q.q,
    limit: q.limit,
    offset: q.offset,
    ...(q.status ? { status: q.status } : {}),
    ...(q.roleId ? { roleId: q.roleId } : {}),
  };
  return queryOptions({
    queryKey: AK.list(query),
    queryFn: ({ signal }) => rpc.auth.accounts.list({ query }, F.sig(signal)),
    staleTime: 0,
  });
};
export const permissionCatalogQuery = queryOptions({
  queryKey: AK.perms,
  queryFn: ({ signal }) => rpc.auth.permissions(undefined, F.sig(signal)),
  staleTime: 5 * 60_000,
});
export const roleMatrixQuery = queryOptions({
  queryKey: AK.roles,
  queryFn: ({ signal }) => rpc.auth.roles.list(undefined, F.sig(signal)),
  staleTime: 0,
});
export const useIdentities = (id: string | null, q: { q?: string; limit?: number; offset?: number } = {}) =>
  F.useQ(AK.ids(id, q), ({ signal }) => rpc.agents.identities({ query: { ...q, agentId: id ?? '' } }, F.sig(signal)), {
    enabled: id !== null,
    staleTime: 10_000,
  });
export const useAccounts = (q: AccountsQuery) => useQuery(accountQuery(q));
export const useRoleMatrix = (enabled = true) => useQuery({ ...roleMatrixQuery, enabled });
export const useCreateAccount = F.mut((body: CreateAccountInput) => rpc.auth.accounts.create({ body }), [AK.all]);
export const useUpdateAccount = F.mut(
  (v: { businessId: string; input: { username?: string; name?: string } }) =>
    rpc.auth.accounts.update({ params: { businessId: v.businessId }, body: v.input }),
  [AK.all, ME_QUERY_KEY],
);
export const useSetAccountStatus = F.pFieldM('businessId', 'status', rpc.auth.accounts.status, [AK.all]);
export const useResetAccountPassword = F.pFieldM('businessId', 'password', rpc.auth.accounts.password);
export const useDeleteAccount = F.pM('businessId', rpc.auth.accounts.delete, [AK.all]);
export const useSetAccountRoles = F.pFieldM('businessId', 'roleIds', rpc.auth.accounts.roles, [AK.all, ME_QUERY_KEY]);
export const useSaveRoleMatrix = F.bodyM(rpc.auth.roles.replace, (c, matrix) => {
  c.setQueryData(AK.roles, matrix);
  F.inv(c, ME_QUERY_KEY, F.AGENTS_QUERY_KEY);
});
export const useChangePassword = F.bodyM(rpc.auth.changePassword);

// --- Governance ---
const g = rpc.governance;
const GK = {
  depts: ['governance', 'departments'] as const,
  budgets: ['governance', 'budgets'] as const,
  grantsAll: ['governance', 'grants'] as const,
  grants: (k: S.ResourceKind, id: string) => ['governance', 'grants', k, id] as const,
  res: (k: S.ResourceKind, q: string) => ['governance', 'resources', k, q] as const,
  ids: (q: string) => ['governance', 'identities', q] as const,
  handoverAll: ['governance', 'handover'] as const,
  handover: (id: string) => ['governance', 'handover', id] as const,
  cost: (days: number, by: S.CostGroupBy) => ['governance', 'cost', days, by] as const,
  alerts: ['governance', 'alerts'] as const,
};
const deptInv = [GK.depts, GK.budgets, GK.handoverAll] as const;
export const useDepartments = F.flatQ(GK.depts, g.departments.list, 50, { staleTime: 0 });
export const useBudgets = F.flatQ(GK.budgets, g.budgets.list, 50, { staleTime: 0 });
export const useResourceGrants = (resourceKind: S.ResourceKind, resourceId: string) =>
  F.useQ(GK.grants(resourceKind, resourceId), () => g.resourceGrants.list({ query: { resourceKind, resourceId } }), {
    enabled: resourceId.length > 0,
    staleTime: 0,
  });
export const useGovernanceResources = (resourceKind: S.ResourceKind, q: string, enabled = true) => {
  const t = q.trim();
  return F.useFlat(
    GK.res(resourceKind, q),
    (c, s) => g.resources({ query: F.pg(50, c, { resourceKind, ...(t ? { q: t } : {}) }) }, F.sig(s)),
    { enabled, staleTime: 10_000 },
  );
};
export const useGovernanceIdentities = (q: string, enabled = true) => {
  const t = q.trim();
  return F.useFlat(GK.ids(q), (c, s) => g.identities({ query: F.pg(50, c, t ? { q: t } : {}) }, F.sig(s)), {
    enabled,
    staleTime: 10_000,
  });
};
export const useHandover = (businessId: string) =>
  F.useQ(GK.handover(businessId), () => g.handover.checklist({ params: { businessId } }), {
    enabled: businessId.length > 0,
    staleTime: 0,
  });
export const useCostSummary = (days: number, groupBy: S.CostGroupBy) =>
  F.useQ(GK.cost(days, groupBy), () => g.costSummary({ query: { days, groupBy } }), {
    staleTime: 30_000,
  });
export const useAlertSettings = F.sQ(GK.alerts, () => g.alerts.get(), { staleTime: 0 });
export const useCreateDepartment = F.wrapM('name', g.departments.create, [GK.depts]);
export const useUpdateDepartment = F.pFieldM('id', 'name', g.departments.update, deptInv);
export const useDeleteDepartment = F.idM(g.departments.remove, deptInv);
export const useSetDepartmentMembers = F.pFieldM('id', 'members', g.departments.members, [GK.depts, GK.handoverAll]);
export const useUpsertBudget = F.bodyM(g.budgets.upsert, [GK.budgets]);
export const useDeleteBudget = F.idM(g.budgets.remove, [GK.budgets]);
export const useUpsertResourceGrant = F.bodyM(g.resourceGrants.upsert, [GK.grantsAll]);
export const useDeleteResourceGrant = F.mut(
  (v: S.ResourceGrant) =>
    g.resourceGrants.remove({
      query: { resourceKind: v.resourceKind, resourceId: v.resourceId, businessId: v.businessId },
    }),
  [GK.grantsAll],
);
export const useTransferHandover = F.pFieldM('businessId', 'toBusinessId', g.handover.transfer, [
  ['governance'],
  F.AGENTS_QUERY_KEY,
  ['knowledge'],
  ['data-domains'],
  F.SKILLS_QUERY_KEY,
  F.SERVERS_QUERY_KEY,
  ['plugins'],
  ['runtime-environments'],
  ['schedules'],
]);
export const useUpdateAlertSettings = F.bodyM(g.alerts.update, (c, s) => c.setQueryData(GK.alerts, s));

// --- Integrations, Models, Observability & Notifications ---
const IK = {
  tokens: ['integrations', 'tokens'] as const,
  webhooks: ['integrations', 'webhooks'] as const,
  deliveriesAll: (id: string) => ['integrations', 'webhooks', id, 'deliveries'] as const,
  deliveries: (id: string, status?: S.WebhookDeliveryStatus) =>
    ['integrations', 'webhooks', id, 'deliveries', status ?? 'all'] as const,
};
export const useApiTokens = F.flatQ(IK.tokens, rpc.integrations.tokens.list, 50, { staleTime: 0 });
export const useWebhookEndpoints = F.flatQ(IK.webhooks, rpc.integrations.webhooks.list, 50, {
  staleTime: 0,
});
export const useWebhookDeliveries = (endpointId: string | null, status?: S.WebhookDeliveryStatus) =>
  F.useFlat(
    IK.deliveries(endpointId ?? '', status),
    (c, s) =>
      rpc.integrations.webhooks.deliveries(
        {
          params: { id: endpointId ?? '' },
          query: F.pg(20, c, status ? { status } : {}),
        },
        F.sig(s),
      ),
    { enabled: endpointId !== null, staleTime: 0 },
  );
export const useCreateApiToken = F.bodyM(rpc.integrations.tokens.create, [IK.tokens], {
  gcTime: 0,
});
export const useRotateApiToken = F.idInM(rpc.integrations.tokens.rotate, [IK.tokens], {
  gcTime: 0,
});
export const useRevokeApiToken = F.idM(rpc.integrations.tokens.revoke, [IK.tokens]);
export const useCreateWebhookEndpoint = F.bodyM(rpc.integrations.webhooks.create, [IK.webhooks], {
  gcTime: 0,
});
export const useUpdateWebhookEndpoint = F.idPatM(rpc.integrations.webhooks.update, [IK.webhooks]);
export const useRotateWebhookSecret = F.idInM(rpc.integrations.webhooks.rotateSecret, [IK.webhooks], {
  gcTime: 0,
});
export const useTestWebhookEndpoint = F.idM(rpc.integrations.webhooks.test, (c, _d, id) =>
  F.inv(c, IK.deliveriesAll(id), IK.webhooks),
);
export const useRedeliverWebhook = F.mut(
  (v: { id: string; deliveryId: string }) =>
    rpc.integrations.webhooks.redeliver({ params: { id: v.id, deliveryId: v.deliveryId } }),
  (c, _d, v) => F.inv(c, IK.deliveriesAll(v.id), IK.webhooks),
);
export const useRemoveWebhookEndpoint = F.idM(rpc.integrations.webhooks.remove, [IK.webhooks]);

const observabilityKeys = {
  all: ['observability'] as const,
  snapshot: (w: number) => ['observability', 'snapshot', w] as const,
  slo: ['observability', 'slo'] as const,
};
export const useObservabilitySnapshot = (w: number) =>
  F.useQ(observabilityKeys.snapshot(w), () => rpc.observability.snapshot({ query: { windowMinutes: w } }), {
    staleTime: 15_000,
  });
export const useSloSettings = F.sQ(observabilityKeys.slo, () => rpc.observability.slo.get(), {
  staleTime: 0,
});
export const useUpdateSloSettings = F.bodyM(rpc.observability.slo.update, (c, s) => {
  c.setQueryData(observabilityKeys.slo, s);
  F.inv(c, observabilityKeys.all);
});

const mp = rpc.modelProviders;
const mpKeys = [['model-providers'], observabilityKeys.all] as const;
export const useModelProviders = F.sQ(mpKeys[0], () => mp.list(), { staleTime: 0 });
export const useCreateModelProvider = F.bodyM(mp.create, mpKeys);
export const useUpdateModelProvider = F.idInM(mp.update, mpKeys);
export const useDeleteModelProvider = F.idM(mp.remove, mpKeys);
export const useTestModelProvider = F.idM(mp.test, mpKeys);

const NK = {
  all: ['notifications'] as const,
  list: (u: boolean) => ['notifications', 'list', u ? 'unread' : 'all'] as const,
  unread: ['notifications', 'unread-count'] as const,
};
export const useNotifications = (unreadOnly: boolean) =>
  useCursorList({
    queryKey: NK.list(unreadOnly),
    queryFn: (c, s) =>
      rpc.notifications.list({ query: F.pg(20, c, { unreadOnly: unreadOnly ? 'true' : 'false' }) }, F.sig(s)),
    staleTime: 10_000,
    refetchInterval: 30_000,
    refetchIntervalInBackground: true,
    select: (d) => ({
      items: d.pages.flatMap((p) => p.items),
      unreadCount: d.pages[0]?.unreadCount ?? 0,
    }),
  });
export const useUnreadNotificationCount = F.sQ(NK.unread, (o) => rpc.notifications.unreadCount({}, o), {
  staleTime: 15_000,
  refetchInterval: 30_000,
});
export const useMarkNotificationRead = F.idM(rpc.notifications.markRead, [NK.all], {
  onError: toastError,
});
export const useMarkAllNotificationsRead = F.mut(() => rpc.notifications.markAllRead({}), [NK.all], {
  onError: toastError,
});

// --- Ops, Health & Schedules ---
export const opsKeys = {
  healthMetrics: ['health-metrics'] as const,
  healthLive: ['health-live'] as const,
  healthReady: ['health-ready'] as const,
  schedules: ['schedules'] as const,
  scheduleRuns: (id: string) => ['schedules', id, 'runs'] as const,
  retention: ['retention'] as const,
};
export const healthMetricsQuery = queryOptions({
  queryKey: opsKeys.healthMetrics,
  queryFn: async () => {
    const data = await api.healthMetrics();
    if (!data) throw new Error('指标端点不可达或返回非 200');
    return data;
  },
  refetchInterval: 30_000,
  staleTime: 0,
});
export const healthLiveQuery = queryOptions({
  queryKey: opsKeys.healthLive,
  queryFn: api.healthLive,
  refetchInterval: 10_000,
  staleTime: 0,
});
export const healthReadyQuery = queryOptions({
  queryKey: opsKeys.healthReady,
  queryFn: api.healthReady,
  refetchInterval: 10_000,
  staleTime: 0,
});
const sc = rpc.ops.schedules;
export const useSchedules = () =>
  useCursorList({
    queryKey: opsKeys.schedules,
    queryFn: (c, s) => sc.list({ query: F.pg(50, c) }, F.sig(s)),
  });
export const useScheduleRuns = (id: string, enabled = true) =>
  F.useQ(opsKeys.scheduleRuns(id), () => sc.runs({ params: { id }, query: {} }), {
    enabled,
    refetchInterval: (q) =>
      q.state.data?.some((r) => r.status === 'queued' || r.status === 'running') ? 2_000 : 5_000,
  });
export const useRetention = F.sQ(opsKeys.retention, () => rpc.ops.retention());
export const useUpdateRetention = F.bodyM(rpc.ops.updateRetention, [opsKeys.retention]);
export const useToggleSchedule = () =>
  F.useOptMut<S.Schedule, { id: string; enabled: boolean }, F.CursorPages<S.Schedule>>(
    ({ id, enabled }) => sc.update({ params: { id }, body: { enabled } }),
    opsKeys.schedules,
    (o, v) => F.mapPages(o, (it) => it.map((x) => (x.id === v.id ? { ...x, enabled: v.enabled } : x))),
    { onSettled: [opsKeys.schedules] },
  );
export const useCreateSchedule = F.bodyM(sc.create, undefined, { settled: [opsKeys.schedules] });
export const useUpdateSchedule = F.idInM(sc.update, undefined, { settled: [opsKeys.schedules] });
export const useDeleteSchedule = F.idM(sc.remove, undefined, { settled: [opsKeys.schedules] });
export const useRetryScheduleRun = F.sIdPM(
  'runId',
  sc.retry,
  (id) => [opsKeys.scheduleRuns(id), opsKeys.schedules],
  true,
);

// --- Security ---
const sec = rpc.security;
const SK = {
  policies: ['security', 'policies'] as const,
  events: (f: Pick<SecurityEventQuery, 'sourceKind' | 'action'>) => ['security', 'events', f] as const,
  approvalsAll: ['security', 'approvals'] as const,
  approvals: (st: S.PolicyApprovalStatus) => ['security', 'approvals', st] as const,
  violationsAll: ['security', 'violations'] as const,
  violations: (st: S.ViolationCaseStatus | 'all') => ['security', 'violations', st] as const,
};
export const useSecurityPolicies = F.sQ(SK.policies, () => sec.policies.list(), { staleTime: 0 });
export const useSecurityEvents = (f: { sourceKind?: S.PolicySourceKind; action?: S.ContentPolicyAction }) =>
  useCursorList({
    queryKey: SK.events(f),
    queryFn: (c) => sec.events.list({ query: F.pg(50, c, f) }),
    staleTime: 0,
  });
export const useSecurityApprovals = (status: S.PolicyApprovalStatus) =>
  useCursorList({
    queryKey: SK.approvals(status),
    queryFn: (c) => sec.approvals.list({ query: F.pg(50, c, { status }) }),
    staleTime: 0,
  });
export const useSecurityViolations = (status: S.ViolationCaseStatus | 'all') =>
  useCursorList({
    queryKey: SK.violations(status),
    queryFn: (c) => sec.violations.list({ query: F.pg(50, c, status === 'all' ? {} : { status }) }),
    staleTime: 0,
  });
export const useCreateSecurityPolicy = F.bodyM(sec.policies.create, [SK.policies]);
export const useUpdateSecurityPolicy = F.idInM(sec.policies.update, [SK.policies]);
export const useDeleteSecurityPolicy = F.idM(sec.policies.remove, [SK.policies]);
export const useDecideSecurityApproval = F.idInM(sec.approvals.decide, [SK.approvalsAll]);
export const useUpdateSecurityViolation = F.idInM(sec.violations.update, [SK.violationsAll]);

// --- Personal ---
const p = rpc.personal;
const PK = {
  sessions: ['me-sessions'] as const,
  shares: F.kn('personal-output-shares'),
  sharesAll: ['personal-output-shares'] as const,
  usage: (d: number) => ['personal-usage', d] as const,
  runs: (q: S.PersonalRunListQuery) =>
    ['personal-runs', q.days, q.agentId ?? null, q.status ?? null, q.trigger ?? null, q.cursor ?? null] as const,
  convs: F.kn('personal-conversations'),
  workConvs: ['personal-work', 'conversations'] as const,
  workOutputs: ['personal-work', 'outputs'] as const,
};
export const useUpdatePersonalProfile = F.bodyM(rpc.auth.profile, (c, profile) => {
  c.setQueryData<S.AuthMe>(meQuery.queryKey, (cur) =>
    cur?.authenticated ? { ...cur, user: { ...cur.user, name: profile.name } } : cur,
  );
  F.inv(c, meQuery.queryKey);
});
export const usePersonalSessions = F.sQ(PK.sessions, (o) => rpc.auth.sessions(undefined, o), {
  staleTime: 0,
  retry: (n, e) => !(e instanceof ApiError && e.status === 403) && n < 1,
});
export const useRevokePersonalSession = F.idM(rpc.auth.revokeSession, [PK.sessions]);
export const usePersonalOutputShares = (cursor: string | null, enabled = true) =>
  F.useQ(PK.shares(cursor), ({ signal }) => p.outputShares({ query: cursor ? { cursor } : {} }, F.sig(signal)), {
    enabled,
    staleTime: 0,
  });
export const useRevokePersonalOutputShare = F.idM(rpc.outputShares.revoke, [PK.sharesAll]);
export const usePersonalUsage = (days: number, enabled = true) =>
  F.useQ(PK.usage(days), ({ signal }) => p.usage({ query: { days } }, F.sig(signal)), {
    enabled,
    staleTime: 15_000,
  });
export const usePersonalRuns = (query: S.PersonalRunListQuery, enabled = true) =>
  F.useQ(PK.runs(query), ({ signal }) => p.runs({ query }, F.sig(signal)), {
    enabled,
    staleTime: 5_000,
  });
export const usePersonalConversations = (agentId: string | null, enabled = true) =>
  F.useFlat(
    PK.convs(agentId),
    (c, s) => p.conversations({ query: { ...(agentId ? { agentId } : {}), ...(c ? { cursor: c } : {}) } }, F.sig(s)),
    { enabled, staleTime: 0 },
  );
export const usePersonalWorkConversations = F.flatQ(PK.workConvs, p.conversations, 50, {
  staleTime: 0,
});
export const usePersonalWorkOutputs = F.sQ(PK.workOutputs, (o) => p.outputs({ query: { limit: 50 } }, o), {
  staleTime: 0,
});
