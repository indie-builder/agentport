import { type KnowledgeBase, knowledgeBaseInputSchema } from '@agentport/shared';
import { useRef } from 'react';
import { z } from 'zod';
import { withFieldMessages } from '../../lib/form.js';
import { useUpdateKnowledgeBase } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { FormDialog, FormField } from '../form-fields.js';
import { FieldGroup } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Textarea } from '../ui/textarea.js';

const DESCRIPTION_MAX = 500;

const baseInfoSchema = z.object({
  name: withFieldMessages(z.string().trim(), knowledgeBaseInputSchema.shape.name, {
    tooSmall: '不能为空，请填写后再保存',
    tooBig: '最多 120 个字符',
  }),
  description: withFieldMessages(z.string(), knowledgeBaseInputSchema.shape.description.unwrap(), {
    tooBig: `最多 ${DESCRIPTION_MAX} 个字符`,
  }),
});

type BaseInfoForm = z.infer<typeof baseInfoSchema>;

export function BaseInfoDialog({
  base,
  onClose,
  finalFocus,
}: {
  base: KnowledgeBase;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const update = useUpdateKnowledgeBase();
  const finishRef = useRef<() => void>(onClose);
  const form = useZodForm(baseInfoSchema, {
    defaultValues: { name: base.name, description: base.description } satisfies BaseInfoForm,
  });
  const errors = form.formState.errors;
  const description = form.watch('description');
  const pending = update.isPending;

  const submit = form.handleSubmit((values) => {
    update.mutate(
      { baseId: base.id, patch: { name: values.name, description: values.description } },
      {
        onSuccess: () => {
          toastSuccess('已保存知识库信息');
          finishRef.current();
        },
        onError: toastError,
      },
    );
  });

  return (
    <FormDialog
      title="编辑信息"
      finalFocus={finalFocus}
      isDirty={form.formState.isDirty}
      isSubmitting={pending}
      submitDisabled={!form.formState.isDirty}
      confirmDiscard={{ draft: '知识库信息草稿会丢失。' }}
      onSubmit={() => submit()}
      onClose={onClose}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <FieldGroup className="gap-3">
            <FormField
              label="名称"
              htmlFor="knowledge-base-info-name"
              required
              error={errors.name?.message}
              className="gap-1.5"
            >
              <Input
                {...form.register('name')}
                id="knowledge-base-info-name"
                disabled={pending}
                maxLength={120}
                aria-required="true"
                aria-invalid={Boolean(errors.name)}
                aria-describedby={errors.name ? 'knowledge-base-info-name-error' : undefined}
              />
            </FormField>
            <FormField
              label="描述"
              htmlFor="knowledge-base-info-description"
              description={
                <span className="block text-right tabular-nums">
                  {description.length}/{DESCRIPTION_MAX}
                </span>
              }
              descriptionId="knowledge-base-info-count"
              error={errors.description?.message}
              className="gap-1.5"
            >
              <Textarea
                {...form.register('description')}
                id="knowledge-base-info-description"
                rows={3}
                disabled={pending}
                maxLength={DESCRIPTION_MAX}
                aria-invalid={Boolean(errors.description)}
                aria-describedby={
                  errors.description
                    ? 'knowledge-base-info-count knowledge-base-info-description-error'
                    : 'knowledge-base-info-count'
                }
              />
            </FormField>
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}
