import { createFileRoute } from '@tanstack/react-router';

import { AppShell } from '../components/app-shell.js';
import { RootErrorFallback } from '../components/route-fallbacks.js';
import { meQuery } from '../lib/queries/session.js';
import { NotFoundPage } from '../pages/not-found.js';

export const Route = createFileRoute('/_shell')({
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(meQuery);
  },
  component: AppShell,
  errorComponent: RootErrorFallback,
  notFoundComponent: NotFoundPage,
});
