import { Upload } from 'lucide-react';
import { useState } from 'react';
import { errorMessage, type KnowledgeFaqImportResponse } from '../../../lib/api.js';
import { useImportKnowledgeFaqs } from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';
import { ConfirmDialog } from '../../confirm-dialog.js';
import { FormDialog, FormField, SelectInput } from '../../form-fields.js';
import { Button } from '../../ui/button.js';
import { FieldGroup } from '../../ui/field.js';
import { FileInput, FileInputTrigger } from '../../ui/file-input.js';
import { Textarea } from '../../ui/textarea.js';
import { useFaqCommittedState, useFaqImportRecovery } from './faq-import-recovery.js';
import {
  CommittedBatchCard,
  detectImportFormat,
  type FaqImportFormat,
  ImportCounts,
  ImportResults,
  importFileContent,
  RecoveryBanner,
} from './faq-import-results.js';

export function FaqImportDialog({
  baseId,
  canImport,
  canPublish: hasPublishPermission,
  canExecute,
  onClose,
}: {
  baseId: string;
  canImport: boolean;
  canPublish: boolean;
  canExecute: boolean;
  onClose: () => void;
}) {
  const importer = useImportKnowledgeFaqs(baseId);
  const [format, setFormat] = useState<FaqImportFormat>('json');
  const [content, setContent] = useState('');
  const [mode, setMode] = useState<'append' | 'replace'>('append');
  const [preview, setPreview] = useState<KnowledgeFaqImportResponse | null>(null);
  const [committed, setCommitted] = useState<KnowledgeFaqImportResponse | null>(null);
  const [published, setPublished] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rec = useFaqImportRecovery(baseId, setError);
  const com = useFaqCommittedState(baseId, committed);

  const pending =
    importer.isPending ||
    rec.publisher.isPending ||
    com.jobsPending ||
    rec.waiting ||
    rec.retryJobPending;
  const locked = pending || committed !== null || published;

  const resetPreview = () => {
    setPreview(null);
    setError(null);
  };

  const runDryRun = () => {
    setError(null);
    importer.mutate(
      { format, content, mode, dryRun: true },
      { onSuccess: setPreview, onError: (reason) => setError(errorMessage(reason)) },
    );
  };

  const commit = () => {
    setError(null);
    importer.mutate(
      { format, content, mode, dryRun: false },
      {
        onSuccess: (result) => {
          if (!result.committed || result.importBatchId === null) {
            setPreview(result);
            return;
          }
          setPreview(null);
          setCommitted(result);
          toastSuccess(`已创建 ${result.counts.success + result.counts.partialFailed} 条 FAQ 草稿`);
        },
        onError: (reason) => setError(errorMessage(reason)),
      },
    );
  };

  return (
    <FormDialog
      onClose={onClose}
      title={canImport ? '导入 FAQ' : '批次发布 FAQ'}
      className="max-w-180 sm:max-w-180"
      isDirty={content !== '' && !published}
      isSubmitting={pending}
      error={error}
      confirmDiscard={{ draft: '导入内容会丢失。' }}
      footer={(controls) => (
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={controls.close} disabled={pending}>
            {published ? '完成' : '取消'}
          </Button>
          {committed === null ? (
            canImport ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  onClick={runDryRun}
                  disabled={pending || content.trim() === ''}
                >
                  {importer.isPending && !preview ? '预览中…' : '预览'}
                </Button>
                <Button
                  type="button"
                  disabled={
                    pending ||
                    content.trim() === '' ||
                    preview === null ||
                    preview.committed ||
                    preview.counts.failed > 0 ||
                    (mode === 'replace' && !rec.existingComplete)
                  }
                  aria-busy={importer.isPending}
                  onClick={() => (mode === 'replace' ? setConfirmReplace(true) : commit())}
                >
                  {importer.isPending ? '导入中…' : '确认导入'}
                </Button>
              </>
            ) : null
          ) : published || !hasPublishPermission ? null : (
            <Button
              type="button"
              disabled={!com.canPublish || rec.publisher.isPending}
              aria-busy={rec.publisher.isPending}
              onClick={() => {
                if (!committed.importBatchId) return;
                setError(null);
                rec.publisher.mutate(
                  {
                    action: 'publish',
                    importBatchId: committed.importBatchId,
                    items: com.publishItems,
                  },
                  {
                    onSuccess: () => {
                      setPublished(true);
                      toastSuccess('本批 FAQ 已发布');
                    },
                    onError: (reason) => setError(errorMessage(reason)),
                  },
                );
              }}
            >
              {rec.publisher.isPending ? '发布中…' : `发布本批 ${com.publishable.length} 条 FAQ`}
            </Button>
          )}
        </div>
      )}
    >
      {rec.recovered && committed === null ? (
        <RecoveryBanner
          recovered={rec.recovered}
          canExecute={canExecute}
          hasPublishPermission={hasPublishPermission}
          existingIsError={rec.existing.isError}
          existingFetchingNext={rec.existing.isFetchingNextPage}
          detailErrorCount={rec.detailErrorCount}
          detailsRetrying={rec.detailsRetrying}
          recoveryReadReady={rec.recoveryReadReady}
          jobsMissing={rec.jobsMissing}
          jobError={rec.jobError}
          ready={rec.ready}
          recovering={rec.recovering}
          waiting={rec.waiting}
          statusLoading={rec.statusLoading}
          loading={rec.loading}
          retryTargetsCount={rec.retryTargets.length}
          retryJobPending={rec.retryJobPending}
          publisherPending={rec.publisher.isPending}
          onRetryList={rec.retryList}
          onRetryDetails={rec.retryDetails}
          onRetryJobs={rec.retryJobs}
          onRetryFailed={() => void rec.retryFailed()}
          onPublish={rec.publishRecovered}
        />
      ) : null}
      {rec.recovered === null &&
      committed === null &&
      (rec.existing.isError || rec.detailErrorCount > 0) ? (
        <div className="flex flex-col gap-2 rounded-item border border-line px-3 py-2">
          <span className="text-xs text-danger">
            未能完整读取现有 FAQ，未完成批次可能无法恢复。
          </span>
          <div className="flex flex-wrap justify-end gap-2">
            {rec.existing.isError ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={rec.existing.isFetchingNextPage}
                aria-busy={rec.existing.isFetchingNextPage}
                onClick={rec.retryList}
              >
                {rec.existing.isFetchingNextPage ? '重试中…' : '重试读取列表'}
              </Button>
            ) : null}
            {rec.detailErrorCount > 0 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={rec.detailsRetrying}
                aria-busy={rec.detailsRetrying}
                onClick={rec.retryDetails}
              >
                {rec.detailsRetrying ? '重试中…' : `重试读取 ${rec.detailErrorCount} 条详情`}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {canImport ? (
        <>
          <FieldGroup className="grid gap-3 sm:grid-cols-2">
            <FormField label="格式" htmlFor="faq-import-format" className="gap-1.5">
              <SelectInput
                id="faq-import-format"
                value={format}
                disabled={locked}
                onValueChange={(next) => {
                  if (next === 'json' || next === 'csv' || next === 'xlsx') {
                    setFormat(next);
                    resetPreview();
                  }
                }}
                options={[
                  { value: 'json', label: 'JSON' },
                  { value: 'csv', label: 'CSV' },
                  { value: 'xlsx', label: 'Excel (.xlsx)' },
                ]}
              />
            </FormField>
            <FormField
              label="导入方式"
              htmlFor="faq-import-mode"
              description={
                mode === 'replace' ? (
                  rec.existingComplete ? (
                    '旧 FAQ 会保留到整批发布成功；失败时线上不变。'
                  ) : rec.existing.isError ? (
                    <span className="text-danger">旧 FAQ 数量读取失败，暂不能替换。</span>
                  ) : (
                    '正在读取旧 FAQ 数量…'
                  )
                ) : undefined
              }
              className="gap-1.5"
            >
              <SelectInput
                id="faq-import-mode"
                value={mode}
                disabled={locked}
                onValueChange={(next) => {
                  if (next === 'append' || next === 'replace') {
                    setMode(next);
                    resetPreview();
                  }
                }}
                options={[
                  { value: 'append', label: '追加' },
                  { value: 'replace', label: '替换全部' },
                ]}
              />
            </FormField>
          </FieldGroup>
          <FormField label="内容" htmlFor="faq-import-content" className="gap-1.5">
            <Textarea
              id="faq-import-content"
              value={content}
              rows={8}
              disabled={locked}
              onChange={(e) => {
                setContent(e.target.value);
                resetPreview();
              }}
              className="font-mono"
              placeholder={
                format === 'xlsx' ? 'Excel 文件会以 base64 读取；也可直接粘贴 base64' : ''
              }
            />
          </FormField>
          <FormField label="或选择文件" htmlFor="faq-import-file" className="gap-1.5">
            <FileInput
              accept=".json,.csv,.xlsx,application/json,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              disabled={locked}
              variant="inline"
              onValueChange={(files, details) => {
                details.cancel();
                const file = files[0];
                if (!file) return;
                const nextFormat = detectImportFormat(file.name);
                void (async () => {
                  try {
                    const text = await importFileContent(file, nextFormat);
                    setFormat(nextFormat);
                    setContent(text);
                    resetPreview();
                  } catch {
                    setError('文件读取失败，请重新选择。');
                  }
                })();
              }}
            >
              <FileInputTrigger id="faq-import-file" variant="outline">
                <Upload data-icon="inline-start" aria-hidden="true" />
                选择文件
              </FileInputTrigger>
            </FileInput>
          </FormField>
          {preview ? (
            <div className="flex flex-col gap-1 rounded-item border border-line px-3 py-2">
              <span className="text-xs font-medium text-fg">预览 · 未写入</span>
              <ImportCounts response={preview} />
              <ImportResults response={preview} />
              {preview.counts.failed > 0 ? (
                <span className="text-sm text-danger">存在失败行，整批不会写入。</span>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
      {committed ? (
        <CommittedBatchCard
          committed={committed}
          published={published}
          jobsReadError={com.jobsReadError}
          jobsRetrying={com.jobsRetrying}
          jobsMissing={com.jobsMissing}
          failedJobError={com.failedJob ? com.failedJob.error : undefined}
          jobsSettled={com.jobsSettled}
          jobsOk={com.jobsOk}
          jobsPending={com.jobsPending}
          jobCount={com.jobIds.length}
          detailErrorCount={com.committedDetailErrorCount}
          detailsRetrying={com.committedDetailsRetrying}
          canPublish={com.canPublish}
          onRetryJobs={com.retryCommittedJobs}
          onRetryDetails={com.retryCommittedDetails}
        />
      ) : null}
      <ConfirmDialog
        open={confirmReplace}
        title="替换全部 FAQ"
        description={`将先创建草稿，整批发布成功后替换现有 ${rec.existingCount} 条 FAQ；在此之前旧 FAQ 仍在线可读。`}
        confirmLabel="确认导入"
        confirmDisabled={pending}
        onClose={() => setConfirmReplace(false)}
        onConfirm={async () => {
          setConfirmReplace(false);
          commit();
        }}
      />
    </FormDialog>
  );
}
