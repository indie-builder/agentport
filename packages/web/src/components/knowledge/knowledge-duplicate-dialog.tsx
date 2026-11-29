import type { KnowledgeBase } from '@agentport/shared';
import { slugSchema } from '@agentport/shared';
import { useRef } from 'react';
import { z } from 'zod';
import { useDuplicateKnowledgeBase } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { FormDialog, FormField } from '../form-fields.js';
import { FieldGroup } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Textarea } from '../ui/textarea.js';

const DESCRIPTION_MAX = 500;
const NAME_MAX = 120;
const NAME_COPY_SUFFIX = ' 副本';
const SLUG_MAX = 64;
const SLUG_COPY_SUFFIX = '-copy';

const SLUG_RULE_MESSAGE =
  slugSchema.safeParse('-').error?.issues[0]?.message ?? '仅允许小写字母、数字、- 和 _';

const duplicateSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, '不能为空，请填写后再保存')
    .max(NAME_MAX, `最多 ${NAME_MAX} 个字符`),
  slug: z
    .string()
    .trim()
    .refine((value) => value === '' || slugSchema.safeParse(value).success, SLUG_RULE_MESSAGE),
  description: z.string().max(DESCRIPTION_MAX, `最多 ${DESCRIPTION_MAX} 个字符`),
});

type DuplicateForm = z.infer<typeof duplicateSchema>;

export function DuplicateBaseDialog({
  base,
  onClose,
  finalFocus,
  onDuplicated,
}: {
  base: KnowledgeBase;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
  onDuplicated: (baseId: string) => void;
}) {
  const duplicate = useDuplicateKnowledgeBase();
  const finishRef = useRef<() => void>(onClose);
  const form = useZodForm(duplicateSchema, {
    defaultValues: {
      name: `${base.name.slice(0, NAME_MAX - NAME_COPY_SUFFIX.length)}${NAME_COPY_SUFFIX}`,
      slug: '',
      description: base.description,
    } satisfies DuplicateForm,
  });
  const errors = form.formState.errors;
  const description = form.watch('description');
  const pending = duplicate.isPending;

  const submit = form.handleSubmit((values) => {
    duplicate.mutate(
      {
        baseId: base.id,
        body: {
          name: values.name,
          description: values.description,
          ...(values.slug ? { slug: values.slug } : {}),
        },
      },
      {
        onSuccess: (created) => {
          toastSuccess(`已复制为「${created.name}」`);
          finishRef.current();
          onDuplicated(created.id);
        },
        onError: toastError,
      },
    );
  });

  return (
    <FormDialog
      title="复制知识库"
      finalFocus={finalFocus}
      isDirty={form.formState.isDirty}
      isSubmitting={pending}
      submitLabel="复制"
      submittingLabel="复制中…"
      confirmDiscard={{ draft: '复制草稿会丢失。' }}
      onSubmit={() => submit()}
      onClose={onClose}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <FieldGroup className="gap-3">
            <FormField
              label="名称"
              htmlFor="knowledge-duplicate-name"
              required
              error={errors.name?.message}
              className="gap-1.5"
            >
              <Input
                {...form.register('name')}
                id="knowledge-duplicate-name"
                disabled={pending}
                maxLength={NAME_MAX}
                aria-required="true"
                aria-invalid={Boolean(errors.name)}
                aria-describedby={errors.name ? 'knowledge-duplicate-name-error' : undefined}
              />
            </FormField>
            <FormField
              label="Slug"
              htmlFor="knowledge-duplicate-slug"
              description="留空自动生成（-copy、-2…）"
              error={errors.slug?.message}
              className="gap-1.5"
            >
              <Input
                {...form.register('slug')}
                id="knowledge-duplicate-slug"
                disabled={pending}
                maxLength={SLUG_MAX}
                className="font-mono"
                placeholder={`${base.slug.slice(0, SLUG_MAX - SLUG_COPY_SUFFIX.length)}${SLUG_COPY_SUFFIX}`}
                aria-invalid={Boolean(errors.slug)}
                aria-describedby={
                  errors.slug
                    ? 'knowledge-duplicate-slug-hint knowledge-duplicate-slug-error'
                    : 'knowledge-duplicate-slug-hint'
                }
              />
            </FormField>
            <FormField
              label="描述"
              htmlFor="knowledge-duplicate-description"
              description={
                <span className="block text-right tabular-nums">
                  {description.length}/{DESCRIPTION_MAX}
                </span>
              }
              descriptionId="knowledge-duplicate-count"
              error={errors.description?.message}
              className="gap-1.5"
            >
              <Textarea
                {...form.register('description')}
                id="knowledge-duplicate-description"
                rows={3}
                disabled={pending}
                maxLength={DESCRIPTION_MAX}
                aria-invalid={Boolean(errors.description)}
                aria-describedby={
                  errors.description
                    ? 'knowledge-duplicate-count knowledge-duplicate-description-error'
                    : 'knowledge-duplicate-count'
                }
              />
            </FormField>
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}
