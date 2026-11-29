import { knowledgeFaqImportMetadataSchema } from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Upload } from 'lucide-react';
import { useState } from 'react';
import { errorMessage, type KnowledgeFaqImportResponse } from '../../../lib/api.js';
import * as Q from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';
import { FormDialog, FormField, SelectInput } from '../../form-fields.js';
import { ActionConfirm, useActionConfirm } from '../../list-scaffold.js';
import { Button } from '../../ui/button.js';
import { FieldGroup } from '../../ui/field.js';
import { FileInput, FileInputTrigger } from '../../ui/file-input.js';
import { Textarea } from '../../ui/textarea.js';
import { readString } from '../knowledge-shared.js';

type FaqImportFormat = 'json' | 'csv' | 'xlsx';
interface RecoveredMember {
  documentId: string;
  versionId: string;
  expectedVersionId: string | null;
  jobId: string | null;
}

const statusMap = {
  success: '成功',
  failed: '失败',
  partial_failed: '部分成功',
  skipped: '跳过',
} as const;
const opMap = { add: '新增', merge: '合并', skip: '跳过' } as const;
const formatOpts = [
  { value: 'json', label: 'JSON' },
  { value: 'csv', label: 'CSV' },
  { value: 'xlsx', label: 'Excel (.xlsx)' },
];
const modeOpts = [
  { value: 'append', label: '追加' },
  { value: 'replace', label: '替换全部' },
];

const detectFormat = (name: string): FaqImportFormat => {
  const ext = name.toLowerCase().split('.').pop();
  return ext === 'csv' ? 'csv' : ext === 'xlsx' ? 'xlsx' : 'json';
};

