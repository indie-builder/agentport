import { createFileRoute } from '@tanstack/react-router';

import { operationsSearchSchema } from '../-search.js';
import {
  attentionQuery,
  healthLiveQuery,
  healthMetricsQuery,
  healthReadyQuery,
  observabilitySnapshotQuery,
  overviewQuery,
  overviewTimeseriesQuery,
} from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { OverviewPage } from '../../pages/overview.js';

export const Route = createFileRoute('/_shell/operations')({
  validateSearch: operationsSearchSchema,
  loaderDeps: ({ search }) => ({ section: search.section, windowMinutes: search.windowMinutes }),
  loader: ({ context, deps }) => {
    prefetchWhenAuthed(context.queryClient, ['operations.read'], (me) => {
      const section = deps.section ?? 'overview';
      if (section === 'overview') {
        if (me.grants.some((g) => g.permissionId === 'overview.read')) {
          void context.queryClient.prefetchQuery(overviewQuery);
          void context.queryClient.prefetchQuery(overviewTimeseriesQuery(7));
        }
        void context.queryClient.prefetchQuery(healthMetricsQuery);
        void context.queryClient.prefetchQuery(attentionQuery);
      } else if (section === 'observability') {
        void context.queryClient.prefetchQuery(observabilitySnapshotQuery(deps.windowMinutes ?? 60));
      } else {
        void context.queryClient.prefetchQuery(healthLiveQuery);
        void context.queryClient.prefetchQuery(healthReadyQuery);
        void context.queryClient.prefetchQuery(healthMetricsQuery);
      }
    });
  },
  component: OverviewPage,
});
