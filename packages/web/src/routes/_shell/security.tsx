import { createFileRoute } from '@tanstack/react-router';

import { securitySearchSchema } from '../-search.js';
import {
  securityApprovalsInfiniteQuery,
  securityEventsInfiniteQuery,
  securityPoliciesQuery,
  securityViolationsInfiniteQuery,
} from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { SecurityPage } from '../../pages/security.js';

export const Route = createFileRoute('/_shell/security')({
  validateSearch: securitySearchSchema,
  loaderDeps: ({ search }) => ({
    tab: search.tab,
    approvalStatus: search.approvalStatus,
    eventAction: search.eventAction,
    eventSource: search.eventSource,
    violationStatus: search.violationStatus,
  }),
  loader: ({ context, deps }) => {
    prefetchWhenAuthed(context.queryClient, ['security.read'], () => {
      const tab = deps.tab ?? 'policies';
      void context.queryClient.prefetchInfiniteQuery(securityApprovalsInfiniteQuery('pending'));
      void context.queryClient.prefetchInfiniteQuery(securityViolationsInfiniteQuery('open'));
      if (tab === 'policies') void context.queryClient.prefetchQuery(securityPoliciesQuery);
      else if (tab === 'events') {
        void context.queryClient.prefetchInfiniteQuery(
          securityEventsInfiniteQuery({
            ...(deps.eventAction ? { action: deps.eventAction } : {}),
            ...(deps.eventSource ? { sourceKind: deps.eventSource } : {}),
          }),
        );
      } else if (tab === 'approvals' && deps.approvalStatus && deps.approvalStatus !== 'pending') {
        void context.queryClient.prefetchInfiniteQuery(securityApprovalsInfiniteQuery(deps.approvalStatus));
      } else if (tab === 'violations' && deps.violationStatus && deps.violationStatus !== 'open') {
        void context.queryClient.prefetchInfiniteQuery(securityViolationsInfiniteQuery(deps.violationStatus));
      }
    });
  },
  component: SecurityPage,
});
