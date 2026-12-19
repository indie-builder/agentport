import type { KnowledgeDocument } from '@agentport/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';

import { DialogShell } from '../../../components/dialog-shell.js';
import { FilterSelect } from '../../../components/filter-select.js';
import { FormDialog, FormField, SelectField } from '../../../components/form-dialog.js';
import { documentStatusLabel, folderOptions, splitCsv } from '../../../components/knowledge/knowledge-common.js';
import { SourceEditor } from '../../../components/source-editor.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog } from '../../../components/ui/dialog.js';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import { ToggleGroup, ToggleGroupItem } from '../../../components/ui/toggle-group.js';
import type { KnowledgeBatchInput, KnowledgeBatchResult, KnowledgeFolder } from '../../../lib/api.js';
import { guardedOpenChange, useDialogClose } from '../../../lib/dialog-guard.js';
import { rpc } from '../../../lib/orpc.js';
import {
  knowledgeKeys,
  useBatchKnowledgeDocuments,
  useCreateKnowledgeManualDocument,
  useImportKnowledgeUrl,
  useKnowledgeBases,
  useUpdateKnowledgeDocument,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useUploadTasksStore } from '../../../stores/upload-tasks.js';

export type BatchAction = 'move' | 'copy' | 'tag' | 'delete' | 'reprocess';
const batchLabel: Record<BatchAction, string> = {
  move: '移动',
  copy: '复制',
  tag: '标签',
  delete: '删除',
  reprocess: '重新解析',
};

const docPropsSchema = z.object({
  title: z.string().trim().min(1).max(300),
  folderId: z.string(),
  tags: z.string(),
  status: z.enum(['ready', 'disabled']),
});
const manualSchema = z.object({
  title: z.string().trim().min(1).max(300),
  content: z.string().refine((v) => v.trim() !== '', '请填写正文'),
  tags: z.string(),
  target: z.string(),
});
const urlSchema = z.object({
  url: z
    .string()
    .trim()
    .regex(/^https?:\/\/\S+$/i, '请填写以 http:// 或 https:// 开头的完整地址'),
  target: z.string(),
});

export function DocumentDialog(p: {
  baseId: string;
  document: KnowledgeDocument;
  folders: KnowledgeFolder[];
  onClose: () => void;
}) {
  const update = useUpdateKnowledgeDocument(p.baseId);
  const editable = p.document.status === 'ready' || p.document.status === 'disabled';
  return (
    <FormDialog
      title="编辑文档"
      onClose={p.onClose}
      schema={docPropsSchema}
      draft="文档属性草稿会丢失。"
      defaultValues={{
        title: p.document.title,
        folderId: p.document.folderId ?? 'null',
        tags: p.document.tags.join(', '),
        status: p.document.status === 'disabled' ? 'disabled' : 'ready',
      }}
      onSubmit={async (v) => {
        await update.mutateAsync({
          documentId: p.document.id,
          patch: {
            title: v.title,
            folderId: v.folderId === 'null' ? null : v.folderId,
            tags: splitCsv(v.tags),
            ...(editable ? { status: v.status } : {}),
          },
        });
        toastSuccess('文档已更新');
      }}
    >
      {(form, { pending }) => (
        <>
          <FormField control={form.control} name="title" label="标题" required disabled={pending} />
          <FieldGroup className="grid gap-3 sm:grid-cols-2">
            <SelectField
              control={form.control}
              name="folderId"
              label="文件夹"
              options={folderOptions(p.folders)}
              disabled={pending}
            />
            {editable ? (
              <SelectField
                control={form.control}
                name="status"
                label="状态"
                disabled={pending}
                options={[
                  { value: 'ready', label: '可检索' },
                  { value: 'disabled', label: '已停用' },
                ]}
              />
            ) : (
              <Field className="gap-1.5">
                <FieldLabel htmlFor="doc-st">状态</FieldLabel>
                <Input id="doc-st" value={documentStatusLabel[p.document.status]} disabled />
              </Field>
            )}
          </FieldGroup>
          <FormField control={form.control} name="tags" label="标签" placeholder="以逗号分隔" disabled={pending} />
        </>
      )}
    </FormDialog>
  );
}

