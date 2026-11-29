import type { ProgressTodo } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from '@tanstack/react-router';
import {
  Circle,
  CircleAlert,
  CircleCheck,
  ListChecks,
  LoaderCircle,
  RefreshCw,
} from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { Fragment, memo, useEffect, useState } from 'react';
import { can } from '../../../lib/access.js';
import type { ApprovalRequest } from '../../../lib/api.js';
import type { ChatItem } from '../../../lib/chat-state.js';
import type {
  ActiveChatPhase,
  LiveChatPhase,
  RunMetrics,
  RunOutcome,
} from '../../../lib/chat-store.js';
import { cn } from '../../../lib/cn.js';
import { formatCost, formatDuration, formatTokens, shortId } from '../../../lib/format.js';
import { meQuery, useRun } from '../../../lib/queries.js';
import type { useChatStream } from '../../../lib/use-chat-stream.js';
import { ErrorState } from '../../states.js';
import { Button } from '../../ui/button.js';
import { Timeline, TimelineItem, TimelineMarker, TimelineTitle } from '../../ui/timeline.js';

const EXPAND = { duration: 0.15, ease: 'easeOut' } as const;
const STILL = { duration: 0 } as const;

export const ApprovalCard = memo(function ApprovalCard({
  item,
  pending,
  denying = null,
  onApprove,
  onDeny,
}: {
  item: ApprovalRequest;
  pending: string | null;
  denying?: string | null;
  onApprove: (item: ApprovalRequest) => void;
  onDeny?: (item: ApprovalRequest) => void;
}) {
  const busy = pending === item.id;
  const denyingThis = denying === item.id;
  const deciding = pending !== null || denying !== null;
  const isPending = item.waiting && item.approvedAt === null && item.deniedAt === null;
  const reduce = useReducedMotion();
  const server = item.serverName ?? item.serverId;

  return (
    <motion.div
      role="alert"
      initial={reduce ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={reduce ? STILL : EXPAND}
      data-hover="shadow"
      className="cds-card-surface flex flex-wrap items-center gap-2 rounded-card bg-surface px-3 py-2"
    >
      <CircleAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
      {isPending ? (
        <span className="shrink-0 rounded-full bg-warning-soft px-2 py-0.5 text-xs font-medium text-warning">
          等待授权
        </span>
      ) : null}
      <div className="min-w-0 flex-1 basis-48 text-sm text-fg [overflow-wrap:anywhere]">
        工具 <code className="font-mono text-xs">{item.toolName}</code>
        <span className="text-muted-foreground"> @ {server}</span>{' '}
        {item.waiting
          ? '调用仍在等待，批准后可继续本次调用，无需重发'
          : '审批已失效，请让智能体重新发起。'}{' '}
        {isPending ? (
          <span className="text-muted-foreground">批准仅对本次运行的当前判定有效。</span>
        ) : null}
      </div>
      {isPending ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {onDeny ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-auto min-h-7 max-w-full whitespace-normal"
              disabled={deciding}
              aria-busy={denyingThis}
              aria-label={`拒绝 ${server} / ${item.toolName}`}
              data-agent-confirm={`拒绝 ${server} / ${item.toolName} 的工具调用`}
              onClick={() => onDeny(item)}
            >
              <span className="py-1">{denyingThis ? '拒绝中…' : '拒绝'}</span>
            </Button>
          ) : null}
          <Button
            size="sm"
            className="h-auto min-h-7 max-w-full whitespace-normal"
            disabled={deciding}
            aria-busy={busy}
            aria-label={`批准 ${server} / ${item.toolName}`}
            data-agent-confirm={`批准 ${server} / ${item.toolName} 的工具调用`}
            onClick={() => onApprove(item)}
          >
            <span className="py-1">{busy ? '批准中…' : '批准本次调用'}</span>
          </Button>
        </div>
      ) : null}
    </motion.div>
  );
});

