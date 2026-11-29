import {
  type Skill,
  type SkillInput,
  type SkillWithAgentCount,
  skillFileInputSchema,
  skillInputSchema,
} from '@agentport/shared';
import { Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { FormDialog, FormField, RhfInput } from '../../components/form-fields.js';
import { ActionConfirm, useActionConfirm } from '../../components/list-scaffold.js';
import { SourceEditor } from '../../components/source-editor.js';
import { ErrorState, LoadingState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { Field, FieldError, FieldGroup, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { ApiError, errorMessage } from '../../lib/api.js';
import { fieldErrors } from '../../lib/form.js';
import {
  useCreateSkill,
  useDeleteSkillFile,
  useRejectSkill,
  useSkillFiles,
  useUpdateSkill,
  useWriteSkillFile,
} from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const emptySkill: SkillInput = { slug: '', name: '', description: '', body: '' };
const emptySkillFile = { path: '', content: '' };

const skillFormSchema = z
  .object({ slug: z.string(), name: z.string(), description: z.string(), body: z.string() })
  .superRefine((values, ctx) => {
    const parsed = skillInputSchema.safeParse(values);
    if (parsed.success) return;
    const seen = new Set<string>();
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? 'form');
      if (seen.has(key)) continue;
      seen.add(key);
      ctx.addIssue({
        code: 'custom',
        path: issue.path,
        message: Object.values(fieldErrors([issue]))[0] ?? issue.message,
      });
    }
  });

const skillFileFormSchema = skillFileInputSchema.extend({
  path: z
    .string()
    .min(1, '不能为空，请填写后再保存')
    .max(200, '最多 200 个字符，请精简后再保存')
    .pipe(skillFileInputSchema.shape.path),
  content: z.string().max(200_000, '最多 200000 个字符，请精简后再保存').default(''),
});

function SkillFilesEditor({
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
  const busy = savingFile || writeFile.isPending || deleteFile.isPending;
  const pending = disabled || busy;
  const canReadRef = useRef(canRead);

  const switchConfirm = useActionConfirm<() => void>(async (action) => action());
  const deleteConfirm = useActionConfirm<string>(async (target) => {
    if (!canRead || readOnly) return;
    await deleteFile.mutateAsync(target);
    if (editingPath === target) {
      setEditingPath(null);
      rhf.reset(emptySkillFile);
    }
    toastSuccess('已删除支持文件');
  });

  useEffect(() => {
    canReadRef.current = canRead;
  }, [canRead]);
  useEffect(() => onDirtyChange(rhf.formState.isDirty), [rhf.formState.isDirty, onDirtyChange]);
  useEffect(() => onSavingChange(busy), [busy, onSavingChange]);

  const switchTo = (action: () => void) => {
    if (!canRead || pending) return;
    if (rhf.formState.isDirty) switchConfirm.ask(() => action);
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
                  onClick={() => deleteConfirm.ask(f.path)}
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
      <ActionConfirm
        state={switchConfirm}
        title="放弃未保存的文件更改？"
        description="切换文件或新建会丢失当前编辑内容。"
        confirmLabel="放弃更改"
        tone="default"
      />
      <ActionConfirm
        state={deleteConfirm}
        title="删除支持文件"
        description={(target) => `将删除「${target}」。此操作不可撤销。`}
        confirmLabel="删除文件"
      />
    </Field>
  );
}

export function SkillDialog({
  skill,
  readOnly = false,
  canReadFiles = true,
  canWriteFiles = true,
  onClose,
  finalFocus,
}: {
  skill?: Skill;
  readOnly?: boolean;
  canReadFiles?: boolean;
  canWriteFiles?: boolean;
  onClose: () => void;
  finalFocus?: () => HTMLElement | null;
}) {
  const create = useCreateSkill();
  const update = useUpdateSkill();
  const finishRef = useRef<() => void>(onClose);
  const rhf = useZodForm(skillFormSchema, {
    defaultValues: skill
      ? { slug: skill.slug, name: skill.name, description: skill.description, body: skill.body }
      : emptySkill,
  });
  const [filesDirty, setFilesDirty] = useState(false);
  const [filesSaving, setFilesSaving] = useState(false);
  const [baseline, setBaseline] = useState(skill?.updatedAt);
  const pending = create.isPending || update.isPending || filesSaving;

  const submit = rhf.handleSubmit((values) => {
    if (readOnly || pending) return;
    const onError = (err: unknown) => {
      if (err instanceof ApiError && err.code === 'CONFLICT_STALE') {
        toast.error('配置已被修改，请关闭并重新打开以加载最新版本。');
        return;
      }
      toastError(err);
    };
    if (skill) {
      update.mutate(
        { id: skill.id, input: values, expectedUpdatedAt: baseline ?? skill.updatedAt },
        {
          onSuccess: (saved) => {
            toastSuccess('技能已更新');
            rhf.reset(values);
            setBaseline(saved.updatedAt);
            if (!filesDirty) finishRef.current();
          },
          onError,
        },
      );
    } else {
      create.mutate(values, {
        onSuccess: () => {
          toastSuccess('技能已创建');
          finishRef.current();
        },
        onError,
      });
    }
  });

  return (
    <FormDialog
      onClose={onClose}
      title={skill ? (readOnly ? `查看「${skill.name}」` : '编辑技能') : '新建技能'}
      formId={skill ? 'skill-edit-form' : 'skill-create-form'}
      readOnly={readOnly}
      isDirty={rhf.formState.isDirty || filesDirty}
      isSubmitting={pending}
      onSubmit={submit}
      submitLabel="保存"
      submittingLabel="保存中…"
      confirmDiscard={{
        draft: '技能内容与支持文件草稿会丢失。',
        closeDraft: '技能内容与未添加完的支持文件会丢失。',
      }}
      {...(finalFocus === undefined ? {} : { finalFocus })}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <>
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <RhfInput
                control={rhf.control}
                name="name"
                id="skill-name"
                label="名称"
                required
                disabled={pending}
                readOnly={readOnly}
                className="gap-1.5"
              />
              <RhfInput
                control={rhf.control}
                name="slug"
                id="skill-slug"
                label="Slug"
                required
                disabled={pending || Boolean(skill)}
                description={skill ? '创建后不可修改。' : undefined}
                inputClassName="font-mono"
                className="gap-1.5"
              />
            </FieldGroup>
            <RhfInput
              control={rhf.control}
              name="description"
              id="skill-desc"
              label="描述"
              required
              disabled={pending}
              readOnly={readOnly}
              placeholder="一句话说明这个技能解决什么问题"
              className="gap-1.5"
            />
            <FormField
              label="步骤"
              htmlFor="skill-body"
              disabled={pending}
              description="支持 Markdown。"
              className="gap-1.5"
            >
              <Controller
                control={rhf.control}
                name="body"
                render={({ field }) => (
                  <SourceEditor
                    id="skill-body"
                    value={field.value ?? ''}
                    onChange={field.onChange}
                    onBlur={field.onBlur}
                    language="markdown"
                    aria-label="步骤"
                    disabled={pending}
                    readOnly={readOnly}
                    className="min-h-64"
                  />
                )}
              />
            </FormField>
            {skill ? (
              <SkillFilesEditor
                skillId={skill.id}
                canRead={canReadFiles}
                readOnly={!canWriteFiles}
                disabled={pending}
                onDirtyChange={setFilesDirty}
                onSavingChange={setFilesSaving}
              />
            ) : null}
          </>
        );
      }}
    </FormDialog>
  );
}

