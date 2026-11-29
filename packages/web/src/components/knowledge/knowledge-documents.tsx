import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import type {
  KnowledgeBatchInput,
  KnowledgeBatchResult,
  KnowledgeDocumentVersion,
  KnowledgeFolder,
  KnowledgeManualDraft,
} from '../../lib/api.js';
import { errorMessage } from '../../lib/api.js';
import { knowledgeJobErrorText } from '../../lib/knowledge-errors.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { FormDialog, FormField, RhfInput, RhfSelect, SelectInput } from '../form-fields.js';
import { MappedStatusBadge, type StatusMapEntry } from '../list-scaffold.js';
import { SourceEditor } from '../source-editor.js';
import { ErrorState, LoadingState } from '../states.js';
import { Button } from '../ui/button.js';
import { FieldGroup } from '../ui/field.js';
import {
  folderOptions,
  KbFormDialog,
  splitCsv,
  useDialogControl,
  versionLabel,
} from './knowledge-shared.js';

const batchActionLabel = {
  move: '移动',
  copy: '复制',
  tag: '标签',
  delete: '删除',
  reprocess: '重新解析',
} as const;
type BatchAction = keyof typeof batchActionLabel;
const batchResultStatusMap: Record<KnowledgeBatchResult['status'], StatusMapEntry> = {
  succeeded: { label: '成功', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
};
const batchActionFormSchema = z.object({
  targetFolder: z.string(),
  tagMode: z.enum(['add', 'remove', 'replace']),
  tags: z.string(),
});
const tagModeOptions = [
  { value: 'add', label: '添加' },
  { value: 'remove', label: '移除' },
  { value: 'replace', label: '替换为' },
];

export function BatchActionDialog({
  baseId,
  action,
  documentIds,
  titles,
  folders,
  onClose,
}: {
  baseId: string;
  action: BatchAction;
  documentIds: string[];
  titles: Record<string, string>;
  folders: KnowledgeFolder[];
  onClose: () => void;
}) {
  const batch = Q.useBatchKnowledgeDocuments(baseId);
  const [selection] = useState(() => ({ ids: [...documentIds], titles: { ...titles } }));
  const { control, watch, getValues } = useZodForm(batchActionFormSchema, {
    defaultValues: { targetFolder: 'null', tagMode: 'add' as const, tags: '' },
  });
  const [results, setResults] = useState<KnowledgeBatchResult[] | null>(null);
  const invalid = action === 'tag' && splitCsv(watch('tags')).length === 0;
  const fp = { control, disabled: batch.isPending, className: 'gap-1.5' };

  const submit = () => {
    const v = getValues();
    const input: KnowledgeBatchInput = {
      documentIds: selection.ids,
      action,
      ...(action === 'move' || action === 'copy'
        ? { folderId: v.targetFolder === 'null' ? null : v.targetFolder }
        : {}),
      ...(action === 'tag' ? { tags: splitCsv(v.tags), tagMode: v.tagMode } : {}),
      ...(action === 'reprocess' ? { confirmOverwriteManualChunks: true } : {}),
    };
    batch.mutate(input, {
      onSuccess: (data) => {
        setResults(data.results);
        const failed = data.results.filter((r) => r.status === 'failed').length;
        if (failed === 0)
          toastSuccess(`已${batchActionLabel[action]} ${data.results.length} 个文档`);
        else toastError(new Error(`${failed} 个文档没有完成，请查看逐项结果`));
      },
      onError: toastError,
    });
  };

  const succeeded = results?.filter((r) => r.status === 'succeeded').length ?? 0;
  const confirmAttr =
    action === 'delete'
      ? { 'data-agent-confirm': `批量删除选中的 ${selection.ids.length} 个文档及其分块` }
      : action === 'reprocess'
        ? {
            'data-agent-confirm': `重新处理选中的 ${selection.ids.length} 个文档并覆盖人工编辑的分块`,
          }
        : {};

  return (
    <FormDialog
      title={`批量${batchActionLabel[action]}`}
      description={`将处理选中的 ${selection.ids.length} 个文档。`}
      isSubmitting={batch.isPending}
      onClose={onClose}
      footer={(controls) =>
        results === null ? (
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={controls.close}
              disabled={batch.isPending}
            >
              取消
            </Button>
            <Button
              type="button"
              variant={action === 'delete' ? 'destructive' : 'default'}
              onClick={submit}
              disabled={batch.isPending || invalid || selection.ids.length === 0}
              aria-busy={batch.isPending}
              {...confirmAttr}
            >
              {batch.isPending ? '处理中…' : batchActionLabel[action]}
            </Button>
          </div>
        ) : (
          <div className="flex justify-end">
            <Button type="button" onClick={controls.finish}>
              完成
            </Button>
          </div>
        )
      }
    >
      {results === null ? (
        <>
          {action === 'move' || action === 'copy' ? (
            <RhfSelect
              {...fp}
              name="targetFolder"
              id="knowledge-batch-folder"
              label="目标文件夹"
              options={folderOptions(folders)}
            />
          ) : null}
          {action === 'copy' ? (
            <p className="text-xs text-muted-foreground">
              复制会创建独立文档并保留内容与标签，不继承来源授权或同步身份。
            </p>
          ) : null}
          {action === 'tag' ? (
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <RhfSelect
                {...fp}
                name="tagMode"
                id="knowledge-batch-tag-mode"
                label="方式"
                options={tagModeOptions}
              />
              <RhfInput
                {...fp}
                name="tags"
                id="knowledge-batch-tags"
                label="标签"
                placeholder="以逗号分隔"
              />
            </FieldGroup>
          ) : null}
          {action === 'tag' && invalid ? (
            <p className="text-xs text-danger">至少填写一个标签</p>
          ) : null}
          {action === 'delete' ? (
            <p className="text-xs text-fg">
              将删除选中文档及其分块；引用它们的 Wiki 页面会标记为待刷新。此操作不可撤销。
            </p>
          ) : null}
          {action === 'reprocess' ? (
            <p className="text-xs text-fg">
              将重新解析选中文档并生成新版本；人工编辑过的分块会被丢弃。
            </p>
          ) : null}
        </>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">
            成功 {succeeded} 项 · 失败 {results.length - succeeded} 项
          </p>
          <ul className="flex max-h-72 flex-col overflow-y-auto">
            {results.map((r) => (
              <li
                key={r.documentId}
                className="flex flex-col gap-1 border-b border-line py-2 text-xs last:border-b-0"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <MappedStatusBadge value={r.status} map={batchResultStatusMap} />
                  <span className="min-w-0 truncate text-fg">
                    {selection.titles[r.documentId] ?? r.documentId}
                  </span>
                  {r.newDocumentId ? (
                    <span className="font-mono text-2xs text-muted-foreground">
                      新文档 {r.newDocumentId}
                    </span>
                  ) : null}
                  {r.jobId ? (
                    <span className="font-mono text-2xs text-muted-foreground">任务 {r.jobId}</span>
                  ) : null}
                </div>
                {r.code || r.message ? (
                  <span className="text-sm text-danger">
                    {[r.code, r.message].filter(Boolean).join(': ')}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      )}
    </FormDialog>
  );
}

export function DocumentVersionPicker({
  versions,
  selectedVersionId,
  onSelect,
}: {
  versions: KnowledgeDocumentVersion[];
  selectedVersionId: string | null;
  onSelect: (versionId: string) => void;
}) {
  if (versions.length === 0) return null;
  return (
    <SelectInput
      aria-label="选择文档版本"
      triggerClassName="w-44"
      value={selectedVersionId ?? versions[0]?.id ?? ''}
      onValueChange={onSelect}
      options={versions.map((v) => ({
        value: v.id,
        label: `${versionLabel(v)}${v.isCurrent ? ' · 当前' : ''}`,
      }))}
    />
  );
}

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
  const manual = Q.useKnowledgeDocumentManual(documentId);
  const save = Q.useSaveKnowledgeDocumentManual(baseId);
  const [content, setContent] = useState('');
  const [initial, setInitial] = useState<KnowledgeManualDraft | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const settledRef = useRef<string | null>(null);
  const { finishRef } = useDialogControl(onClose);
  const fresh = manual.isSuccess && manual.isFetchedAfterMount;
  const trackedId = jobId ?? (fresh ? (manual.data?.pendingJobId ?? null) : null);
  const job = Q.useKnowledgeDocumentJob(baseId, documentId, trackedId);
  const phase = save.isPending
    ? 'saving'
    : !fresh
      ? manual.isError
        ? 'manual-error'
        : 'checking'
      : trackedId === null
        ? initial === null
          ? 'loading'
          : 'editing'
        : job.isError
          ? 'job-error'
          : job.data === undefined
            ? 'checking'
            : Q.isTerminalKnowledgeJob(job.data.status)
              ? 'editing'
              : job.data.status === 'running'
                ? 'running'
                : 'queued';
  const canSave = phase === 'editing' && trackedId === null;
  const draft = manual.data;

  useEffect(() => {
    if (!fresh || draft === undefined || initial !== null) return;
    setContent(draft.content);
    setInitial(draft);
    setSaved(draft.content);
  }, [draft, initial, fresh]);

  useEffect(() => {
    if (
      jobId === null ||
      trackedId !== jobId ||
      settledRef.current === jobId ||
      !Q.isTerminalKnowledgeJob(job.data?.status)
    )
      return;
    settledRef.current = jobId;
    setJobId(null);
    if (job.data?.status === 'succeeded') {
      toastSuccess('草稿已解析，可在版本列表发布');
      finishRef.current();
    } else {
      const reason = knowledgeJobErrorText(job.data?.error);
      setError(reason ? `草稿已保存，解析失败：${reason}` : '草稿已保存，但解析未完成，请重试');
    }
  }, [trackedId, job.data, jobId, finishRef]);

  const submitLabel =
    phase === 'running'
      ? '解析中…'
      : phase === 'queued'
        ? '排队中…'
        : phase === 'checking'
          ? '查询中…'
          : '保存草稿';

  return (
    <KbFormDialog
      title={`编辑正文 · ${title}`}
      isDirty={saved !== null && content !== saved}
      isSubmitting={phase === 'saving'}
      submitLabel={submitLabel}
      submittingLabel="保存中…"
      submitDisabled={!canSave || content.trim() === ''}
      draft="正文草稿会丢失。"
      finishRef={finishRef}
      onClose={onClose}
      onSubmit={
        draft
          ? () => {
              if (!canSave || initial === null || content.trim() === '') return;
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
            }
          : undefined
      }
      {...(draft ? {} : { footer: null })}
    >
      {manual.isPending ? <LoadingState rows={4} /> : null}
      {manual.isError ? (
        <ErrorState error={manual.error} onRetry={() => void manual.refetch()} />
      ) : null}
      {draft ? (
        <>
          <p className="text-xs text-muted-foreground">
            {draft.status === 'draft' ? '未发布草稿' : '已发布版本'}
          </p>
          <FormField
            label="正文（Markdown）"
            htmlFor="knowledge-manual-draft"
            error={error}
            className="gap-1.5"
          >
            <SourceEditor
              id="knowledge-manual-draft"
              aria-label="正文（Markdown）"
              aria-invalid={error !== null}
              aria-describedby={error !== null ? 'knowledge-manual-draft-error' : undefined}
              value={content}
              onChange={setContent}
              language="markdown"
              disabled={!canSave}
              className="min-h-56"
            />
          </FormField>
        </>
      ) : null}
      {phase === 'job-error' ? (
        <ErrorState
          error={job.error}
          onRetry={() => void job.refetch()}
          title="草稿已保存，解析状态查询失败"
        />
      ) : null}
    </KbFormDialog>
  );
}
