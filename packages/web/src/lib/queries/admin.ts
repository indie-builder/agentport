import type * as S from '@agentport/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';

import { ApiError, type AuditQuery } from '../api.js';
import { rpc } from '../orpc.js';
import { toastError } from '../toast.js';
import * as F from './_factory.js';
import {
  accountQuery,
  type AccountsQuery,
  alertSettingsQuery,
  apiTokensInfiniteQuery,
  attentionQuery,
  auditInfiniteQuery,
  budgetsInfiniteQuery,
  costSummaryQuery,
  departmentsInfiniteQuery,
  healthLiveQuery,
  healthMetricsQuery,
  healthReadyQuery,
  modelProvidersQuery,
  notificationsInfiniteQuery,
  observabilitySnapshotQuery,
  overviewQuery,
  overviewTimeseriesQuery,
  permissionCatalogQuery,
  roleMatrixQuery,
  schedulesInfiniteQuery,
  securityApprovalsInfiniteQuery,
  securityEventsInfiniteQuery,
  securityPoliciesQuery,
  securityViolationsInfiniteQuery,
  webhookEndpointsInfiniteQuery,
} from './preload.js';
import { ME_QUERY_KEY, meQuery } from './session.js';

export { accountQuery, healthLiveQuery, healthMetricsQuery, healthReadyQuery, permissionCatalogQuery, roleMatrixQuery };

// --- Audit, Search & Overview ---
export const OVERVIEW_QUERY_KEY = F.OVERVIEW_QUERY_KEY;
const S15 = { staleTime: 15_000 } as const;
const S10 = { staleTime: 10_000 } as const;
export const useAudit = (q: Omit<AuditQuery, 'before' | 'cursor' | 'limit'>) => useInfiniteQuery(auditInfiniteQuery(q));
export const searchQuery = (q: string, limit: number) => {
  const n = q.trim().slice(0, 128);
  return F.qO(['search', n, limit], ({ signal }) => rpc.search.search({ query: { q: n, limit } }, F.sig(signal)), {
    enabled: n.length > 0,
    ...S15,
  });
};
export const useAttention = (enabled = true) => useQuery({ ...attentionQuery, enabled, refetchInterval: 15_000 });
export const useOverview = (enabled = true) => useQuery({ ...overviewQuery, enabled });
export const useOverviewTimeseries = (days = 7, enabled = true) =>
  useQuery({ ...overviewTimeseriesQuery(days), enabled });

// --- Auth, Accounts & Roles ---
const ACCT = ['accounts'] as const;
const ROLES = ['role-matrix'] as const;
const ac = rpc.auth.accounts;
export const useIdentities = (id: string | null, q: { q?: string; limit?: number; offset?: number } = {}) =>
  F.useQ(
    ['identities', id, q],
    ({ signal }) => rpc.agents.identities({ query: { ...q, agentId: id ?? '' } }, F.sig(signal)),
    { enabled: id !== null, ...S10 },
  );
export const useAccounts = (q: AccountsQuery) => useQuery(accountQuery(q));
export const useRoleMatrix = (enabled = true) => useQuery({ ...roleMatrixQuery, enabled });
export const useCreateAccount = F.bodyM(ac.create, [ACCT]);
export const useUpdateAccount = F.pBM('businessId', 'businessId', 'input', ac.update, [ACCT, ME_QUERY_KEY]);
export const useSetAccountStatus = F.pFieldM('businessId', 'status', ac.status, [ACCT]);
export const useResetAccountPassword = F.pFieldM('businessId', 'password', ac.password);
export const useDeleteAccount = F.pM('businessId', ac.delete, [ACCT]);
export const useSetAccountRoles = F.pFieldM('businessId', 'roleIds', ac.roles, [ACCT, ME_QUERY_KEY]);
export const useSaveRoleMatrix = F.bodyM(rpc.auth.roles.replace, (c, matrix) => {
  c.setQueryData(ROLES, matrix);
  F.inv(c, ME_QUERY_KEY, F.AGENTS_QUERY_KEY);
});
export const useChangePassword = F.bodyM(rpc.auth.changePassword);

