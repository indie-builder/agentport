import { createFileRoute } from '@tanstack/react-router';

import { AppShell } from '../components/app-shell.js';
import { meQuery } from '../lib/queries/session.js';

export const Route = createFileRoute('/_shell')({
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(meQuery);
  },
  component: AppShell,
});
