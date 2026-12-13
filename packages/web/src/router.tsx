import { createRouter, type ErrorComponentProps } from '@tanstack/react-router';
import { lazy, Suspense } from 'react';

import { queryClient } from './lib/queries/client.js';
import { routeTree } from './routeTree.gen.js';

const LazyRouteErrorFallback = lazy(() =>
  import('./components/route-fallbacks.js').then((m) => ({ default: m.RouteErrorFallback })),
);
const LazyRouteNotFoundFallback = lazy(() =>
  import('./components/route-fallbacks.js').then((m) => ({ default: m.RouteNotFoundFallback })),
);

function RouteErrorBoundary(props: ErrorComponentProps) {
  return (
    <Suspense fallback={null}>
      <LazyRouteErrorFallback {...props} />
    </Suspense>
  );
}

function RouteNotFoundBoundary() {
  return (
    <Suspense fallback={null}>
      <LazyRouteNotFoundFallback />
    </Suspense>
  );
}

export const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultErrorComponent: RouteErrorBoundary,
  defaultNotFoundComponent: RouteNotFoundBoundary,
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
