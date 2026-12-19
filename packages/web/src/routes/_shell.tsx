import { createFileRoute } from '@tanstack/react-router';

import { AppShell } from '../components/app-shell.js';
import { GlobalUploadTasksPanel } from '../components/layout/global-upload-tasks-panel.js';
import { RootErrorFallback } from '../components/route-fallbacks.js';
import { meQuery } from '../lib/queries/session.js';
import { NotFoundPage } from '../pages/not-found.js';

function ShellLayout() {
  return (
    <>
      <AppShell />
      <GlobalUploadTasksPanel />
    </>
  );
}

export const Route = createFileRoute('/_shell')({
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(meQuery);
  },
  component: ShellLayout,
  errorComponent: RootErrorFallback,
  notFoundComponent: NotFoundPage,
});