export function ManualDocumentDialog(p: {
  baseId: string;
  folderId: string | null;
  folders: KnowledgeFolder[];
  onClose: () => void;
}) {
  const create = useCreateKnowledgeManualDocument(p.baseId);
  return (
    <FormDialog
      title="手写文档"
      onClose={p.onClose}
      schema={manualSchema}
      draft="手写文档草稿会丢失。"
      submitLabel="导入"
      pendingLabel="导入中…"
      defaultValues={{ title: '', content: '', tags: '', target: p.folderId ?? 'null' }}
      onSubmit={async (v) => {
        await create.mutateAsync({
          title: v.title,
          content: v.content,
          folderId: v.target === 'null' ? null : v.target,
          tags: splitCsv(v.tags),
        });
        toastSuccess('已创建手写文档，正在解析');
      }}
    >
      {(form, { pending }) => (
        <>
          <FormField control={form.control} name="title" label="标题" required disabled={pending} />
          <SelectField
            control={form.control}
            name="target"
            label="文件夹"
            options={folderOptions(p.folders)}
            disabled={pending}
          />
          <FormField control={form.control} name="tags" label="标签" placeholder="以逗号分隔" disabled={pending} />
          <FormField control={form.control} name="content" label="正文（Markdown）" required disabled={pending}>
            {(f, m) => (
              <SourceEditor
                id={m.id}
                aria-label="正文（Markdown）"
                aria-invalid={m.invalid}
                aria-describedby={m.describedBy}
                value={f.value}
                onChange={f.onChange}
                language="markdown"
                disabled={pending}
                className="min-h-48"
              />
            )}
          </FormField>
        </>
      )}
    </FormDialog>
  );
}

export function UrlImportDialog(p: {
  baseId: string;
  folderId: string | null;
  folders: KnowledgeFolder[];
  onClose: () => void;
}) {
  const create = useImportKnowledgeUrl(p.baseId);
  return (
    <FormDialog
      title="导入网址"
      onClose={p.onClose}
      schema={urlSchema}
      draft="网址导入草稿会丢失。"
      submitLabel="导入"
      pendingLabel="导入中…"
      defaultValues={{ url: '', target: p.folderId ?? 'null' }}
      onSubmit={async (v) => {
        await create.mutateAsync({ url: v.url, folderId: v.target === 'null' ? null : v.target });
        toastSuccess('已提交抓取任务');
      }}
    >
      {(form, { pending }) => (
        <>
          <FormField
            control={form.control}
            name="url"
            label="网址"
            type="url"
            required
            disabled={pending}
            placeholder="https://example.com/doc"
            description="支持网页、PDF 与纯文本类文件，最大 32 MB。"
          />
          <SelectField
            control={form.control}
            name="target"
            label="文件夹"
            options={folderOptions(p.folders)}
            disabled={pending}
          />
        </>
      )}
    </FormDialog>
  );
}

