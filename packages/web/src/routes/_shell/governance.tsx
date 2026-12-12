import { createFileRoute } from '@tanstack/react-router';

import { governanceSearchSchema } from '../-search.js';
import {
  alertSettingsQuery,
  budgetsInfiniteQuery,
  costSummaryQuery,
  departmentsInfiniteQuery,
} from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { GovernancePage } from '../../pages/governance.js';

export const Route = createFileRoute('/_shell/governance')({
  validateSearch: governanceSearchSchema,
  loaderDeps: ({ search }) => ({ tab: search.tab, days: search.days, groupBy: search.groupBy }),
  loader: ({ context, deps }) => {
    prefetchWhenAuthed(context.queryClient, ['governance.read'], () => {
      const tab = deps.tab ?? 'cost';
      if (tab === 'cost')
        void context.queryClient.prefetchQuery(costSummaryQuery(deps.days ?? 30, deps.groupBy ?? 'user'));
      else if (tab === 'budgets') void context.queryClient.prefetchInfiniteQuery(budgetsInfiniteQuery);
      else if (tab === 'departments') void context.queryClient.prefetchInfiniteQuery(departmentsInfiniteQuery);
      else if (tab === 'alerts') void context.queryClient.prefetchQuery(alertSettingsQuery);
    });
  },
  component: GovernancePage,
});
