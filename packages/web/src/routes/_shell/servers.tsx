import { createFileRoute } from '@tanstack/react-router';

import { serversSearchSchema } from '../-search.js';
import { agentsQuery, connectorCatalogQuery, serversInfiniteQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { ServersPage } from '../../pages/servers/index.js';

export const Route = createFileRoute('/_shell/servers')({
  validateSearch: serversSearchSchema,
  loader: ({ context }) => {
    prefetchWhenAuthed(context.queryClient, ['servers.read'], () => {
      void context.queryClient.prefetchInfiniteQuery(serversInfiniteQuery);
      void context.queryClient.prefetchQuery(connectorCatalogQuery);
      void context.queryClient.prefetchQuery(agentsQuery);
    });
  },
  component: ServersPage,
});