export function RejectSkillDialog({
  skill,
  onClose,
  finalFocus,
}: {
  skill: SkillWithAgentCount;
  onClose: () => void;
  finalFocus?: () => HTMLElement | null;
}) {
  const reject = useRejectSkill();
  const finishRef = useRef<() => void>(onClose);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const pending = reject.isPending;

  const submit = () => {
    if (pending) return;
    const trimmed = note.trim();
    if (trimmed === '') {
      setError('请填写驳回原因');
      return;
    }
    setError(null);
    reject.mutate(
      { id: skill.id, note: trimmed },
      {
        onSuccess: () => {
          toastSuccess(`已驳回「${skill.name}」`);
          finishRef.current();
        },
        onError: (cause) => setError(errorMessage(cause)),
      },
    );
  };

  return (
    <FormDialog
      onClose={onClose}
      title="驳回技能"
      description={`驳回「${skill.name}」，修改后可再次提交审核。`}
      size="md"
      isDirty={note.trim().length > 0}
      isSubmitting={pending}
      onSubmit={submit}
      {...(finalFocus === undefined ? {} : { finalFocus })}
      footer={(controls) => {
        finishRef.current = controls.finish;
        return (
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" disabled={pending} onClick={controls.close}>
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={pending}
              aria-busy={pending}
              data-agent-confirm={`驳回技能「${skill.name}」的发布审核`}
              onClick={submit}
            >
              {pending ? '提交中…' : '驳回'}
            </Button>
          </div>
        );
      }}
    >
      <FormField
        label="驳回原因"
        htmlFor="skill-reject-note"
        disabled={pending}
        description="会记录在技能审核信息中，最长 500 个字符。"
        descriptionId="skill-reject-note-hint"
        error={error}
        errorId="skill-reject-note-error"
      >
        <Textarea
          id="skill-reject-note"
          rows={3}
          maxLength={500}
          disabled={pending}
          placeholder="说明需要修改的内容"
          aria-required="true"
          aria-invalid={Boolean(error)}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </FormField>
    </FormDialog>
  );
}
