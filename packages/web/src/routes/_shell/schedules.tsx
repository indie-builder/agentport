import { createFileRoute } from '@tanstack/react-router';

import { schedulesSearchSchema } from '../-search.js';
import { agentsQuery, schedulesInfiniteQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { SchedulesPage } from '../../pages/ops.js';

export const Route = createFileRoute('/_shell/schedules')({
  validateSearch: schedulesSearchSchema,
  loader: ({ context }) => {
    prefetchWhenAuthed(context.queryClient, ['schedules.read'], () => {
      void context.queryClient.prefetchInfiniteQuery(schedulesInfiniteQuery);
      void context.queryClient.prefetchQuery(agentsQuery);
    });
  },
  component: SchedulesPage,
});
