import type { AuthMe, PermissionId } from '@agentport/shared';
import { type QueryClient, queryOptions } from '@tanstack/react-query';

import { rpc } from '../orpc.js';
import { fetchAuthBootstrap } from './bootstrap.js';
import { queryClient } from './client.js';

export const ME_QUERY_KEY = ['me'] as const;
const UNREAD_NOTIFICATION_COUNT_KEY = ['notifications', 'unread-count'] as const;
export const clearSessionQueries = (client = queryClient): void => client.clear();

export const meQuery = queryOptions({
  queryKey: ME_QUERY_KEY,
  queryFn: async ({ signal }) => {
    const { me: identity, unreadCount } = await fetchAuthBootstrap(
      (sig) => rpc.auth.me(undefined, sig ? { signal: sig } : {}),
      signal,
    );
    if (unreadCount !== undefined) queryClient.setQueryData(UNREAD_NOTIFICATION_COUNT_KEY, { unreadCount });
    if (identity.authenticated) (await import('../chat-store.js')).bindChatIdentity(identity.user.businessId);
    return identity;
  },
  staleTime: 30_000,
});

export function prefetchWhenAuthed(
  client: QueryClient,
  permissions: readonly PermissionId[],
  run: (me: Extract<AuthMe, { authenticated: true }>) => void,
): void {
  const dispatch = (me: AuthMe | undefined) => {
    if (!me?.authenticated) return;
    if (permissions.length > 0 && !permissions.some((id) => me.grants.some((g) => g.permissionId === id))) return;
    run(me);
  };
  const cached = client.getQueryData<AuthMe>(meQuery.queryKey);
  if (cached !== undefined) {
    dispatch(cached);
    return;
  }
  void client
    .ensureQueryData(meQuery)
    .then(dispatch)
    .catch(() => undefined);
}

export async function logoutAccount(): Promise<void> {
  await rpc.auth.logout().catch(() => undefined);
  clearSessionQueries();
  (await import('../chat-store.js')).useChatStore.getState().reset();
  (await import('../user-events.js')).useBackgroundRunsStore.getState().reset();
}
