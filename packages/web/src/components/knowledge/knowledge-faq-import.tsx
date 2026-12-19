import { knowledgeFaqImportMetadataSchema } from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Download, Upload } from 'lucide-react';
import { type ReactNode, useState } from 'react';

import { errorMessage, type KnowledgeFaqImportResponse } from '../../lib/api.js';
import { downloadBlob, downloadJson } from '../../lib/browser-files.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { DialogShell } from '../dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../draft-guard.js';
import { Button } from '../ui/button.js';
import { Dialog } from '../ui/dialog.js';
import * as Fd from '../ui/field.js';
import { FileInput, FileInputTrigger } from '../ui/file-input.js';
import * as Sel from '../ui/select.js';
import { Textarea } from '../ui/textarea.js';
import { metaStr } from './knowledge-faq-dialogs.js';

type ImportFmt = 'json' | 'csv' | 'xlsx';
const impStLabel = { success: '成功', failed: '失败', partial_failed: '部分成功', skipped: '跳过' } as const;
const impOpLabel = { add: '新增', merge: '合并', skip: '跳过' } as const;
const FMT_OPTS = [
  { value: 'json', label: 'JSON' },
  { value: 'csv', label: 'CSV' },
  { value: 'xlsx', label: 'Excel (.xlsx)' },
] as const;
const MODE_OPTS = [
  { value: 'append', label: '追加' },
  { value: 'replace', label: '替换全部' },
] as const;
const ACCEPT_FILES =
  '.json,.csv,.xlsx,application/json,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const FAQ_TEMPLATE_ITEMS = [
  {
    question: '如何申请差旅报销？',
    similarQuestions: ['出差费用怎么报销', '差旅报销流程是什么'],
    negativeQuestions: ['如何申请年假'],
    answers: ['请在 OA 系统提交「差旅报销单」，上传电子发票并关联审批单号，审批通过后 3 个工作日内打款。'],
    answerStrategy: 'all',
    isRecommended: true,
    enabled: true,
  },
  {
    question: '办公区访客 Wi-Fi 密码是什么？',
    similarQuestions: ['访客无线网怎么连'],
    negativeQuestions: [],
    answers: ['访客可连接 Guest-WiFi，并在前台领取当日有效访客码登录。'],
    answerStrategy: 'all',
    isRecommended: false,
    enabled: true,
  },
] as const;

const csvCell = (v: string) => `"${v.replaceAll('"', '""')}"`;

function downloadFaqTemplate(fmt: 'json' | 'csv') {
  if (fmt === 'json') {
    downloadJson({ items: FAQ_TEMPLATE_ITEMS }, 'faq-import-template.json');
    return;
  }
  const header = 'question,similarQuestions,negativeQuestions,answers,answerStrategy,isRecommended,enabled';
  const rows = FAQ_TEMPLATE_ITEMS.map((it) =>
    [
      csvCell(it.question),
      csvCell(JSON.stringify(it.similarQuestions)),
      csvCell(JSON.stringify(it.negativeQuestions)),
      csvCell(JSON.stringify(it.answers)),
      it.answerStrategy,
      String(it.isRecommended),
      String(it.enabled),
    ].join(','),
  );
  const blob = new Blob([`\uFEFF${[header, ...rows].join('\n')}\n`], { type: 'text/csv;charset=utf-8' });
  downloadBlob(blob, 'faq-import-template.csv');
}

const refetchErrored = (qs: readonly { isError: boolean; refetch: () => unknown }[]) => {
  for (const q of qs) if (q.isError) void q.refetch();
};

