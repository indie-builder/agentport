import { skillFileInputSchema } from '@agentport/shared';
import { Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { SourceEditor } from '../../components/source-editor.js';
import { ErrorState, LoadingState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { Field, FieldError, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { useDeleteSkillFile, useSkillFiles, useWriteSkillFile } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const emptySkillFile = { path: '', content: '' };

const skillFileFormSchema = skillFileInputSchema.extend({
  path: z
    .string()
    .min(1, '不能为空，请填写后再保存')
    .max(200, '最多 200 个字符，请精简后再保存')
    .pipe(skillFileInputSchema.shape.path),
  content: z.string().max(200_000, '最多 200000 个字符，请精简后再保存').default(''),
});

export function SkillFilesEditor({
  skillId,
  canRead,
  readOnly,
  disabled,
  onDirtyChange,
  onSavingChange,
}: {
  skillId: string;
  canRead: boolean;
  readOnly: boolean;
  disabled: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onSavingChange: (saving: boolean) => void;
}) {
  const files = useSkillFiles(skillId, canRead);
  const writeFile = useWriteSkillFile(skillId);
  const deleteFile = useDeleteSkillFile(skillId);
  const rhf = useZodForm(skillFileFormSchema, { defaultValues: emptySkillFile });
  const error = rhf.formState.errors.path?.message ?? rhf.formState.errors.content?.message ?? '';
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [savingFile, setSavingFile] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<(() => void) | null>(null);
  const busy = savingFile || writeFile.isPending || deleteFile.isPending;
  const pending = disabled || busy;
  const canReadRef = useRef(canRead);

  useEffect(() => {
    canReadRef.current = canRead;
  }, [canRead]);
  useEffect(() => onDirtyChange(rhf.formState.isDirty), [rhf.formState.isDirty, onDirtyChange]);
  useEffect(() => onSavingChange(busy), [busy, onSavingChange]);

  const switchTo = (action: () => void) => {
    if (!canRead || pending) return;
    if (rhf.formState.isDirty) setPendingSwitch(() => action);
    else action();
  };

  const save = rhf.handleSubmit(async (values) => {
    if (!canRead || readOnly || pending) return;
    setSavingFile(true);
    try {
      await writeFile.mutateAsync({ path: values.path, content: values.content });
      if (canReadRef.current) {
        const refreshed = await files.refetch();
        if (refreshed.isError) {
          toastError(new Error('支持文件已保存，但列表刷新失败，请重试。'));
          return;
        }
      }
      rhf.reset(editingPath ? values : emptySkillFile);
      toastSuccess(editingPath ? '支持文件已保存' : '已添加支持文件');
    } catch (err) {
      toastError(err);
    } finally {
      setSavingFile(false);
    }
  });

  if (!canRead) return null;

  return (
    <Field className="gap-1.5">
      <FieldLabel htmlFor="skill-file-path">支持文件</FieldLabel>
      {files.isPending ? <LoadingState rows={1} /> : null}
      {files.isError ? (
        <ErrorState error={files.error} onRetry={() => void files.refetch()} />
      ) : null}
      {files.data && files.data.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {files.data.map((f) => (
            <li key={f.id} className="flex items-start justify-between gap-2">
              <Button
                type="button"
                variant="ghost"
                size="none"
                aria-label={`${readOnly ? '查看' : '编辑'}支持文件 ${f.path}`}
                aria-pressed={editingPath === f.path}
                title={f.path}
                disabled={pending || files.isError}
                className="min-w-0 flex-1 justify-start text-left whitespace-normal break-all"
                onClick={() =>
                  switchTo(() => {
                    setEditingPath(f.path);
                    rhf.reset({ path: f.path, content: f.content });
                  })
                }
              >
                <span className="min-w-0 px-1 py-0.5 font-mono text-xs break-all">{f.path}</span>
              </Button>
              {readOnly ? null : (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`删除支持文件 ${f.path}`}
                  disabled={pending}
                  onClick={() => setDeleteTarget(f.path)}
                >
                  <Trash2 />
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-col gap-2 rounded-item border border-line p-2">
        <Input
          {...rhf.register('path', { setValueAs: (value: string) => value.trim() })}
          id="skill-file-path"
          placeholder="scripts/run.sh 或 references/api.md"
          readOnly={readOnly || editingPath !== null}
          disabled={pending}
          aria-invalid={Boolean(error)}
          className="font-mono text-xs"
        />
        <Controller
          control={rhf.control}
          name="content"
          render={({ field }) => (
            <SourceEditor
              id="skill-file-content"
              value={field.value ?? ''}
              onChange={field.onChange}
              onBlur={field.onBlur}
              language="text"
              aria-label="文件内容"
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'skill-file-path-error' : undefined}
              disabled={pending}
              readOnly={readOnly}
            />
          )}
        />
        {error ? <FieldError id="skill-file-path-error">{error}</FieldError> : null}
        {readOnly ? null : (
          <div className="flex justify-end gap-2">
            {editingPath ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() =>
                  switchTo(() => {
                    setEditingPath(null);
                    rhf.reset(emptySkillFile);
                  })
                }
              >
                新建文件
              </Button>
            ) : null}
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={pending}
              onClick={() => void save()}
            >
              {busy ? '处理中…' : editingPath ? '保存文件' : '添加文件'}
            </Button>
          </div>
        )}
      </div>
      <ConfirmDialog
        open={pendingSwitch !== null}
        onClose={() => setPendingSwitch(null)}
        title="放弃未保存的文件更改？"
        description="切换文件或新建会丢失当前编辑内容。"
        confirmLabel="放弃更改"
        confirmDisabled={pending}
        onConfirm={async () => {
          pendingSwitch?.();
        }}
      />
      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="删除支持文件"
        description={`将删除「${deleteTarget ?? ''}」。此操作不可撤销。`}
        confirmLabel="删除文件"
        confirmDisabled={pending}
        onConfirm={async () => {
          if (!canRead || readOnly || !deleteTarget) return;
          await deleteFile.mutateAsync(deleteTarget);
          if (editingPath === deleteTarget) {
            setEditingPath(null);
            rhf.reset(emptySkillFile);
          }
          toastSuccess('已删除支持文件');
        }}
      />
    </Field>
  );
}
