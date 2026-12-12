import { createFileRoute } from '@tanstack/react-router';

import { runsSearchSchema } from '../-search.js';
import { agentsQuery, runsInfiniteQuery, utcWindowIso } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { RunsPage } from '../../pages/runs/index.js';

export const Route = createFileRoute('/_shell/runs/')({
  validateSearch: runsSearchSchema,
  loaderDeps: ({ search }) => ({
    agent: search.agent,
    status: search.status,
    trigger: search.trigger,
    range: search.range,
  }),
  loader: ({ context, deps }) => {
    prefetchWhenAuthed(context.queryClient, ['runs.read'], () => {
      void context.queryClient.prefetchQuery(agentsQuery);
      void context.queryClient.prefetchInfiniteQuery(
        runsInfiniteQuery({
          ...(deps.agent ? { agentId: deps.agent } : {}),
          ...(deps.status ? { status: deps.status } : {}),
          ...(deps.trigger ? { trigger: deps.trigger } : {}),
          ...(deps.range ? { since: utcWindowIso(Number(deps.range)) } : {}),
        }),
      );
    });
  },
  component: RunsPage,
});
