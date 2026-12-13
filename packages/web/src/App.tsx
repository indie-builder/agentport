import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { LucideProvider } from 'lucide-react';
import { lazy, Suspense, useEffect, useState } from 'react';

import { queryClient } from './lib/queries/client.js';
import { router } from './router.js';

const LazyAppToastRegion = lazy(() =>
  import('./components/app-toast-region.js').then((m) => ({ default: m.AppToastRegion })),
);
const LazyUiAgentHost = import.meta.env.DEV
  ? lazy(() => import('./components/ui-agent-host.js').then((m) => ({ default: m.UiAgentHost })))
  : null;

function IdleUiAgentHost() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(() => setReady(true), { timeout: 2_000 });
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(() => setReady(true), 200);
    return () => clearTimeout(id);
  }, []);
  if (!ready || !LazyUiAgentHost) return null;
  return (
    <Suspense fallback={null}>
      <LazyUiAgentHost />
    </Suspense>
  );
}

export function App() {
  return (
    <LucideProvider strokeWidth={1.75} size={16}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
        <Suspense fallback={null}>
          <LazyAppToastRegion />
        </Suspense>
        {import.meta.env.DEV ? <IdleUiAgentHost /> : null}
      </QueryClientProvider>
    </LucideProvider>
  );
}
