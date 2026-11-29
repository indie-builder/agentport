import { queryOptions, useQuery } from '@tanstack/react-query';
import {
  type Account,
  type AccountPage,
  api,
  type PermissionCatalog,
  type RoleMatrix,
} from '../api.js';
import { AGENTS_QUERY_KEY } from './agents.js';
import { mut, pairMut, qry, useIdQ } from './client.js';
import { ME_QUERY_KEY } from './session.js';

type AccountsQuery = {
  q: string;
  status?: Account['status'];
  roleId?: string;
  limit: number;
  offset: number;
};

const k = {
  accounts: (query: AccountsQuery) => ['accounts', query] as const,
  accountsAll: ['accounts'] as const,
  permissionCatalog: ['permission-catalog'] as const,
  roleMatrix: ['role-matrix'] as const,
  identities: (agentId: string | null, query: { q?: string; limit?: number; offset?: number }) =>
    ['identities', agentId, query] as const,
};

export const accountQuery = (query: AccountsQuery) => {
  const normalized: AccountsQuery = {
    q: query.q,
    limit: query.limit,
    offset: query.offset,
    ...(query.status === undefined ? {} : { status: query.status }),
    ...(query.roleId === undefined ? {} : { roleId: query.roleId }),
  };
  return queryOptions<AccountPage>({
    queryKey: k.accounts(normalized),
    queryFn: ({ signal }) => api.accounts(normalized, signal),
    staleTime: 0,
  });
};

export const permissionCatalogQuery = queryOptions<PermissionCatalog>({
  queryKey: k.permissionCatalog,
  queryFn: ({ signal }) => api.permissions(signal),
  staleTime: 5 * 60_000,
});

export const roleMatrixQuery = queryOptions<RoleMatrix>({
  queryKey: k.roleMatrix,
  queryFn: ({ signal }) => api.roles(signal),
  staleTime: 0,
});

export const useIdentities = (
  agentId: string | null,
  query: { q?: string; limit?: number; offset?: number } = {},
) =>
  useIdQ(
    k.identities(agentId, query),
    agentId,
    (id, s) => api.identities({ ...query, agentId: id }, s),
    {
      staleTime: 10_000,
    },
  );

export const useAccounts = (query: AccountsQuery) => useQuery(accountQuery(query));
export const useRoleMatrix = qry(roleMatrixQuery.queryKey, ({ signal }) => api.roles(signal), {
  staleTime: 0,
});
export const useCreateAccount = mut(api.createAccount, [k.accountsAll]);
export const useUpdateAccount = pairMut('businessId', 'input', api.updateAccount, [
  k.accountsAll,
  ME_QUERY_KEY,
]);
export const useSetAccountStatus = pairMut('businessId', 'status', api.setAccountStatus, [
  k.accountsAll,
]);
export const useResetAccountPassword = pairMut('businessId', 'password', api.resetAccountPassword);
export const useDeleteAccount = mut(api.deleteAccount, [k.accountsAll]);
export const useSetAccountRoles = pairMut('businessId', 'roleIds', api.setAccountRoles, [
  k.accountsAll,
  ME_QUERY_KEY,
]);
export const useSaveRoleMatrix = mut(api.saveRoles, (matrix, _v, client) => {
  client.setQueryData(roleMatrixQuery.queryKey, matrix);
  return [ME_QUERY_KEY, AGENTS_QUERY_KEY];
});
export const useChangePassword = pairMut('currentPassword', 'newPassword', api.changePassword);
