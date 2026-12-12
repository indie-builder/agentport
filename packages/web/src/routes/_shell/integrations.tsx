import { createFileRoute } from '@tanstack/react-router';

import { integrationsSearchSchema } from '../-search.js';
import { agentsQuery, apiTokensInfiniteQuery, webhookEndpointsInfiniteQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { IntegrationsPage } from '../../pages/integrations.js';

export const Route = createFileRoute('/_shell/integrations')({
  validateSearch: integrationsSearchSchema,
  loaderDeps: ({ search }) => ({ tab: search.tab }),
  loader: ({ context, deps }) => {
    prefetchWhenAuthed(context.queryClient, ['integrations.read'], () => {
      if ((deps.tab ?? 'tokens') === 'webhooks') {
        void context.queryClient.prefetchInfiniteQuery(webhookEndpointsInfiniteQuery);
      } else {
        void context.queryClient.prefetchInfiniteQuery(apiTokensInfiniteQuery);
        void context.queryClient.prefetchQuery(agentsQuery);
      }
    });
  },
  component: IntegrationsPage,
});
