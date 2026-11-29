import type { CostGroupBy, ResourceGrant, ResourceKind } from '@agentport/shared';
import { api } from '../api.js';
import { AGENTS_QUERY_KEY } from './agents.js';
import { mut, pairMut, qry, useFlatCursor, useQ } from './client.js';
import { dataDomainKeys } from './data-domains.js';
import { runtimeEnvironmentKeys } from './platform.js';
import { pluginKeys } from './plugins.js';
import { SERVERS_QUERY_KEY } from './servers.js';
import { SKILLS_QUERY_KEY } from './skills.js';

const PAGE = 50;
const k = {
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

const deptKeys = [k.departments, k.budgets, k.handoverAll];

export const useDepartments = (enabled = true) =>
  useFlatCursor(
    k.departments,
    (c, s) => api.departments({ limit: PAGE, ...(c === undefined ? {} : { cursor: c }) }, s),
    { enabled, staleTime: 0 },
  );
export const useBudgets = (enabled = true) =>
  useFlatCursor(
    k.budgets,
    (c, s) => api.budgets({ limit: PAGE, ...(c === undefined ? {} : { cursor: c }) }, s),
    { enabled, staleTime: 0 },
  );
export const useResourceGrants = (resourceKind: ResourceKind, resourceId: string) =>
  useQ(k.grants(resourceKind, resourceId), () => api.resourceGrants({ resourceKind, resourceId }), {
    enabled: resourceId.length > 0,
    staleTime: 0,
  });
export const useGovernanceResources = (resourceKind: ResourceKind, q: string, enabled = true) =>
  useFlatCursor(
    k.resources(resourceKind, q),
    (c, s) =>
      api.governanceResources(
        {
          resourceKind,
          limit: PAGE,
          ...(q.trim() ? { q: q.trim() } : {}),
          ...(c === undefined ? {} : { cursor: c }),
        },
        s,
      ),
    { enabled, staleTime: 10_000 },
  );
export const useGovernanceIdentities = (q: string, enabled = true) =>
  useFlatCursor(
    k.identities(q),
    (c, s) =>
      api.governanceIdentities(
        {
          limit: PAGE,
          ...(q.trim() ? { q: q.trim() } : {}),
          ...(c === undefined ? {} : { cursor: c }),
        },
        s,
      ),
    { enabled, staleTime: 10_000 },
  );
export const useHandover = (businessId: string) =>
  useQ(k.handover(businessId), () => api.handoverChecklist(businessId), {
    enabled: businessId.length > 0,
    staleTime: 0,
  });
export const useCostSummary = (days: number, groupBy: CostGroupBy) =>
  useQ(k.cost(days, groupBy), () => api.costSummary(days, groupBy), { staleTime: 30_000 });

export const useAlertSettings = qry(k.alerts, api.alertSettings, { staleTime: 0 });
export const useCreateDepartment = mut(api.createDepartment, [k.departments]);
export const useUpdateDepartment = pairMut('id', 'name', api.updateDepartment, deptKeys);
export const useDeleteDepartment = mut(api.deleteDepartment, deptKeys);
export const useSetDepartmentMembers = pairMut('id', 'members', api.setDepartmentMembers, [
  k.departments,
  k.handoverAll,
]);
export const useUpsertBudget = mut(api.upsertBudget, [k.budgets]);
export const useDeleteBudget = mut(api.deleteBudget, [k.budgets]);
export const useUpsertResourceGrant = mut(api.upsertResourceGrant, [k.grantsAll]);
export const useDeleteResourceGrant = mut(
  (v: ResourceGrant) =>
    api.deleteResourceGrant({
      resourceKind: v.resourceKind,
      resourceId: v.resourceId,
      businessId: v.businessId,
    }),
  [k.grantsAll],
);
export const useTransferHandover = pairMut('businessId', 'toBusinessId', api.transferHandover, [
  ['governance'],
  [AGENTS_QUERY_KEY[0]],
  ['knowledge'],
  [dataDomainKeys.all[0]],
  [SKILLS_QUERY_KEY[0]],
  [SERVERS_QUERY_KEY[0]],
  [pluginKeys.all[0]],
  [runtimeEnvironmentKeys.all[0]],
  ['schedules'],
]);
export const useUpdateAlertSettings = mut(api.updateAlertSettings, (settings, _v, client) => {
  client.setQueryData(k.alerts, settings);
});
