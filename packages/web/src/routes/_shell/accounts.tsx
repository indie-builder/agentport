import { createFileRoute } from '@tanstack/react-router';

import { accountsSearchSchema } from '../-search.js';
import { accountQuery, roleMatrixQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { AccountsPage } from '../../pages/accounts.js';

export const Route = createFileRoute('/_shell/accounts')({
  validateSearch: accountsSearchSchema,
  loaderDeps: ({ search }) => ({ q: search.q, status: search.status, role: search.role, page: search.page }),
  loader: ({ context, deps }) => {
    prefetchWhenAuthed(context.queryClient, ['accounts.read'], (me) => {
      void context.queryClient.prefetchQuery(
        accountQuery({
          q: deps.q?.trim() ?? '',
          ...(deps.status && deps.status !== 'all' ? { status: deps.status } : {}),
          ...(deps.role ? { roleId: deps.role } : {}),
          limit: 50,
          offset: (deps.page - 1) * 50,
        }),
      );
      if (me.grants.some((g) => g.permissionId === 'roles.read')) {
        void context.queryClient.prefetchQuery(roleMatrixQuery);
      }
    });
  },
  component: AccountsPage,
});
