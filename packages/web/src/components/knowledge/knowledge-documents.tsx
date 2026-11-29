import { useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import type {
  KnowledgeBatchInput,
  KnowledgeBatchResult,
  KnowledgeDocumentVersion,
  KnowledgeFolder,
} from '../../lib/api.js';
import { useBatchKnowledgeDocuments } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { FormDialog, FormField, SelectInput } from '../form-fields.js';
import { MappedStatusBadge, type StatusMapEntry } from '../list-scaffold.js';
import { Button } from '../ui/button.js';
import { FieldGroup } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { folderOptions, versionLabel } from './knowledge-shared.js';

export { ManualDraftDialog } from './knowledge-manual-draft-dialog.js';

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

function BatchResults({
  results,
  titles,
}: {
  results: KnowledgeBatchResult[];
  titles: Record<string, string>;
}) {
  const succeeded = results.filter((result) => result.status === 'succeeded').length;
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">
        成功 {succeeded} 项 · 失败 {results.length - succeeded} 项
      </p>
      <ul className="flex max-h-72 flex-col overflow-y-auto">
        {results.map((result) => (
          <li
            key={result.documentId}
            className="flex flex-col gap-1 border-b border-line py-2 text-xs last:border-b-0"
          >
            <div className="flex flex-wrap items-center gap-2">
              <MappedStatusBadge value={result.status} map={batchResultStatusMap} />
              <span className="min-w-0 truncate text-fg">
                {titles[result.documentId] ?? result.documentId}
              </span>
              {result.newDocumentId ? (
                <span className="font-mono text-2xs text-muted-foreground">
                  新文档 {result.newDocumentId}
                </span>
              ) : null}
              {result.jobId ? (
                <span className="font-mono text-2xs text-muted-foreground">
                  任务 {result.jobId}
                </span>
              ) : null}
            </div>
            {result.code || result.message ? (
              <span className="text-sm text-danger">
                {[result.code, result.message].filter(Boolean).join(': ')}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

const batchActionFormSchema = z.object({
  targetFolder: z.string(),
  tagMode: z.enum(['add', 'remove', 'replace']),
  tags: z.string(),
});
type BatchActionFormValues = z.infer<typeof batchActionFormSchema>;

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
  const batch = useBatchKnowledgeDocuments(baseId);
  const [selection] = useState(() => ({ ids: [...documentIds], titles: { ...titles } }));
  const { register, control, watch, getValues } = useZodForm<BatchActionFormValues>(
    batchActionFormSchema,
    { defaultValues: { targetFolder: 'null', tagMode: 'add', tags: '' } },
  );
  const tagsValue = watch('tags');
  const [results, setResults] = useState<KnowledgeBatchResult[] | null>(null);
  const options = folderOptions(folders);
  const tagList = tagsValue
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const invalid = action === 'tag' && tagList.length === 0;

  const submit = (): void => {
    const values = getValues();
    const list = values.tags
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const input: KnowledgeBatchInput = {
      documentIds: selection.ids,
      action,
      ...(action === 'move' || action === 'copy'
        ? { folderId: values.targetFolder === 'null' ? null : values.targetFolder }
        : {}),
      ...(action === 'tag' ? { tags: list, tagMode: values.tagMode } : {}),
      ...(action === 'reprocess' ? { confirmOverwriteManualChunks: true } : {}),
    };
    batch.mutate(input, {
      onSuccess: (data) => {
        setResults(data.results);
        const failed = data.results.filter((result) => result.status === 'failed').length;
        if (failed === 0)
          toastSuccess(`已${batchActionLabel[action]} ${data.results.length} 个文档`);
        else toastError(new Error(`${failed} 个文档没有完成，请查看逐项结果`));
      },
      onError: (error) => toastError(error),
    });
  };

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
              {...(action === 'delete'
                ? { 'data-agent-confirm': `批量删除选中的 ${selection.ids.length} 个文档及其分块` }
                : action === 'reprocess'
                  ? {
                      'data-agent-confirm': `重新处理选中的 ${selection.ids.length} 个文档并覆盖人工编辑的分块`,
                    }
                  : {})}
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
            <FormField label="目标文件夹" htmlFor="knowledge-batch-folder" className="gap-1.5">
              <Controller
                name="targetFolder"
                control={control}
                render={({ field }) => (
                  <SelectInput
                    id="knowledge-batch-folder"
                    value={field.value}
                    disabled={batch.isPending}
                    options={options}
                    onValueChange={field.onChange}
                  />
                )}
              />
            </FormField>
          ) : null}
          {action === 'copy' ? (
            <p className="text-xs text-muted-foreground">
              复制会创建独立文档并保留内容与标签，不继承来源授权或同步身份。
            </p>
          ) : null}
          {action === 'tag' ? (
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <FormField label="方式" htmlFor="knowledge-batch-tag-mode" className="gap-1.5">
                <Controller
                  name="tagMode"
                  control={control}
                  render={({ field }) => (
                    <SelectInput
                      id="knowledge-batch-tag-mode"
                      value={field.value}
                      disabled={batch.isPending}
                      options={[
                        { value: 'add', label: '添加' },
                        { value: 'remove', label: '移除' },
                        { value: 'replace', label: '替换为' },
                      ]}
                      onValueChange={(next) => {
                        if (next === 'add' || next === 'remove' || next === 'replace') {
                          field.onChange(next);
                        }
                      }}
                    />
                  )}
                />
              </FormField>
              <FormField
                label="标签"
                htmlFor="knowledge-batch-tags"
                error={invalid ? '至少填写一个标签' : undefined}
                className="gap-1.5"
              >
                <Input
                  id="knowledge-batch-tags"
                  {...register('tags')}
                  disabled={batch.isPending}
                  aria-invalid={invalid}
                  aria-describedby={invalid ? 'knowledge-batch-tags-error' : undefined}
                  placeholder="以逗号分隔"
                />
              </FormField>
            </FieldGroup>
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
        <BatchResults results={results} titles={selection.titles} />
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
      options={versions.map((version) => ({
        value: version.id,
        label: `${versionLabel(version)}${version.isCurrent ? ' · 当前' : ''}`,
      }))}
    />
  );
}
