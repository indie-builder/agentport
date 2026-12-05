import type { ProgressTodo } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from '@tanstack/react-router';
import {
  Circle,
  CircleAlert,
  CircleCheck,
  FileText,
  Image,
  ListChecks,
  LoaderCircle,
  RefreshCw,
  X,
} from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { type ComponentProps, memo, type ReactNode, useEffect, useState } from 'react';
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
import * as F from '../../../lib/format.js';
import { meQuery, useRun } from '../../../lib/queries.js';
import type { useChatStream } from '../../../lib/use-chat-stream.js';
import { ErrorState } from '../../states.js';
import * as A from '../../ui/attachment.js';
import { Button } from '../../ui/button.js';
import * as TL from '../../ui/timeline.js';

export const IconBtn = ({
  icon,
  label,
  title,
  ...rest
}: ComponentProps<typeof Button> & { icon: ReactNode; label: string }) => (
  <Button size="icon" aria-label={label} title={title ?? label} {...rest}>
    {icon}
  </Button>
);

export const listRowCls = (active: boolean, extra?: string) =>
  cn(
    'flex w-full min-w-0 rounded-item text-left text-sm font-normal whitespace-normal outline-none transition-colors duration-150 ease-out-soft focus-visible:ring-2 focus-visible:ring-ring',
    active
      ? 'bg-selected text-selected-foreground hover:bg-selected hover:text-selected-foreground'
      : 'text-muted-foreground hover:bg-hover hover:text-foreground',
    extra,
  );

function middleTruncate(name: string, max = 24): string {
  if (name.length <= max) return name;
  const dot = name.lastIndexOf('.');
  const suffix = dot > 0 && dot < name.length - 1 ? name.slice(dot) : '';
  const stem = suffix ? name.slice(0, -suffix.length) : name;
  const avail = Math.max(1, max - suffix.length - 1);
  const head = Math.ceil(avail / 2);
  const tail = Math.floor(avail / 2);
  return `${stem.slice(0, head)}…${tail ? stem.slice(-tail) : ''}${suffix}`;
}

export type AttachmentEntry = {
  id?: string;
  name: string;
  size: number;
  isImage: boolean;
  downloadUrl?: string;
};

export function AttachmentList(p: {
  items: AttachmentEntry[];
  label: string;
  state: 'idle' | 'done';
  removeDisabled?: boolean;
  onRemove?: (index: number) => void;
}) {
  const seen = new Map<string, number>();
  return (
    <A.AttachmentGroup role="list" aria-label={p.label}>
      {p.items.map((item, idx) => {
        const base = item.id ?? `${item.name}:${item.size}`;
        const n = (seen.get(base) ?? 0) + 1;
        seen.set(base, n);
        const sizeText = F.formatBytes(item.size);
        return (
          <A.Attachment key={item.id ?? `${base}#${n}`} role="listitem" size="sm" state={p.state}>
            <A.AttachmentMedia variant={item.isImage ? 'image' : 'icon'}>
              {item.isImage ? <Image aria-hidden="true" /> : <FileText aria-hidden="true" />}
            </A.AttachmentMedia>
            <A.AttachmentContent>
              <A.AttachmentTitle title={item.name}>{middleTruncate(item.name)}</A.AttachmentTitle>
              <A.AttachmentDescription>{sizeText}</A.AttachmentDescription>
            </A.AttachmentContent>
            {p.onRemove && (
              <A.AttachmentActions>
                <A.AttachmentAction
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`移除 ${item.name}`}
                  title="移除资料"
                  disabled={Boolean(p.removeDisabled)}
                  onClick={() => p.onRemove?.(idx)}
                >
                  <X />
                </A.AttachmentAction>
              </A.AttachmentActions>
            )}
            {item.downloadUrl && (
              <A.AttachmentTrigger
                render={
                  <a href={item.downloadUrl} aria-label={`下载 ${item.name}（${sizeText}）`} />
                }
              />
            )}
          </A.Attachment>
        );
      })}
    </A.AttachmentGroup>
  );
}

const CARD_BTN = 'h-auto min-h-7 max-w-full whitespace-normal';

