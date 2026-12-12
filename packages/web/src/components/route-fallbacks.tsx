import { useQueryErrorResetBoundary } from '@tanstack/react-query';
import { type ErrorComponentProps, Link, useRouter, useRouterState } from '@tanstack/react-router';
import { RefreshCw } from 'lucide-react';
import { useEffect } from 'react';

import { ROUTE_META } from '../lib/access.js';
import { NotFoundPage } from '../pages/not-found.js';
import { Page, PageBody, PageHeader, PageTopbar } from './page.js';
import { ErrorState } from './states.js';
import { Button, buttonVariants } from './ui/button.js';

function ErrorFallbackView({
  error,
  reset,
  standalone,
  immersive,
}: {
  error: unknown;
  reset: () => void;
  standalone: boolean;
  immersive: boolean;
}) {
  const router = useRouter();
  const { reset: resetQueries } = useQueryErrorResetBoundary();

  useEffect(() => {
    if (standalone) document.title = '页面出现异常 · PACE';
  }, [standalone]);

  const handleReset = () => {
    resetQueries();
    reset();
  };
  const handleRetry = () => {
    handleReset();
    void router.invalidate();
  };
  const pageClass = standalone ? 'h-dvh bg-surface px-6 pb-6 text-fg' : immersive ? 'px-6 pb-6' : undefined;

  return (
    <Page {...(pageClass ? { className: pageClass } : {})}>
      <PageTopbar>
        <PageHeader title="页面出现异常" />
      </PageTopbar>
      <PageBody>
        <div className="mx-auto flex w-full max-w-xl flex-1 flex-col justify-center gap-4 py-12">
          <ErrorState error={error} title="当前页面未能正常渲染" />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" onClick={handleRetry}>
              <RefreshCw data-icon="inline-start" aria-hidden="true" />
              重试
            </Button>
            {standalone ? (
              <a href="/" className={buttonVariants({ variant: 'outline' })}>
                返回工作台
              </a>
            ) : (
              <Link to="/" onClick={handleReset} className={buttonVariants({ variant: 'outline' })}>
                返回工作台
              </Link>
            )}
          </div>
        </div>
      </PageBody>
    </Page>
  );
}

export function RouteErrorFallback({ error, reset }: ErrorComponentProps) {
  const inShell = useRouterState({ select: (s) => s.matches.some((m) => m.routeId === '/_shell') });
  const activeRoute = useRouterState({ select: (s) => s.matches.at(-1)?.routeId });
  const immersive = activeRoute ? ROUTE_META[activeRoute]?.immersive === true : false;
  return <ErrorFallbackView error={error} reset={reset} standalone={!inShell} immersive={immersive} />;
}

export function RootErrorFallback({ error, reset }: ErrorComponentProps) {
  return <ErrorFallbackView error={error} reset={reset} standalone immersive={false} />;
}

export function RootNotFoundFallback() {
  useEffect(() => {
    document.title = '页面不存在 · PACE';
  }, []);
  return (
    <div className="h-dvh bg-surface px-6 pb-6 text-fg">
      <NotFoundPage />
    </div>
  );
}

export function RouteNotFoundFallback() {
  const inShell = useRouterState({ select: (s) => s.matches.some((m) => m.routeId === '/_shell') });
  const activeRoute = useRouterState({ select: (s) => s.matches.at(-1)?.routeId });
  const immersive = activeRoute ? ROUTE_META[activeRoute]?.immersive === true : false;
  if (!inShell) return <RootNotFoundFallback />;
  return immersive ? (
    <div className="h-full px-6 pb-6">
      <NotFoundPage />
    </div>
  ) : (
    <NotFoundPage />
  );
}
