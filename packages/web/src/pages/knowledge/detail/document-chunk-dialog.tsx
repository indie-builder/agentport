import type { KnowledgeDocumentVersion } from '@agentport/shared';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { FormDialog, FormField, SelectInput } from '../../../components/form-fields.js';
import { versionLabel } from '../../../components/knowledge/knowledge-shared.js';
import { DiffViewerDialog } from '../../../components/list-scaffold.js';
import { Button } from '../../../components/ui/button.js';
import { FieldError, FieldGroup } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import { Textarea } from '../../../components/ui/textarea.js';
import { errorMessage, type KnowledgeChunk } from '../../../lib/api.js';
import {
  useCreateKnowledgeChunk,
  useKnowledgeDocumentDiff,
  useUpdateKnowledgeChunk,
} from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';
import { useZodForm } from '../../../lib/use-zod-form.js';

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
  const selectedIndex = versions.findIndex((v) => v.id === selectedVersionId);
  const index = Math.max(selectedIndex, 0);
  const [fromVersionId, setFromVersionId] = useState(
    versions[index + 1]?.id ?? versions[index - 1]?.id ?? versions[0]?.id ?? '',
  );
  const [toVersionId, setToVersionId] = useState(versions[index]?.id ?? '');
  const ready = fromVersionId !== '' && toVersionId !== '' && fromVersionId !== toVersionId;
  const diff = useKnowledgeDocumentDiff(documentId, { fromVersionId, toVersionId }, ready);
  const options = versions.map((v) => ({
    value: v.id,
    label: `${versionLabel(v)}${v.isCurrent ? ' · 当前' : ''}`,
  }));

  return (
    <DiffViewerDialog
      onClose={onClose}
      title="对比版本"
      finalFocus={finalFocus}
      addedLines={ready && diff.data ? diff.data.addedLines : []}
      removedLines={ready && diff.data ? diff.data.removedLines : []}
      addedLabel={diff.data ? `新增 ${diff.data.addedLines.length} 行` : '新增行'}
      removedLabel={diff.data ? `删除 ${diff.data.removedLines.length} 行` : '删除行'}
      isLoading={ready && diff.isPending}
      error={ready && diff.isError ? diff.error : undefined}
      onRetry={() => void diff.refetch()}
      emptyTitle={ready ? '两个版本无差异' : '请选择两个不同的版本'}
      headerSlot={
        <FieldGroup className="grid gap-3 sm:grid-cols-2">
          <FormField label="对比基准" htmlFor="knowledge-diff-from" className="gap-1.5">
            <SelectInput
              id="knowledge-diff-from"
              value={fromVersionId}
              onValueChange={setFromVersionId}
              options={options}
            />
          </FormField>
          <FormField label="目标" htmlFor="knowledge-diff-to" className="gap-1.5">
            <SelectInput
              id="knowledge-diff-to"
              value={toVersionId}
              onValueChange={setToVersionId}
              options={options}
            />
          </FormField>
        </FieldGroup>
      }
    />
  );
}

const chunkFormSchema = z.object({ heading: z.string(), content: z.string() });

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
  const creating = chunk === undefined;
  const finishRef = useRef<() => void>(onClose);
  const { register, handleSubmit, watch, formState } = useZodForm(chunkFormSchema, {
    defaultValues: { heading: chunk?.heading ?? '', content: chunk?.content ?? '' },
  });
  const trimmed = watch('content').trim();
  const [error, setError] = useState<string | null>(null);
  const [confirmReload, setConfirmReload] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const pending = update.isPending || create.isPending || reloading;

  const reload = async () => {
    setReloadError(null);
    setReloading(true);
    try {
      await onReload();
      finishRef.current();
    } finally {
      setReloading(false);
    }
  };

  if (chunk?.metadata?.imageRole === 'vector') {
    return (
      <FormDialog onClose={onClose} title="编辑分块" size="md" readOnly>
        <p className="text-sm text-muted-foreground">
          图片向量分块只能启停，正文和图片定位由图片处理生成。
        </p>
      </FormDialog>
    );
  }

  const submit = handleSubmit((values) => {
    setError(null);
    const patch = {
      content: values.content.trim(),
      heading: values.heading.trim() === '' ? null : values.heading.trim(),
    };
    const handlers = {
      onSuccess: () => {
        toastSuccess(creating ? '分块已新增，正在补建向量' : '分块已保存，正在补建向量');
        finishRef.current();
      },
      onError: (reason: unknown) => setError(errorMessage(reason)),
    };
    if (chunk) update.mutate({ chunkId: chunk.id, patch }, handlers);
    else create.mutate(patch, handlers);
  });

  return (
    <>
      <FormDialog
        onClose={onClose}
        title={creating ? '新增分块' : '编辑分块'}
        size="md"
        formId="knowledge-chunk-form"
        isDirty={formState.isDirty}
        isSubmitting={pending}
        onSubmit={submit}
        confirmDiscard={{ draft: '分块正文草稿会丢失。' }}
        footer={(controls) => (
          <div className="flex justify-end gap-2">
            {error ? (
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => {
                  if (formState.isDirty) {
                    setConfirmReload(true);
                    setReloadError(null);
                  } else {
                    void reload().catch((reason) => setError(errorMessage(reason)));
                  }
                }}
              >
                重新加载
              </Button>
            ) : null}
            <Button type="button" variant="outline" onClick={controls.close} disabled={pending}>
              取消
            </Button>
            <Button
              type="submit"
              form="knowledge-chunk-form"
              disabled={pending || trimmed === ''}
              aria-busy={pending}
            >
              {pending ? '保存中…' : '保存'}
            </Button>
          </div>
        )}
      >
        {(controls) => {
          finishRef.current = controls.finish;
          return (
            <>
              <FormField label="标题" htmlFor="knowledge-chunk-heading" className="gap-1.5">
                <Input id="knowledge-chunk-heading" {...register('heading')} disabled={pending} />
              </FormField>
              <FormField
                label="正文"
                htmlFor="knowledge-chunk-content"
                error={error}
                className="gap-1.5"
              >
                <Textarea
                  id="knowledge-chunk-content"
                  {...register('content')}
                  rows={10}
                  disabled={pending}
                  aria-invalid={error !== null}
                />
              </FormField>
            </>
          );
        }}
      </FormDialog>
      <ConfirmDialog
        open={confirmReload}
        onClose={() => {
          setConfirmReload(false);
          setReloadError(null);
        }}
        title="放弃未保存的更改？"
        description="重新加载会用服务端版本覆盖当前草稿。"
        confirmLabel="放弃并重新加载"
        confirmDisabled={pending}
        onConfirm={async () => {
          if (!pending) await reload();
        }}
        onError={(err) => setReloadError(errorMessage(err))}
      >
        {reloadError ? <FieldError>{reloadError}</FieldError> : null}
      </ConfirmDialog>
    </>
  );
}