export function BatchActionDialog(p: {
  baseId: string;
  action: BatchAction;
  documentIds: string[];
  titles: Record<string, string>;
  folders: KnowledgeFolder[];
  initialMoveScope?: 'folder' | 'base';
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const dialog = useDialogClose(p.onClose);
  const batch = useBatchKnowledgeDocuments(p.baseId);
  const enqueueTasks = useUploadTasksStore((s) => s.enqueueTasks);
  const bases = useKnowledgeBases(p.action === 'move');
  const otherBases = (bases.data ?? []).filter((b) => b.id !== p.baseId);
  const [sel] = useState(() => ({ ids: [...p.documentIds], titles: { ...p.titles } }));
  const [moveScope, setMoveScope] = useState<'folder' | 'base'>(p.initialMoveScope ?? 'folder');
  const [folder, setFolder] = useState('null');
  const [targetBaseId, setTargetBaseId] = useState('');
  const [targetBaseFolder, setTargetBaseFolder] = useState('null');
  const [tagMode, setTagMode] = useState<'add' | 'remove' | 'replace'>('add');
  const [tagsText, setTagsText] = useState('');
  const [results, setResults] = useState<KnowledgeBatchResult[] | null>(null);

  const effectiveTargetBaseId = targetBaseId || otherBases[0]?.id || '';
  const targetFoldersQuery = useQuery({
    queryKey: ['knowledge', 'folders', effectiveTargetBaseId] as const,
    queryFn: ({ signal }) => rpc.knowledge.bases.folders({ params: { id: effectiveTargetBaseId } }, { signal }),
    enabled: p.action === 'move' && moveScope === 'base' && effectiveTargetBaseId.length > 0,
  });

  const moveToBase = useMutation({
    mutationFn: (body: {
      sourceBaseId: string;
      targetBaseId: string;
      documentIds: string[];
      targetFolderId: string | null;
    }) => rpc.knowledge.documents.moveToBase({ body }),
    onSuccess: (res, vars) => {
      void queryClient.invalidateQueries({ queryKey: knowledgeKeys.documents(p.baseId) });
      void queryClient.invalidateQueries({ queryKey: knowledgeKeys.documents(vars.targetBaseId) });
      void queryClient.invalidateQueries({ queryKey: knowledgeKeys.jobs(vars.targetBaseId) });
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'base-summary', p.baseId] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'base-summary', vars.targetBaseId] });
      const targetBase = otherBases.find((b) => b.id === vars.targetBaseId);
      if (res.reindexJobId && targetBase) {
        enqueueTasks([
          {
            baseId: targetBase.id,
            baseName: targetBase.name,
            filename: `跨库移动重建索引（${res.movedDocumentIds.length} 篇）`,
            phase: 'processing',
            progress: 10,
            jobId: res.reindexJobId,
          },
        ]);
      }
      toastSuccess(
        res.reindexJobId
          ? `已移动 ${res.movedDocumentIds.length} 个文档到「${targetBase?.name ?? '目标知识库'}」，已自动触发向量重建`
          : `已移动 ${res.movedDocumentIds.length} 个文档到「${targetBase?.name ?? '目标知识库'}」`,
      );
      dialog.close();
    },
    onError: toastError,
  });

  const tagList = splitCsv(tagsText);
  const isCrossBaseMove = p.action === 'move' && moveScope === 'base';
  const pending = batch.isPending || moveToBase.isPending;
  const invalid = (p.action === 'tag' && !tagList.length) || (isCrossBaseMove && !effectiveTargetBaseId);

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(pending, dialog.close)}
    >
      <DialogShell
        title={sel.ids.length === 1 && p.action === 'move' ? '移动文档' : `批量${batchLabel[p.action]}`}
        description={`将处理选中的 ${sel.ids.length} 个文档。`}
        closeDisabled={pending}
      >
        {results === null ? (
          <div className="flex flex-col gap-4">
            {p.action === 'move' && (
              <Field className="gap-1.5">
                <FieldLabel>移动目标</FieldLabel>
                <ToggleGroup
                  aria-label="选择移动目标"
                  multiple={false}
                  value={[moveScope]}
                  onValueChange={(vals) => {
                    const next = vals[0];
                    if (next === 'folder' || next === 'base') setMoveScope(next);
                  }}
                  variant="outline"
                  size="sm"
                >
                  <ToggleGroupItem value="folder">当前库文件夹</ToggleGroupItem>
                  <ToggleGroupItem value="base">其他知识库</ToggleGroupItem>
                </ToggleGroup>
              </Field>
            )}
            {((p.action === 'move' && moveScope === 'folder') || p.action === 'copy') && (
              <Field className="gap-1.5">
                <FieldLabel>目标文件夹</FieldLabel>
                <FilterSelect
                  label="目标文件夹"
                  value={folder}
                  options={folderOptions(p.folders)}
                  onValueChange={setFolder}
                  className="w-full"
                />
              </Field>
            )}
            {isCrossBaseMove && (
              <>
                <Field className="gap-1.5">
                  <FieldLabel>目标知识库</FieldLabel>
                  {otherBases.length === 0 ? (
                    <p className="text-xs text-muted-foreground">暂无其他可移入的知识库。</p>
                  ) : (
                    <FilterSelect
                      label="目标知识库"
                      value={effectiveTargetBaseId}
                      options={otherBases.map((b) => ({ value: b.id, label: b.name }))}
                      onValueChange={(next) => {
                        setTargetBaseId(next);
                        setTargetBaseFolder('null');
                      }}
                      className="w-full"
                    />
                  )}
                </Field>
                {effectiveTargetBaseId && (
                  <Field className="gap-1.5">
                    <FieldLabel>目标文件夹</FieldLabel>
                    <FilterSelect
                      label="目标知识库文件夹"
                      value={targetBaseFolder}
                      options={folderOptions(targetFoldersQuery.data ?? [])}
                      onValueChange={setTargetBaseFolder}
                      className="w-full"
                    />
                    <FieldDescription>
                      若目标知识库使用不同的 Embedding 模型，移动后将自动触发重建向量索引。
                    </FieldDescription>
                  </Field>
                )}
              </>
            )}
            {p.action === 'copy' && (
              <p className="text-xs text-muted-foreground">
                复制会创建独立文档并保留内容与标签，不继承来源授权或同步身份。
              </p>
            )}
            {p.action === 'tag' && (
              <FieldGroup className="grid gap-3 sm:grid-cols-2">
                <Field className="gap-1.5">
                  <FieldLabel>方式</FieldLabel>
                  <FilterSelect
                    label="方式"
                    value={tagMode}
                    onValueChange={(v) => (v === 'add' || v === 'remove' || v === 'replace') && setTagMode(v)}
                    options={[
                      { value: 'add', label: '添加' },
                      { value: 'remove', label: '移除' },
                      { value: 'replace', label: '替换为' },
                    ]}
                    className="w-full"
                  />
                </Field>
                <Field className="gap-1.5" data-invalid={invalid || undefined}>
                  <FieldLabel htmlFor="kb-batch-tags">标签</FieldLabel>
                  <Input
                    id="kb-batch-tags"
                    value={tagsText}
                    disabled={pending}
                    aria-invalid={invalid}
                    placeholder="以逗号分隔"
                    onChange={(e) => setTagsText(e.target.value)}
                  />
                </Field>
              </FieldGroup>
            )}
            {p.action === 'delete' && (
              <p className="text-xs text-fg">
                将删除选中文档及其分块；引用它们的 Wiki 页面会标记为待刷新。此操作不可撤销。
              </p>
            )}
            {p.action === 'reprocess' && (
              <p className="text-xs text-fg">将重新解析选中文档并生成新版本；人工编辑过的分块会被丢弃。</p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={dialog.close} disabled={pending}>
                取消
              </Button>
              <Button
                variant={p.action === 'delete' ? 'destructive' : 'default'}
                disabled={pending || invalid || !sel.ids.length}
                aria-busy={pending}
                {...(p.action === 'delete'
                  ? { 'data-agent-confirm': `批量删除选中的 ${sel.ids.length} 个文档及其分块` }
                  : p.action === 'reprocess'
                    ? { 'data-agent-confirm': `重新处理选中的 ${sel.ids.length} 个文档并覆盖人工编辑的分块` }
                    : {})}
                onClick={() => {
                  if (isCrossBaseMove) {
                    if (!effectiveTargetBaseId) return;
                    moveToBase.mutate({
                      sourceBaseId: p.baseId,
                      targetBaseId: effectiveTargetBaseId,
                      documentIds: sel.ids,
                      targetFolderId: targetBaseFolder === 'null' ? null : targetBaseFolder,
                    });
                    return;
                  }
                  const input: KnowledgeBatchInput = {
                    documentIds: sel.ids,
                    action: p.action,
                    ...(p.action === 'move' || p.action === 'copy'
                      ? { folderId: folder === 'null' ? null : folder }
                      : {}),
                    ...(p.action === 'tag' ? { tags: tagList, tagMode } : {}),
                    ...(p.action === 'reprocess' ? { confirmOverwriteManualChunks: true } : {}),
                  };
                  batch.mutate(input, {
                    onSuccess: (d) => {
                      setResults(d.results);
                      const failed = d.results.filter((r) => r.status === 'failed').length;
                      if (!failed) toastSuccess(`已${batchLabel[p.action]} ${d.results.length} 个文档`);
                      else toastError(new Error(`${failed} 个文档没有完成，请查看逐项结果`));
                    },
                    onError: toastError,
                  });
                }}
              >
                {pending ? '处理中…' : isCrossBaseMove ? '确认跨库移动' : batchLabel[p.action]}
              </Button>
            </div>
            {p.action === 'tag' && !tagList.length && <FieldError>至少填写一个标签</FieldError>}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <p className="text-xs text-muted-foreground">
              成功 {results.filter((r) => r.status === 'succeeded').length} 项 · 失败{' '}
              {results.filter((r) => r.status !== 'succeeded').length} 项
            </p>
            <ul className="flex max-h-72 flex-col overflow-y-auto">
              {results.map((r) => (
                <li
                  key={r.documentId}
                  className="flex flex-col gap-1 border-b border-line py-2 text-xs last:border-b-0"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge tone={r.status === 'succeeded' ? 'success' : 'danger'}>
                      {r.status === 'succeeded' ? '成功' : '失败'}
                    </StatusBadge>
                    <span className="min-w-0 truncate text-fg">{sel.titles[r.documentId] ?? r.documentId}</span>
                    {r.newDocumentId && (
                      <span className="font-mono text-2xs text-muted-foreground">新文档 {r.newDocumentId}</span>
                    )}
                    {r.jobId && <span className="font-mono text-2xs text-muted-foreground">任务 {r.jobId}</span>}
                  </div>
                  {(r.code || r.message) && (
                    <span className="text-sm text-danger">{[r.code, r.message].filter(Boolean).join(': ')}</span>
                  )}
                </li>
              ))}
            </ul>
            <div className="flex justify-end">
              <Button onClick={dialog.close}>完成</Button>
            </div>
          </div>
        )}
      </DialogShell>
    </Dialog>
  );
}
