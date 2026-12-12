import { createFileRoute } from '@tanstack/react-router';

import { agentDetailSearchSchema } from '../-search.js';
import { agentAccessQuery, agentDetailQuery, agentsQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { AgentDetailPage } from '../../pages/agents/agent-detail-page.js';

export const Route = createFileRoute('/_shell/agents/$agentId')({
  validateSearch: agentDetailSearchSchema,
  loader: ({ context, params }) => {
    prefetchWhenAuthed(context.queryClient, ['agents.read'], () => {
      void context.queryClient.prefetchQuery(agentsQuery);
      void context.queryClient
        .ensureQueryData(agentAccessQuery(params.agentId))
        .then((access) => {
          if (access.permissionIds.includes('agents.config.read')) {
            void context.queryClient.prefetchQuery(agentDetailQuery(params.agentId));
          }
        })
        .catch(() => undefined);
    });
  },
  component: AgentDetailPage,
});
