import type { KnowledgeJob } from '@agentport/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Loader2,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { knowledgeJobErrorText } from '../../lib/knowledge-errors.js';
import { rpc } from '../../lib/orpc.js';
import { isTerminalKnowledgeJob, knowledgeKeys } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { isActiveUploadPhase, type UploadTaskItem, useUploadTasksStore } from '../../stores/upload-tasks.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Progress, ProgressIndicator, ProgressTrack } from '../ui/progress.js';

const PHASE_LABEL: Record<UploadTaskItem['phase'], string> = {
  queued: '排队中',
  uploading: '上传中',
  processing: '解析中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const PHASE_TONE: Record<UploadTaskItem['phase'], 'default' | 'brand' | 'success' | 'danger' | 'outline'> = {
  queued: 'default',
  uploading: 'brand',
  processing: 'brand',
  succeeded: 'success',
  failed: 'danger',
  cancelled: 'outline',
};

function jobToPhase(status: KnowledgeJob['status']): UploadTaskItem['phase'] {
  if (status === 'queued' || status === 'running') return 'processing';
  return status;
}

export function GlobalUploadTasksPanel() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { tasks, expanded, setExpanded, updateTask, removeTask, clearFinished, retryTaskUpload, hasUploadRetry } =
    useUploadTasksStore(
      useShallow((s) => ({
        tasks: s.tasks,
        expanded: s.expanded,
        setExpanded: s.setExpanded,
        updateTask: s.updateTask,
        removeTask: s.removeTask,
        clearFinished: s.clearFinished,
        retryTaskUpload: s.retryTaskUpload,
        hasUploadRetry: s.hasUploadRetry,
      })),
    );

  const activeJobIds = useMemo(
    () =>
      Array.from(
        new Set(
          tasks
            .filter((t) => t.phase === 'processing' && typeof t.jobId === 'string' && t.jobId.length > 0)
            .map((t) => t.jobId as string),
        ),
      ),
    [tasks],
  );

  const jobsQuery = useQuery({
    queryKey: ['knowledge', 'global-upload-jobs', activeJobIds] as const,
    queryFn: ({ signal }) =>
      rpc.knowledge.jobs.list({ query: { ids: activeJobIds.slice(0, 200), limit: 200 } }, { signal }),
    enabled: activeJobIds.length > 0,
    refetchInterval: activeJobIds.length > 0 ? 2_500 : false,
    staleTime: 0,
  });

  const settledJobsRef = useRef(new Set<string>());

  useEffect(() => {
    const items = jobsQuery.data?.items;
    if (!items?.length) return;
    const byId = new Map(items.map((j) => [j.id, j]));
    const basesToInvalidate = new Set<string>();
    for (const task of tasks) {
      if (!task.jobId || task.phase !== 'processing') continue;
      const job = byId.get(task.jobId);
      if (!job) continue;
      const nextPhase = jobToPhase(job.status);
      const nextError = job.error ? (knowledgeJobErrorText(job.error) ?? job.error) : undefined;
      if (
        nextPhase !== task.phase ||
        job.progress !== task.progress ||
        job.step !== task.step ||
        nextError !== task.error
      ) {
        updateTask(task.id, {
          phase: nextPhase,
          progress: nextPhase === 'succeeded' ? 100 : job.progress,
          step: job.step,
          ...(nextError ? { error: nextError } : { error: undefined }),
        });
      }
      if (isTerminalKnowledgeJob(job.status) && !settledJobsRef.current.has(job.id)) {
        settledJobsRef.current.add(job.id);
        basesToInvalidate.add(task.baseId);
      }
    }
    for (const baseId of basesToInvalidate) {
      void queryClient.invalidateQueries({ queryKey: knowledgeKeys.documents(baseId) });
      void queryClient.invalidateQueries({ queryKey: knowledgeKeys.jobs(baseId) });
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'base', baseId] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'base-summary', baseId] });
    }
  }, [jobsQuery.data, tasks, updateTask, queryClient]);

  const retryJob = useMutation({
    mutationFn: (jobId: string) => rpc.knowledge.jobs.retry({ params: { jobId } }),
    onError: toastError,
  });

  if (tasks.length === 0) return null;

  const activeCount = tasks.filter((t) => isActiveUploadPhase(t.phase)).length;
  const failedCount = tasks.filter((t) => t.phase === 'failed').length;
  const doneCount = tasks.filter((t) => !isActiveUploadPhase(t.phase)).length;

  const summaryText =
    activeCount > 0
      ? `处理中 ${activeCount}/${tasks.length}`
      : failedCount > 0
        ? `${failedCount} 项失败`
        : `已完成 ${tasks.length} 项`;

  const openTaskTarget = (task: UploadTaskItem) => {
    void navigate({
      to: '/knowledge/$baseId',
      params: { baseId: task.baseId },
      search: task.documentId ? { panel: 'documents', document: task.documentId } : { panel: 'jobs' },
    });
  };

  const handleRetry = async (task: UploadTaskItem) => {
    if (task.jobId) {
      try {
        const res = await retryJob.mutateAsync(task.jobId);
        updateTask(task.id, { phase: 'processing', progress: 0, jobId: res.jobId, error: undefined });
        toastSuccess('已重新提交解析任务');
      } catch {
        // Error toast handled by mutation onError
      }
      return;
    }
    if (hasUploadRetry(task.id)) {
      await retryTaskUpload(task.id);
    }
  };

  if (!expanded) {
    return (
      <div className="fixed right-5 bottom-5 z-40">
        <button
          type="button"
          onClick={() => setExpanded(true)}
          aria-label={`展开上传与处理任务面板（${summaryText}）`}
          className="cds-card-surface flex items-center gap-2.5 rounded-pill bg-surface px-3.5 py-2 text-xs font-medium text-fg shadow-overlay transition-colors duration-150 ease-out-soft hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        >
          {activeCount > 0 ? (
            <Loader2 className="size-3.5 animate-spin text-fg" aria-hidden="true" />
          ) : failedCount > 0 ? (
            <AlertCircle className="size-3.5 text-danger" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="size-3.5 text-success" aria-hidden="true" />
          )}
          <span className="tabular-nums">{summaryText}</span>
          <ChevronUp className="size-3.5 text-muted-foreground" aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <section
      aria-label="全局上传与摄取任务"
      className="fixed right-5 bottom-5 z-40 flex max-h-[440px] w-96 max-w-[calc(100vw-2.5rem)] flex-col overflow-hidden rounded-dialog border border-line bg-surface shadow-overlay"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {activeCount > 0 ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-fg" aria-hidden="true" />
          ) : failedCount > 0 ? (
            <AlertCircle className="size-3.5 shrink-0 text-danger" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />
          )}
          <span className="truncate text-sm font-medium text-fg">知识库任务</span>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{summaryText}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {doneCount > 0 && (
            <Button
              variant="ghost"
              size="xs"
              aria-label="清除已完成任务"
              onClick={clearFinished}
              title="清除已完成任务"
            >
              <Trash2 className="size-3" aria-hidden="true" />
              清除
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="收起任务面板"
            onClick={() => setExpanded(false)}
            className="-mr-1.5"
          >
            <ChevronDown className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
      <ul className="min-h-0 flex-1 divide-y divide-line overflow-y-auto overscroll-contain">
        {tasks.map((task) => {
          const active = isActiveUploadPhase(task.phase);
          const canRetry =
            (task.phase === 'failed' || task.phase === 'cancelled') && (Boolean(task.jobId) || hasUploadRetry(task.id));
          return (
            <li key={task.id} className="flex flex-col gap-1.5 px-4 py-2.5">
              <div className="flex min-w-0 items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={() => openTaskTarget(task)}
                    className="group flex max-w-full items-center gap-1 text-left text-xs font-medium text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    title={`打开 ${task.baseName} · ${task.filename}`}
                  >
                    <span className="truncate">{task.filename}</span>
                    <ExternalLink
                      className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-70"
                      aria-hidden="true"
                    />
                  </button>
                  <div className="mt-0.5 flex items-center gap-1.5 text-2xs text-muted-foreground">
                    <span className="truncate">{task.baseName}</span>
                    {task.step && active && <span className="truncate">· {task.step}</span>}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <StatusBadge tone={PHASE_TONE[task.phase]}>{PHASE_LABEL[task.phase]}</StatusBadge>
                  {canRetry && (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`重试 ${task.filename}`}
                      disabled={retryJob.isPending}
                      onClick={() => void handleRetry(task)}
                    >
                      <RotateCcw className="size-3" aria-hidden="true" />
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`移除 ${task.filename}`}
                    onClick={() => removeTask(task.id)}
                  >
                    <X className="size-3" aria-hidden="true" />
                  </Button>
                </div>
              </div>
              {active && (
                <Progress value={task.progress} aria-label={`${task.filename} 进度`} className="w-full">
                  <ProgressTrack>
                    <ProgressIndicator />
                  </ProgressTrack>
                </Progress>
              )}
              {task.error && (
                <p className="line-clamp-2 text-2xs text-danger" title={task.error}>
                  {task.error}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
