import { Link, useLocation } from '@tanstack/react-router';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { useState } from 'react';
import { RecordRows } from '../../components/record-rows.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import {
  Card,
  CardAction,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../../components/ui/card.js';
import type { RunListItem } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import {
  formatCost,
  formatDateTime,
  formatDuration,
  formatRelative,
  formatTokens,
  shortId,
} from '../../lib/format.js';

export function ExpandableError({ error }: { error: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex min-w-0 items-baseline gap-2">
      <span
        className={cn(
          'min-w-0 text-danger',
          open
            ? 'whitespace-normal break-words'
            : 'overflow-hidden text-ellipsis whitespace-nowrap',
        )}
        title={open ? undefined : error}
      >
        {error}
      </span>
      <ButtonPrimitive
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((value) => !value);
        }}
        className="shrink-0 text-xs text-muted-foreground underline underline-offset-2 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {open ? '收起' : '展开全文'}
      </ButtonPrimitive>
    </div>
  );
}

export function RunCard({
  run,
  onPreview,
}: {
  run: RunListItem;
  onPreview: (runId: string, trigger: HTMLElement) => void;
}) {
  const backTo = useLocation().href;
  const agentName = run.agentName ?? '已删除的专家';
  const detailLink = {
    to: '/runs/$runId' as const,
    params: { runId: run.id },
    search: { backTo },
  };
  const hasTokens = run.inputTokens != null || run.outputTokens != null;
  return (
    <Card size="sm" className="h-full">
      <CardHeader>
        <CardTitle className="min-w-0">
          <h2 className="min-w-0">
            <Link {...detailLink} className="block truncate hover:underline" title={agentName}>
              {run.agentName ?? <span className="text-muted-foreground">已删除的专家</span>}
            </Link>
          </h2>
        </CardTitle>
        <CardAction>
          <RunStatusBadge status={run.status} />
        </CardAction>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-1 flex-col gap-3">
        <RecordRows
          rows={[
            {
              label: '开始',
              value: (
                <span title={formatDateTime(run.startedAt)}>
                  {formatRelative(run.startedAt)}
                  {run.latencyMs != null ? ` · ${formatDuration(run.latencyMs)}` : ''}
                </span>
              ),
            },
            {
              label: '成本 / 轮次',
              ...(hasTokens
                ? { title: `输入 ${run.inputTokens ?? '—'} / 输出 ${run.outputTokens ?? '—'}` }
                : {}),
              value: `${formatCost(run.costUsd)}${run.turns != null ? ` · ${run.turns} 轮` : ''}`,
            },
            ...(hasTokens
              ? [
                  {
                    label: 'Tokens',
                    mono: true,
                    value: `${formatTokens(run.inputTokens)} / ${formatTokens(run.outputTokens)}`,
                  },
                ]
              : []),
          ]}
        />
        {run.error ? (
          <div className="flex min-w-0 flex-col gap-0.5 text-xs">
            <span className="text-xs text-muted-foreground">错误</span>
            <ExpandableError error={run.error} />
          </div>
        ) : null}
      </CardContent>
      <CardFooter className="mt-auto justify-between gap-2">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span className="shrink-0 text-xs text-muted-foreground">运行 ID</span>
          <code className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={run.id}>
            {shortId(run.id)}
          </code>
        </span>
        <div className="-me-2.5 flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            aria-label={`速览运行 ${shortId(run.id)}`}
            onClick={(event) => onPreview(run.id, event.currentTarget)}
          >
            速览
          </Button>
          <Link
            {...detailLink}
            data-variant="ghost"
            data-size="sm"
            aria-label={`查看 ${agentName} 运行 ${shortId(run.id)} 详情`}
            className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'shrink-0')}
          >
            查看详情
          </Link>
        </div>
      </CardFooter>
    </Card>
  );
}
