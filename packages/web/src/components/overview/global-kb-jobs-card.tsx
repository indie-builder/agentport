import type { KnowledgeJob } from '@agentport/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { RefreshCw } from 'lucide-react';
import { useState } from 'react';

import { formatDateTime, formatRelative } from '../../lib/format.js';
import { knowledgeJobErrorText } from '../../lib/knowledge-errors.js';
import { rpc } from '../../lib/orpc.js';
import { knowledgeShouldPoll } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { col, DataTable } from '../data-table.js';
import { FilterSelect, toOpts } from '../filter-select.js';
import { jobStatusLabel, jobStatusTone, jobTypeLabel } from '../knowledge/knowledge-common.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '../ui/card.js';
import { Progress, ProgressIndicator, ProgressTrack, ProgressValue } from '../ui/progress.js';

type StatusFilter = 'all' | KnowledgeJob['status'];
type KindFilter = 'all' | KnowledgeJob['type'];

const STATUS_OPTS = toOpts(jobStatusLabel, '全部状态');
const KIND_OPTS = toOpts(jobTypeLabel, '全部类型');
const isActiveJob = (j: KnowledgeJob) => j.status === 'queued' || j.status === 'running';
const jobTarget = (j: KnowledgeJob) => j.documentTitle ?? j.sourceName ?? j.documentId ?? j.sourceId ?? '整库';

export function GlobalKbJobsCard({ enabled = true, canExecute = false }: { enabled?: boolean; canExecute?: boolean }) {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<StatusFilter>('all');
  const [kind, setKind] = useState<KindFilter>('all');

  const query = useQuery({
    queryKey: ['knowledge', 'global-jobs', status, kind] as const,
    queryFn: ({ signal }) =>
      rpc.knowledge.jobs.list(
        {
          query: {
            limit: 20,
            ...(status !== 'all' ? { status } : {}),
            ...(kind !== 'all' ? { kind } : {}),
          },
        },
        { signal },
      ),
    enabled,
    staleTime: 0,
    refetchInterval: (q) => (knowledgeShouldPoll(q.state.data?.items) ? 3_000 : false),
  });

  const retry = useMutation({
    mutationFn: (jobId: string) => rpc.knowledge.jobs.retry({ params: { jobId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'global-jobs'] });
      toastSuccess('已重新提交任务');
    },
    onError: toastError,
  });

  const cancel = useMutation({
    mutationFn: (jobId: string) => rpc.knowledge.jobs.cancel({ params: { jobId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'global-jobs'] });
      toastSuccess('已请求取消任务');
    },
    onError: toastError,
  });

  if (!enabled) return null;

  const rows = query.data?.items ?? [];
  const busy = retry.isPending || cancel.isPending;

  const columns = [
    col<KnowledgeJob>(
      'base',
      '知识库',
      (j) =>
        j.baseId ? (
          <Link
            to="/knowledge/$baseId"
            params={{ baseId: j.baseId }}
            search={{ panel: 'jobs' }}
            className="block truncate font-medium text-fg hover:underline"
            title={j.baseName ?? j.baseId}
          >
            {j.baseName ?? j.baseId}
          </Link>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
      { width: 'minmax(120px,1fr)' },
    ),
    col<KnowledgeJob>('type', '类型', (j) => jobTypeLabel[j.type], { width: '104px' }),
    col<KnowledgeJob>(
      'target',
      '对象',
      (j) =>
        j.baseId && j.documentId ? (
          <Link
            to="/knowledge/$baseId"
            params={{ baseId: j.baseId }}
            search={{ panel: 'documents', document: j.documentId }}
            className="block truncate text-fg hover:underline"
            title={jobTarget(j)}
          >
            {jobTarget(j)}
          </Link>
        ) : (
          <span className="block truncate text-fg" title={jobTarget(j)}>
            {jobTarget(j)}
          </span>
        ),
      { width: 'minmax(150px,1.2fr)' },
    ),
    col<KnowledgeJob>(
      'status',
      '状态',
      (j) => <StatusBadge tone={jobStatusTone[j.status]}>{jobStatusLabel[j.status]}</StatusBadge>,
      { width: '88px' },
    ),
    col<KnowledgeJob>(
      'progress',
      '进度',
      (j) => (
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
      ),
      { width: '112px', align: 'end' },
    ),
    col<KnowledgeJob>(
      'step',
      '详情',
      (j) => (
        <span className="block truncate text-xs text-muted-foreground" title={j.error ?? j.step ?? ''}>
          {knowledgeJobErrorText(j.error) ?? j.step ?? '—'}
        </span>
      ),
      { width: 'minmax(140px,1fr)' },
    ),
    col<KnowledgeJob>(
      'created',
      '创建',
      (j) => (
        <span className="text-xs text-muted-foreground" title={formatDateTime(j.createdAt)}>
          {formatRelative(j.createdAt)}
        </span>
      ),
      { width: '96px' },
    ),
    col<KnowledgeJob>(
      'actions',
      '操作',
      (j) =>
        !canExecute ? null : isActiveJob(j) ? (
          <Button variant="ghost" size="xs" disabled={busy} onClick={() => cancel.mutate(j.id)}>
            取消
          </Button>
        ) : j.status === 'failed' || j.status === 'cancelled' ? (
          <Button variant="ghost" size="xs" disabled={busy} onClick={() => retry.mutate(j.id)}>
            重试
          </Button>
        ) : null,
      { width: '72px', align: 'end' },
    ),
  ];

  return (
    <div id="global-kb-jobs" tabIndex={-1} className="scroll-mt-4">
      <Card hover="static">
        <CardHeader>
          <CardTitle>全局知识库后台任务</CardTitle>
          <CardAction>
            <div className="flex flex-wrap items-center gap-2">
              <FilterSelect
                label="按任务状态筛选"
                value={status}
                options={STATUS_OPTS}
                className="w-28"
                onValueChange={(v) => setStatus(v as StatusFilter)}
              />
              <FilterSelect
                label="按任务类型筛选"
                value={kind}
                options={KIND_OPTS}
                className="w-32"
                onValueChange={(v) => setKind(v as KindFilter)}
              />
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="刷新知识库任务"
                disabled={query.isFetching}
                onClick={() => void query.refetch()}
              >
                <RefreshCw className={`size-3.5${query.isFetching ? ' animate-spin' : ''}`} aria-hidden="true" />
              </Button>
            </div>
          </CardAction>
        </CardHeader>
        <CardContent>
          {query.isPending ? (
            <LoadingState rows={3} />
          ) : query.isError ? (
            <ErrorState error={query.error} onRetry={() => void query.refetch()} />
          ) : rows.length === 0 ? (
            <EmptyState
              variant={status !== 'all' || kind !== 'all' ? 'filter' : 'clear'}
              scale="inline"
              title={status !== 'all' || kind !== 'all' ? '没有匹配的知识库任务' : '暂无知识库后台任务'}
              action={
                status !== 'all' || kind !== 'all' ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setStatus('all');
                      setKind('all');
                    }}
                  >
                    清除筛选
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <DataTable
              rows={rows}
              columns={columns}
              rowKey={(j) => j.id}
              label="全局知识库后台任务"
              className="max-h-80 overflow-y-auto"
              hideRowCount
            />
          )}
        </CardContent>
      </Card>
    </div>
  );
}
