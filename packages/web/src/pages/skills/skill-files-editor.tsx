import { skillFileInputSchema } from '@agentport/shared';
import * as I from 'lucide-react';
import { useEffect, useState } from 'react';
import { Controller } from 'react-hook-form';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { SourceEditor } from '../../components/source-editor.js';
import { ErrorState, LoadingState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { Field, FieldError, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { EMPTY_FILE } from './shared.js';

type FileConfirm = { kind: 'switch'; run: () => void } | { kind: 'delete'; path: string };

export function SkillFilesEditor(p: {
  skillId: string;
  readOnly: boolean;
  disabled: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onSavingChange: (saving: boolean) => void;
}) {
  const { skillId, readOnly, disabled, onDirtyChange, onSavingChange } = p;
  const files = Q.useSkillFiles(skillId, true);
  const writeFile = Q.useWriteSkillFile(skillId);
  const deleteFile = Q.useDeleteSkillFile(skillId);
  const rhf = useZodForm(skillFileInputSchema, { defaultValues: EMPTY_FILE });
  const error = rhf.formState.errors.path?.message ?? rhf.formState.errors.content?.message ?? '';
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [savingFile, setSavingFile] = useState(false);
  const [confirm, setConfirm] = useState<FileConfirm | null>(null);
  const busy = savingFile || writeFile.isPending || deleteFile.isPending;
  const pending = disabled || busy;

  useEffect(() => onDirtyChange(rhf.formState.isDirty), [rhf.formState.isDirty, onDirtyChange]);
  useEffect(() => onSavingChange(busy), [busy, onSavingChange]);

  const resetTo = (path: string | null, values = EMPTY_FILE) => {
    if (pending) return;
    const run = () => {
      setEditingPath(path);
      rhf.reset(values);
    };
    if (rhf.formState.isDirty) setConfirm({ kind: 'switch', run });
    else run();
  };

  const save = rhf.handleSubmit(async (values) => {
    if (readOnly || pending) return;
    setSavingFile(true);
    try {
      await writeFile.mutateAsync(values);
      rhf.reset(editingPath ? values : EMPTY_FILE);
      if ((await files.refetch()).isError) return toastError(new Error('支持文件已保存，但列表刷新失败，请重试。'));
      toastSuccess(editingPath ? '支持文件已保存' : '已添加支持文件');
    } catch (err) {
      toastError(err);
    } finally {
      setSavingFile(false);
    }
  });

  const isSwitchConfirm = confirm?.kind === 'switch';

  return (
    <Field className="gap-1.5">
      <FieldLabel htmlFor="skill-file-path">支持文件</FieldLabel>
      {files.isPending && <LoadingState rows={1} />}
      {files.isError && <ErrorState error={files.error} onRetry={() => void files.refetch()} />}
      {Boolean(files.data?.length) && (
        <ul className="flex flex-col gap-1">
          {files.data?.map((f) => (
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
                onClick={() => resetTo(f.path, { path: f.path, content: f.content })}
              >
                <span className="min-w-0 px-1 py-0.5 font-mono text-xs break-all">{f.path}</span>
              </Button>
              {!readOnly && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`删除支持文件 ${f.path}`}
                  disabled={pending}
                  onClick={() => setConfirm({ kind: 'delete', path: f.path })}
                >
                  <I.Trash2 />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-col gap-2 rounded-item border border-line p-2">
        <Input
          {...rhf.register('path', { setValueAs: (v: string) => v.trim() })}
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
        {error && <FieldError id="skill-file-path-error">{error}</FieldError>}
        {!readOnly && (
          <div className="flex justify-end gap-2">
            {editingPath && (
              <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => resetTo(null)}>
                新建文件
              </Button>
            )}
            <Button type="button" size="sm" disabled={pending} onClick={() => void save()}>
              {busy ? '处理中…' : editingPath ? '保存文件' : '添加文件'}
            </Button>
          </div>
        )}
      </div>
      <ConfirmDialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        confirmDisabled={pending}
        onConfirm={async () => {
          if (!confirm) return;
          if (confirm.kind === 'switch') return confirm.run();
          if (readOnly) return;
          await deleteFile.mutateAsync(confirm.path);
          if (editingPath === confirm.path) {
            setEditingPath(null);
            rhf.reset(EMPTY_FILE);
          }
          toastSuccess('已删除支持文件');
        }}
        title={isSwitchConfirm ? '放弃未保存的文件更改？' : '删除支持文件'}
        description={
          isSwitchConfirm
            ? '切换文件或新建会丢失当前编辑内容。'
            : `将删除「${confirm?.kind === 'delete' ? confirm.path : ''}」。此操作不可撤销。`
        }
        confirmLabel={isSwitchConfirm ? '放弃更改' : '删除文件'}
      />
    </Field>
  );
}
