import { knowledgeFaqImportMetadataSchema } from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Upload } from 'lucide-react';
import { useState } from 'react';
import { errorMessage, type KnowledgeFaqImportResponse } from '../../lib/api.js';
import {
  isTerminalKnowledgeJob,
  knowledgeKeys,
  summarizeFaqDrafts,
  summarizeFaqJobs,
  useDrainPages,
  useImportKnowledgeFaqs,
  useKnowledgeFaqDrafts,
  useKnowledgeFaqImportJobs,
  useKnowledgeFaqs,
  usePublishKnowledgeFaqBatch,
  useRetryKnowledgeJob,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { Button } from '../ui/button.js';
import { FieldError, FieldGroup } from '../ui/field.js';
import { FileInput, FileInputTrigger } from '../ui/file-input.js';
import { Textarea } from '../ui/textarea.js';
import { metaStr } from './knowledge-faq-dialogs.js';
import { LField, ModalDialog, SimpleSelect } from './knowledge-shared.js';

type ImportFmt = 'json' | 'csv' | 'xlsx';
const impStLabel = {
  success: '成功',
  failed: '失败',
  partial_failed: '部分成功',
  skipped: '跳过',
} as const;
const impOpLabel = { add: '新增', merge: '合并', skip: '跳过' } as const;
const refetchErrored = (qs: readonly { isError: boolean; refetch: () => unknown }[]) => {
  for (const q of qs) if (q.isError) void q.refetch();
};

async function readImportFile(file: File, fmt: ImportFmt) {
  if (fmt !== 'xlsx') return file.text();
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function ImportSummary({ res }: { res: KnowledgeFaqImportResponse }) {
  const c = res.counts;
  return (
    <>
      <p className="text-xs text-muted-foreground">
        共 {c.total} · 成功 {c.success} · 失败 {c.failed} · 部分成功 {c.partialFailed} · 跳过{' '}
        {c.skipped} · 新增 {c.added} · 合并 {c.merged}
      </p>
      {res.results.length > 0 && (
        <ul className="flex max-h-56 flex-col gap-1 overflow-auto">
          {res.results.map((r) => (
            <li key={`${r.row}-${r.status}`} className="text-sm">
              <span className="font-mono text-xs text-muted-foreground">第 {r.row} 行</span>{' '}
              <span className={r.status === 'failed' ? 'text-danger' : 'text-warning'}>
                {impStLabel[r.status]}
              </span>
              {r.operation ? ` · ${impOpLabel[r.operation]}` : ''}
              {r.issues.map((iss) => (
                <span key={`${iss.field}-${iss.code}`} className="text-danger">
                  {' '}
                  · {iss.field} {iss.code}: {iss.message}
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function FaqImportDialog({
  baseId,
  canImport,
  canPublish: hasPublishPerm,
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
  const publisher = usePublishKnowledgeFaqBatch(baseId);
  const retryJob = useRetryKnowledgeJob(baseId);
  const client = useQueryClient();
  const existing = useKnowledgeFaqs(baseId, {});
  useDrainPages(existing);
  const existingItems = existing.data?.pages.flatMap((p) => p.items) ?? [];
  const existingDone =
    existing.isSuccess && !existing.isError && !existing.hasNextPage && !existing.isFetching;
  const [format, setFormat] = useState<ImportFmt>('json');
  const [content, setContent] = useState('');
  const [mode, setMode] = useState<'append' | 'replace'>('append');
  const [preview, setPreview] = useState<KnowledgeFaqImportResponse | null>(null);
  const [committed, setCommitted] = useState<KnowledgeFaqImportResponse | null>(null);
  const [published, setPublished] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryingFrom, setRetryingFrom] = useState<Record<string, string>>({});

  const { chunkIds: dChunks, results: dQs } = useKnowledgeFaqDrafts(
    existingItems.map((x) => x.id),
    existingDone && existingItems.length > 0,
  );
  const dSum = summarizeFaqDrafts(dQs, dChunks);
  const detailErr = dSum.errorCount + dSum.missing.size;
  const recReadyRead = existingDone && dSum.complete;
  const existingIds = new Set(existingItems.map((x) => x.id));
  const groups = new Map<
    string,
    {
      batchId: string;
      mode: 'append' | 'replace';
      newestAt: string;
      members: Array<{
        documentId: string;
        versionId: string;
        expectedVersionId: string | null;
        jobId: string | null;
      }>;
    }
  >();
  for (const [docId, draft] of dSum.byDocumentId) {
    if (!existingIds.has(docId) || !draft) continue;
    const p = knowledgeFaqImportMetadataSchema.safeParse(draft.metadata.faqImport);
    if (!p.success) continue;
    const g = groups.get(p.data.batchId) ?? {
      batchId: p.data.batchId,
      mode: p.data.mode,
      newestAt: '',
      members: [],
    };
    g.members.push({
      documentId: docId,
      versionId: draft.id,
      expectedVersionId: p.data.expectedVersionId,
      jobId: metaStr(draft.metadata, 'faqImportJobId'),
    });
    if (draft.createdAt > g.newestAt) g.newestAt = draft.createdAt;
    groups.set(g.batchId, g);
  }
  const recovered =
    [...groups.values()].sort((a, b) =>
      a.newestAt < b.newestAt ? 1 : a.newestAt > b.newestAt ? -1 : 0,
    )[0] ?? null;
  const recMembers = recovered?.members ?? [];
  const { chunkIds: rjC, results: rjQ } = useKnowledgeFaqImportJobs(baseId, [
    ...new Set(recMembers.flatMap((m) => (m.jobId ? [m.jobId] : []))),
  ]);
  const rJobs = summarizeFaqJobs(rjQ, rjC);
  const rMissing = rJobs.missing.size > 0;
  const retryPending = (m: (typeof recMembers)[number]) =>
    m.jobId !== null && retryingFrom[m.documentId] === m.jobId;
  const recovering = recMembers.some(retryPending);
  const retryTargets = recMembers.flatMap((m) => {
    const st = m.jobId ? rJobs.statuses.get(m.jobId) : undefined;
    return m.jobId &&
      !retryPending(m) &&
      !rJobs.missing.has(m.jobId) &&
      (st === 'failed' || st === 'cancelled')
      ? [{ documentId: m.documentId, jobId: m.jobId }]
      : [];
  });
  const recBase = recovered !== null && recReadyRead && !rJobs.error && !rMissing;
  const recReady =
    recBase && recMembers.every((m) => m.jobId && rJobs.statuses.get(m.jobId) === 'succeeded');
  const recWait =
    recBase &&
    recMembers.some((m) => {
      const st = m.jobId ? rJobs.statuses.get(m.jobId) : undefined;
      return st !== undefined && !isTerminalKnowledgeJob(st);
    });
  const recLoad =
    recBase && recMembers.some((m) => m.jobId && rJobs.statuses.get(m.jobId) === undefined);

  const publishable =
    committed?.results.filter(
      (r) => r.documentId && (r.status === 'success' || r.status === 'partial_failed'),
    ) ?? [];
  const jobIds = [...new Set(publishable.flatMap((r) => (r.jobId ? [r.jobId] : [])))];
  const { chunkIds: jC, results: jQ } = useKnowledgeFaqImportJobs(baseId, jobIds);
  const jSum = summarizeFaqJobs(jQ, jC);
  const jMissing = jSum.missing.size > 0;
  const jSettled =
    jobIds.length > 0 &&
    jobIds.every((id) => jSum.missing.has(id) || isTerminalKnowledgeJob(jSum.statuses.get(id)));
  const jOk =
    !jSum.error &&
    !jMissing &&
    jSettled &&
    jobIds.every((id) => jSum.statuses.get(id) === 'succeeded');
  const docIds = jOk ? publishable.flatMap((r) => (r.documentId ? [r.documentId] : [])) : [];
  const { chunkIds: cdC, results: cdQ } = useKnowledgeFaqDrafts(docIds, jOk);
  const cdSum = summarizeFaqDrafts(cdQ, cdC);
  const cdErr = cdSum.errorCount + cdSum.missing.size;
  const pubItems = publishable.flatMap((r) => {
    const d = r.documentId ? cdSum.byDocumentId.get(r.documentId) : undefined;
    return r.documentId && d
      ? [
          {
            documentId: r.documentId,
            versionId: d.id,
            expectedVersionId: r.expectedVersionId ?? null,
          },
        ]
      : [];
  });
  const canPub =
    jOk &&
    docIds.length > 0 &&
    cdSum.complete &&
    pubItems.length === publishable.length &&
    pubItems.length > 0;
  const jPending =
    committed !== null &&
    !jSum.error &&
    jobIds.some((id) => !jSum.missing.has(id) && !isTerminalKnowledgeJob(jSum.statuses.get(id)));
  const pending =
    importer.isPending || publisher.isPending || jPending || recWait || retryJob.isPending;
  const locked = pending || committed !== null || published;
  const failedJob = jQ.flatMap((q) => q.data?.items ?? []).find((j) => j.status === 'failed');

  const retryList = () =>
    void (existing.hasNextPage ? existing.fetchNextPage() : existing.refetch());
  const retryDetails = () => {
    refetchErrored(dQs);
    if (dSum.missing.size > 0) retryList();
  };
  const resetPrev = () => {
    setPreview(null);
    setError(null);
  };
  const commit = () => {
    setError(null);
    importer.mutate(
      { format, content, mode, dryRun: false },
      {
        onSuccess: (r) => {
          if (!r.committed || !r.importBatchId) return setPreview(r);
          setPreview(null);
          setCommitted(r);
          toastSuccess(`已创建 ${r.counts.success + r.counts.partialFailed} 条 FAQ 草稿`);
        },
        onError: (e) => setError(errorMessage(e)),
      },
    );
  };
  const recMsg = !recReadyRead
    ? existing.isError || detailErr > 0
      ? '批次成员读取不完整，暂不能整批发布。'
      : '正在核对批次成员…'
    : rMissing
      ? '索引任务记录已被清理，无法确认索引结果，不能整批发布。'
      : rJobs.error
        ? '索引任务状态读取失败，重试后再发布。'
        : recReady
          ? '索引已完成，可整批发布。'
          : recovering
            ? '重试已提交，等待新的索引任务…'
            : retryTargets.length > 0
              ? '有索引任务失败，重试完成后再发布。'
              : recWait
                ? '等待索引任务完成…'
                : recLoad
                  ? '正在读取索引任务状态…'
                  : '缺少可跟踪的索引任务，不能整批发布。';
  const recLoading = !recReadyRead
    ? !existing.isError && !detailErr
    : !rMissing && (recovering || recWait || recLoad);

  const retryReadBtns = (
    <>
      {existing.isError && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={existing.isFetchingNextPage}
          onClick={retryList}
        >
          {existing.isFetchingNextPage ? '重试中…' : '重试读取列表'}
        </Button>
      )}
      {detailErr > 0 && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={dSum.retrying}
          onClick={retryDetails}
        >
          {dSum.retrying ? '重试中…' : `重试读取 ${detailErr} 条详情`}
        </Button>
      )}
    </>
  );

  return (
    <ModalDialog
      title={canImport ? '导入 FAQ' : '批次发布 FAQ'}
      pending={pending}
      dirty={content !== '' && !published}
      draft="导入内容会丢失。"
      className="max-w-180 sm:max-w-180"
      onClose={onClose}
    >
      {({ close }) => (
        <div className="flex flex-col gap-4">
          {recovered && !committed && (
            <div className="flex flex-col gap-2 rounded-item border border-line px-3 py-2">
              <span className="text-xs font-medium text-fg">
                继续未完成批次{recReadyRead ? ` · ${recMembers.length} 条` : ''} ·{' '}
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
                {recMsg}
              </span>
              <div className="flex flex-wrap justify-end gap-2">
                {retryReadBtns}
                {rJobs.error && !rMissing && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => refetchErrored(rjQ)}
                  >
                    重试读取任务状态
                  </Button>
                )}
                {canExecute && recBase && retryTargets.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={retryJob.isPending}
                    onClick={async () => {
                      for (const t of retryTargets) {
                        try {
                          await retryJob.mutateAsync(t.jobId);
                          setRetryingFrom((c) => ({ ...c, [t.documentId]: t.jobId }));
                          void client.invalidateQueries({
                            queryKey: knowledgeKeys.faq(t.documentId),
                          });
                          void client.invalidateQueries({ queryKey: knowledgeKeys.faqDrafts });
                        } catch (e) {
                          setError(errorMessage(e));
                          return;
                        }
                      }
                    }}
                  >
                    {retryJob.isPending ? '重试中…' : '重试失败索引'}
                  </Button>
                )}
                {hasPublishPerm && recBase && (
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
                          items: recMembers.map(({ documentId, versionId, expectedVersionId }) => ({
                            documentId,
                            versionId,
                            expectedVersionId,
                          })),
                        },
                        {
                          onSuccess: () => toastSuccess(`已发布批次 ${recMembers.length} 条 FAQ`),
                          onError: (e) => setError(errorMessage(e)),
                        },
                      );
                    }}
                  >
                    {publisher.isPending ? '发布中…' : `发布批次 ${recMembers.length} 条 FAQ`}
                  </Button>
                )}
              </div>
            </div>
          )}
          {!recovered && !committed && (existing.isError || detailErr > 0) && (
            <div className="flex flex-col gap-2 rounded-item border border-line px-3 py-2">
              <span className="text-xs text-danger">
                未能完整读取现有 FAQ，未完成批次可能无法恢复。
              </span>
              <div className="flex flex-wrap justify-end gap-2">{retryReadBtns}</div>
            </div>
          )}
          {canImport && (
            <>
              <FieldGroup className="grid gap-3 sm:grid-cols-2">
                <LField id="faq-imp-fmt" label="格式">
                  <SimpleSelect
                    id="faq-imp-fmt"
                    value={format}
                    disabled={locked}
                    onValueChange={(v) => {
                      if (v === 'json' || v === 'csv' || v === 'xlsx') {
                        setFormat(v);
                        resetPrev();
                      }
                    }}
                    options={[
                      { value: 'json', label: 'JSON' },
                      { value: 'csv', label: 'CSV' },
                      { value: 'xlsx', label: 'Excel (.xlsx)' },
                    ]}
                  />
                </LField>
                <LField id="faq-imp-mode" label="导入方式">
                  <SimpleSelect
                    id="faq-imp-mode"
                    value={mode}
                    disabled={locked}
                    onValueChange={(v) => {
                      if (v === 'append' || v === 'replace') {
                        setMode(v);
                        resetPrev();
                      }
                    }}
                    options={[
                      { value: 'append', label: '追加' },
                      { value: 'replace', label: '替换全部' },
                    ]}
                  />
                  {mode === 'replace' && (
                    <span
                      className={
                        existing.isError ? 'text-sm text-danger' : 'text-sm text-muted-foreground'
                      }
                    >
                      {existingDone
                        ? '旧 FAQ 会保留到整批发布成功；失败时线上不变。'
                        : existing.isError
                          ? '旧 FAQ 数量读取失败，暂不能替换。'
                          : '正在读取旧 FAQ 数量…'}
                    </span>
                  )}
                </LField>
              </FieldGroup>
              <LField id="faq-imp-content" label="内容">
                <Textarea
                  id="faq-imp-content"
                  value={content}
                  rows={8}
                  disabled={locked}
                  onChange={(e) => {
                    setContent(e.target.value);
                    resetPrev();
                  }}
                  className="font-mono"
                  placeholder={
                    format === 'xlsx' ? 'Excel 文件会以 base64 读取；也可直接粘贴 base64' : ''
                  }
                />
              </LField>
              <LField id="faq-imp-file" label="或选择文件">
                <FileInput
                  accept=".json,.csv,.xlsx,application/json,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  disabled={locked}
                  variant="inline"
                  onValueChange={(files, d) => {
                    d.cancel();
                    const file = files[0];
                    if (!file) return;
                    const ext = file.name.toLowerCase().split('.').pop();
                    const next: ImportFmt =
                      ext === 'csv' ? 'csv' : ext === 'xlsx' ? 'xlsx' : 'json';
                    void readImportFile(file, next).then(
                      (t) => {
                        setFormat(next);
                        setContent(t);
                        resetPrev();
                      },
                      () => setError('文件读取失败，请重新选择。'),
                    );
                  }}
                >
                  <FileInputTrigger id="faq-imp-file" variant="outline">
                    <Upload data-icon="inline-start" aria-hidden="true" /> 选择文件
                  </FileInputTrigger>
                </FileInput>
              </LField>
              {preview && (
                <div className="flex flex-col gap-1 rounded-item border border-line px-3 py-2">
                  <span className="text-xs font-medium text-fg">预览 · 未写入</span>
                  <ImportSummary res={preview} />
                  {preview.counts.failed > 0 && (
                    <span className="text-sm text-danger">存在失败行，整批不会写入。</span>
                  )}
                </div>
              )}
            </>
          )}
          {committed && (
            <div className="flex flex-col gap-1 rounded-item border border-line px-3 py-2">
              <span className="text-xs font-medium text-fg">
                {published ? '本批已发布' : '草稿批次已创建'}
              </span>
              <ImportSummary res={committed} />
              {published ? (
                <span className="text-xs text-success">
                  已整批上线，旧 FAQ 的替换在发布成功时完成。
                </span>
              ) : jSum.error ? (
                <span className="flex flex-wrap items-center gap-2 text-sm text-danger">
                  <span className="min-w-0 flex-1">
                    索引任务状态读取失败，重试后再发布；旧 FAQ 仍在线上。
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={jSum.retrying}
                    onClick={() => refetchErrored(jQ)}
                  >
                    {jSum.retrying ? '重试中…' : '重试读取任务状态'}
                  </Button>
                </span>
              ) : jMissing ? (
                <span className="text-sm text-danger">
                  索引任务记录已被清理，无法确认索引结果，未发布；旧 FAQ 仍在线上。
                </span>
              ) : failedJob ? (
                <span className="text-sm text-danger">
                  索引任务失败：{failedJob.error ?? '未知原因'}；旧 FAQ 仍在线上。
                </span>
              ) : jSettled && !jOk ? (
                <span className="text-sm text-danger">
                  索引任务未全部成功，未发布；旧 FAQ 仍在线上。
                </span>
              ) : jOk && cdErr > 0 ? (
                <span className="flex flex-wrap items-center gap-2 text-sm text-danger">
                  <span className="min-w-0 flex-1">
                    草稿版本读取失败，重试后再发布；旧 FAQ 仍在线上。
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={cdSum.retrying}
                    onClick={() =>
                      cdQ.forEach((q, i) => {
                        if (q.isError || (cdC[i] ?? []).some((id) => cdSum.missing.has(id)))
                          void q.refetch();
                      })
                    }
                  >
                    {cdSum.retrying ? '重试中…' : `重试读取 ${cdErr} 条草稿版本`}
                  </Button>
                </span>
              ) : (
                <span className="text-xs text-muted-foreground">
                  {jPending || !jobIds.length
                    ? '等待索引任务完成…'
                    : canPub
                      ? '索引已完成，确认后整批发布。'
                      : '读取草稿版本中…'}
                </span>
              )}
            </div>
          )}
          <FieldError>{error}</FieldError>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={close} disabled={pending}>
              {published ? '完成' : '取消'}
            </Button>
            {!committed
              ? canImport && (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={pending || !content.trim()}
                      onClick={() => {
                        setError(null);
                        importer.mutate(
                          { format, content, mode, dryRun: true },
                          { onSuccess: setPreview, onError: (e) => setError(errorMessage(e)) },
                        );
                      }}
                    >
                      {importer.isPending && !preview ? '预览中…' : '预览'}
                    </Button>
                    <Button
                      type="button"
                      disabled={
                        pending ||
                        !content.trim() ||
                        !preview ||
                        preview.committed ||
                        preview.counts.failed > 0 ||
                        (mode === 'replace' && !existingDone)
                      }
                      aria-busy={importer.isPending}
                      onClick={() => (mode === 'replace' ? setConfirmReplace(true) : commit())}
                    >
                      {importer.isPending ? '导入中…' : '确认导入'}
                    </Button>
                  </>
                )
              : !published &&
                hasPublishPerm && (
                  <Button
                    type="button"
                    disabled={!canPub || publisher.isPending}
                    aria-busy={publisher.isPending}
                    onClick={() => {
                      if (!committed.importBatchId) return;
                      setError(null);
                      publisher.mutate(
                        {
                          action: 'publish',
                          importBatchId: committed.importBatchId,
                          items: pubItems,
                        },
                        {
                          onSuccess: () => {
                            setPublished(true);
                            toastSuccess('本批 FAQ 已发布');
                          },
                          onError: (e) => setError(errorMessage(e)),
                        },
                      );
                    }}
                  >
                    {publisher.isPending ? '发布中…' : `发布本批 ${publishable.length} 条 FAQ`}
                  </Button>
                )}
          </div>
          <ConfirmDialog
            open={confirmReplace}
            title="替换全部 FAQ"
            description={`将先创建草稿，整批发布成功后替换现有 ${existingItems.length} 条 FAQ；在此之前旧 FAQ 仍在线可读。`}
            confirmLabel="确认导入"
            confirmDisabled={pending}
            onClose={() => setConfirmReplace(false)}
            onConfirm={async () => {
              setConfirmReplace(false);
              commit();
            }}
          />
        </div>
      )}
    </ModalDialog>
  );
}
