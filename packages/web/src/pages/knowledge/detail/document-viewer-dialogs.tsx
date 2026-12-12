import type { KnowledgeDocumentVersion } from '@agentport/shared';
import { GitCompare } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';

import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { DialogShell } from '../../../components/dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../../../components/draft-guard.js';
import { FilterSelect } from '../../../components/filter-select.js';
import { FormDialog, FormField, TextareaField } from '../../../components/form-dialog.js';
import { LineDiffColumns, versionLabel } from '../../../components/knowledge/knowledge-common.js';
import { SourceEditor } from '../../../components/source-editor.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/states.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog } from '../../../components/ui/dialog.js';
import { Field, FieldError, FieldGroup, FieldLabel } from '../../../components/ui/field.js';
import { errorMessage, type KnowledgeChunk } from '../../../lib/api.js';
import { guardedOpenChange, useDialogClose } from '../../../lib/dialog-guard.js';
import { knowledgeJobErrorText } from '../../../lib/knowledge-errors.js';
import {
  isTerminalKnowledgeJob,
  useCreateKnowledgeChunk,
  useKnowledgeDocumentDiff,
  useKnowledgeDocumentJob,
  useKnowledgeDocumentManual,
  useSaveKnowledgeDocumentManual,
  useUpdateKnowledgeChunk,
} from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';

export const versionOptions = (vs: KnowledgeDocumentVersion[]) =>
  vs.map((v) => ({ value: v.id, label: `${versionLabel(v)}${v.isCurrent ? ' · 当前' : ''}` }));

export function DocumentDiffDialog(p: {
  documentId: string;
  versions: KnowledgeDocumentVersion[];
  selectedVersionId: string | null;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  const dialog = useDialogClose(p.onClose);
  const idx = Math.max(
    p.versions.findIndex((v) => v.id === p.selectedVersionId),
    0,
  );
  const [fromId, setFromId] = useState(p.versions[idx + 1]?.id ?? p.versions[idx - 1]?.id ?? p.versions[0]?.id ?? '');
  const [toId, setToId] = useState(p.versions[idx]?.id ?? '');
  const ready = fromId !== '' && toId !== '' && fromId !== toId;
  const diff = useKnowledgeDocumentDiff(p.documentId, { fromVersionId: fromId, toVersionId: toId }, ready);
  const opts = versionOptions(p.versions);

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(false, dialog.close)}
    >
      <DialogShell title="对比版本" className="max-w-215 sm:max-w-215" finalFocus={p.finalFocus}>
        <div className="flex min-w-0 flex-col gap-4">
          <FieldGroup className="grid gap-3 sm:grid-cols-2">
            <Field className="gap-1.5">
              <FieldLabel>对比基准</FieldLabel>
              <FilterSelect
                label="对比基准"
                value={fromId}
                options={opts}
                onValueChange={setFromId}
                className="w-full"
              />
            </Field>
            <Field className="gap-1.5">
              <FieldLabel>目标</FieldLabel>
              <FilterSelect label="目标" value={toId} options={opts} onValueChange={setToId} className="w-full" />
            </Field>
          </FieldGroup>
          {ready && diff.isPending ? (
            <LoadingState rows={3} />
          ) : ready && diff.isError ? (
            <ErrorState error={diff.error} onRetry={() => void diff.refetch()} />
          ) : !ready || (diff.data && !diff.data.addedLines.length && !diff.data.removedLines.length) ? (
            <EmptyState
              variant="idle"
              scale="inline"
              icon={<GitCompare aria-hidden="true" />}
              title={!ready ? '请选择两个不同的版本' : '两个版本无差异'}
            />
          ) : diff.data ? (
            <LineDiffColumns
              addedLines={diff.data.addedLines}
              removedLines={diff.data.removedLines}
              addedLabel={`新增 ${diff.data.addedLines.length} 行`}
              removedLabel={`删除 ${diff.data.removedLines.length} 行`}
            />
          ) : null}
        </div>
      </DialogShell>
    </Dialog>
  );
}

