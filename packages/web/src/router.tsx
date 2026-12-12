import { createRouter } from '@tanstack/react-router';

import { queryClient } from './lib/queries/client.js';
import { routeTree } from './routeTree.gen.js';

export const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: 'intent',
  // Let Query own freshness; Router's 30s preload cache would otherwise skip the loader.
  defaultPreloadStaleTime: 0,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
  interface HistoryState {
    importWarnings?: string[];
  }
}