async function readImportFile(file: File, fmt: ImportFmt) {
  if (fmt !== 'xlsx') return file.text();
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function findRecoveredBatch(
  byDoc: ReadonlyMap<string, { id: string; createdAt: string; metadata: Record<string, unknown> } | null>,
  existingIds: ReadonlySet<string>,
) {
  type Member = { documentId: string; versionId: string; expectedVersionId: string | null; jobId: string | null };
  const groups = new Map<
    string,
    { batchId: string; mode: 'append' | 'replace'; newestAt: string; members: Member[] }
  >();
  for (const [docId, draft] of byDoc) {
    if (!existingIds.has(docId) || !draft) continue;
    const p = knowledgeFaqImportMetadataSchema.safeParse(draft.metadata.faqImport);
    if (!p.success) continue;
    const g = groups.get(p.data.batchId) ?? { batchId: p.data.batchId, mode: p.data.mode, newestAt: '', members: [] };
    g.members.push({
      documentId: docId,
      versionId: draft.id,
      expectedVersionId: p.data.expectedVersionId,
      jobId: metaStr(draft.metadata, 'faqImportJobId'),
    });
    if (draft.createdAt > g.newestAt) g.newestAt = draft.createdAt;
    groups.set(p.data.batchId, g);
  }
  return (
    [...groups.values()].sort((a, b) => (a.newestAt < b.newestAt ? 1 : a.newestAt > b.newestAt ? -1 : 0))[0] ?? null
  );
}

const RetryBtn = (p: { label: string; disabled?: boolean; onClick: () => void }) => (
  <Button type="button" variant="outline" size="sm" disabled={Boolean(p.disabled)} onClick={p.onClick}>
    {p.label}
  </Button>
);

const ImportSelect = (p: {
  id: string;
  label: string;
  value: string;
  disabled: boolean;
  options: readonly { value: string; label: string }[];
  onChange: (v: string) => void;
  hint?: ReactNode;
}) => (
  <Fd.Field className="gap-1.5">
    <Fd.FieldLabel htmlFor={p.id}>{p.label}</Fd.FieldLabel>
    <Sel.Select
      value={p.value}
      disabled={p.disabled}
      items={[...p.options]}
      onValueChange={(v) => v !== null && p.onChange(v)}
    >
      <Sel.SelectTrigger id={p.id} className="w-full">
        <Sel.SelectValue />
      </Sel.SelectTrigger>
      <Sel.SelectContent>
        <Sel.SelectGroup>
          {p.options.map((o) => (
            <Sel.SelectItem key={o.value} value={o.value}>
              {o.label}
            </Sel.SelectItem>
          ))}
        </Sel.SelectGroup>
      </Sel.SelectContent>
    </Sel.Select>
    {p.hint}
  </Fd.Field>
);

function ImportSummary({ res }: { res: KnowledgeFaqImportResponse }) {
  const c = res.counts;
  return (
    <>
      <p className="text-xs text-muted-foreground">
        共 {c.total} · 成功 {c.success} · 失败 {c.failed} · 部分成功 {c.partialFailed} · 跳过 {c.skipped} · 新增{' '}
        {c.added} · 合并 {c.merged}
      </p>
      {res.results.length > 0 && (
        <ul className="flex max-h-56 flex-col gap-1 overflow-auto">
          {res.results.map((r) => (
            <li key={`${r.row}-${r.status}`} className="text-sm">
              <span className="font-mono text-xs text-muted-foreground">第 {r.row} 行</span>{' '}
              <span className={r.status === 'failed' ? 'text-danger' : 'text-warning'}>{impStLabel[r.status]}</span>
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
  const [importer, publisher, retryJob, client] = [
    Q.useImportKnowledgeFaqs(baseId),
    Q.usePublishKnowledgeFaqBatch(baseId),
    Q.useRetryKnowledgeJob(baseId),
    useQueryClient(),
  ];
  const existing = Q.useKnowledgeFaqs(baseId, {});
  Q.useDrainPages(existing);
  const existingItems = existing.data?.pages.flatMap((pg) => pg.items) ?? [];
  const existingDone = existing.isSuccess && !existing.isError && !existing.hasNextPage && !existing.isFetching;
  const [format, setFormat] = useState<ImportFmt>('json');
  const [content, setContent] = useState('');
  const [mode, setMode] = useState<'append' | 'replace'>('append');
  const [preview, setPreview] = useState<KnowledgeFaqImportResponse | null>(null);
  const [committed, setCommitted] = useState<KnowledgeFaqImportResponse | null>(null);
  const [published, setPublished] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryingFrom, setRetryingFrom] = useState<Record<string, string>>({});

  const { chunkIds: dChunks, results: dQs } = Q.useKnowledgeFaqDrafts(
    existingItems.map((x) => x.id),
    existingDone && existingItems.length > 0,
  );
  const dSum = Q.summarizeFaqDrafts(dQs, dChunks);
  const detailErr = dSum.errorCount + dSum.missing.size;
  const recReadyRead = existingDone && dSum.complete;
  const recovered = findRecoveredBatch(dSum.byDocumentId, new Set(existingItems.map((x) => x.id)));
  const recMembers = recovered?.members ?? [];
  const { chunkIds: rjC, results: rjQ } = Q.useKnowledgeFaqImportJobs(baseId, [
    ...new Set(recMembers.flatMap((m) => (m.jobId ? [m.jobId] : []))),
  ]);
  const rJobs = Q.summarizeFaqJobs(rjQ, rjC);
  const rMissing = rJobs.missing.size > 0;
  const retryPending = (m: (typeof recMembers)[number]) => m.jobId !== null && retryingFrom[m.documentId] === m.jobId;
  const recovering = recMembers.some(retryPending);
  const retryTargets = recMembers.flatMap((m) => {
    const st = m.jobId ? rJobs.statuses.get(m.jobId) : undefined;
    return m.jobId && !retryPending(m) && !rJobs.missing.has(m.jobId) && (st === 'failed' || st === 'cancelled')
      ? [{ documentId: m.documentId, jobId: m.jobId }]
      : [];
  });
  const recBase = recovered !== null && recReadyRead && !rJobs.error && !rMissing;
  const recReady = recBase && recMembers.every((m) => m.jobId && rJobs.statuses.get(m.jobId) === 'succeeded');
  const recWait =
    recBase &&
    recMembers.some((m) => {
      const st = m.jobId ? rJobs.statuses.get(m.jobId) : undefined;
      return st !== undefined && !Q.isTerminalKnowledgeJob(st);
    });
  const recLoad = recBase && recMembers.some((m) => m.jobId && rJobs.statuses.get(m.jobId) === undefined);

  const publishable =
    committed?.results.filter((r) => r.documentId && (r.status === 'success' || r.status === 'partial_failed')) ?? [];
  const jobIds = [...new Set(publishable.flatMap((r) => (r.jobId ? [r.jobId] : [])))];
  const { chunkIds: jC, results: jQ } = Q.useKnowledgeFaqImportJobs(baseId, jobIds);
  const jSum = Q.summarizeFaqJobs(jQ, jC);
  const jMissing = jSum.missing.size > 0;
  const jSettled =
    jobIds.length > 0 && jobIds.every((id) => jSum.missing.has(id) || Q.isTerminalKnowledgeJob(jSum.statuses.get(id)));
  const jOk = !jSum.error && !jMissing && jSettled && jobIds.every((id) => jSum.statuses.get(id) === 'succeeded');
  const docIds = jOk ? publishable.flatMap((r) => (r.documentId ? [r.documentId] : [])) : [];
  const { chunkIds: cdC, results: cdQ } = Q.useKnowledgeFaqDrafts(docIds, jOk);
  const cdSum = Q.summarizeFaqDrafts(cdQ, cdC);
  const cdErr = cdSum.errorCount + cdSum.missing.size;
  const pubItems = publishable.flatMap((r) => {
    const d = r.documentId ? cdSum.byDocumentId.get(r.documentId) : undefined;
    return r.documentId && d
      ? [{ documentId: r.documentId, versionId: d.id, expectedVersionId: r.expectedVersionId ?? null }]
      : [];
  });
  const canPub =
    jOk && docIds.length > 0 && cdSum.complete && pubItems.length === publishable.length && pubItems.length > 0;
  const jPending =
    committed !== null &&
    !jSum.error &&
    jobIds.some((id) => !jSum.missing.has(id) && !Q.isTerminalKnowledgeJob(jSum.statuses.get(id)));
  const pending = importer.isPending || publisher.isPending || jPending || recWait || retryJob.isPending;
  const locked = pending || committed !== null || published;
  const failedJob = jQ.flatMap((q) => q.data?.items ?? []).find((j) => j.status === 'failed');

  const dialog = useDialogClose(onClose);
  const guard = useDraftGuard(content !== '' && !published, pending, dialog.close);

  const retryList = () => void (existing.hasNextPage ? existing.fetchNextPage() : existing.refetch());
  const retryDetails = () => (refetchErrored(dQs), dSum.missing.size > 0 && retryList());
  const resetPrev = () => (setPreview(null), setError(null));
  const publishBatch = (importBatchId: string, items: typeof pubItems, okMsg: string, onDone?: () => void) => {
    setError(null);
    publisher.mutate(
      { action: 'publish', importBatchId, items },
      { onSuccess: () => (onDone?.(), toastSuccess(okMsg)), onError: (e) => setError(errorMessage(e)) },
    );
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

  const [recTone, recMsg]: [string, string] = !recReadyRead
    ? existing.isError || detailErr > 0
      ? ['text-danger', '批次成员读取不完整，暂不能整批发布。']
      : ['text-muted-foreground', '正在核对批次成员…']
    : rMissing
      ? ['text-danger', '索引任务记录已被清理，无法确认索引结果，不能整批发布。']
      : rJobs.error
        ? ['text-danger', '索引任务状态读取失败，重试后再发布。']
        : recReady
          ? ['text-success', '索引已完成，可整批发布。']
          : recovering
            ? ['text-muted-foreground', '重试已提交，等待新的索引任务…']
            : retryTargets.length > 0
              ? ['text-danger', '有索引任务失败，重试完成后再发布。']
              : recWait
                ? ['text-muted-foreground', '等待索引任务完成…']
                : recLoad
                  ? ['text-muted-foreground', '正在读取索引任务状态…']
                  : ['text-danger', '缺少可跟踪的索引任务，不能整批发布。'];

  const retryReadBtns = (
    <>
      {existing.isError && (
        <RetryBtn
          disabled={existing.isFetchingNextPage}
          label={existing.isFetchingNextPage ? '重试中…' : '重试读取列表'}
          onClick={retryList}
        />
      )}
      {detailErr > 0 && (
        <RetryBtn
          disabled={dSum.retrying}
          label={dSum.retrying ? '重试中…' : `重试读取 ${detailErr} 条详情`}
          onClick={retryDetails}
        />
      )}
    </>
  );

  const committedStatus = () => {
    if (published) return <span className="text-xs text-success">已整批上线，旧 FAQ 的替换在发布成功时完成。</span>;
    const dangerMsg = jMissing
      ? '索引任务记录已被清理，无法确认索引结果，未发布；旧 FAQ 仍在线上。'
      : failedJob
        ? `索引任务失败：${failedJob.error ?? '未知原因'}；旧 FAQ 仍在线上。`
        : jSettled && !jOk
          ? '索引任务未全部成功，未发布；旧 FAQ 仍在线上。'
          : null;
    if (dangerMsg) return <span className="text-sm text-danger">{dangerMsg}</span>;
    if (jSum.error || (jOk && cdErr > 0)) {
      const isJob = jSum.error;
      const busy = isJob ? jSum.retrying : cdSum.retrying;
      return (
        <span className="flex flex-wrap items-center gap-2 text-sm text-danger">
          <span className="min-w-0 flex-1">
            {isJob ? '索引任务状态' : '草稿版本'}读取失败，重试后再发布；旧 FAQ 仍在线上。
          </span>
          <RetryBtn
            disabled={busy}
            label={busy ? '重试中…' : isJob ? '重试读取任务状态' : `重试读取 ${cdErr} 条草稿版本`}
            onClick={() =>
              isJob
                ? refetchErrored(jQ)
                : cdQ.forEach(
                    (q, i) => (q.isError || (cdC[i] ?? []).some((id) => cdSum.missing.has(id))) && void q.refetch(),
                  )
            }
          />
        </span>
      );
    }
    return (
      <span className="text-xs text-muted-foreground">
        {jPending || !jobIds.length ? '等待索引任务完成…' : canPub ? '索引已完成，确认后整批发布。' : '读取草稿版本中…'}
      </span>
    );
  };

  const footer = (
    <div className="flex justify-end gap-2">
      <Button type="button" variant="outline" onClick={guard.close} disabled={pending}>
        {published ? '完成' : '取消'}
      </Button>
      {!committed
        ? canImport && (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={pending || !content.trim()}
                onClick={() => (
                  setError(null),
                  importer.mutate(
                    { format, content, mode, dryRun: true },
                    { onSuccess: setPreview, onError: (e) => setError(errorMessage(e)) },
                  )
                )}
              >
                {importer.isPending && !preview ? '预览中…' : '预览'}
              </Button>
              <Button
                type="button"
                aria-busy={importer.isPending}
                disabled={
                  pending ||
                  !content.trim() ||
                  !preview ||
                  preview.committed ||
                  preview.counts.failed > 0 ||
                  (mode === 'replace' && !existingDone)
                }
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
              onClick={() =>
                committed.importBatchId &&
                publishBatch(committed.importBatchId, pubItems, '本批 FAQ 已发布', () => setPublished(true))
              }
            >
              {publisher.isPending ? '发布中…' : `发布本批 ${publishable.length} 条 FAQ`}
            </Button>
          )}
    </div>
  );

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(pending, guard.close)}
      >
        <DialogShell
          title={canImport ? '导入 FAQ' : '批次发布 FAQ'}
          className="max-w-180 sm:max-w-180"
          closeDisabled={pending}
          footer={footer}
        >
          <div className="flex flex-col gap-4">
            {recovered && !committed && (
              <div className="flex flex-col gap-2 rounded-item border border-line px-3 py-2">
                <span className="text-xs font-medium text-fg">
                  继续未完成批次{recReadyRead ? ` · ${recMembers.length} 条` : ''} ·{' '}
                  {recovered.mode === 'replace' ? '替换全部' : '追加'}
                </span>
                <span className={`text-xs ${recTone}`}>{recMsg}</span>
                <div className="flex flex-wrap justify-end gap-2">
                  {retryReadBtns}
                  {rJobs.error && !rMissing && (
                    <RetryBtn label="重试读取任务状态" onClick={() => refetchErrored(rjQ)} />
                  )}
                  {canExecute && recBase && retryTargets.length > 0 && (
                    <RetryBtn
                      disabled={retryJob.isPending}
                      label={retryJob.isPending ? '重试中…' : '重试失败索引'}
                      onClick={() =>
                        void (async () => {
                          for (const t of retryTargets) {
                            try {
                              await retryJob.mutateAsync(t.jobId);
                              setRetryingFrom((c) => ({ ...c, [t.documentId]: t.jobId }));
                              void client.invalidateQueries({ queryKey: Q.knowledgeKeys.faq(t.documentId) });
                              void client.invalidateQueries({ queryKey: Q.knowledgeKeys.faqDrafts });
                            } catch (e) {
                              setError(errorMessage(e));
                              return;
                            }
                          }
                        })()
                      }
                    />
                  )}
                  {hasPublishPerm && recBase && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={!recReady || publisher.isPending}
                      aria-busy={publisher.isPending}
                      onClick={() =>
                        publishBatch(
                          recovered.batchId,
                          recMembers.map(({ documentId, versionId, expectedVersionId }) => ({
                            documentId,
                            versionId,
                            expectedVersionId,
                          })),
                          `已发布批次 ${recMembers.length} 条 FAQ`,
                        )
                      }
                    >
                      {publisher.isPending ? '发布中…' : `发布批次 ${recMembers.length} 条 FAQ`}
                    </Button>
                  )}
                </div>
              </div>
            )}
            {!recovered && !committed && (existing.isError || detailErr > 0) && (
              <div className="flex flex-col gap-2 rounded-item border border-line px-3 py-2">
                <span className="text-xs text-danger">未能完整读取现有 FAQ，未完成批次可能无法恢复。</span>
                <div className="flex flex-wrap justify-end gap-2">{retryReadBtns}</div>
              </div>
            )}
            {canImport && (
              <>
                <Fd.FieldGroup className="grid gap-3 sm:grid-cols-2">
                  <ImportSelect
                    id="faq-imp-fmt"
                    label="格式"
                    value={format}
                    disabled={locked}
                    options={FMT_OPTS}
                    onChange={(v) => (v === 'json' || v === 'csv' || v === 'xlsx') && (setFormat(v), resetPrev())}
                  />
                  <ImportSelect
                    id="faq-imp-mode"
                    label="导入方式"
                    value={mode}
                    disabled={locked}
                    options={MODE_OPTS}
                    onChange={(v) => (v === 'append' || v === 'replace') && (setMode(v), resetPrev())}
                    hint={
                      mode === 'replace' && (
                        <span className={existing.isError ? 'text-sm text-danger' : 'text-sm text-muted-foreground'}>
                          {existingDone
                            ? '旧 FAQ 会保留到整批发布成功；失败时线上不变。'
                            : existing.isError
                              ? '旧 FAQ 数量读取失败，暂不能替换。'
                              : '正在读取旧 FAQ 数量…'}
                        </span>
                      )
                    }
                  />
                </Fd.FieldGroup>
                <Fd.Field className="gap-1.5">
                  <Fd.FieldLabel htmlFor="faq-imp-content">内容</Fd.FieldLabel>
                  <Textarea
                    id="faq-imp-content"
                    value={content}
                    rows={8}
                    disabled={locked}
                    className="font-mono"
                    onChange={(e) => (setContent(e.target.value), resetPrev())}
                    placeholder={format === 'xlsx' ? 'Excel 文件会以 base64 读取；也可直接粘贴 base64' : ''}
                  />
                </Fd.Field>
                <Fd.Field className="gap-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Fd.FieldLabel htmlFor="faq-imp-file">或选择文件</Fd.FieldLabel>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button type="button" variant="ghost" size="xs" onClick={() => downloadFaqTemplate('json')}>
                        <Download data-icon="inline-start" aria-hidden="true" />
                        下载 JSON 示例模板
                      </Button>
                      <Button type="button" variant="ghost" size="xs" onClick={() => downloadFaqTemplate('csv')}>
                        <Download data-icon="inline-start" aria-hidden="true" />
                        下载 CSV 示例模板
                      </Button>
                    </div>
                  </div>
                  <FileInput
                    accept={ACCEPT_FILES}
                    disabled={locked}
                    variant="inline"
                    onValueChange={(files, d) => {
                      d.cancel();
                      const file = files[0];
                      if (!file) return;
                      const ext = file.name.toLowerCase().split('.').pop();
                      const next: ImportFmt = ext === 'csv' ? 'csv' : ext === 'xlsx' ? 'xlsx' : 'json';
                      void readImportFile(file, next).then(
                        (t) => (setFormat(next), setContent(t), resetPrev()),
                        () => setError('文件读取失败，请重新选择。'),
                      );
                    }}
                  >
                    <FileInputTrigger id="faq-imp-file" variant="outline">
                      <Upload data-icon="inline-start" aria-hidden="true" /> 选择文件
                    </FileInputTrigger>
                  </FileInput>
                </Fd.Field>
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
                <span className="text-xs font-medium text-fg">{published ? '本批已发布' : '草稿批次已创建'}</span>
                <ImportSummary res={committed} />
                {committedStatus()}
              </div>
            )}
            <Fd.FieldError>{error}</Fd.FieldError>
          </div>
        </DialogShell>
      </Dialog>
      <DraftGuardDialogs guard={guard} draft="导入内容会丢失。" pending={pending} />
      <ConfirmDialog
        open={confirmReplace}
        title="替换全部 FAQ"
        description={`将先创建草稿，整批发布成功后替换现有 ${existingItems.length} 条 FAQ；在此之前旧 FAQ 仍在线可读。`}
        confirmLabel="确认导入"
        confirmDisabled={pending}
        onClose={() => setConfirmReplace(false)}
        onConfirm={async () => (setConfirmReplace(false), commit())}
      />
    </>
  );
}