// --- Governance ---
const g = rpc.governance;
const [DEPTS, BUDGETS, GRANTS, HANDOVER, ALERTS] = [
  ['governance', 'departments'],
  ['governance', 'budgets'],
  ['governance', 'grants'],
  ['governance', 'handover'],
  ['governance', 'alerts'],
] as const;
const deptInv = [DEPTS, BUDGETS, HANDOVER] as const;
const handoverInv = [
  ['governance'],
  F.AGENTS_QUERY_KEY,
  ['knowledge'],
  ['data-domains'],
  F.SKILLS_QUERY_KEY,
  F.SERVERS_QUERY_KEY,
  ['plugins'],
  ['runtime-environments'],
  ['schedules'],
] as const;
export const useDepartments = (enabled = true) =>
  useInfiniteQuery({ ...departmentsInfiniteQuery, enabled, select: F.flat });
export const useBudgets = (enabled = true) => useInfiniteQuery({ ...budgetsInfiniteQuery, enabled, select: F.flat });
export const useResourceGrants = (k: S.ResourceKind, id: string) =>
  F.useQ(
    [...GRANTS, k, id],
    ({ signal }) => g.resourceGrants.list({ query: { resourceKind: k, resourceId: id } }, F.sig(signal)),
    {
      enabled: id.length > 0,
      staleTime: 0,
    },
  );
export const useGovernanceResources = (k: S.ResourceKind, q: string, enabled = true) =>
  F.usePage(
    ['governance', 'resources', k, q],
    g.resources,
    50,
    { resourceKind: k, ...(q.trim() ? { q: q.trim() } : {}) },
    { enabled, ...S10, select: F.flat },
  );
export const useGovernanceIdentities = (q: string, enabled = true) =>
  F.usePage(['governance', 'identities', q], g.identities, 50, q.trim() ? { q: q.trim() } : {}, {
    enabled,
    ...S10,
    select: F.flat,
  });
export const useHandover = (id: string) =>
  F.useQ([...HANDOVER, id], ({ signal }) => g.handover.checklist({ params: { businessId: id } }, F.sig(signal)), {
    enabled: id.length > 0,
    staleTime: 0,
  });
export const useCostSummary = (days: number, groupBy: S.CostGroupBy) => useQuery(costSummaryQuery(days, groupBy));
export const useAlertSettings = (enabled = true) => useQuery({ ...alertSettingsQuery, enabled });
export const useCreateDepartment = F.wrapM('name', g.departments.create, [DEPTS]);
export const useUpdateDepartment = F.pFieldM('id', 'name', g.departments.update, deptInv);
export const useDeleteDepartment = F.idM(g.departments.remove, deptInv);
export const useSetDepartmentMembers = F.pFieldM('id', 'members', g.departments.members, [DEPTS, HANDOVER]);
export const useUpsertBudget = F.bodyM(g.budgets.upsert, [BUDGETS]);
export const useDeleteBudget = F.idM(g.budgets.remove, [BUDGETS]);
export const useUpsertResourceGrant = F.bodyM(g.resourceGrants.upsert, [GRANTS]);
export const useDeleteResourceGrant = F.mut(
  ({ resourceKind, resourceId, businessId }: S.ResourceGrant) =>
    g.resourceGrants.remove({ query: { resourceKind, resourceId, businessId } }),
  [GRANTS],
);
export const useTransferHandover = F.pFieldM('businessId', 'toBusinessId', g.handover.transfer, handoverInv);
export const useUpdateAlertSettings = F.bodyM(g.alerts.update, (c, s) => c.setQueryData(ALERTS, s));

// --- Integrations, Models, Observability & Notifications ---
const TOK = ['integrations', 'tokens'] as const;
const WH = ['integrations', 'webhooks'] as const;
const whDel = (id: string) => ['integrations', 'webhooks', id, 'deliveries'] as const;
const { webhooks: wh, tokens: tk } = rpc.integrations;
const GC0 = { gcTime: 0 } as const;
export const useApiTokens = (enabled = true) =>
  useInfiniteQuery({ ...apiTokensInfiniteQuery, enabled, select: F.flat });
export const useWebhookEndpoints = (enabled = true) =>
  useInfiniteQuery({ ...webhookEndpointsInfiniteQuery, enabled, select: F.flat });
