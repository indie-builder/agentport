import { type OutputStyle, outputStyleInputSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Plus, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { applyProblemToForm, withFieldMessages } from '../../../lib/form.js';
import {
  agentOutputStylesQuery,
  useDeleteAgentOutputStyle,
  useUnselectAgentOutputStyle,
  useWriteAgentOutputStyle,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useEditStateNotify } from '../../../lib/use-edit-state-notify.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import { ConfirmDialog } from '../../confirm-dialog.js';
import { FormField } from '../../form-fields.js';
import { SplitSidebarLayout } from '../../list-scaffold.js';
import { SourceEditor } from '../../source-editor.js';
import { EmptyState, ErrorState, LoadingState } from '../../states.js';
import { Button } from '../../ui/button.js';
import { Checkbox } from '../../ui/checkbox.js';
import { Field, FieldGroup, FieldLabel } from '../../ui/field.js';
import { Input } from '../../ui/input.js';
import { type DraftCallbacks, useSwitchGuard } from './shared.js';
import { SidebarNavList } from './sidebar-nav.js';

const styleShape = outputStyleInputSchema.shape;

const outputStyleFormSchema = z.object({
  slug: withFieldMessages(z.string().trim(), styleShape.slug, {
    tooSmall: '请填写风格 slug',
    tooBig: '最多 64 个字符，请精简后再保存',
  }),
  description: withFieldMessages(z.string(), styleShape.description.unwrap(), {
    tooBig: '最多 500 个字符，请精简后再保存',
  }),
  keepCodingInstructions: styleShape.keepCodingInstructions.unwrap(),
  body: withFieldMessages(z.string(), styleShape.body.unwrap(), {
    tooBig: '最多 50000 个字符，请精简后再保存',
  }),
});

type OutputStyleFormValues = z.infer<typeof outputStyleFormSchema>;

const EMPTY_STYLE_VALUES: OutputStyleFormValues = {
  slug: '',
  description: '',
  keepCodingInstructions: false,
  body: '',
};

const styleValues = (style: OutputStyle): OutputStyleFormValues => ({
  slug: style.slug,
  description: style.description,
  keepCodingInstructions: style.keepCodingInstructions,
  body: style.body,
});

type StyleAction =
  | { type: 'open'; style: OutputStyle }
  | { type: 'create' }
  | { type: 'delete'; slug: string };

export function OutputStylesPanel({
  agentId,
  canWrite = true,
  onDirtyChange,
  onPendingChange,
}: { agentId: string; canWrite?: boolean } & DraftCallbacks) {
  const styles = useQuery(agentOutputStylesQuery(agentId));
  const [selected, setSelected] = useState<string | null>(null);
  const autoSelected = useRef(false);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);

  const form = useZodForm(outputStyleFormSchema, { defaultValues: EMPTY_STYLE_VALUES });
  const { register, control, handleSubmit, reset, formState } = form;
  const { errors, isDirty: dirty } = formState;

  const save = useWriteAgentOutputStyle(agentId);
  const unselect = useUnselectAgentOutputStyle(agentId);
  const remove = useDeleteAgentOutputStyle(agentId);
  const pending = save.isPending || unselect.isPending || remove.isPending;
  const disabled = pending || !canWrite;
  const current = styles.data?.find((style) => style.slug === selected) ?? null;

  const switchGuard = useSwitchGuard<StyleAction>(dirty, pending, (action) => {
    if (action.type === 'open') {
      setSelected(action.style.slug);
      setCreating(false);
      reset(styleValues(action.style));
      return;
    }
    if (!canWrite) return;
    if (action.type === 'create') {
      setCreating(true);
      setSelected(null);
      reset(EMPTY_STYLE_VALUES);
    } else setDeleting(action.slug);
  });

  const guard = (action: StyleAction): void => {
    if (action.type !== 'open' && !canWrite) return;
    switchGuard.request(action);
  };

  useEditStateNotify(dirty, pending, onDirtyChange, onPendingChange);

  useEffect(() => {
    if (autoSelected.current || styles.data === undefined) return;
    autoSelected.current = true;
    if (selected !== null || creating) return;
    const first = styles.data[0];
    if (!first) return;
    setSelected(first.slug);
    reset(styleValues(first));
  }, [styles.data, selected, creating, reset]);

  const onSubmit = handleSubmit(
    async (values) => {
      if (disabled) return;
      const target = creating ? values.slug : selected;
      if (!target) return;
      try {
        const style = await save.mutateAsync({ ...values, slug: target });
        setSelected(style.slug);
        setCreating(false);
        reset(styleValues(style));
        toastSuccess('输出风格已保存');
      } catch (error) {
        if (!applyProblemToForm(form, error)) toastError(error);
      }
    },
    (invalidErrors) => {
      if (!invalidErrors.slug && !invalidErrors.description && invalidErrors.body) {
        document.getElementById('output-style-body')?.focus();
      }
    },
  );

  if (styles.isPending) return <LoadingState rows={2} />;
  if (styles.data === undefined) {
    return <ErrorState error={styles.error} onRetry={() => void styles.refetch()} />;
  }

  const confirming = switchGuard.pendingAction;

  return (
    <SplitSidebarLayout
      sidebar={
        <>
          <Button variant="outline" disabled={disabled} onClick={() => guard({ type: 'create' })}>
            <Plus data-icon="inline-start" /> 新建风格
          </Button>
          <SidebarNavList
            ariaLabel="输出风格"
            placeholder="选择输出风格"
            selected={selected}
            disabled={pending}
            items={styles.data.map((style) => ({
              key: style.id,
              value: style.slug,
              label: style.slug,
              trailing: style.isSelected ? (
                <span className="ml-auto shrink-0 text-2xs text-muted-foreground">已启用</span>
              ) : undefined,
            }))}
            onSelect={(slug) => {
              const style = styles.data.find((item) => item.slug === slug);
              if (style) guard({ type: 'open', style });
            }}
          />
        </>
      }
    >
      {styles.isError ? (
        <ErrorState error={styles.error} onRetry={() => void styles.refetch()} />
      ) : null}
      {creating || current ? (
        <form className="flex min-w-0 flex-col gap-3" noValidate onSubmit={onSubmit}>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 truncate font-mono text-md font-semibold text-fg">
              {creating ? '新建风格' : current?.slug}
            </h2>
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {current?.isSelected ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() =>
                    unselect.mutate(current.slug, {
                      onSuccess: () => toastSuccess('已取消启用'),
                      onError: toastError,
                    })
                  }
                  disabled={disabled}
                >
                  取消启用
                </Button>
              ) : null}
              {current ? (
                <Button
                  type="button"
                  variant="destructive"
                  size="icon"
                  aria-label={`删除风格 ${current.slug}`}
                  title={`删除风格 ${current.slug}`}
                  disabled={disabled}
                  onClick={() => guard({ type: 'delete', slug: current.slug })}
                >
                  <Trash2 aria-hidden="true" />
                </Button>
              ) : null}
              <Button type="submit" disabled={disabled || !dirty} aria-busy={save.isPending}>
                {save.isPending ? '保存中…' : '风格保存'}
              </Button>
            </div>
          </div>
          <FieldGroup>
            <FormField
              label="风格 slug"
              htmlFor="output-style-slug"
              error={errors.slug?.message}
              errorId="output-style-slug-error"
              disabled={!creating || disabled}
              className="gap-1.5"
            >
              <Input
                {...register('slug')}
                id="output-style-slug"
                placeholder="风格 slug，如 concise"
                className="font-mono"
                disabled={!creating || disabled}
                aria-invalid={Boolean(errors.slug)}
                aria-describedby={errors.slug ? 'output-style-slug-error' : undefined}
              />
            </FormField>
            <FormField
              label="风格描述"
              htmlFor="output-style-description"
              error={errors.description?.message}
              errorId="output-style-description-error"
              disabled={disabled}
              className="gap-1.5"
            >
              <Input
                {...register('description')}
                id="output-style-description"
                placeholder="描述"
                disabled={disabled}
                aria-invalid={Boolean(errors.description)}
                aria-describedby={errors.description ? 'output-style-description-error' : undefined}
              />
            </FormField>
            <Field orientation="horizontal" data-disabled={disabled}>
              <Controller
                control={control}
                name="keepCodingInstructions"
                render={({ field }) => (
                  <Checkbox
                    id="output-style-keep-coding"
                    checked={field.value}
                    disabled={disabled}
                    onCheckedChange={field.onChange}
                  />
                )}
              />
              <FieldLabel htmlFor="output-style-keep-coding">保留编码指令</FieldLabel>
            </Field>
            <FormField
              label="风格内容"
              htmlFor="output-style-body"
              error={errors.body?.message}
              errorId="output-style-body-error"
              disabled={disabled}
              className="gap-1.5"
            >
              <Controller
                control={control}
                name="body"
                render={({ field }) => (
                  <SourceEditor
                    id="output-style-body"
                    value={field.value}
                    language="markdown"
                    aria-label="风格内容"
                    aria-invalid={Boolean(errors.body)}
                    aria-describedby={errors.body ? 'output-style-body-error' : undefined}
                    disabled={disabled}
                    onChange={field.onChange}
                    onBlur={field.onBlur}
                    className="min-h-64"
                  />
                )}
              />
            </FormField>
          </FieldGroup>
        </form>
      ) : (
        <EmptyState
          variant="idle"
          scale="panel"
          icon={<Sparkles className="size-5" aria-hidden="true" />}
          title="选择左侧风格查看或编辑"
          description="启用后会替换专家默认的输出风格。"
          action={
            canWrite ? (
              <Button
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => guard({ type: 'create' })}
              >
                <Plus data-icon="inline-start" aria-hidden="true" /> 新建风格
              </Button>
            ) : undefined
          }
        />
      )}

      <ConfirmDialog
        open={confirming !== null}
        onClose={switchGuard.cancel}
        title={confirming?.type === 'delete' ? '放弃修改并删除？' : '放弃未保存的修改？'}
        description={
          confirming?.type === 'delete'
            ? `「${current?.slug ?? ''}」还有未保存的内容，继续会放弃这些修改，并进入删除确认。`
            : `「${current?.slug ?? '新建风格'}」还有未保存的内容，继续后会丢失。`
        }
        confirmLabel="放弃并继续"
        confirmDisabled={disabled}
        onConfirm={async () => {
          if (canWrite) await switchGuard.confirm();
        }}
      />

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => {
          if (!pending) setDeleting(null);
        }}
        title="删除输出风格"
        description={`将删除「${deleting ?? ''}」，此操作不可撤销。`}
        confirmDisabled={disabled}
        onConfirm={async () => {
          if (!canWrite || !deleting) return;
          await remove.mutateAsync(deleting);
          toastSuccess('输出风格已删除');
          setSelected(null);
          setCreating(false);
          reset(EMPTY_STYLE_VALUES);
        }}
      />
    </SplitSidebarLayout>
  );
}