const chunkSchema = z.object({ heading: z.string(), content: z.string().trim().min(1) });

export function ChunkDialog(p: {
  baseId: string;
  documentId: string;
  versionId: string | null;
  chunk?: KnowledgeChunk;
  onClose: () => void;
  onReload: () => Promise<void>;
}) {
  const update = useUpdateKnowledgeChunk(p.baseId, p.documentId, p.versionId);
  const create = useCreateKnowledgeChunk(p.baseId, p.documentId, p.versionId);
  const creating = !p.chunk;
  const [hasErr, setHasErr] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  const [reloadErr, setReloadErr] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const readOnlyDialog = useDialogClose(p.onClose);

  if (p.chunk?.metadata?.imageRole === 'vector') {
    return (
      <Dialog
        open={readOnlyDialog.open}
        onOpenChangeComplete={readOnlyDialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(false, readOnlyDialog.close)}
      >
        <DialogShell
          title="编辑分块"
          footer={
            <div className="flex justify-end">
              <Button variant="outline" onClick={readOnlyDialog.close}>
                关闭
              </Button>
            </div>
          }
        >
          <p className="text-sm text-muted-foreground">图片向量分块只能启停，正文和图片定位由图片处理生成。</p>
        </DialogShell>
      </Dialog>
    );
  }

  const reload = async () => {
    setReloadErr(null);
    setReloading(true);
    try {
      await p.onReload();
      p.onClose();
    } finally {
      setReloading(false);
    }
  };

  return (
    <>
      <FormDialog
        title={creating ? '新增分块' : '编辑分块'}
        onClose={p.onClose}
        schema={chunkSchema}
        draft="分块正文草稿会丢失。"
        pending={reloading}
        defaultValues={{ heading: p.chunk?.heading ?? '', content: p.chunk?.content ?? '' }}
        onSubmit={async (v) => {
          setHasErr(false);
          const patch = { content: v.content, heading: v.heading.trim() || null };
          try {
            if (p.chunk) await update.mutateAsync({ chunkId: p.chunk.id, patch });
            else await create.mutateAsync(patch);
            toastSuccess(creating ? '分块已新增，正在补建向量' : '分块已保存，正在补建向量');
          } catch (err) {
            setHasErr(true);
            throw err;
          }
        }}
      >
        {(form, { pending, dirty }) => (
          <>
            <FormField control={form.control} name="heading" label="标题" disabled={pending} />
            <TextareaField control={form.control} name="content" label="正文" rows={10} required disabled={pending} />
            {hasErr && (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => {
                    if (dirty) {
                      setConfirmReload(true);
                      setReloadErr(null);
                    } else {
                      void reload().catch((r) => setReloadErr(errorMessage(r)));
                    }
                  }}
                >
                  重新加载
                </Button>
              </div>
            )}
          </>
        )}
      </FormDialog>
      <ConfirmDialog
        open={confirmReload}
        onClose={() => {
          setConfirmReload(false);
          setReloadErr(null);
        }}
        title="放弃未保存的更改？"
        description="重新加载会用服务端版本覆盖当前草稿。"
        confirmLabel="放弃并重新加载"
        confirmDisabled={reloading}
        onConfirm={async () => {
          if (!reloading) await reload();
        }}
        onError={(e) => setReloadErr(errorMessage(e))}
      >
        {reloadErr && <FieldError>{reloadErr}</FieldError>}
      </ConfirmDialog>
    </>
  );
}

const DRAFT_BTN: Record<string, string> = {
  running: '解析中…',
  queued: '排队中…',
  checking: '查询中…',
  saving: '保存中…',
};

