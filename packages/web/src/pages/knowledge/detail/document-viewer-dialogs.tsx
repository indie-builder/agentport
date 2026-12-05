import type { KnowledgeDocumentVersion } from '@agentport/shared';
import { GitCompare } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import {
  DialogActions,
  LField,
  LineDiffColumns,
  ModalDialog,
  QueryView,
  SimpleSelect,
  versionLabel,
} from '../../../components/knowledge/knowledge-shared.js';
import { SourceEditor } from '../../../components/source-editor.js';
import { ErrorState } from '../../../components/states.js';
import { Button } from '../../../components/ui/button.js';
import { FieldError, FieldGroup } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import { Textarea } from '../../../components/ui/textarea.js';
import { errorMessage, type KnowledgeChunk, type KnowledgeManualDraft } from '../../../lib/api.js';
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
import { useZodForm } from '../../../lib/use-zod-form.js';

export const versionOptions = (vs: KnowledgeDocumentVersion[]) =>
  vs.map((v) => ({ value: v.id, label: `${versionLabel(v)}${v.isCurrent ? ' · 当前' : ''}` }));

export function DocumentDiffDialog({
  documentId,
  versions,
  selectedVersionId,
  finalFocus,
  onClose,
}: {
  documentId: string;
  versions: KnowledgeDocumentVersion[];
  selectedVersionId: string | null;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  const idx = Math.max(
    versions.findIndex((v) => v.id === selectedVersionId),
    0,
  );
  const [fromId, setFromId] = useState(
    versions[idx + 1]?.id ?? versions[idx - 1]?.id ?? versions[0]?.id ?? '',
  );
  const [toId, setToId] = useState(versions[idx]?.id ?? '');
  const ready = fromId !== '' && toId !== '' && fromId !== toId;
  const diff = useKnowledgeDocumentDiff(
    documentId,
    { fromVersionId: fromId, toVersionId: toId },
    ready,
  );
  const opts = versionOptions(versions);
  return (
    <ModalDialog
      title="对比版本"
      className="max-w-215 sm:max-w-215"
      finalFocus={finalFocus}
      onClose={onClose}
    >
      <div className="flex min-w-0 flex-col gap-4">
        <FieldGroup className="grid gap-3 sm:grid-cols-2">
          <LField id="diff-from" label="对比基准">
            <SimpleSelect id="diff-from" value={fromId} options={opts} onValueChange={setFromId} />
          </LField>
          <LField id="diff-to" label="目标">
            <SimpleSelect id="diff-to" value={toId} options={opts} onValueChange={setToId} />
          </LField>
        </FieldGroup>
        <QueryView
          pending={ready && diff.isPending}
          error={ready && diff.isError ? diff.error : null}
          onRetry={() => void diff.refetch()}
          empty={
            !ready ||
            (diff.data !== undefined &&
              !diff.data.addedLines.length &&
              !diff.data.removedLines.length)
          }
          emptyProps={{
            variant: 'idle',
            scale: 'inline',
            icon: <GitCompare aria-hidden="true" />,
            title: !ready ? '请选择两个不同的版本' : '两个版本无差异',
          }}
        >
          {diff.data && (
            <LineDiffColumns
              addedLines={diff.data.addedLines}
              removedLines={diff.data.removedLines}
              addedLabel={`新增 ${diff.data.addedLines.length} 行`}
              removedLabel={`删除 ${diff.data.removedLines.length} 行`}
            />
          )}
        </QueryView>
      </div>
    </ModalDialog>
  );
}

const chunkSchema = z.object({ heading: z.string(), content: z.string() });
export function ChunkDialog({
  baseId,
  documentId,
  versionId,
  chunk,
  onClose,
  onReload,
}: {
  baseId: string;
  documentId: string;
  versionId: string | null;
  chunk?: KnowledgeChunk;
  onClose: () => void;
  onReload: () => Promise<void>;
}) {
  const update = useUpdateKnowledgeChunk(baseId, documentId, versionId);
  const create = useCreateKnowledgeChunk(baseId, documentId, versionId);
  const creating = !chunk;
  const form = useZodForm(chunkSchema, {
    defaultValues: { heading: chunk?.heading ?? '', content: chunk?.content ?? '' },
  });
  const [error, setError] = useState<string | null>(null);
  const [confirmReload, setConfirmReload] = useState(false);
  const [reloadErr, setReloadErr] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const pending = update.isPending || create.isPending || reloading;

  if (chunk?.metadata?.imageRole === 'vector') {
    return (
      <ModalDialog title="编辑分块" onClose={onClose}>
        {({ close }) => (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">
              图片向量分块只能启停，正文和图片定位由图片处理生成。
            </p>
            <div className="flex justify-end">
              <Button variant="outline" onClick={close}>
                关闭
              </Button>
            </div>
          </div>
        )}
      </ModalDialog>
    );
  }

  return (
    <ModalDialog
      title={creating ? '新增分块' : '编辑分块'}
      pending={pending}
      dirty={form.formState.isDirty}
      draft="分块正文草稿会丢失。"
      onClose={onClose}
    >
      {({ close, finish }) => {
        const reload = async () => {
          setReloadErr(null);
          setReloading(true);
          try {
            await onReload();
            finish(onClose);
          } finally {
            setReloading(false);
          }
        };
        return (
          <>
            <form
              className="flex flex-col gap-4"
              onSubmit={form.handleSubmit((v) => {
                setError(null);
                const patch = { content: v.content.trim(), heading: v.heading.trim() || null };
                const h = {
                  onSuccess: () => {
                    toastSuccess(
                      creating ? '分块已新增，正在补建向量' : '分块已保存，正在补建向量',
                    );
                    finish();
                  },
                  onError: (r: unknown) => setError(errorMessage(r)),
                };
                if (chunk) update.mutate({ chunkId: chunk.id, patch }, h);
                else create.mutate(patch, h);
              })}
            >
              <LField id="chunk-h" label="标题">
                <Input id="chunk-h" {...form.register('heading')} disabled={pending} />
              </LField>
              <LField id="chunk-c" label="正文" err={error}>
                <Textarea
                  id="chunk-c"
                  {...form.register('content')}
                  rows={10}
                  disabled={pending}
                  aria-invalid={error !== null}
                />
              </LField>
              <DialogActions
                onCancel={close}
                pending={pending}
                disabled={!form.watch('content').trim()}
                submitLabel={pending ? '保存中…' : '保存'}
                extra={
                  error ? (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={pending}
                      onClick={() => {
                        if (form.formState.isDirty) {
                          setConfirmReload(true);
                          setReloadErr(null);
                        } else {
                          void reload().catch((r) => setError(errorMessage(r)));
                        }
                      }}
                    >
                      重新加载
                    </Button>
                  ) : undefined
                }
              />
            </form>
            <ConfirmDialog
              open={confirmReload}
              onClose={() => {
                setConfirmReload(false);
                setReloadErr(null);
              }}
              title="放弃未保存的更改？"
              description="重新加载会用服务端版本覆盖当前草稿。"
              confirmLabel="放弃并重新加载"
              confirmDisabled={pending}
              onConfirm={async () => {
                if (!pending) await reload();
              }}
              onError={(e) => setReloadErr(errorMessage(e))}
            >
              {reloadErr && <FieldError>{reloadErr}</FieldError>}
            </ConfirmDialog>
          </>
        );
      }}
    </ModalDialog>
  );
}

const DRAFT_BTN: Record<string, string> = {
  running: '解析中…',
  queued: '排队中…',
  checking: '查询中…',
  saving: '保存中…',
};

export function ManualDraftDialog({
  baseId,
  documentId,
  title,
  onClose,
}: {
  baseId: string;
  documentId: string;
  title: string;
  onClose: () => void;
}) {
  const manual = useKnowledgeDocumentManual(documentId);
  const save = useSaveKnowledgeDocumentManual(baseId);
  const [content, setContent] = useState('');
  const [initial, setInitial] = useState<KnowledgeManualDraft | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const settledRef = useRef<string | null>(null);
  const fresh = manual.isSuccess && manual.isFetchedAfterMount;
  const trackedId = jobId ?? (fresh ? (manual.data?.pendingJobId ?? null) : null);
  const job = useKnowledgeDocumentJob(baseId, documentId, trackedId);
  const phase = save.isPending
    ? 'saving'
    : !fresh
      ? manual.isError
        ? 'manual-error'
        : 'checking'
      : !trackedId
        ? initial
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
  const canSave = phase === 'editing' && !trackedId;
  const finishRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!fresh || !manual.data || initial) return;
    setContent(manual.data.content);
    setInitial(manual.data);
    setSaved(manual.data.content);
  }, [manual.data, initial, fresh]);

  useEffect(() => {
    if (
      !jobId ||
      trackedId !== jobId ||
      settledRef.current === jobId ||
      !isTerminalKnowledgeJob(job.data?.status)
    )
      return;
    settledRef.current = jobId;
    setJobId(null);
    if (job.data?.status === 'succeeded') {
      toastSuccess('草稿已解析，可在版本列表发布');
      finishRef.current();
    } else {
      const r = knowledgeJobErrorText(job.data?.error);
      setError(r ? `草稿已保存，解析失败：${r}` : '草稿已保存，但解析未完成，请重试');
    }
  }, [trackedId, job.data, jobId]);

  return (
    <ModalDialog
      title={`编辑正文 · ${title}`}
      pending={pending}
      dirty={saved !== null && content !== saved}
      draft="正文草稿会丢失。"
      onClose={onClose}
    >
      {({ close, finish }) => {
        finishRef.current = finish;
        return (
          <>
            <QueryView
              pending={manual.isPending}
              error={manual.isError ? manual.error : null}
              onRetry={() => void manual.refetch()}
              rows={4}
            >
              {manual.data && (
                <form
                  className="flex flex-col gap-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!canSave || !initial || !content.trim()) return;
                    setError(null);
                    save.mutate(
                      { documentId, content, expectedVersionId: initial.versionId },
                      {
                        onSuccess: (d) => {
                          setJobId(d.jobId);
                          setSaved(content);
                        },
                        onError: (r) => setError(errorMessage(r)),
                      },
                    );
                  }}
                >
                  <p className="text-xs text-muted-foreground">
                    {manual.data.status === 'draft' ? '未发布草稿' : '已发布版本'}
                  </p>
                  <LField id="manual-draft" label="正文（Markdown）" err={error}>
                    <SourceEditor
                      id="manual-draft"
                      aria-label="正文（Markdown）"
                      aria-invalid={error !== null}
                      value={content}
                      onChange={setContent}
                      language="markdown"
                      disabled={!canSave}
                      className="min-h-56"
                    />
                  </LField>
                  <DialogActions
                    onCancel={close}
                    pending={pending}
                    disabled={!canSave || !content.trim()}
                    submitLabel={DRAFT_BTN[phase] ?? '保存草稿'}
                  />
                </form>
              )}
            </QueryView>
            {phase === 'job-error' && (
              <ErrorState
                error={job.error}
                onRetry={() => void job.refetch()}
                title="草稿已保存，解析状态查询失败"
              />
            )}
          </>
        );
      }}
    </ModalDialog>
  );
}
