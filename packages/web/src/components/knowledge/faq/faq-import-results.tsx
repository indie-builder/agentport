import type { KnowledgeFaqImportResponse } from '../../../lib/api.js';
import { Button } from '../../ui/button.js';
import type { RecoveredBatch } from './faq-import-recovery.js';

export type FaqImportFormat = 'json' | 'csv' | 'xlsx';

const importStatusLabel = {
  success: '成功',
  failed: '失败',
  partial_failed: '部分成功',
  skipped: '跳过',
} as const;

const importOperationLabel = { add: '新增', merge: '合并', skip: '跳过' } as const;

export function detectImportFormat(filename: string): FaqImportFormat {
  const ext = filename.toLowerCase().split('.').pop();
  return ext === 'csv' ? 'csv' : ext === 'xlsx' ? 'xlsx' : 'json';
}

export async function importFileContent(file: File, format: FaqImportFormat): Promise<string> {
  if (format !== 'xlsx') return file.text();
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function ImportCounts({ response }: { response: KnowledgeFaqImportResponse }) {
  const c = response.counts;
  return (
    <p className="text-xs text-muted-foreground">
      共 {c.total} · 成功 {c.success} · 失败 {c.failed} · 部分成功 {c.partialFailed} · 跳过{' '}
      {c.skipped} · 新增 {c.added} · 合并 {c.merged}
    </p>
  );
}

export function ImportResults({ response }: { response: KnowledgeFaqImportResponse }) {
  if (response.results.length === 0) return null;
  return (
    <ul className="flex max-h-56 flex-col gap-1 overflow-auto">
      {response.results.map((r) => (
        <li key={`${r.row}-${r.status}`} className="text-sm">
          <span className="font-mono text-xs text-muted-foreground">第 {r.row} 行</span>{' '}
          <span className={r.status === 'failed' ? 'text-danger' : 'text-warning'}>
            {importStatusLabel[r.status]}
          </span>
          {r.operation ? ` · ${importOperationLabel[r.operation]}` : ''}
          {r.issues.map((issue) => (
            <span key={`${issue.field}-${issue.code}`} className="text-danger">
              {' '}
              · {issue.field} {issue.code}: {issue.message}
            </span>
          ))}
        </li>
      ))}
    </ul>
  );
}

export function RecoveryBanner({
  recovered,
  canExecute,
  hasPublishPermission,
  existingIsError,
  existingFetchingNext,
  detailErrorCount,
  detailsRetrying,
  recoveryReadReady,
  jobsMissing,
  jobError,
  ready,
  recovering,
  waiting,
  statusLoading,
  loading,
  retryTargetsCount,
  retryJobPending,
  publisherPending,
  onRetryList,
  onRetryDetails,
  onRetryJobs,
  onRetryFailed,
  onPublish,
}: {
  recovered: RecoveredBatch;
  canExecute: boolean;
  hasPublishPermission: boolean;
  existingIsError: boolean;
  existingFetchingNext: boolean;
  detailErrorCount: number;
  detailsRetrying: boolean;
  recoveryReadReady: boolean;
  jobsMissing: boolean;
  jobError: boolean;
  ready: boolean;
  recovering: boolean;
  waiting: boolean;
  statusLoading: boolean;
  loading: boolean;
  retryTargetsCount: number;
  retryJobPending: boolean;
  publisherPending: boolean;
  onRetryList: () => void;
  onRetryDetails: () => void;
  onRetryJobs: () => void;
  onRetryFailed: () => void;
  onPublish: () => void;
}) {
  const tone = ready
    ? 'text-xs text-success'
    : loading
      ? 'text-xs text-muted-foreground'
      : 'text-xs text-danger';
  const statusText = !recoveryReadReady
    ? existingIsError || detailErrorCount > 0
      ? '批次成员读取不完整，暂不能整批发布。'
      : '正在核对批次成员…'
    : jobsMissing
      ? '索引任务记录已被清理，无法确认索引结果，不能整批发布。'
      : jobError
        ? '索引任务状态读取失败，重试后再发布。'
        : ready
          ? '索引已完成，可整批发布。'
          : recovering
            ? '重试已提交，等待新的索引任务…'
            : retryTargetsCount > 0
              ? '有索引任务失败，重试完成后再发布。'
              : waiting
                ? '等待索引任务完成…'
                : statusLoading
                  ? '正在读取索引任务状态…'
                  : '缺少可跟踪的索引任务，不能整批发布。';

  return (
    <div className="flex flex-col gap-2 rounded-item border border-line px-3 py-2">
      <span className="text-xs font-medium text-fg">
        继续未完成批次{recoveryReadReady ? ` · ${recovered.members.length} 条` : ''} ·{' '}
        {recovered.mode === 'replace' ? '替换全部' : '追加'}
      </span>
      <span className={tone}>{statusText}</span>
      <div className="flex flex-wrap justify-end gap-2">
        {existingIsError ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={existingFetchingNext}
            aria-busy={existingFetchingNext}
            onClick={onRetryList}
          >
            {existingFetchingNext ? '重试中…' : '重试读取列表'}
          </Button>
        ) : null}
        {detailErrorCount > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={detailsRetrying}
            aria-busy={detailsRetrying}
            onClick={onRetryDetails}
          >
            {detailsRetrying ? '重试中…' : `重试读取 ${detailErrorCount} 条详情`}
          </Button>
        ) : null}
        {jobError && !jobsMissing ? (
          <Button type="button" variant="outline" size="sm" onClick={onRetryJobs}>
            重试读取任务状态
          </Button>
        ) : null}
        {canExecute && recoveryReadReady && !jobError && !jobsMissing && retryTargetsCount > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={retryJobPending}
            aria-busy={retryJobPending}
            onClick={onRetryFailed}
          >
            {retryJobPending ? '重试中…' : '重试失败索引'}
          </Button>
        ) : null}
        {hasPublishPermission && recoveryReadReady && !jobError && !jobsMissing ? (
          <Button
            type="button"
            size="sm"
            disabled={!ready || publisherPending}
            aria-busy={publisherPending}
            onClick={onPublish}
          >
            {publisherPending ? '发布中…' : `发布批次 ${recovered.members.length} 条 FAQ`}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function CommittedBatchCard({
  committed,
  published,
  jobsReadError,
  jobsRetrying,
  jobsMissing,
  failedJobError,
  jobsSettled,
  jobsOk,
  jobsPending,
  jobCount,
  detailErrorCount,
  detailsRetrying,
  canPublish,
  onRetryJobs,
  onRetryDetails,
}: {
  committed: KnowledgeFaqImportResponse;
  published: boolean;
  jobsReadError: boolean;
  jobsRetrying: boolean;
  jobsMissing: boolean;
  failedJobError: string | null | undefined;
  jobsSettled: boolean;
  jobsOk: boolean;
  jobsPending: boolean;
  jobCount: number;
  detailErrorCount: number;
  detailsRetrying: boolean;
  canPublish: boolean;
  onRetryJobs: () => void;
  onRetryDetails: () => void;
}) {
  return (
    <div className="flex flex-col gap-1 rounded-item border border-line px-3 py-2">
      <span className="text-xs font-medium text-fg">
        {published ? '本批已发布' : '草稿批次已创建'}
      </span>
      <ImportCounts response={committed} />
      <ImportResults response={committed} />
      {published ? (
        <span className="text-xs text-success">已整批上线，旧 FAQ 的替换在发布成功时完成。</span>
      ) : jobsReadError ? (
        <span className="flex flex-wrap items-center gap-2 text-sm text-danger">
          <span className="min-w-0 flex-1">
            索引任务状态读取失败，重试后再发布；旧 FAQ 仍在线上。
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={jobsRetrying}
            aria-busy={jobsRetrying}
            onClick={onRetryJobs}
          >
            {jobsRetrying ? '重试中…' : '重试读取任务状态'}
          </Button>
        </span>
      ) : jobsMissing ? (
        <span className="text-sm text-danger">
          索引任务记录已被清理，无法确认索引结果，未发布；旧 FAQ 仍在线上。
        </span>
      ) : failedJobError !== undefined ? (
        <span className="text-sm text-danger">
          索引任务失败：{failedJobError ?? '未知原因'}；旧 FAQ 仍在线上。
        </span>
      ) : jobsSettled && !jobsOk ? (
        <span className="text-sm text-danger">索引任务未全部成功，未发布；旧 FAQ 仍在线上。</span>
      ) : jobsOk && detailErrorCount > 0 ? (
        <span className="flex flex-wrap items-center gap-2 text-sm text-danger">
          <span className="min-w-0 flex-1">草稿版本读取失败，重试后再发布；旧 FAQ 仍在线上。</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={detailsRetrying}
            aria-busy={detailsRetrying}
            onClick={onRetryDetails}
          >
            {detailsRetrying ? '重试中…' : `重试读取 ${detailErrorCount} 条草稿版本`}
          </Button>
        </span>
      ) : (
        <span className="text-xs text-muted-foreground">
          {jobsPending || jobCount === 0
            ? '等待索引任务完成…'
            : canPublish
              ? '索引已完成，确认后整批发布。'
              : '读取草稿版本中…'}
        </span>
      )}
    </div>
  );
}
