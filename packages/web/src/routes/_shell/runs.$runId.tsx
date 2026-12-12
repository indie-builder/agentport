import { createFileRoute } from '@tanstack/react-router';

import { runDetailSearchSchema } from '../-search.js';
import { runApprovalsQuery, runQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { RunDetailPage } from '../../pages/runs/run-detail.js';

export const Route = createFileRoute('/_shell/runs/$runId')({
  validateSearch: runDetailSearchSchema,
  loader: ({ context, params }) => {
    prefetchWhenAuthed(context.queryClient, ['runs.read'], () => {
      void context.queryClient.prefetchQuery(runQuery(params.runId));
      void context.queryClient.prefetchQuery(runApprovalsQuery(params.runId));
    });
  },
  component: RunDetailPage,
});
