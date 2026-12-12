import type { QueryClient } from '@tanstack/react-query';
import { createRootRouteWithContext, Outlet } from '@tanstack/react-router';

import { RootErrorFallback, RootNotFoundFallback } from '../components/route-fallbacks.js';

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: Outlet,
  errorComponent: RootErrorFallback,
  notFoundComponent: RootNotFoundFallback,
});
