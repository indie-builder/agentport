import { createFileRoute } from '@tanstack/react-router';

import { AppShell } from '../components/app-shell.js';
import { queryClient } from '../lib/queries/client.js';
import { meQuery } from '../lib/queries/session.js';

export const Route = createFileRoute('/_shell')({
  loader: () => {
    void queryClient.prefetchQuery(meQuery);
  },
  component: AppShell,
});