export function ManualDraftDialog(p: { baseId: string; documentId: string; title: string; onClose: () => void }) {
  const manual = useKnowledgeDocumentManual(p.documentId);
  const save = useSaveKnowledgeDocumentManual(p.baseId);
  const [draftContent, setDraftContent] = useState<string | null>(null);
  const [savedContent, setSavedContent] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const settledRef = useRef<string | null>(null);
  const fresh = manual.isSuccess && manual.isFetchedAfterMount;
  const loaded = fresh ? manual.data : undefined;
  const trackedId = jobId ?? loaded?.pendingJobId ?? null;
  const job = useKnowledgeDocumentJob(p.baseId, p.documentId, trackedId);
  const jobDone = trackedId !== null && isTerminalKnowledgeJob(job.data?.status);
  const phase = save.isPending
    ? 'saving'
    : !fresh
      ? manual.isError
        ? 'manual-error'
        : 'checking'
      : !trackedId
        ? loaded
          ? 'editing'
          : 'loading'
        : job.isError
          ? 'job-error'
          : !job.data
            ? 'checking'
            : isTerminalKnowledgeJob(job.data.status)
              ? 'editing'
              : job.data.status === 'running'
                ? 'running'
                : 'queued';
  const pending = phase === 'saving';
  const canSave = phase === 'editing' && (!trackedId || jobDone);
  const content = draftContent ?? loaded?.content ?? '';
  const baseline = savedContent ?? loaded?.content ?? null;
  const dialog = useDialogClose(p.onClose);
  const guard = useDraftGuard(baseline !== null && content !== baseline, pending, dialog.close);
  const jobError =
    jobId && trackedId === jobId && jobDone && job.data?.status !== 'succeeded'
      ? (() => {
          const r = knowledgeJobErrorText(job.data?.error);
          return r ? `草稿已保存，解析失败：${r}` : '草稿已保存，但解析未完成，请重试';
        })()
      : null;
  const error = saveError ?? jobError;

  useEffect(() => {
    if (!jobId || trackedId !== jobId || settledRef.current === jobId || job.data?.status !== 'succeeded') return;
    settledRef.current = jobId;
    toastSuccess('草稿已解析，可在版本列表发布');
    guard.finish();
  }, [trackedId, job.data?.status, jobId, guard]);

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(pending, guard.close)}
      >
        <DialogShell title={`编辑正文 · ${p.title}`} closeDisabled={pending}>
          {manual.isPending ? (
            <LoadingState rows={4} />
          ) : manual.isError ? (
            <ErrorState error={manual.error} onRetry={() => void manual.refetch()} />
          ) : manual.data ? (
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (!canSave || !loaded || !content.trim()) return;
                setSaveError(null);
                setJobId(null);
                save.mutate(
                  { documentId: p.documentId, content, expectedVersionId: loaded.versionId },
                  {
                    onSuccess: (d) => {
                      setJobId(d.jobId);
                      setSavedContent(content);
                    },
                    onError: (r) => setSaveError(errorMessage(r)),
                  },
                );
              }}
            >
              <p className="text-xs text-muted-foreground">
                {manual.data.status === 'draft' ? '未发布草稿' : '已发布版本'}
              </p>
              <Field className="gap-1.5" data-invalid={Boolean(error) || undefined}>
                <FieldLabel htmlFor="manual-draft">正文（Markdown）</FieldLabel>
                <SourceEditor
                  id="manual-draft"
                  aria-label="正文（Markdown）"
                  aria-invalid={error !== null}
                  value={content}
                  onChange={setDraftContent}
                  language="markdown"
                  disabled={!canSave}
                  className="min-h-56"
                />
                {error && <FieldError>{error}</FieldError>}
              </Field>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={guard.close} disabled={pending}>
                  取消
                </Button>
                <Button type="submit" disabled={pending || !canSave || !content.trim()} aria-busy={pending}>
                  {DRAFT_BTN[phase] ?? '保存草稿'}
                </Button>
              </div>
            </form>
          ) : null}
          {phase === 'job-error' && (
            <ErrorState error={job.error} onRetry={() => void job.refetch()} title="草稿已保存，解析状态查询失败" />
          )}
        </DialogShell>
      </Dialog>
      <DraftGuardDialogs guard={guard} draft="正文草稿会丢失。" pending={pending} />
    </>
  );
}
