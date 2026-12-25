import type { KnowledgeJob } from '@agentport/shared';
import { ChevronDown, ChevronUp, Clock } from 'lucide-react';
import { useEffect, useState } from 'react';

import { formatDateTime, formatDuration, formatRelative } from '../../lib/format.js';
import { knowledgeJobErrorText } from '../../lib/knowledge-errors.js';
import {
  knowledgeShouldPoll,
  useCancelKnowledgeJob,
  useKnowledgeJobs,
  useRetryKnowledgeJob,
} from '../../lib/queries.js';
import { CursorListFooter } from '../cursor-list-footer.js';
import { InspectorSheet } from '../inspector-sheet.js';
import { PageNote } from '../page.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Progress, ProgressIndicator, ProgressTrack, ProgressValue } from '../ui/progress.js';
import { jobStatusLabel, jobStatusTone, jobTypeLabel, toastMut } from './knowledge-common.js';
import { ProcessingTimeline } from './processing-timeline.js';

const jobTarget = (j: KnowledgeJob) => j.documentTitle ?? j.sourceName ?? j.documentId ?? j.sourceId ?? '整库';
const isJobActive = (j: KnowledgeJob) => j.status === 'queued' || j.status === 'running';

export function KBJobsDrawer({
  baseId,
  open,
  onOpenChange,
  canExecute,
  canUpload,
  documentId,
  onClearDocument,
  onGoDocuments,
  onOpenDocument,
  onOpenSource,
  finalFocus,
}: {
  baseId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canExecute: boolean;
  canUpload: boolean;
  documentId: string | undefined;
  onClearDocument: () => void;
  onGoDocuments: () => void;
  onOpenDocument: (id: string) => void;
  onOpenSource: (id: string) => void;
  finalFocus?: (() => HTMLElement | null) | undefined;
}) {
  const jobs = useKnowledgeJobs(baseId, documentId ? { documentId } : {});
  const retry = useRetryKnowledgeJob(baseId);
  const cancel = useCancelKnowledgeJob(baseId);
  const busy = retry.isPending || cancel.isPending;
  const rows = jobs.data ?? [];
  const hasActive = open && rows.some((j) => isJobActive(j) && j.startedAt);
  const [tickNow, setTickNow] = useState(0);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    if (!hasActive) return;
    const id = window.setInterval(() => setTickNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasActive]);

  const elapsedNow = Math.max(tickNow, jobs.dataUpdatedAt);

  return (
    <InspectorSheet
      open={open}
      onOpenChange={onOpenChange}
      title="后台处理任务"
      description={
        jobs.isPending
          ? '加载中…'
          : jobs.isError && !jobs.data
            ? '数量不可用'
            : `${jobs.hasNextPage ? '已加载' : '共'} ${rows.length} 条处理记录`
      }
      size="lg"
      finalFocus={finalFocus}
    >
      <div className="flex min-w-0 flex-col gap-3">
        {documentId && (
          <PageNote
            title="只显示该文档的处理记录"
            action={
              <Button variant="outline" size="sm" onClick={onClearDocument}>
                查看全部
              </Button>
            }
          />
        )}
        {rows.some(isJobActive) && !knowledgeShouldPoll(rows) && (
          <PageNote
            title="已停止自动刷新"
            description="任务已超过最长执行时间仍未结束，可刷新查看或取消后重试。"
            action={
              <Button variant="outline" size="sm" onClick={() => void jobs.refetch()}>
                刷新
              </Button>
            }
          />
        )}
        {jobs.isPending ? (
          <LoadingState rows={4} />
        ) : jobs.isError && !jobs.data ? (
          <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} />
        ) : !rows.length ? (
          documentId ? (
            <EmptyState
              variant="filter"
              scale="section"
              title="该文档还没有处理记录"
              description="它可能尚未上传成功，或任务已被清理。"
              activeFilters={[{ key: 'document', label: '文档', value: documentId, onRemove: onClearDocument }]}
              action={
                <Button variant="outline" size="sm" onClick={onClearDocument}>
                  查看全部处理记录
                </Button>
              }
              secondaryAction={
                canUpload ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      onOpenChange(false);
                      onGoDocuments();
                    }}
                  >
                    返回文档列表
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <EmptyState
              variant="stage"
              scale="section"
              specimen="runs"
              title="还没有后台处理任务"
              description="上传文档、同步来源或重建索引后，处理任务会出现在这里。"
            />
          )
        ) : (
          <ul className="flex flex-col gap-2.5">
            {rows.map((j) => {
              const expanded = expandedId === j.id;
              const active = isJobActive(j);
              const tid = j.documentId ?? j.sourceId;
              const errMsg = knowledgeJobErrorText(j.error);
              return (
                <li key={j.id} className="flex flex-col gap-2 rounded-item border border-line bg-surface p-3">
                  <div className="flex min-w-0 items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <StatusBadge tone={jobStatusTone[j.status]}>{jobStatusLabel[j.status]}</StatusBadge>
                        <span className="text-xs font-medium text-fg">{jobTypeLabel[j.type]}</span>
                        <span
                          className="text-2xs tabular-nums text-muted-foreground"
                          title={formatDateTime(j.createdAt)}
                        >
                          · {formatRelative(j.createdAt)}
                        </span>
                        {active && j.startedAt && (
                          <span className="text-2xs tabular-nums text-muted-foreground">
                            · 已运行 {formatDuration(Math.max(0, elapsedNow - new Date(j.startedAt).getTime()))}
                          </span>
                        )}
                      </div>
                      {tid ? (
                        <button
                          type="button"
                          onClick={() => {
                            onOpenChange(false);
                            if (j.documentId) onOpenDocument(j.documentId);
                            else if (j.sourceId) onOpenSource(j.sourceId);
                          }}
                          className="w-fit max-w-full truncate text-left text-xs font-medium text-fg hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          title={jobTarget(j)}
                        >
                          {jobTarget(j)}
                        </button>
                      ) : (
                        <span className="truncate text-xs text-muted-foreground">{jobTarget(j)}</span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-expanded={expanded}
                        onClick={() => setExpandedId(expanded ? null : j.id)}
                      >
                        <Clock data-icon="inline-start" aria-hidden="true" />
                        {j.spans.length > 0 ? `耗时 (${j.spans.length})` : '详情'}
                        {expanded ? (
                          <ChevronUp className="ml-0.5 size-3" aria-hidden="true" />
                        ) : (
                          <ChevronDown className="ml-0.5 size-3" aria-hidden="true" />
                        )}
                      </Button>
                      {canExecute && active && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={busy}
                          onClick={() => cancel.mutate(j.id, toastMut('已请求取消'))}
                        >
                          取消
                        </Button>
                      )}
                      {canExecute && (j.status === 'failed' || j.status === 'cancelled') && (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={busy}
                          onClick={() => retry.mutate(j.id, toastMut('已重新提交任务'))}
                        >
                          重试
                        </Button>
                      )}
                    </div>
                  </div>

                  {(active || j.progress > 0) && j.status !== 'succeeded' && (
                    <Progress
                      value={j.progress}
                      gap="md"
                      aria-label={`${jobTypeLabel[j.type]} ${jobTarget(j)} 进度`}
                      className="grid-cols-[minmax(0,1fr)_auto]"
                    >
                      <ProgressTrack className="col-span-1">
                        <ProgressIndicator />
                      </ProgressTrack>
                      <ProgressValue>{j.progress}%</ProgressValue>
                    </Progress>
                  )}

                  {errMsg ? (
                    <div
                      role="alert"
                      className="rounded-tag border border-line bg-danger-soft/50 px-2.5 py-1.5 text-xs text-danger"
                    >
                      {errMsg}
                    </div>
                  ) : j.step ? (
                    <p className="truncate text-xs text-muted-foreground" title={j.step}>
                      {j.step}
                    </p>
                  ) : null}

                  {expanded && (
                    <div className="flex flex-col gap-2 border-t border-line pt-2.5">
                      <div className="flex flex-wrap items-center gap-3 text-2xs text-muted-foreground">
                        <span>尝试 {j.attempts} 次</span>
                        <span>进度 {j.progress}%</span>
                        <span>创建于 {formatDateTime(j.createdAt)}</span>
                      </div>
                      <ProcessingTimeline spans={j.spans} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <CursorListFooter
          query={jobs}
          label="处理记录"
          errorTitle="更多处理记录没有加载出来"
          className="justify-start"
        />
      </div>
    </InspectorSheet>
  );
}
