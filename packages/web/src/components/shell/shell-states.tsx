import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { cn } from '../../lib/cn.js';
import { meQuery } from '../../lib/queries.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../page.js';
import { EmptyState } from '../states.js';
import { Button, buttonVariants } from '../ui/button.js';
import { Skeleton } from '../ui/skeleton.js';

export function AccessDenied({ home, onLogout }: { home: string | null; onLogout: () => void }) {
  const client = useQueryClient();
  const refresh = () => void client.invalidateQueries({ queryKey: meQuery.queryKey });
  const noPerms = home === null;
  return (
    <Page>
      <PageTopbar>
        <PageHeader title={noPerms ? '没有可用权限' : '无权访问'} />
      </PageTopbar>
      <PageBody>
        <EmptyState
          variant="permission"
          scale="page"
          title={noPerms ? '当前账户还没有分配任何业务权限' : '没有访问此页面的权限'}
          description={
            noPerms
              ? '请联系管理员分配角色，然后点击「刷新权限」即可生效。'
              : '若管理员刚为你调整过角色，点击「刷新权限」即可生效。'
          }
          action={
            home ? (
              <Link to={home} className={buttonVariants({ variant: 'default' })}>
                返回可用页面
              </Link>
            ) : (
              <Button onClick={refresh}>刷新权限</Button>
            )
          }
          secondaryAction={
            <>
              {home ? (
                <Button variant="outline" onClick={refresh}>
                  刷新权限
                </Button>
              ) : null}
              <Button variant="outline" onClick={onLogout}>
                退出登录
              </Button>
            </>
          }
        />
      </PageBody>
    </Page>
  );
}

export function ShellPending({ pageTitle, rail }: { pageTitle: string; rail: boolean }) {
  return (
    <div className="flex min-h-screen bg-canvas" aria-busy="true" role="status" aria-label="加载中">
      <PageHeader title={pageTitle} className="sr-only" />
      <div
        className={cn(
          'hidden shrink-0 bg-sidebar lg:block',
          rail
            ? 'w-(--sidebar-collapsed) p-(--sidebar-pad-collapsed)'
            : 'w-(--sidebar-width) p-(--sidebar-pad)',
        )}
      >
        <Skeleton className="mb-3 h-8 w-full" />
        <div className="flex flex-col gap-2">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      </div>
      <div className="flex flex-1 flex-col gap-4 bg-surface px-6 pb-6">
        <Skeleton className="h-6 w-40" />
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    </div>
  );
}
