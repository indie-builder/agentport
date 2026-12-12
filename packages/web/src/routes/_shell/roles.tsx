import { createFileRoute } from '@tanstack/react-router';

import { rolesSearchSchema } from '../-search.js';
import { permissionCatalogQuery, roleMatrixQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { RolesPage } from '../../pages/roles.js';

export const Route = createFileRoute('/_shell/roles')({
  validateSearch: rolesSearchSchema,
  loader: ({ context }) => {
    prefetchWhenAuthed(context.queryClient, ['roles.read'], () => {
      void context.queryClient.prefetchQuery(roleMatrixQuery);
      void context.queryClient.prefetchQuery(permissionCatalogQuery);
    });
  },
  component: RolesPage,
});