async function readUploadContent(file: File, fmt: FaqImportFormat): Promise<string> {
  if (fmt !== 'xlsx') return file.text();
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const RetryBtn = ({
  busy = false,
  label,
  onClick,
}: {
  busy?: boolean | undefined;
  label: string;
  onClick: () => void;
}) => (
  <Button
    type="button"
    variant="outline"
    size="sm"
    disabled={busy}
    aria-busy={busy}
    onClick={onClick}
  >
    {busy ? '重试中…' : label}
  </Button>
);

const refetchErrors = (
  qs: ReadonlyArray<{ isError: boolean; refetch: () => Promise<unknown> }>,
) => {
  for (const q of qs) if (q.isError) void q.refetch();
};

function useBatchCheck(baseId: string, jobIds: string[], candidateDocIds: string[]) {
  const jobQ = Q.useKnowledgeFaqImportJobs(baseId, jobIds);
  const jobs = Q.summarizeFaqJobs(jobQ.results, jobQ.chunkIds);
  const settled =
    jobIds.length > 0 &&
    jobIds.every((id) => jobs.missing.has(id) || Q.isTerminalKnowledgeJob(jobs.statuses.get(id)));
  const jobsOk =
    !jobs.error &&
    jobs.missing.size === 0 &&
    settled &&
    jobIds.every((id) => jobs.statuses.get(id) === 'succeeded');
  const docIds = jobsOk ? candidateDocIds : [];
  const draftQ = Q.useKnowledgeFaqDrafts(docIds, jobsOk);
  const drafts = Q.summarizeFaqDrafts(draftQ.results, draftQ.chunkIds);
  return {
    jobQ,
    jobs,
    drafts,
    docIds,
    jobsMissing: jobs.missing.size > 0,
    settled,
    jobsOk,
    detailErrors: drafts.errorCount + drafts.missing.size,
    retryJobs: () => refetchErrors(jobQ.results),
    retryDrafts: () =>
      draftQ.results.forEach((q, i) => {
        if (q.isError || (draftQ.chunkIds[i] ?? []).some((id) => drafts.missing.has(id)))
          void q.refetch();
      }),
  };
}

function ImportSummary({ response }: { response: KnowledgeFaqImportResponse }) {
  const c = response.counts;
  return (
    <>
      <p className="text-xs text-muted-foreground">
        共 {c.total} · 成功 {c.success} · 失败 {c.failed} · 部分成功 {c.partialFailed} · 跳过{' '}
        {c.skipped} · 新增 {c.added} · 合并 {c.merged}
      </p>
      {response.results.length > 0 ? (
        <ul className="flex max-h-56 flex-col gap-1 overflow-auto">
          {response.results.map((r) => (
            <li key={`${r.row}-${r.status}`} className="text-sm">
              <span className="font-mono text-xs text-muted-foreground">第 {r.row} 行</span>{' '}
              <span className={r.status === 'failed' ? 'text-danger' : 'text-warning'}>
                {statusMap[r.status]}
              </span>
              {r.operation ? ` · ${opMap[r.operation]}` : ''}
              {r.issues.map((i) => (
                <span key={`${i.field}-${i.code}`} className="text-danger">
                  {' '}
                  · {i.field} {i.code}: {i.message}
                </span>
              ))}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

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
  const qc = useQueryClient();
  const importer = Q.useImportKnowledgeFaqs(baseId);
  const existing = Q.useKnowledgeFaqs(baseId, {});
  Q.useDrainPages(existing);
  const publisher = Q.usePublishKnowledgeFaqBatch(baseId);
  const retryJob = Q.useRetryKnowledgeJob(baseId);

  const [format, setFormat] = useState<FaqImportFormat>('json');
  const [content, setContent] = useState('');
  const [mode, setMode] = useState<'append' | 'replace'>('append');
  const [preview, setPreview] = useState<KnowledgeFaqImportResponse | null>(null);
  const [committed, setCommitted] = useState<KnowledgeFaqImportResponse | null>(null);
  const [published, setPublished] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryingFrom, setRetryingFrom] = useState<Record<string, string>>({});

  const existingItems = existing.data?.pages.flatMap((p) => p.items) ?? [];
  const existingComplete =
    existing.isSuccess && !existing.isError && !existing.hasNextPage && !existing.isFetching;
  const existingIds = new Set(existingItems.map((i) => i.id));
  const recDraftOnly = Q.useKnowledgeFaqDrafts(
    existingItems.map((i) => i.id),
    existingComplete && existingItems.length > 0,
  );
  const recDraftSum = Q.summarizeFaqDrafts(recDraftOnly.results, recDraftOnly.chunkIds);
  const recDetailErrors = recDraftSum.errorCount + recDraftSum.missing.size;
  const recoveryReadReady = existingComplete && recDraftSum.complete;

  const groups = new Map<
    string,
    { batchId: string; mode: 'append' | 'replace'; members: RecoveredMember[]; newestAt: string }
  >();
  for (const [documentId, draft] of recDraftSum.byDocumentId) {
    if (!existingIds.has(documentId) || !draft) continue;
    const p = knowledgeFaqImportMetadataSchema.safeParse(draft.metadata.faqImport);
    if (!p.success) continue;
    const g = groups.get(p.data.batchId) ?? {
      batchId: p.data.batchId,
      mode: p.data.mode,
      members: [],
      newestAt: '',
    };
    g.members.push({
      documentId,
      versionId: draft.id,
      expectedVersionId: p.data.expectedVersionId,
      jobId: readString(draft.metadata, 'faqImportJobId'),
    });
    if (draft.createdAt > g.newestAt) g.newestAt = draft.createdAt;
    groups.set(g.batchId, g);
  }
  const recovered =
    [...groups.values()].sort((a, b) =>
      a.newestAt < b.newestAt ? 1 : a.newestAt > b.newestAt ? -1 : 0,
    )[0] ?? null;
  const members = recovered?.members ?? [];

  const recJobIds = [...new Set(members.flatMap((m) => (m.jobId === null ? [] : [m.jobId])))];
  const rec = useBatchCheck(baseId, recJobIds, []);
  const retryPending = (m: RecoveredMember) =>
    m.jobId !== null && retryingFrom[m.documentId] === m.jobId;
  const recovering = members.some(retryPending);
  const retryTargets = members.flatMap((m) => {
    const s = m.jobId === null ? undefined : rec.jobs.statuses.get(m.jobId);
    return m.jobId !== null &&
      !retryPending(m) &&
      !rec.jobs.missing.has(m.jobId) &&
      (s === 'failed' || s === 'cancelled')
      ? [{ documentId: m.documentId, jobId: m.jobId }]
      : [];
  });
  const recActive = recovered !== null && recoveryReadReady && !rec.jobs.error && !rec.jobsMissing;
  const recReady =
    recActive &&
    members.every((m) => m.jobId !== null && rec.jobs.statuses.get(m.jobId) === 'succeeded');
  const recStatusLoading =
    recActive &&
    members.some((m) => m.jobId !== null && rec.jobs.statuses.get(m.jobId) === undefined);
  const recWaiting =
    recActive &&
    members.some((m) => {
      const s = m.jobId === null ? undefined : rec.jobs.statuses.get(m.jobId);
      return s !== undefined && !Q.isTerminalKnowledgeJob(s);
    });
  const recLoading = !recoveryReadReady
    ? !existing.isError && recDetailErrors === 0
    : !rec.jobsMissing && (recovering || recWaiting || recStatusLoading);

  const publishable =
    committed?.results.filter(
      (r) =>
        r.documentId !== undefined && (r.status === 'success' || r.status === 'partial_failed'),
    ) ?? [];
  const comJobIds = [
    ...new Set(publishable.flatMap((r) => (r.jobId === undefined ? [] : [r.jobId]))),
  ];
  const com = useBatchCheck(
    baseId,
    comJobIds,
    publishable.flatMap((r) => (r.documentId === undefined ? [] : [r.documentId])),
  );
  const comJobsPending =
    committed !== null &&
    !com.jobs.error &&
    comJobIds.some(
      (id) => !com.jobs.missing.has(id) && !Q.isTerminalKnowledgeJob(com.jobs.statuses.get(id)),
    );
  const publishItems = publishable.flatMap((r) => {
    const draft =
      r.documentId === undefined ? undefined : com.drafts.byDocumentId.get(r.documentId);
    return r.documentId && draft
      ? [
          {
            documentId: r.documentId,
            versionId: draft.id,
            expectedVersionId: r.expectedVersionId ?? null,
          },
        ]
      : [];
  });
  const canPublishCom =
    com.jobsOk &&
    com.docIds.length > 0 &&
    com.drafts.complete &&
    publishItems.length > 0 &&
    publishItems.length === publishable.length;
  const failedJob = com.jobQ.results
    .flatMap((q) => q.data?.items ?? [])
    .find((j) => j.status === 'failed');

  const pending =
    importer.isPending || publisher.isPending || comJobsPending || recWaiting || retryJob.isPending;
  const locked = pending || committed !== null || published;
  const resetPreview = () => {
    setPreview(null);
    setError(null);
  };
  const retryList = () =>
    existing.hasNextPage ? void existing.fetchNextPage() : void existing.refetch();
  const retryRecDetails = () => {
    refetchErrors(recDraftOnly.results);
    if (recDraftSum.missing.size > 0) retryList();
  };

  const commit = () => {
    setError(null);
    importer.mutate(
      { format, content, mode, dryRun: false },
      {
        onSuccess: (r) => {
          if (!r.committed || r.importBatchId === null) {
            setPreview(r);
            return;
          }
          setPreview(null);
          setCommitted(r);
          toastSuccess(`已创建 ${r.counts.success + r.counts.partialFailed} 条 FAQ 草稿`);
        },
        onError: (r) => setError(errorMessage(r)),
      },
    );
  };
  const replaceConfirm = useActionConfirm<true>(async () => commit());

  const recStatus = !recoveryReadReady
    ? existing.isError || recDetailErrors > 0
      ? '批次成员读取不完整，暂不能整批发布。'
      : '正在核对批次成员…'
    : rec.jobsMissing
      ? '索引任务记录已被清理，无法确认索引结果，不能整批发布。'
      : rec.jobs.error
        ? '索引任务状态读取失败，重试后再发布。'
        : recReady
          ? '索引已完成，可整批发布。'
          : recovering
            ? '重试已提交，等待新的索引任务…'
            : retryTargets.length > 0
              ? '有索引任务失败，重试完成后再发布。'
              : recWaiting
                ? '等待索引任务完成…'
                : recStatusLoading
                  ? '正在读取索引任务状态…'
                  : '缺少可跟踪的索引任务，不能整批发布。';

  const recReadRetries = (
    <>
      {existing.isError ? (
        <RetryBtn busy={existing.isFetchingNextPage} label="重试读取列表" onClick={retryList} />
      ) : null}
      {recDetailErrors > 0 ? (
        <RetryBtn
          busy={recDraftSum.retrying}
          label={`重试读取 ${recDetailErrors} 条详情`}
          onClick={retryRecDetails}
        />
      ) : null}
    </>
  );

  const errorBanner = (
    msg: string,
    btn?: { busy: boolean; label: string; onClick: () => void },
  ) => (
    <span className="flex flex-wrap items-center gap-2 text-sm text-danger">
      <span className="min-w-0 flex-1">{msg}</span>
      {btn ? <RetryBtn {...btn} /> : null}
    </span>
  );

  const footer = (close: () => void) => (
    <div className="flex justify-end gap-2">
      <Button type="button" variant="outline" onClick={close} disabled={pending}>
        {published ? '完成' : '取消'}
      </Button>
      {committed === null ? (
        canImport ? (
          <>
            <Button
              type="button"
              variant="outline"
              disabled={pending || content.trim() === ''}
              onClick={() => {
                setError(null);
                importer.mutate(
                  { format, content, mode, dryRun: true },
                  { onSuccess: setPreview, onError: (r) => setError(errorMessage(r)) },
                );
              }}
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
                (mode === 'replace' && !existingComplete)
              }
              aria-busy={importer.isPending}
              onClick={() => (mode === 'replace' ? replaceConfirm.ask(true) : commit())}
            >
              {importer.isPending ? '导入中…' : '确认导入'}
            </Button>
          </>
        ) : null
      ) : published || !hasPublishPermission ? null : (
        <Button
          type="button"
          disabled={!canPublishCom || publisher.isPending}
          aria-busy={publisher.isPending}
          onClick={() => {
            if (!committed.importBatchId) return;
            setError(null);
            publisher.mutate(
              { action: 'publish', importBatchId: committed.importBatchId, items: publishItems },
              {
                onSuccess: () => {
                  setPublished(true);
                  toastSuccess('本批 FAQ 已发布');
                },
                onError: (r) => setError(errorMessage(r)),
              },
            );
          }}
        >
          {publisher.isPending ? '发布中…' : `发布本批 ${publishable.length} 条 FAQ`}
        </Button>
      )}
    </div>
  );

  const modeDesc =
    mode === 'replace' ? (
      existingComplete ? (
        '旧 FAQ 会保留到整批发布成功；失败时线上不变。'
      ) : existing.isError ? (
        <span className="text-danger">旧 FAQ 数量读取失败，暂不能替换。</span>
      ) : (
        '正在读取旧 FAQ 数量…'
      )
    ) : undefined;

  return (
    <FormDialog
      onClose={onClose}
      title={canImport ? '导入 FAQ' : '批次发布 FAQ'}
      className="max-w-180 sm:max-w-180"
      isDirty={content !== '' && !published}
      isSubmitting={pending}
      error={error}
      confirmDiscard={{ draft: '导入内容会丢失。' }}
      footer={(c) => footer(c.close)}
    >
      {recovered && committed === null ? (
        <div className="flex flex-col gap-2 rounded-item border border-line px-3 py-2">
          <span className="text-xs font-medium text-fg">
            继续未完成批次{recoveryReadReady ? ` · ${members.length} 条` : ''} ·{' '}
            {recovered.mode === 'replace' ? '替换全部' : '追加'}
          </span>
          <span
            className={
              recReady
                ? 'text-xs text-success'
                : recLoading
                  ? 'text-xs text-muted-foreground'
                  : 'text-xs text-danger'
            }
          >
            {recStatus}
          </span>
          <div className="flex flex-wrap justify-end gap-2">
            {recReadRetries}
            {rec.jobs.error && !rec.jobsMissing ? (
              <RetryBtn label="重试读取任务状态" onClick={rec.retryJobs} />
            ) : null}
            {canExecute &&
            recoveryReadReady &&
            !rec.jobs.error &&
            !rec.jobsMissing &&
            retryTargets.length > 0 ? (
              <RetryBtn
                busy={retryJob.isPending}
                label="重试失败索引"
                onClick={async () => {
                  for (const t of retryTargets) {
                    try {
                      await retryJob.mutateAsync(t.jobId);
                      setRetryingFrom((c) => ({ ...c, [t.documentId]: t.jobId }));
                      void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.faq(t.documentId) });
                      void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.faqDrafts });
                    } catch (reason) {
                      setError(errorMessage(reason));
                      return;
                    }
                  }
                }}
              />
            ) : null}
            {hasPublishPermission && recoveryReadReady && !rec.jobs.error && !rec.jobsMissing ? (
              <Button
                type="button"
                size="sm"
                disabled={!recReady || publisher.isPending}
                aria-busy={publisher.isPending}
                onClick={() => {
                  setError(null);
                  publisher.mutate(
                    {
                      action: 'publish',
                      importBatchId: recovered.batchId,
                      items: members.map(({ documentId, versionId, expectedVersionId }) => ({
                        documentId,
                        versionId,
                        expectedVersionId,
                      })),
                    },
                    {
                      onSuccess: () => toastSuccess(`已发布批次 ${members.length} 条 FAQ`),
                      onError: (r) => setError(errorMessage(r)),
                    },
                  );
                }}
              >
                {publisher.isPending ? '发布中…' : `发布批次 ${members.length} 条 FAQ`}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {recovered === null && committed === null && (existing.isError || recDetailErrors > 0) ? (
        <div className="flex flex-col gap-2 rounded-item border border-line px-3 py-2">
          <span className="text-xs text-danger">
            未能完整读取现有 FAQ，未完成批次可能无法恢复。
          </span>
          <div className="flex flex-wrap justify-end gap-2">{recReadRetries}</div>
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
                onValueChange={(n) => {
                  if (n === 'json' || n === 'csv' || n === 'xlsx') {
                    setFormat(n);
                    resetPreview();
                  }
                }}
                options={formatOpts}
              />
            </FormField>
            <FormField
              label="导入方式"
              htmlFor="faq-import-mode"
              description={modeDesc}
              className="gap-1.5"
            >
              <SelectInput
                id="faq-import-mode"
                value={mode}
                disabled={locked}
                onValueChange={(n) => {
                  if (n === 'append' || n === 'replace') {
                    setMode(n);
                    resetPreview();
                  }
                }}
                options={modeOpts}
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
                const fmt = detectFormat(file.name);
                void readUploadContent(file, fmt).then(
                  (text) => {
                    setFormat(fmt);
                    setContent(text);
                    resetPreview();
                  },
                  () => setError('文件读取失败，请重新选择。'),
                );
              }}
            >
              <FileInputTrigger id="faq-import-file" variant="outline">
                <Upload data-icon="inline-start" aria-hidden="true" /> 选择文件
              </FileInputTrigger>
            </FileInput>
          </FormField>
          {preview ? (
            <div className="flex flex-col gap-1 rounded-item border border-line px-3 py-2">
              <span className="text-xs font-medium text-fg">预览 · 未写入</span>
              <ImportSummary response={preview} />
              {preview.counts.failed > 0 ? (
                <span className="text-sm text-danger">存在失败行，整批不会写入。</span>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
      {committed ? (
        <div className="flex flex-col gap-1 rounded-item border border-line px-3 py-2">
          <span className="text-xs font-medium text-fg">
            {published ? '本批已发布' : '草稿批次已创建'}
          </span>
          <ImportSummary response={committed} />
          {published ? (
            <span className="text-xs text-success">
              已整批上线，旧 FAQ 的替换在发布成功时完成。
            </span>
          ) : com.jobs.error ? (
            errorBanner('索引任务状态读取失败，重试后再发布；旧 FAQ 仍在线上。', {
              busy: com.jobs.retrying,
              label: '重试读取任务状态',
              onClick: com.retryJobs,
            })
          ) : com.jobsMissing ? (
            errorBanner('索引任务记录已被清理，无法确认索引结果，未发布；旧 FAQ 仍在线上。')
          ) : failedJob ? (
            errorBanner(`索引任务失败：${failedJob.error ?? '未知原因'}；旧 FAQ 仍在线上。`)
          ) : com.settled && !com.jobsOk ? (
            errorBanner('索引任务未全部成功，未发布；旧 FAQ 仍在线上。')
          ) : com.jobsOk && com.detailErrors > 0 ? (
            errorBanner('草稿版本读取失败，重试后再发布；旧 FAQ 仍在线上。', {
              busy: com.drafts.retrying,
              label: `重试读取 ${com.detailErrors} 条草稿版本`,
              onClick: com.retryDrafts,
            })
          ) : (
            <span className="text-xs text-muted-foreground">
              {comJobsPending || comJobIds.length === 0
                ? '等待索引任务完成…'
                : canPublishCom
                  ? '索引已完成，确认后整批发布。'
                  : '读取草稿版本中…'}
            </span>
          )}
        </div>
      ) : null}
      <ActionConfirm
        state={replaceConfirm}
        title="替换全部 FAQ"
        description={`将先创建草稿，整批发布成功后替换现有 ${existingItems.length} 条 FAQ；在此之前旧 FAQ 仍在线可读。`}
        confirmLabel="确认导入"
        tone="default"
      />
    </FormDialog>
  );
}
