import { ruleInputSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { FileText, Plus, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { applyProblemToForm, withFieldMessages } from '../../../lib/form.js';
import { agentRulesQuery, useDeleteAgentRule, useWriteAgentRule } from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useEditStateNotify } from '../../../lib/use-edit-state-notify.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import { ConfirmDialog } from '../../confirm-dialog.js';
import { FormField } from '../../form-fields.js';
import { SplitSidebarLayout } from '../../list-scaffold.js';
import { SourceEditor } from '../../source-editor.js';
import { EmptyState, ErrorState, LoadingState } from '../../states.js';
import { Button } from '../../ui/button.js';
import { FieldGroup } from '../../ui/field.js';
import { Input } from '../../ui/input.js';
import { type DraftCallbacks, useSwitchGuard } from './shared.js';
import { SidebarNavList } from './sidebar-nav.js';

const ruleShape = ruleInputSchema.shape;

const ruleFormSchema = z.object({
  slug: withFieldMessages(z.string().trim(), ruleShape.slug, {
    tooSmall: '请填写规则 slug',
    tooBig: '最多 64 个字符，请精简后再保存',
  }),
  globs: withFieldMessages(z.string(), ruleShape.globs.unwrap(), {
    tooBig: '最多 1000 个字符，请精简后再保存',
  }),
  content: withFieldMessages(z.string(), ruleShape.content.unwrap(), {
    tooBig: '最多 100000 个字符，请精简后再保存',
  }),
});

type RuleFormValues = z.infer<typeof ruleFormSchema>;

const EMPTY_RULE_VALUES: RuleFormValues = { slug: '', globs: '', content: '' };

type RuleAction =
  | { type: 'open'; rule: { slug: string; content: string; globs: string } }
  | { type: 'create' }
  | { type: 'delete'; slug: string };

export function RulesPanel({
  agentId,
  canWrite = true,
  onDirtyChange,
  onPendingChange,
}: { agentId: string; canWrite?: boolean } & DraftCallbacks) {
  const rules = useQuery(agentRulesQuery(agentId));
  const [selected, setSelected] = useState<string | null>(null);
  const autoSelected = useRef(false);
  const [creating, setCreating] = useState(false);

  const form = useZodForm(ruleFormSchema, { defaultValues: EMPTY_RULE_VALUES });
  const { register, control, handleSubmit, reset, formState } = form;
  const { errors, isDirty: dirty } = formState;

  const save = useWriteAgentRule(agentId);
  const remove = useDeleteAgentRule(agentId);
  const pending = save.isPending || remove.isPending;
  const disabled = pending || !canWrite;
  const current = rules.data?.find((item) => item.slug === selected) ?? null;

  const switchGuard = useSwitchGuard<RuleAction>(dirty, pending, async (action) => {
    if (action.type === 'open') {
      setSelected(action.rule.slug);
      setCreating(false);
      reset({ slug: action.rule.slug, globs: action.rule.globs, content: action.rule.content });
      return;
    }
    if (!canWrite) return;
    if (action.type === 'create') {
      setCreating(true);
      setSelected(null);
      reset(EMPTY_RULE_VALUES);
      return;
    }
    await remove.mutateAsync(action.slug);
    toastSuccess('规则已删除');
    setSelected(null);
    setCreating(false);
    reset(EMPTY_RULE_VALUES);
  });

  const guard = (action: RuleAction): void => {
    if (action.type !== 'open' && !canWrite) return;
    switchGuard.request(action, action.type === 'delete');
  };

  useEditStateNotify(dirty, pending, onDirtyChange, onPendingChange);

  useEffect(() => {
    if (autoSelected.current || rules.data === undefined) return;
    autoSelected.current = true;
    if (selected !== null || creating) return;
    const first = rules.data[0];
    if (!first) return;
    setSelected(first.slug);
    reset({ slug: first.slug, globs: first.globs, content: first.content });
  }, [rules.data, selected, creating, reset]);

  const onSubmit = handleSubmit(
    async (values) => {
      if (disabled) return;
      const target = creating ? values.slug : selected;
      if (!target) return;
      try {
        const rule = await save.mutateAsync({ ...values, slug: target });
        setSelected(rule.slug);
        setCreating(false);
        reset({ slug: rule.slug, globs: rule.globs, content: rule.content });
        toastSuccess('规则已保存');
      } catch (error) {
        if (!applyProblemToForm(form, error)) toastError(error);
      }
    },
    (invalidErrors) => {
      if (!invalidErrors.slug && !invalidErrors.globs && invalidErrors.content) {
        document.getElementById('rule-content')?.focus();
      }
    },
  );

  if (rules.isPending) return <LoadingState rows={2} />;
  if (rules.data === undefined) {
    return <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />;
  }

  const confirming = switchGuard.pendingAction;

  return (
    <SplitSidebarLayout
      sidebar={
        <>
          <Button variant="outline" disabled={disabled} onClick={() => guard({ type: 'create' })}>
            <Plus data-icon="inline-start" /> 新建规则
          </Button>
          <SidebarNavList
            ariaLabel="项目规则"
            placeholder="选择规则"
            selected={selected}
            disabled={pending}
            items={rules.data.map((rule) => ({
              key: rule.id,
              value: rule.slug,
              label: rule.slug,
            }))}
            onSelect={(slug) => {
              const rule = rules.data.find((item) => item.slug === slug);
              if (rule) guard({ type: 'open', rule });
            }}
          />
        </>
      }
    >
      {rules.isError ? (
        <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />
      ) : null}
      {creating || current ? (
        <form className="flex min-w-0 flex-col gap-3" noValidate onSubmit={onSubmit}>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 truncate font-mono text-md font-semibold text-fg">
              {creating ? '新建规则' : current?.slug}
            </h2>
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {current ? (
                <Button
                  type="button"
                  variant="destructive"
                  size="icon"
                  aria-label={`删除规则 ${current.slug}`}
                  title={`删除规则 ${current.slug}`}
                  disabled={disabled}
                  onClick={() => guard({ type: 'delete', slug: current.slug })}
                >
                  <Trash2 aria-hidden="true" />
                </Button>
              ) : null}
              <Button type="submit" disabled={disabled || !dirty} aria-busy={save.isPending}>
                {save.isPending ? '保存中…' : '保存规则'}
              </Button>
            </div>
          </div>
          <FieldGroup>
            {creating ? (
              <FormField
                label="规则 slug"
                htmlFor="rule-slug"
                error={errors.slug?.message}
                errorId="rule-slug-error"
                disabled={disabled}
                className="gap-1.5"
              >
                <Input
                  {...register('slug')}
                  id="rule-slug"
                  placeholder="no-console"
                  className="font-mono"
                  disabled={disabled}
                  aria-invalid={Boolean(errors.slug)}
                  aria-describedby={errors.slug ? 'rule-slug-error' : undefined}
                />
              </FormField>
            ) : null}
            <FormField
              label="路径作用域（可选）"
              htmlFor="rule-globs"
              error={errors.globs?.message}
              errorId="rule-globs-error"
              disabled={disabled}
              className="gap-1.5"
            >
              <Input
                {...register('globs')}
                id="rule-globs"
                placeholder="src/**/*.ts, docs/**"
                className="font-mono"
                disabled={disabled}
                aria-invalid={Boolean(errors.globs)}
                aria-describedby={errors.globs ? 'rule-globs-error' : undefined}
              />
            </FormField>
            <FormField
              label="规则内容（Markdown）"
              htmlFor="rule-content"
              error={errors.content?.message}
              errorId="rule-content-error"
              disabled={disabled}
              className="gap-1.5"
            >
              <Controller
                control={control}
                name="content"
                render={({ field }) => (
                  <SourceEditor
                    id="rule-content"
                    value={field.value}
                    language="markdown"
                    aria-label="规则内容（Markdown）"
                    aria-invalid={Boolean(errors.content)}
                    aria-describedby={errors.content ? 'rule-content-error' : undefined}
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
          icon={<FileText className="size-5" aria-hidden="true" />}
          title="选择左侧规则查看或编辑"
          description="规则会写入 .claude/rules/，按路径作用域在运行期自动加载。"
          action={
            canWrite ? (
              <Button
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => guard({ type: 'create' })}
              >
                <Plus data-icon="inline-start" aria-hidden="true" /> 新建规则
              </Button>
            ) : undefined
          }
        />
      )}

      <ConfirmDialog
        open={confirming !== null}
        onClose={switchGuard.cancel}
        title={
          confirming?.type === 'delete'
            ? dirty
              ? '放弃修改并删除？'
              : '删除规则？'
            : '放弃未保存的修改？'
        }
        description={
          confirming?.type === 'delete'
            ? dirty
              ? `「${current?.slug ?? ''}」还有未保存的内容，继续会放弃这些修改并删除该规则，此操作不可撤销。`
              : `将删除「${current?.slug ?? ''}」，此操作不可撤销。`
            : `「${current?.slug ?? '新建规则'}」还有未保存的内容，继续后会丢失。`
        }
        confirmLabel={
          confirming?.type === 'delete' && !dirty
            ? '删除'
            : confirming?.type === 'delete'
              ? '放弃并删除'
              : '放弃并继续'
        }
        confirmDisabled={disabled}
        onConfirm={async () => {
          if (canWrite) await switchGuard.confirm();
        }}
      />
    </SplitSidebarLayout>
  );
}