export const TodoProgress = memo(function TodoProgress({ todos }: { todos: ProgressTodo[] }) {
  const completed = todos.filter((t) => t.status === 'completed').length;
  const seen = new Map<string, number>();
  const entries = todos.map((todo) => {
    const base = `${todo.status}:${todo.content}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { todo, key: count === 1 ? base : `${base}-${count}` };
  });
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <ListChecks className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="font-mono text-xs tabular-nums text-fg" aria-hidden="true">
          {completed}/{todos.length}
        </span>
        <span className="sr-only">
          已完成 {completed} 项，共 {todos.length} 项
        </span>
      </div>
      <Timeline aria-label="任务清单" density="compact">
        {entries.map(({ todo, key }) => {
          const done = todo.status === 'completed';
          const curr = todo.status === 'in_progress';
          return (
            <TimelineItem
              key={key}
              status={done ? 'complete' : curr ? 'current' : 'upcoming'}
              density="flush"
              size="base"
              className="grid-cols-[auto_minmax(0,1fr)] items-start"
            >
              <TimelineMarker variant="bare" className="mt-1 size-4">
                {done ? (
                  <CircleCheck className="size-4 shrink-0 text-success" aria-hidden="true" />
                ) : curr ? (
                  <LoaderCircle
                    className="size-4 shrink-0 animate-spin text-fg"
                    aria-hidden="true"
                  />
                ) : (
                  <Circle className="size-4 shrink-0 text-subtle" aria-hidden="true" />
                )}
              </TimelineMarker>
              <TimelineTitle
                size="base"
                weight="normal"
                tone={curr ? 'default' : 'muted'}
                className="min-w-0 [overflow-wrap:anywhere]"
              >
                <span className="sr-only">{done ? '已完成' : curr ? '进行中' : '待处理'}：</span>
                {curr ? todo.activeForm : todo.content}
              </TimelineTitle>
            </TimelineItem>
          );
        })}
      </Timeline>
    </div>
  );
});

const OUTCOME_LABEL: Record<RunOutcome, string> = {
  succeeded: '完成',
  failed: '失败',
  cancelled: '已停止',
  timeout: '超时',
};

export function RunMetricsLine({ run, title }: { run: RunMetrics; title?: string }) {
  const location = useLocation();
  const me = useQuery(meQuery);
  const canReadRuns = can(me.data, 'runs.read');
  const tone =
    run.status === 'succeeded'
      ? 'text-success'
      : run.status === 'cancelled'
        ? 'text-muted-foreground'
        : 'text-danger';
  const parts = [
    run.turns !== undefined ? `${run.turns} 轮` : null,
    run.durationMs !== undefined ? formatDuration(run.durationMs) : null,
    run.tokens !== undefined ? `${formatTokens(run.tokens)} tokens` : null,
    run.costUsd !== undefined ? formatCost(run.costUsd) : null,
  ].filter((x): x is string => x !== null);
  return (
    <div className="flex flex-col gap-1" title={title}>
      <div className="flex flex-wrap items-center gap-x-1.5 font-mono text-xs tabular-nums text-muted-foreground">
        <span className={tone}>{OUTCOME_LABEL[run.status]}</span>
        {parts.map((part) => (
          <Fragment key={part}>
            <span aria-hidden="true">·</span>
            <span>{part}</span>
          </Fragment>
        ))}
        {canReadRuns ? (
          <>
            <span aria-hidden="true">·</span>
            <Link
              to="/runs/$runId"
              params={{ runId: run.runId }}
              search={{ backTo: location.href }}
              aria-label={`查看详情：运行 ${shortId(run.runId)}`}
              className="text-link underline underline-offset-2 hover:text-link/80"
            >
              查看详情
            </Link>
          </>
        ) : null}
      </div>
      {run.error ? <p className="break-words text-sm text-danger">{run.error}</p> : null}
    </div>
  );
}

function runningTool(items: ChatItem[]): Extract<ChatItem, { kind: 'tool' }> | undefined {
  let start = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i]?.kind === 'user') {
      start = i + 1;
      break;
    }
  }
  for (let i = items.length - 1; i >= start; i -= 1) {
    const item = items[i];
    if (item?.kind === 'tool' && item.result === undefined) return item;
  }
  return undefined;
}

const elapsed = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

export function RunReconciliation({
  phase,
  reconcileRun,
}: {
  phase: ActiveChatPhase;
  reconcileRun: ReturnType<typeof useChatStream>['reconcileRun'];
}) {
  const runQuery = useRun(phase.runId, phase.kind !== 'streaming');
  useEffect(() => {
    if (runQuery.data && (phase.kind !== 'streaming' || runQuery.data.run.status === 'cancelled'))
      reconcileRun(runQuery.data.run);
  }, [runQuery.data, phase.kind, reconcileRun]);
  return runQuery.isError ? (
    <ErrorState error={runQuery.error} onRetry={() => void runQuery.refetch()} />
  ) : null;
}

export function RunFooter({
  phase,
  items,
  onRetry,
}: {
  phase: LiveChatPhase;
  items: ChatItem[];
  onRetry: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (phase.kind === 'submitting') return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [phase]);

  const spinning = phase.kind === 'connecting' || phase.kind === 'recovering';
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 font-mono text-xs tabular-nums text-muted-foreground">
      <span
        className="status-dot shrink-0"
        data-kind={phase.kind === 'detached' ? 'error' : 'running'}
        aria-hidden="true"
      />
      <span className="min-w-0 break-words text-fg">{runStatusText(phase, items)}</span>
      <span aria-hidden="true">·</span>
      <span>{elapsed(now - phase.startedAt)}</span>
      {spinning || phase.kind === 'detached' ? (
        <RefreshCw className={cn('size-3', spinning && 'animate-spin')} aria-hidden="true" />
      ) : null}
      {phase.kind === 'detached' ? (
        <Button variant="link" size="none" onClick={onRetry}>
          重连
        </Button>
      ) : null}
    </div>
  );
}

export function runStatusText(phase: LiveChatPhase, items: ChatItem[]): string {
  if (phase.kind === 'submitting') return '任务已提交，正在准备';
  if (phase.kind === 'connecting') return phase.attempt <= 1 ? '正在连接…' : '连接已中断，正在重连';
  if (phase.kind === 'recovering') return '正在读取已保存结果…';
  if (phase.kind === 'detached') return '连接已中断 · 运行状态未知';
  const tool = runningTool(items);
  if (tool?.name === 'AskUserQuestion') return '等待你的回答';
  return tool ? `正在调用 ${tool.name}` : '等待回复';
}