export const ApprovalCard = memo(function ApprovalCard(p: {
  item: ApprovalRequest;
  pending: string | null;
  denying?: string | null;
  onApprove: (item: ApprovalRequest) => void;
  onDeny?: (item: ApprovalRequest) => void;
}) {
  const { item } = p;
  const deciding = p.pending !== null || (p.denying ?? null) !== null;
  const isPending = item.waiting && item.approvedAt === null && item.deniedAt === null;
  const reduce = useReducedMotion();
  const target = `${item.serverName ?? item.serverId} / ${item.toolName}`;
  const actions = [
    ...(p.onDeny
      ? [
          {
            variant: 'ghost' as const,
            busy: p.denying === item.id,
            verb: '拒绝',
            text: p.denying === item.id ? '拒绝中…' : '拒绝',
            onClick: () => p.onDeny?.(item),
          },
        ]
      : []),
    {
      variant: 'default' as const,
      busy: p.pending === item.id,
      verb: '批准',
      text: p.pending === item.id ? '批准中…' : '批准本次调用',
      onClick: () => p.onApprove(item),
    },
  ];
  return (
    <motion.div
      role="alert"
      initial={reduce ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={reduce ? { duration: 0 } : { duration: 0.15, ease: 'easeOut' }}
      data-hover="shadow"
      className="cds-card-surface flex flex-wrap items-center gap-2 rounded-card bg-surface px-3 py-2"
    >
      <CircleAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
      {isPending && (
        <span className="shrink-0 rounded-full bg-warning-soft px-2 py-0.5 text-xs font-medium text-warning">
          等待授权
        </span>
      )}
      <div className="min-w-0 flex-1 basis-48 text-sm text-fg [overflow-wrap:anywhere]">
        工具 <code className="font-mono text-xs">{item.toolName}</code>
        <span className="text-muted-foreground"> @ {item.serverName ?? item.serverId}</span>{' '}
        {item.waiting
          ? '调用仍在等待，批准后可继续本次调用，无需重发'
          : '审批已失效，请让智能体重新发起。'}{' '}
        {isPending && (
          <span className="text-muted-foreground">批准仅对本次运行的当前判定有效。</span>
        )}
      </div>
      {isPending && (
        <div className="flex flex-wrap items-center gap-1.5">
          {actions.map((a) => (
            <Button
              key={a.verb}
              variant={a.variant}
              size="sm"
              className={CARD_BTN}
              disabled={deciding}
              aria-busy={a.busy}
              aria-label={`${a.verb} ${target}`}
              data-agent-confirm={`${a.verb} ${target} 的工具调用`}
              onClick={a.onClick}
            >
              <span className="py-1">{a.text}</span>
            </Button>
          ))}
        </div>
      )}
    </motion.div>
  );
});

const TODO_META = {
  completed: ['已完成', 'complete', CircleCheck, 'text-success'] as const,
  in_progress: ['进行中', 'current', LoaderCircle, 'animate-spin text-fg'] as const,
  pending: ['待处理', 'upcoming', Circle, 'text-subtle'] as const,
};

export const TodoProgress = memo(function TodoProgress({ todos }: { todos: ProgressTodo[] }) {
  const completed = todos.filter((t) => t.status === 'completed').length;
  const seen = new Map<string, number>();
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
      <TL.Timeline aria-label="任务清单" density="compact">
        {todos.map((t) => {
          const base = `${t.status}:${t.content}`;
          const n = (seen.get(base) ?? 0) + 1;
          seen.set(base, n);
          const [label, status, Icon, cls] = TODO_META[t.status];
          return (
            <TL.TimelineItem
              key={n === 1 ? base : `${base}-${n}`}
              status={status}
              density="flush"
              size="base"
              className="grid-cols-[auto_minmax(0,1fr)] items-start"
            >
              <TL.TimelineMarker variant="bare" className="mt-1 size-4">
                <Icon className={cn('size-4 shrink-0', cls)} aria-hidden="true" />
              </TL.TimelineMarker>
              <TL.TimelineTitle
                size="base"
                weight="normal"
                tone={t.status === 'in_progress' ? 'default' : 'muted'}
                className="min-w-0 [overflow-wrap:anywhere]"
              >
                <span className="sr-only">{label}：</span>
                {t.status === 'in_progress' ? t.activeForm : t.content}
              </TL.TimelineTitle>
            </TL.TimelineItem>
          );
        })}
      </TL.Timeline>
    </div>
  );
});

