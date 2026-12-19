import type { KnowledgeJobSpan } from '@agentport/shared';
import { ChevronRight, Clock } from 'lucide-react';
import type { CSSProperties } from 'react';

import { cn } from '../../lib/cn.js';
import { formatDateTime, formatDuration, formatRelative } from '../../lib/format.js';
import { knowledgeJobErrorText } from '../../lib/knowledge-errors.js';
import { useKnowledgeJobs } from '../../lib/queries.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.js';
import { jobStatusLabel, jobStatusTone, jobTypeLabel } from './knowledge-common.js';

const STAGE_LABEL: Record<string, string> = {
  parse: '文档解析',
  chunk: '语义分块',
  embed: '向量嵌入',
  image_process: '图片处理',
  post_process: '后处理',
  summary: '摘要生成',
  tag_generate: '标签生成',
  question_generate: '问题生成',
  wiki_generate: 'Wiki 生成',
};

const SPAN_STATUS = {
  completed: { label: '已完成', tone: 'success', bar: 'bg-success' },
  running: { label: '进行中', tone: 'brand', bar: 'bg-primary' },
  failed: { label: '失败', tone: 'danger', bar: 'bg-danger' },
  skipped: { label: '已跳过', tone: 'outline', bar: 'bg-selected' },
} as const;

function parseTimeMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function formatSpanMs(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${formatDuration(ms)} (${Math.round(ms)} ms)`;
}

type ComputedSpan = {
  span: KnowledgeJobSpan;
  key: string;
  leftPct: number;
  widthPct: number;
  computedMs: number | null;
};

function computeTimeline(spans: readonly KnowledgeJobSpan[]): {
  rows: ComputedSpan[];
  totalWindowMs: number;
} {
  if (!spans.length) return { rows: [], totalWindowMs: 0 };

  const parsed = spans.map((span, idx) => {
    const start = parseTimeMs(span.startedAt);
    const finish = parseTimeMs(span.finishedAt);
    const duration = span.durationMs ?? (start !== null && finish !== null ? Math.max(0, finish - start) : null);
    const end = finish ?? (start !== null && duration !== null ? start + duration : start);
    return { span, idx, start, end, duration };
  });

  const validStarts = parsed.map((p) => p.start).filter((v): v is number => v !== null);
  const validEnds = parsed.map((p) => p.end).filter((v): v is number => v !== null);
  const minStart = validStarts.length ? Math.min(...validStarts) : null;
  const maxEnd = validEnds.length ? Math.max(...validEnds) : null;
  const wallWindow = minStart !== null && maxEnd !== null ? Math.max(0, maxEnd - minStart) : 0;
  const sumDuration = parsed.reduce((acc, p) => acc + (p.duration ?? 0), 0);
  const totalWindowMs = wallWindow > 0 ? wallWindow : sumDuration;
  const denom = Math.max(1, totalWindowMs);

  let cursorMs = 0;
  const rows: ComputedSpan[] = parsed.map((p) => {
    const offsetMs =
      wallWindow > 0 && minStart !== null && p.start !== null ? Math.max(0, p.start - minStart) : cursorMs;
    const durMs = p.duration ?? 0;
    cursorMs += durMs;
    const rawLeft = (offsetMs / denom) * 100;
    const leftPct = Math.min(98, Math.max(0, rawLeft));
    const rawWidth = durMs > 0 ? (durMs / denom) * 100 : 2;
    const widthPct = Math.min(100 - leftPct, Math.max(2, rawWidth));
    return {
      span: p.span,
      key: `${p.span.stage}:${p.span.startedAt}:${p.idx}`,
      leftPct,
      widthPct,
      computedMs: p.duration,
    };
  });

  return { rows, totalWindowMs };
}

export function ProcessingTimeline({
  spans,
  emptyTitle = '暂无阶段耗时记录',
}: {
  spans: readonly KnowledgeJobSpan[];
  emptyTitle?: string;
}) {
  if (!spans.length) {
    return <EmptyState variant="idle" scale="inline" icon={<Clock aria-hidden="true" />} title={emptyTitle} />;
  }

  const { rows, totalWindowMs } = computeTimeline(spans);

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>共 {spans.length} 个阶段</span>
        <span className="font-mono tabular-nums">总跨度 {formatDuration(totalWindowMs)}</span>
      </div>
      <ul className="divide-y divide-line rounded-item border border-line bg-surface">
        {rows.map(({ span, key, leftPct, widthPct, computedMs }) => {
          const meta = SPAN_STATUS[span.status];
          const stageLabel = STAGE_LABEL[span.stage] ?? span.stage;
          const hasExtra = Boolean(span.detail || span.error);
          const barStyle = {
            '--span-left': `${leftPct.toFixed(2)}%`,
            '--span-width': `${widthPct.toFixed(2)}%`,
          } as CSSProperties;

          const rowCore = (
            <div className="grid min-w-0 flex-1 grid-cols-[minmax(108px,auto)_72px_minmax(100px,1fr)_auto] items-center gap-3">
              <span className="min-w-0 truncate text-xs font-medium text-fg" title={`${stageLabel} (${span.stage})`}>
                {stageLabel}
              </span>
              <StatusBadge tone={meta.tone} className="w-fit">
                {meta.label}
              </StatusBadge>
              <div aria-hidden="true" className="relative h-2 w-full overflow-hidden rounded-full bg-sunken">
                <div
                  className={cn(
                    'absolute top-0 bottom-0 left-(--span-left) w-(--span-width) rounded-full transition-[width] duration-150 ease-out-soft',
                    meta.bar,
                  )}
                  style={barStyle}
                />
              </div>
              <span
                className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground"
                title={
                  span.startedAt
                    ? `开始 ${formatDateTime(span.startedAt)}${span.finishedAt ? ` · 结束 ${formatDateTime(span.finishedAt)}` : ''}`
                    : undefined
                }
              >
                {computedMs !== null ? formatSpanMs(computedMs) : span.status === 'running' ? '进行中…' : '—'}
              </span>
            </div>
          );

          if (!hasExtra) {
            return (
              <li key={key} className="flex min-w-0 items-center gap-2 px-3 py-2.5">
                <span className="size-3.5 shrink-0" aria-hidden="true" />
                {rowCore}
              </li>
            );
          }

          return (
            <li key={key} className="min-w-0">
              <Collapsible defaultOpen={span.status === 'failed'}>
                <CollapsibleTrigger
                  type="button"
                  className="group flex w-full cursor-pointer items-center gap-2 px-3 py-2.5 text-left outline-none transition-colors duration-150 ease-out-soft hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  <ChevronRight
                    className="size-3.5 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-90"
                    aria-hidden="true"
                  />
                  {rowCore}
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="flex flex-col gap-1.5 border-t border-line bg-sunken/60 px-8 py-2.5 text-xs">
                    {span.detail && (
                      <p className="break-words whitespace-pre-wrap font-mono text-muted-foreground">{span.detail}</p>
                    )}
                    {span.error && (
                      <p role="alert" className="break-words whitespace-pre-wrap font-mono text-danger">
                        {knowledgeJobErrorText(span.error) ?? span.error}
                      </p>
                    )}
                  </div>
                </CollapsibleContent>
              </Collapsible>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function DocumentProcessingTimeline({ baseId, documentId }: { baseId: string; documentId: string }) {
  const jobs = useKnowledgeJobs(baseId, { documentId });
  const latest = jobs.data?.[0];

  if (jobs.isPending) return <LoadingState rows={2} />;
  if (jobs.isError) return <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} />;
  if (!latest) {
    return <EmptyState variant="idle" scale="inline" icon={<Clock aria-hidden="true" />} title="暂无处理任务记录" />;
  }

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="font-medium text-fg">{jobTypeLabel[latest.type]}</span>
        <StatusBadge tone={jobStatusTone[latest.status]}>{jobStatusLabel[latest.status]}</StatusBadge>
        <span title={formatDateTime(latest.createdAt)}>{formatRelative(latest.createdAt)}</span>
        {latest.step && <span className="truncate">· {latest.step}</span>}
      </div>
      {latest.error && (
        <p role="alert" className="text-xs text-danger">
          {knowledgeJobErrorText(latest.error) ?? latest.error}
        </p>
      )}
      <ProcessingTimeline spans={latest.spans} emptyTitle="最近一次任务未记录细粒度阶段耗时" />
    </div>
  );
}
