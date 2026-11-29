import type { AuthMe, PersonalRunListQuery } from '@agentport/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import {
  type Account,
  type AccountPage,
  ApiError,
  api,
  type PermissionCatalog,
  type RoleMatrix,
} from '../api.js';
import {
  AGENTS_QUERY_KEY,
  argQ,
  ME_QUERY_KEY,
  mut,
  pairMut,
  qry,
  queryClient,
  useFlatCursor,
  useIdQ,
} from './client.js';

export const meQuery = queryOptions<AuthMe>({
  queryKey: ME_QUERY_KEY,
  queryFn: async () => {
    const identity = await api.me();
    if (identity.authenticated) {
      const { bindChatIdentity } = await import('../chat-store.js');
      bindChatIdentity(identity.user.businessId);
    }
    return identity;
  },
  staleTime: 30_000,
});

export function clearSessionQueries(client = queryClient): void {
  client.clear();
}

export async function logoutAccount(): Promise<void> {
  await api.logout().catch(() => undefined);
  clearSessionQueries();
  const { useChatStore } = await import('../chat-store.js');
  useChatStore.getState().reset();
}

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
  sessions: ['me-sessions'] as const,
  outputShares: (cursor: string | null) => ['personal-output-shares', cursor] as const,
  outputSharesAll: ['personal-output-shares'] as const,
  usage: (days: number) => ['personal-usage', days] as const,
  runs: (q: PersonalRunListQuery) =>
    [
      'personal-runs',
      q.days,
      q.agentId ?? null,
      q.status ?? null,
      q.trigger ?? null,
      q.cursor ?? null,
    ] as const,
  conversations: (agentId: string | null) => ['personal-conversations', agentId] as const,
  workConversations: ['personal-work', 'conversations'] as const,
  workOutputs: ['personal-work', 'outputs'] as const,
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
    { staleTime: 10_000 },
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

export const useUpdatePersonalProfile = mut(api.updatePersonalProfile, (profile, _v, client) => {
  client.setQueryData<AuthMe>(meQuery.queryKey, (cur) =>
    cur?.authenticated ? { ...cur, user: { ...cur.user, name: profile.name } } : cur,
  );
  return [meQuery.queryKey];
});
export const usePersonalSessions = qry(k.sessions, ({ signal }) => api.meSessions(signal), {
  staleTime: 0,
  retry: (count, error) => !(error instanceof ApiError && error.status === 403) && count < 1,
});
export const useRevokePersonalSession = mut(api.revokeMeSession, [k.sessions]);
export const usePersonalOutputShares = argQ(
  k.outputShares,
  (cursor: string | null, s) => api.personalOutputShares(cursor === null ? {} : { cursor }, s),
  { staleTime: 0 },
);
export const useRevokePersonalOutputShare = mut(api.revokePersonalOutputShare, [k.outputSharesAll]);
export const usePersonalUsage = argQ(k.usage, api.personalUsage, { staleTime: 15_000 });
export const usePersonalRuns = argQ(k.runs, api.personalRuns, { staleTime: 5_000 });
export const usePersonalConversations = (agentId: string | null, enabled = true) =>
  useFlatCursor(
    k.conversations(agentId),
    (c, s) =>
      api.personalConversations(
        { ...(agentId === null ? {} : { agentId }), ...(c === undefined ? {} : { cursor: c }) },
        s,
      ),
    { enabled, staleTime: 0 },
  );
export const usePersonalWorkConversations = (enabled = true) =>
  useFlatCursor(
    k.workConversations,
    (c, s) =>
      api.personalConversations({ limit: 50, ...(c === undefined ? {} : { cursor: c }) }, s),
    { enabled, staleTime: 0 },
  );
export const usePersonalWorkOutputs = qry(
  k.workOutputs,
  ({ signal }) => api.personalOutputs({ limit: 50 }, signal),
  { staleTime: 0 },
);
