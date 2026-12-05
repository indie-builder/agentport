import { queryOptions } from '@tanstack/react-query';

import { rpc } from '../orpc.js';
import { queryClient } from './client.js';

export const ME_QUERY_KEY = ['me'] as const;

export const meQuery = queryOptions({
  queryKey: ME_QUERY_KEY,
  queryFn: async () => {
    const identity = await rpc.auth.me();
    if (identity.authenticated) {
      const { bindChatIdentity } = await import('../chat-store.js');
      bindChatIdentity(identity.user.businessId);
    }
    return identity;
  },
  staleTime: 30_000,
});

export const clearSessionQueries = (client = queryClient): void => client.clear();

export async function logoutAccount(): Promise<void> {
  await rpc.auth.logout().catch(() => undefined);
  clearSessionQueries();
  const { useChatStore } = await import('../chat-store.js');
  useChatStore.getState().reset();
}