export const useWebhookDeliveries = (id: string | null, status?: S.WebhookDeliveryStatus) =>
  F.useIdPage([...whDel(id ?? ''), status ?? 'all'], id ?? '', wh.deliveries, 20, status ? { status } : {}, {
    enabled: id !== null,
    staleTime: 0,
    select: F.flat,
  });
export const useCreateApiToken = F.bodyM(tk.create, [TOK], GC0);
export const useRotateApiToken = F.idInM(tk.rotate, [TOK], GC0);
export const useRevokeApiToken = F.idM(tk.revoke, [TOK]);
export const useCreateWebhookEndpoint = F.bodyM(wh.create, [WH], GC0);
export const useUpdateWebhookEndpoint = F.idPatM(wh.update, [WH]);
export const useRotateWebhookSecret = F.idInM(wh.rotateSecret, [WH], GC0);
export const useTestWebhookEndpoint = F.idM(wh.test, (c, _, id) => F.inv(c, whDel(id), WH));
export const useRedeliverWebhook = F.paramsM(wh.redeliver, (c, _, v) => F.inv(c, whDel(v.id), WH));
export const useRemoveWebhookEndpoint = F.idM(wh.remove, [WH]);

const obsAll = ['observability'] as const;
const obsSlo = ['observability', 'slo'] as const;
export const useObservabilitySnapshot = (w: number) => useQuery(observabilitySnapshotQuery(w));
export const useSloSettings = F.sQ(obsSlo, (o) => rpc.observability.slo.get(undefined, o), F.ST0);
export const useUpdateSloSettings = F.bodyM(rpc.observability.slo.update, (c, s) => {
  c.setQueryData(obsSlo, s);
  F.inv(c, obsAll);
});

const mp = rpc.modelProviders;
const mpKeys = [['model-providers'], obsAll] as const;
export const useModelProviders = (enabled = true) => useQuery({ ...modelProvidersQuery, enabled });
export const useCreateModelProvider = F.bodyM(mp.create, mpKeys);
export const useUpdateModelProvider = F.idInM(mp.update, mpKeys);
export const useDeleteModelProvider = F.idM(mp.remove, mpKeys);
export const useTestModelProvider = F.idM(mp.test, mpKeys);

const notifAll = ['notifications'] as const;
const notif = rpc.notifications;
export const useNotifications = (u: boolean) =>
  useInfiniteQuery({
    ...notificationsInfiniteQuery(u),
    refetchInterval: 30_000,
    refetchIntervalInBackground: true,
    select: (d) => ({ items: d.pages.flatMap((p) => p.items), unreadCount: d.pages[0]?.unreadCount ?? 0 }),
  });
export const useUnreadNotificationCount = F.sQ(['notifications', 'unread-count'], (o) => notif.unreadCount({}, o), {
  ...S15,
  refetchInterval: 30_000,
});
export const useMarkNotificationRead = F.idM(notif.markRead, [notifAll], { onError: toastError });
export const useMarkAllNotificationsRead = F.mut(() => notif.markAllRead({}), [notifAll], { onError: toastError });

// --- Ops, Health & Schedules ---
export const opsKeys = { schedules: ['schedules'] as const };
const RET = ['retention'] as const;
const scRuns = (id: string) => ['schedules', id, 'runs'] as const;
const sc = rpc.ops.schedules;
const scSet = { settled: [opsKeys.schedules] } as const;
export const useSchedules = () => useInfiniteQuery(schedulesInfiniteQuery);
export const useScheduleRuns = (id: string, enabled = true) =>
  F.useQ(scRuns(id), ({ signal }) => sc.runs({ params: { id }, query: {} }, F.sig(signal)), {
    enabled,
    refetchInterval: (q) => (q.state.data?.some(F.isActive) ? 2_000 : 5_000),
  });
