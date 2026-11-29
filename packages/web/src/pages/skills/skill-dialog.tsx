import {
  type Skill,
  type SkillInput,
  type SkillWithAgentCount,
  skillInputSchema,
} from '@agentport/shared';
import { useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { FormDialog, FormField } from '../../components/form-fields.js';
import { SourceEditor } from '../../components/source-editor.js';
import { Button } from '../../components/ui/button.js';
import { FieldGroup } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { ApiError, errorMessage } from '../../lib/api.js';
import { fieldErrors } from '../../lib/form.js';
import { useCreateSkill, useRejectSkill, useUpdateSkill } from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { SkillFilesEditor } from './skill-files-editor.js';

const emptySkill: SkillInput = { slug: '', name: '', description: '', body: '' };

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
  const errors = rhf.formState.errors;
  const [filesDirty, setFilesDirty] = useState(false);
  const [filesSaving, setFilesSaving] = useState(false);
  const [baseline, setBaseline] = useState(skill?.updatedAt);
  const formId = skill ? 'skill-edit-form' : 'skill-create-form';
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
      formId={formId}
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
              <FormField
                label="名称"
                htmlFor="skill-name"
                required
                disabled={pending}
                error={errors.name?.message}
                errorId="skill-name-error"
                className="gap-1.5"
              >
                <Input
                  {...rhf.register('name')}
                  id="skill-name"
                  disabled={pending}
                  readOnly={readOnly}
                  aria-required="true"
                  aria-invalid={Boolean(errors.name)}
                />
              </FormField>
              <FormField
                label="Slug"
                htmlFor="skill-slug"
                required
                disabled={pending || Boolean(skill)}
                description={skill ? '创建后不可修改。' : undefined}
                descriptionId="skill-slug-hint"
                error={skill ? undefined : errors.slug?.message}
                errorId="skill-slug-error"
                className="gap-1.5"
              >
                <Input
                  {...rhf.register('slug')}
                  id="skill-slug"
                  disabled={pending || Boolean(skill)}
                  aria-required="true"
                  aria-invalid={Boolean(errors.slug)}
                  className="font-mono"
                />
              </FormField>
            </FieldGroup>
            <FormField
              label="描述"
              htmlFor="skill-desc"
              required
              disabled={pending}
              error={errors.description?.message}
              errorId="skill-desc-error"
              className="gap-1.5"
            >
              <Input
                {...rhf.register('description')}
                id="skill-desc"
                disabled={pending}
                readOnly={readOnly}
                aria-required="true"
                aria-invalid={Boolean(errors.description)}
                placeholder="一句话说明这个技能解决什么问题"
              />
            </FormField>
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
