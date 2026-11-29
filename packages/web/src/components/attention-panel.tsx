import { Link, useLocation } from '@tanstack/react-router';
import { CircleAlert, ShieldAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { errorMessage } from '../lib/api.js';
import { formatRelative } from '../lib/format.js';
import { useAttention } from '../lib/queries.js';
import { PageNote, PageSection } from './page.js';
import { EmptyState, ErrorState, LoadingState } from './states.js';
import { StatusBadge } from './status-badge.js';
import { Button } from './ui/button.js';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from './ui/card.js';

const ROW_CLS = 'flex min-w-0 items-start gap-3 rounded-item px-2 py-2.5';

export function AttentionPanel({
  canOpenRuns = true,
  layout = 'section',
}: {
  canOpenRuns?: boolean;
  layout?: 'section' | 'card' | undefined;
}) {
  const location = useLocation();
  const attention = useAttention();
  const data = attention.data;
  const isEmpty = attention.isSuccess && (data?.total ?? 0) === 0;
  if (layout === 'section' && isEmpty) return null;

  const failedGroups = new Map<
    string,
    {
      sample: Extract<NonNullable<typeof data>['failedRuns'][number], { kind: 'failed_run' }>;
      count: number;
      latestEndedAt: string | null;
    }
  >();
  for (const item of data?.failedRuns ?? []) {
    if (item.kind !== 'failed_run') continue;
    const key = item.error ?? '';
    const group = failedGroups.get(key);
    if (!group) failedGroups.set(key, { sample: item, count: 1, latestEndedAt: item.endedAt });
    else {
      group.count += 1;
      if (
        item.endedAt !== null &&
        (group.latestEndedAt === null || Date.parse(item.endedAt) > Date.parse(group.latestEndedAt))
      )
        group.latestEndedAt = item.endedAt;
    }
  }
  const groupedFailures = [...failedGroups.values()].sort(
    (a, b) =>
      b.count - a.count ||
      (b.latestEndedAt ? Date.parse(b.latestEndedAt) : 0) -
        (a.latestEndedAt ? Date.parse(a.latestEndedAt) : 0),
  );
  const rowCls = layout === 'card' ? ROW_CLS : `-mx-2 ${ROW_CLS}`;
  const renderRow = (
    key: string,
    icon: ReactNode,
    title: string,
    meta: string,
    linkProps?:
      | { to: '/runs/$runId'; params: { runId: string }; search: { backTo: string } }
      | { to: '/runs'; search: { status: 'failed' } },
    metaTitle?: string,
  ) => {
    const inner = (
      <>
        {icon}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm text-fg">{title}</span>
          <span className="block truncate text-xs text-muted-foreground" title={metaTitle}>
            {meta}
          </span>
        </span>
      </>
    );
    const linkCls = `${rowCls} transition-colors duration-150 ease-out-soft hover:bg-hover`;
    return (
      <li key={key}>
        {linkProps ? (
          'params' in linkProps ? (
            <Link {...linkProps} className={linkCls}>
              {inner}
            </Link>
          ) : (
            <Link {...linkProps} className={linkCls}>
              {inner}
            </Link>
          )
        ) : (
          <div className={rowCls}>{inner}</div>
        )}
      </li>
    );
  };

  const body = (
    <>
      {attention.isPending && <LoadingState rows={2} />}
      {attention.isError && !data && (
        <ErrorState error={attention.error} onRetry={() => void attention.refetch()} />
      )}
      {attention.isError && data && (
        <PageNote
          tone="danger"
          title="刷新失败，已保留上次结果"
          description={errorMessage(attention.error)}
          action={
            <Button variant="outline" size="sm" onClick={() => void attention.refetch()}>
              重试
            </Button>
          }
        />
      )}
      {isEmpty ? (
        <EmptyState
          variant="clear"
          scale="panel"
          title="暂无待处理事项"
          description="当前没有待审批工具或失败运行。"
        />
      ) : data ? (
        <ul
          className={
            layout === 'card'
              ? '-mx-2 flex max-h-[300px] flex-col overflow-y-auto overscroll-contain px-2'
              : 'flex flex-col'
          }
        >
          {data.approvals.map((item) =>
            item.kind === 'approval'
              ? renderRow(
                  `approval-${item.runId}-${item.serverId}-${item.toolName}`,
                  <ShieldAlert
                    className="mt-0.5 size-4 shrink-0 text-warning"
                    aria-hidden="true"
                  />,
                  `${item.agentName ?? '已删除的专家'} · 等待批准 ${item.toolName}`,
                  formatRelative(item.createdAt),
                  canOpenRuns
                    ? {
                        to: '/runs/$runId',
                        params: { runId: item.runId },
                        search: { backTo: location.href },
                      }
                    : undefined,
                )
              : null,
          )}
          {groupedFailures.map(({ sample, count, latestEndedAt }) =>
            renderRow(
              `failed-${sample.error ?? ''}`,
              <CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />,
              count > 1
                ? `${count} 次运行失败`
                : `${sample.agentName ?? '已删除的专家'} · 运行失败`,
              sample.error
                ? `${sample.error}${count > 1 ? ` · 最近 ${formatRelative(latestEndedAt)}` : ''}`
                : formatRelative(latestEndedAt),
              canOpenRuns
                ? count === 1
                  ? {
                      to: '/runs/$runId',
                      params: { runId: sample.runId },
                      search: { backTo: location.href },
                    }
                  : { to: '/runs', search: { status: 'failed' } }
                : undefined,
              sample.error ?? undefined,
            ),
          )}
        </ul>
      ) : null}
    </>
  );

  if (layout === 'card') {
    return (
      <Card hover="static" className="flex min-h-0 min-w-0 flex-col">
        <CardHeader>
          <CardTitle>
            <h2 className="text-base font-medium text-fg">需要处理</h2>
          </CardTitle>
          {data && data.total > 0 && (
            <CardAction>
              <StatusBadge tone="danger">{data.total} 项</StatusBadge>
            </CardAction>
          )}
        </CardHeader>
        <CardContent className="flex min-h-0 flex-1 flex-col">{body}</CardContent>
      </Card>
    );
  }

  return (
    <PageSection
      title="需要处理"
      divided={false}
      className="overflow-x-clip"
      actions={data ? <StatusBadge tone="danger">{data.total} 项</StatusBadge> : null}
    >
      {body}
    </PageSection>
  );
}
