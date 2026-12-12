import { createFileRoute } from '@tanstack/react-router';

import { runsSearchSchema } from '../-search.js';
import { agentsQuery, runsInfiniteQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { RunsPage } from '../../pages/runs/index.js';

const utcWindowIso = (days: number) => {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (days - 1) * 86_400_000,
  ).toISOString();
};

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
