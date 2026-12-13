import type { QueryClient } from '@tanstack/react-query';
import { createRootRouteWithContext, type ErrorComponentProps, Outlet } from '@tanstack/react-router';
import { lazy, Suspense } from 'react';

const LazyRootErrorFallback = lazy(() =>
  import('../components/route-fallbacks.js').then((m) => ({ default: m.RootErrorFallback })),
);
const LazyRootNotFoundFallback = lazy(() =>
  import('../components/route-fallbacks.js').then((m) => ({ default: m.RootNotFoundFallback })),
);

function RootErrorBoundary(props: ErrorComponentProps) {
  return (
    <Suspense fallback={null}>
      <LazyRootErrorFallback {...props} />
    </Suspense>
  );
}

function RootNotFoundBoundary() {
  return (
    <Suspense fallback={null}>
      <LazyRootNotFoundFallback />
    </Suspense>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: Outlet,
  errorComponent: RootErrorBoundary,
  notFoundComponent: RootNotFoundBoundary,
});
