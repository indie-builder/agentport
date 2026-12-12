import { skillInputSchema } from '@agentport/shared';
import { useState } from 'react';

import { DialogShell } from '../../components/dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import { FormField } from '../../components/form-dialog.js';
import { SourceEditor } from '../../components/source-editor.js';
import { Button } from '../../components/ui/button.js';
import { Dialog } from '../../components/ui/dialog.js';
import { FieldGroup } from '../../components/ui/field.js';
import { defined } from '../../components/ui/part-class.js';
import type { Skill } from '../../lib/api.js';
import { ApiError } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { applyProblemToForm } from '../../lib/form.js';
import * as Q from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { EMPTY_SKILL } from './shared.js';
import { SkillFilesEditor } from './skill-files-editor.js';

export function SkillDialog(p: {
  skill?: Skill;
  readOnly?: boolean;
  canReadFiles?: boolean;
  canWriteFiles?: boolean;
  onClose: () => void;
  finalFocus?: () => HTMLElement | null;
}) {
  const { skill, readOnly = false, canReadFiles = true, canWriteFiles = true } = p;
  const dialog = useDialogClose(p.onClose);
  const create = Q.useCreateSkill();
  const update = Q.useUpdateSkill();
  const rhf = useZodForm(skillInputSchema, {
    defaultValues: skill
      ? { slug: skill.slug, name: skill.name, description: skill.description, body: skill.body }
      : EMPTY_SKILL,
  });
  const [filesDirty, setFilesDirty] = useState(false);
  const [filesSaving, setFilesSaving] = useState(false);
  const [baseline, setBaseline] = useState(skill?.updatedAt);
  const formId = skill ? 'skill-edit-form' : 'skill-create-form';
  const pending = create.isPending || update.isPending || filesSaving;
  const guard = useDraftGuard(rhf.formState.isDirty || filesDirty, pending, dialog.close);
  const sharedFieldProps = { control: rhf.control, disabled: pending || readOnly };

  const submit = rhf.handleSubmit(async (values) => {
    if (readOnly || pending) return;
    try {
      if (skill) {
        const saved = await update.mutateAsync({
          id: skill.id,
          input: values,
          expectedUpdatedAt: baseline ?? skill.updatedAt,
        });
        toastSuccess('技能已更新');
        rhf.reset(values);
        setBaseline(saved.updatedAt);
        if (!filesDirty) guard.finish();
      } else {
        await create.mutateAsync(values);
        toastSuccess('技能已创建');
        guard.finish();
      }
    } catch (err) {
      applyProblemToForm(rhf, err);
      if (err instanceof ApiError && err.code === 'CONFLICT_STALE')
        toast.error('配置已被修改，请关闭并重新打开以加载最新版本。');
      else toastError(err);
    }
  });

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(pending, guard.close)}
    >
      <DialogShell
        title={skill ? (readOnly ? `查看「${skill.name}」` : '编辑技能') : '新建技能'}
        closeDisabled={pending}
        {...defined({ finalFocus: p.finalFocus })}
        footer={
          <div className={cn('flex justify-end gap-2', pending && 'opacity-80')}>
            <Button variant="outline" onClick={guard.close} disabled={pending}>
              {readOnly ? '关闭' : '取消'}
            </Button>
            {!readOnly && (
              <Button type="submit" form={formId} aria-busy={pending} disabled={pending}>
                {pending ? '保存中…' : '保存'}
              </Button>
            )}
          </div>
        }
      >
        <div className="flex flex-col gap-4">
          <form
            id={formId}
            className="flex flex-col gap-4"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              if (!readOnly) void submit();
            }}
          >
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <FormField {...sharedFieldProps} name="name" label="名称" required />
              <FormField
                control={rhf.control}
                name="slug"
                label="Slug"
                required
                mono
                disabled={pending || Boolean(skill)}
                description={skill ? '创建后不可修改。' : undefined}
              />
            </FieldGroup>
            <FormField
              {...sharedFieldProps}
              name="description"
              label="描述"
              required
              placeholder="一句话说明这个技能解决什么问题"
            />
            <FormField control={rhf.control} name="body" label="步骤" description="支持 Markdown。" disabled={pending}>
              {(field, meta) => (
                <SourceEditor
                  id={meta.id}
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
            </FormField>
          </form>
          {skill && canReadFiles && (
            <SkillFilesEditor
              skillId={skill.id}
              readOnly={!canWriteFiles}
              disabled={pending}
              onDirtyChange={setFilesDirty}
              onSavingChange={setFilesSaving}
            />
          )}
        </div>
        <DraftGuardDialogs
          guard={guard}
          draft="技能内容与支持文件草稿会丢失。"
          closeDraft="技能内容与未添加完的支持文件会丢失。"
          pending={pending}
        />
      </DialogShell>
    </Dialog>
  );
}
