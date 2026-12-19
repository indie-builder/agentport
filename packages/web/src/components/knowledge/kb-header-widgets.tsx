import type { KnowledgeBase, KnowledgeJob } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { BookOpen, Check, ChevronDown, ChevronsUpDown, ChevronUp, Clock, Pin } from 'lucide-react';
import { useEffect, useState } from 'react';

import { cn } from '../../lib/cn.js';
import { formatDateTime, formatDuration, formatRelative } from '../../lib/format.js';
import { knowledgeJobErrorText } from '../../lib/knowledge-errors.js';
import {
  knowledgeShouldPoll,
  useCancelKnowledgeJob,
  useDrainPages,
  useKnowledgeBasePins,
  useKnowledgeBases,
  useKnowledgeJobs,
  useRetryKnowledgeJob,
} from '../../lib/queries.js';
import { matchesQuery } from '../../lib/search.js';
import { CursorListFooter } from '../cursor-list-footer.js';
import { InspectorSheet } from '../inspector-sheet.js';
import { PageNote } from '../page.js';
import { SearchInput } from '../search-input.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.js';
import { Progress, ProgressIndicator, ProgressTrack, ProgressValue } from '../ui/progress.js';
import { jobStatusLabel, jobStatusTone, jobTypeLabel, toastMut } from './knowledge-common.js';
import { KnowledgeOverview } from './knowledge-overview.js';
import { ProcessingTimeline } from './processing-timeline.js';

export function KBSwitcherDropdown({
  currentBase,
  onSelectBase,
}: {
  currentBase: KnowledgeBase;
  onSelectBase: (baseId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const bases = useKnowledgeBases();
  const pins = useKnowledgeBasePins();
  useDrainPages(bases);

  const pinnedIds = new Set(pins.data?.baseIds ?? []);
  const items = (bases.data ?? [])
    .filter((b) => !query.trim() || matchesQuery([b.name, b.slug, b.description], query.trim().toLocaleLowerCase()))
    .sort((a, b) => {
      if (pinnedIds.has(a.id) !== pinnedIds.has(b.id)) return pinnedIds.has(a.id) ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-Hans-CN');
    });

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery('');
      }}
    >
      <PopoverTrigger
        render={
          <Button variant="ghost" size="icon-sm" aria-label="切换知识库" title="快速切换知识库">
            <ChevronsUpDown className="size-3.5" aria-hidden="true" />
          </Button>
        }
      />
      <PopoverContent align="start" sideOffset={6} padding="sm" gap="none" className="w-72">
        <div className="mb-1.5">
          <SearchInput
            label="筛选知识库"
            placeholder="切换知识库…"
            value={query}
            onChange={setQuery}
            className="w-full"
          />
        </div>
        <div className="flex max-h-72 flex-col gap-0.5 overflow-y-auto py-0.5">
          {bases.isPending && !items.length ? (
            <div className="px-2 py-3 text-center text-xs text-muted-foreground">加载中…</div>
          ) : items.length === 0 ? (
            <div className="px-2 py-3 text-center text-xs text-muted-foreground">没有匹配的知识库</div>
          ) : (
            items.map((b) => {
              const active = b.id === currentBase.id;
              const pinned = pinnedIds.has(b.id);
              return (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    if (!active) onSelectBase(b.id);
                  }}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-icon px-2 py-1.5 text-left text-xs transition-colors duration-150 ease-out-soft outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    active ? 'bg-selected font-medium text-selected-foreground' : 'text-fg hover:bg-hover',
                  )}
                >
                  <BookOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate" title={b.name}>
                    {b.name}
                  </span>
                  {pinned && <Pin className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
                  <span className="shrink-0 tabular-nums text-2xs text-muted-foreground">{b.documentCount}</span>
                  {active && <Check className="size-3.5 shrink-0 text-fg" aria-hidden="true" />}
                </button>
              );
            })
          )}
        </div>
        <div className="mt-1 border-t border-line pt-1">
          <Link
            to="/knowledge"
            onClick={() => setOpen(false)}
            className="flex w-full items-center justify-center rounded-icon px-2 py-1.5 text-xs text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            管理全部知识库
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function KBInfoPopover({
  base,
  open,
  onOpenChange,
  canCreate,
  canUpload,
  canReadAgents,
  canExecute,
  canUpdate,
  onOpenJobs,
  onOpenDocuments,
  onSearchQuestion,
  onDuplicated,
  finalFocus,
}: {
  base: KnowledgeBase;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canCreate: boolean;
  canUpload: boolean;
  canReadAgents: boolean;
  canExecute: boolean;
  canUpdate: boolean;
  onOpenJobs: () => void;
  onOpenDocuments: () => void;
  onSearchQuestion: (q: string) => void;
  onDuplicated: (baseId: string) => void;
  finalFocus?: (() => HTMLElement | null) | undefined;
}) {
  return (
    <InspectorSheet
      open={open}
      onOpenChange={onOpenChange}
      title={base.name}
      eyebrow={
        <StatusBadge tone={base.status === 'active' ? 'success' : 'outline'}>
          {base.status === 'active' ? '启用' : '已停用'}
        </StatusBadge>
      }
      description="知识库画像、内容统计、绑定专家与最近活动"
      size="lg"
      finalFocus={finalFocus}
    >
      <KnowledgeOverview
        base={base}
        canCreate={canCreate}
        canUpload={canUpload}
        canReadAgents={canReadAgents}
        canExecute={canExecute}
        canUpdate={canUpdate}
        onOpenJobs={() => {
          onOpenChange(false);
          onOpenJobs();
        }}
        onOpenDocuments={() => {
          onOpenChange(false);
          onOpenDocuments();
        }}
        onSearchQuestion={(q) => {
          onOpenChange(false);
          onSearchQuestion(q);
        }}
        onDuplicated={(id) => {
          onOpenChange(false);
          onDuplicated(id);
        }}
      />
    </InspectorSheet>
  );
}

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