export const useRetention = F.sQ(RET, (o) => rpc.ops.retention(undefined, o));
export const useUpdateRetention = F.bodyM(rpc.ops.updateRetention, [RET]);
export const useToggleSchedule = F.optPagesM<S.Schedule, { id: string; enabled: boolean }, S.Schedule>(
  ({ id, enabled }) => sc.update({ params: { id }, body: { enabled } }),
  opsKeys.schedules,
  (it, v) => it.map((x) => (x.id === v.id ? { ...x, enabled: v.enabled } : x)),
  [opsKeys.schedules],
);
export const useCreateSchedule = F.bodyM(sc.create, undefined, scSet);
export const useUpdateSchedule = F.idInM(sc.update, undefined, scSet);
export const useDeleteSchedule = F.idM(sc.remove, undefined, scSet);
export const useRetryScheduleRun = F.sIdPM('runId', sc.retry, (id) => [scRuns(id), opsKeys.schedules], true);

// --- Security ---
const sec = rpc.security;
const POL = ['security', 'policies'] as const;
export const useSecurityPolicies = (enabled = true) => useQuery({ ...securityPoliciesQuery, enabled });
export const useSecurityEvents = (f: { sourceKind?: S.PolicySourceKind; action?: S.ContentPolicyAction }) =>
  useInfiniteQuery(securityEventsInfiniteQuery(f));
export const useSecurityApprovals = (status: S.PolicyApprovalStatus) =>
  useInfiniteQuery(securityApprovalsInfiniteQuery(status));
export const useSecurityViolations = (st: S.ViolationCaseStatus | 'all') =>
  useInfiniteQuery(securityViolationsInfiniteQuery(st));
export const useCreateSecurityPolicy = F.bodyM(sec.policies.create, [POL]);
export const useUpdateSecurityPolicy = F.idInM(sec.policies.update, [POL]);
export const useDeleteSecurityPolicy = F.idM(sec.policies.remove, [POL]);
export const useDecideSecurityApproval = F.idInM(sec.approvals.decide, [['security', 'approvals']]);
export const useUpdateSecurityViolation = F.idInM(sec.violations.update, [['security', 'violations']]);

// --- Personal ---
const p = rpc.personal;
const SESSIONS = ['me-sessions'] as const;
const SHARES = ['personal-output-shares'] as const;
export const useUpdatePersonalProfile = F.bodyM(rpc.auth.profile, (c, profile) => {
  c.setQueryData<S.AuthMe>(meQuery.queryKey, (cur) =>
    cur?.authenticated ? { ...cur, user: { ...cur.user, name: profile.name } } : cur,
  );
  F.inv(c, meQuery.queryKey);
});
export const usePersonalSessions = F.sQ(SESSIONS, (o) => rpc.auth.sessions(undefined, o), {
  staleTime: 0,
  retry: (n, e) => !(e instanceof ApiError && e.status === 403) && n < 1,
});
export const useRevokePersonalSession = F.idM(rpc.auth.revokeSession, [SESSIONS]);
export const usePersonalOutputShares = (cursor: string | null, enabled = true) =>
  F.useQ([...SHARES, cursor], ({ signal }) => p.outputShares({ query: F.cq(cursor ?? undefined) }, F.sig(signal)), {
    enabled,
    staleTime: 0,
  });
export const useRevokePersonalOutputShare = F.idM(rpc.outputShares.revoke, [SHARES]);
export const usePersonalUsage = (days: number, enabled = true) =>
  F.useQ(['personal-usage', days], ({ signal }) => p.usage({ query: { days } }, F.sig(signal)), { enabled, ...S15 });
export const usePersonalRuns = (q: S.PersonalRunListQuery, enabled = true) =>
  F.useQ(
    ['personal-runs', q.days, q.agentId ?? null, q.status ?? null, q.trigger ?? null, q.cursor ?? null],
    ({ signal }) => p.runs({ query: q }, F.sig(signal)),
    { enabled, staleTime: 5_000 },
  );
export const usePersonalConversations = (agentId: string | null, enabled = true) =>
  F.usePage(['personal-conversations', agentId], p.conversations, 0, agentId ? { agentId } : {}, {
    enabled,
    staleTime: 0,
    select: F.flat,
  });
export const usePersonalWorkConversations = F.flatQ(['personal-work', 'conversations'], p.conversations, 50, F.ST0);
export const usePersonalWorkOutputs = F.sQ(
  ['personal-work', 'outputs'],
  (o) => p.outputs({ query: { limit: 50 } }, o),
  F.ST0,
);
