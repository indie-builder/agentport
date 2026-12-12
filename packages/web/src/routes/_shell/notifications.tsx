import { createFileRoute } from '@tanstack/react-router';

import { notificationsSearchSchema } from '../-search.js';
import { notificationsInfiniteQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { NotificationsPage } from '../../pages/notifications.js';

export const Route = createFileRoute('/_shell/notifications')({
  validateSearch: notificationsSearchSchema,
  loaderDeps: ({ search }) => ({ filter: search.filter }),
  loader: ({ context, deps }) => {
    prefetchWhenAuthed(context.queryClient, [], () => {
      void context.queryClient.prefetchInfiniteQuery(notificationsInfiniteQuery(deps.filter === 'unread'));
    });
  },
  component: NotificationsPage,
});
