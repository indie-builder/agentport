import type { KnowledgeJob } from '@agentport/shared';
import { CursorListFooter } from '../../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../../components/data-table.js';
import { jobStatusMap, jobTypeLabel } from '../../../components/knowledge/knowledge-shared.js';
import { ListStateBoundary } from '../../../components/list-scaffold.js';
import { PageNote } from '../../../components/page.js';
import { Button } from '../../../components/ui/button.js';
import {
  Progress,
  ProgressIndicator,
  ProgressTrack,
  ProgressValue,
} from '../../../components/ui/progress.js';
import { formatDuration } from '../../../lib/format.js';
import { knowledgeJobErrorText } from '../../../lib/knowledge-errors.js';
import {
  knowledgeShouldPoll,
  useCancelKnowledgeJob,
  useKnowledgeJobs,
  useRetryKnowledgeJob,
} from '../../../lib/queries.js';
import { col } from '../../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';

function jobTargetLabel(job: KnowledgeJob): string {
  return job.documentTitle ?? job.sourceName ?? job.documentId ?? job.sourceId ?? '整库';
}

export function JobsTab({
  baseId,
  canExecute,
  canUpload,
  documentId,
  onClearDocument,
  onGoDocuments,
  onOpenDocument,
  onOpenSource,
}: {
  baseId: string;
  canExecute: boolean;
  canUpload: boolean;
  documentId: string | undefined;
  onClearDocument: () => void;
  onGoDocuments: () => void;
  onOpenDocument: (documentId: string) => void;
  onOpenSource: (sourceId: string) => void;
}) {
  const jobs = useKnowledgeJobs(baseId, documentId === undefined ? {} : { documentId });
  const retry = useRetryKnowledgeJob(baseId);
  const cancel = useCancelKnowledgeJob(baseId);
  const rows = jobs.data ?? [];
  const busy = retry.isPending || cancel.isPending;

  const columns: DataColumn<KnowledgeJob>[] = [
    col.text('type', '类型', (job) => jobTypeLabel[job.type], { width: '128px' }),
    {
      id: 'target',
      header: '对象',
      width: 'minmax(224px,1fr)',
      sortValue: jobTargetLabel,
      cell: (job) => {
        const targetId = job.documentId ?? job.sourceId ?? undefined;
        const label = jobTargetLabel(job);
        if (!targetId) {
          return <span className="block break-words text-sm text-fg">{label}</span>;
        }
        return (
          <Button
            variant="link"
            size="none"
            title={targetId}
            onClick={() => {
              if (job.documentId) onOpenDocument(job.documentId);
              else if (job.sourceId) onOpenSource(job.sourceId);
            }}
          >
            <span className="min-w-0 whitespace-normal text-left break-words">{label}</span>
          </Button>
        );
      },
    },
    col.status('status', '状态', (job) => job.status, jobStatusMap, { width: '96px' }),
    col.text('step', '步骤', (job) => knowledgeJobErrorText(job.error) ?? job.step, {
      width: 'minmax(240px,1fr)',
      muted: true,
    }),
    {
      id: 'progress',
      header: '进度',
      align: 'end',
      width: '112px',
      sortValue: (job) => job.progress,
      cell: (job) => (
        <Progress
          value={job.progress}
          gap="md"
          aria-label={`${jobTypeLabel[job.type]} ${jobTargetLabel(job)} 进度`}
          className="grid-cols-[minmax(0,1fr)_auto]"
        >
          <ProgressTrack className="col-span-1">
            <ProgressIndicator />
          </ProgressTrack>
          <ProgressValue>{job.progress}%</ProgressValue>
        </Progress>
      ),
    },
    col.date('createdAt', '创建', (job) => job.createdAt, { mode: 'relative', width: '128px' }),
    col.text(
      'running',
      '已运行',
      (job) => {
        const active = job.status === 'queued' || job.status === 'running';
        if (!active || !job.startedAt) return null;
        return `已运行 ${formatDuration(Date.now() - new Date(job.startedAt).getTime())}`;
      },
      { width: '128px', muted: true, sortable: false },
    ),
    col.actions(
      (job) => {
        if (!canExecute) return null;
        const active = job.status === 'queued' || job.status === 'running';
        if (active) {
          return (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() =>
                cancel.mutate(job.id, {
                  onSuccess: () => toastSuccess('已请求取消'),
                  onError: toastError,
                })
              }
            >
              取消
            </Button>
          );
        }
        if (job.status === 'failed' || job.status === 'cancelled') {
          return (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() =>
                retry.mutate(job.id, {
                  onSuccess: () => toastSuccess('已重新提交任务'),
                  onError: toastError,
                })
              }
            >
              重试
            </Button>
          );
        }
        return null;
      },
      { width: '112px' },
    ),
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {documentId ? (
        <PageNote
          title="只显示该文档的处理记录"
          action={
            <Button variant="outline" size="sm" onClick={onClearDocument}>
              查看全部处理记录
            </Button>
          }
        />
      ) : null}
      <span role="status" className="text-xs text-muted-foreground">
        {jobs.isPending
          ? '加载中…'
          : jobs.isError && jobs.data === undefined
            ? '数量不可用'
            : jobs.hasNextPage
              ? `已加载 ${rows.length} 条处理记录`
              : `共 ${rows.length} 条处理记录`}
      </span>
      {rows.some((job) => job.status === 'queued' || job.status === 'running') &&
      !knowledgeShouldPoll(rows) ? (
        <PageNote
          title="已停止自动刷新"
          description="任务已超过其类型的最长执行时间仍未结束，可能已经卡住；刷新查看状态，或取消后重试。"
          action={
            <Button variant="outline" size="sm" onClick={() => void jobs.refetch()}>
              刷新
            </Button>
          }
        />
      ) : null}
      <ListStateBoundary
        isLoading={jobs.isPending}
        error={jobs.data === undefined ? jobs.error : undefined}
        onRetry={() => void jobs.refetch()}
        loadingRows={4}
        isEmpty={jobs.data !== undefined && rows.length === 0}
        isFiltered={Boolean(documentId)}
        activeFilters={
          documentId
            ? [{ key: 'document', label: '文档', value: documentId, onRemove: onClearDocument }]
            : undefined
        }
        empty={{
          specimen: 'runs',
          title: '还没有后台处理任务',
          description: '上传文档或同步来源后，处理任务会出现在这里。',
        }}
        filteredEmpty={{
          title: '该文档还没有处理记录',
          description: '它可能尚未上传成功，或任务已被清理。重新上传文档后会生成新的处理记录。',
          action: (
            <div className="flex flex-wrap justify-center gap-2">
              <Button variant="outline" size="sm" onClick={onClearDocument}>
                查看全部处理记录
              </Button>
              {canUpload ? (
                <Button variant="outline" size="sm" onClick={onGoDocuments}>
                  重新上传文档
                </Button>
              ) : null}
            </div>
          ),
        }}
      >
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(job) => job.id}
          label="知识库任务"
          hideRowCount
        />
      </ListStateBoundary>
      <CursorListFooter
        query={jobs}
        label="处理记录"
        errorTitle="更多处理记录没有加载出来"
        className="justify-start"
      />
    </div>
  );
}