const OUTCOME: Record<RunOutcome, [string, string]> = {
  succeeded: ['完成', 'text-success'],
  failed: ['失败', 'text-danger'],
  cancelled: ['已停止', 'text-muted-foreground'],
  timeout: ['超时', 'text-danger'],
};

export function RunMetricsLine({ run, title }: { run: RunMetrics; title?: string }) {
  const location = useLocation();
  const me = useQuery(meQuery);
  const [label, tone] = OUTCOME[run.status];
  const parts = [
    run.turns !== undefined && `${run.turns} 轮`,
    run.durationMs !== undefined && F.formatDuration(run.durationMs),
    run.tokens !== undefined && `${F.formatTokens(run.tokens)} tokens`,
    run.costUsd !== undefined && F.formatCost(run.costUsd),
  ].filter((x): x is string => Boolean(x));
  return (
    <div className="flex flex-col gap-1" title={title}>
      <div className="flex flex-wrap items-center gap-x-1.5 font-mono text-xs tabular-nums text-muted-foreground">
        <span className={tone}>{label}</span>
        {parts.map((text) => (
          <span key={text} className="inline-flex items-center gap-1.5">
            <span aria-hidden="true">·</span>
            <span>{text}</span>
          </span>
        ))}
        {can(me.data, 'runs.read') && (
          <>
            <span aria-hidden="true">·</span>
            <Link
              to="/runs/$runId"
              params={{ runId: run.runId }}
              search={{ backTo: location.href }}
              aria-label={`查看详情：运行 ${F.shortId(run.runId)}`}
              className="text-link underline underline-offset-2 hover:text-link/80"
            >
              查看详情
            </Link>
          </>
        )}
      </div>
      {run.error && <p className="break-words text-sm text-danger">{run.error}</p>}
    </div>
  );
}

export function RunReconciliation({
  phase,
  reconcileRun,
}: {
  phase: ActiveChatPhase;
  reconcileRun: ReturnType<typeof useChatStream>['reconcileRun'];
}) {
  const q = useRun(phase.runId, phase.kind !== 'streaming');
  useEffect(() => {
    if (q.data && (phase.kind !== 'streaming' || q.data.run.status === 'cancelled')) {
      reconcileRun(q.data.run);
    }
  }, [q.data, phase.kind, reconcileRun]);
  return q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : null;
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
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    if (phase.kind === 'submitting') return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [phase]);
  const spinning = phase.kind === 'connecting' || phase.kind === 'recovering';
  const sec = Math.max(0, Math.floor((now - phase.startedAt) / 1000));
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 font-mono text-xs tabular-nums text-muted-foreground">
      <span
        className="status-dot shrink-0"
        data-kind={phase.kind === 'detached' ? 'error' : 'running'}
        aria-hidden="true"
      />
      <span className="min-w-0 break-words text-fg">{runStatusText(phase, items)}</span>
      <span aria-hidden="true">·</span>
      <span>
        {pad(Math.floor(sec / 60))}:{pad(sec % 60)}
      </span>
      {(spinning || phase.kind === 'detached') && (
        <RefreshCw className={cn('size-3', spinning && 'animate-spin')} aria-hidden="true" />
      )}
      {phase.kind === 'detached' && (
        <Button variant="link" size="none" onClick={onRetry}>
          重连
        </Button>
      )}
    </div>
  );
}

export function runStatusText(phase: LiveChatPhase, items: ChatItem[]): string {
  if (phase.kind === 'submitting') return '任务已提交，正在准备';
  if (phase.kind === 'connecting') return phase.attempt <= 1 ? '正在连接…' : '连接已中断，正在重连';
  if (phase.kind === 'recovering') return '正在读取已保存结果…';
  if (phase.kind === 'detached') return '连接已中断 · 运行状态未知';
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item?.kind === 'user') break;
    if (item?.kind === 'tool' && item.result === undefined) {
      return item.name === 'AskUserQuestion' ? '等待你的回答' : `正在调用 ${item.name}`;
    }
  }
  return '等待回复';
}
