import { type OutputStyle, outputStyleInputSchema, ruleInputSchema } from '@agentport/shared';
import { type UseQueryResult, useQuery } from '@tanstack/react-query';
import { FileText, Plus, Sparkles, Trash2 } from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { Controller, type FieldValues, type Path, type UseFormReturn } from 'react-hook-form';
import { z } from 'zod';
import { applyProblemToForm, withFieldMessages } from '../../../lib/form.js';
import {
  agentOutputStylesQuery,
  agentRulesQuery,
  useDeleteAgentOutputStyle,
  useDeleteAgentRule,
  useUnselectAgentOutputStyle,
  useWriteAgentOutputStyle,
  useWriteAgentRule,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useEditStateNotify } from '../../../lib/use-edit-state-notify.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import { ConfirmDialog } from '../../confirm-dialog.js';
import { FormField, RhfCheckbox, RhfInput } from '../../form-fields.js';
import { ActionConfirm, SplitSidebarLayout, useActionConfirm } from '../../list-scaffold.js';
import { SourceEditor } from '../../source-editor.js';
import { EmptyState, ErrorState, LoadingState } from '../../states.js';
import { Button } from '../../ui/button.js';
import { FieldGroup } from '../../ui/field.js';
import {
  type DraftCallbacks,
  type SidebarNavItem,
  SidebarNavList,
  useSwitchGuard,
} from './shared.js';

function useAutoSelectFirst<T>(
  data: readonly T[] | undefined,
  active: boolean,
  onSelect: (first: T) => void,
) {
  const done = useRef(false);
  useEffect(() => {
    if (done.current || data === undefined) return;
    done.current = true;
    if (active && data[0]) onSelect(data[0]);
  }, [data, active, onSelect]);
}

function MarkdownSidebarPanel<TForm extends FieldValues, TItem>({
  query,
  items,
  selected,
  creating,
  currentSlug,
  pending,
  canWrite,
  dirty,
  saving,
  labels,
  emptyIcon,
  form,
  bodyName,
  bodyId,
  bodyLabel,
  extraHeaderActions,
  onCreate,
  onSelectSlug,
  onDelete,
  onSubmit,
  switchGuard,
  children,
}: {
  query: UseQueryResult<readonly TItem[]>;
  items: readonly SidebarNavItem[];
  selected: string | null;
  creating: boolean;
  currentSlug: string | undefined;
  pending: boolean;
  canWrite: boolean;
  dirty: boolean;
  saving: boolean;
  labels: {
    noun: string;
    createBtn: string;
    createTitle: string;
    ariaList: string;
    placeholder: string;
    saveBtn: string;
    emptyTitle: string;
    emptyDesc: string;
  };
  emptyIcon: ReactNode;
  form: UseFormReturn<TForm>;
  bodyName: Path<TForm>;
  bodyId: string;
  bodyLabel: string;
  extraHeaderActions?: ReactNode;
  onCreate: () => void;
  onSelectSlug: (slug: string) => void;
  onDelete: (slug: string) => void;
  onSubmit: (e: FormEvent) => void;
  switchGuard: ReturnType<typeof useSwitchGuard<{ type: string }>>;
  children: ReactNode;
}) {
  if (query.isPending) return <LoadingState rows={2} />;
  if (query.data === undefined) {
    return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  }
  const disabled = pending || !canWrite;
  const confirming = switchGuard.pendingAction;
  const bodyError = form.formState.errors[bodyName]?.message as string | undefined;

  return (
    <SplitSidebarLayout
      sidebar={
        <>
          <Button variant="outline" disabled={disabled} onClick={onCreate}>
            <Plus data-icon="inline-start" /> {labels.createBtn}
          </Button>
          <SidebarNavList
            ariaLabel={labels.ariaList}
            placeholder={labels.placeholder}
            selected={selected}
            disabled={pending}
            items={items}
            onSelect={onSelectSlug}
          />
        </>
      }
    >
      {query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : null}
      {creating || currentSlug ? (
        <form className="flex min-w-0 flex-col gap-3" noValidate onSubmit={onSubmit}>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 truncate font-mono text-md font-semibold text-fg">
              {creating ? labels.createTitle : currentSlug}
            </h2>
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {extraHeaderActions}
              {currentSlug ? (
                <Button
                  type="button"
                  variant="destructive"
                  size="icon"
                  aria-label={`删除${labels.noun} ${currentSlug}`}
                  title={`删除${labels.noun} ${currentSlug}`}
                  disabled={disabled}
                  onClick={() => onDelete(currentSlug)}
                >
                  <Trash2 aria-hidden="true" />
                </Button>
              ) : null}
              <Button type="submit" disabled={disabled || !dirty} aria-busy={saving}>
                {saving ? '保存中…' : labels.saveBtn}
              </Button>
            </div>
          </div>
          <FieldGroup>
            {children}
            <FormField
              label={bodyLabel}
              htmlFor={bodyId}
              error={bodyError}
              errorId={`${bodyId}-error`}
              disabled={disabled}
              className="gap-1.5"
            >
              <Controller
                control={form.control}
                name={bodyName}
                render={({ field }) => (
                  <SourceEditor
                    id={bodyId}
                    value={String(field.value ?? '')}
                    language="markdown"
                    aria-label={bodyLabel}
                    aria-invalid={Boolean(bodyError)}
                    aria-describedby={bodyError ? `${bodyId}-error` : undefined}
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
          icon={emptyIcon}
          title={labels.emptyTitle}
          description={labels.emptyDesc}
          action={
            canWrite ? (
              <Button variant="outline" size="sm" disabled={pending} onClick={onCreate}>
                <Plus data-icon="inline-start" aria-hidden="true" /> {labels.createBtn}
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
              : `删除${labels.noun}？`
            : '放弃未保存的修改？'
        }
        description={
          confirming?.type === 'delete'
            ? dirty
              ? `「${currentSlug ?? ''}」还有未保存的内容，继续会放弃这些修改${labels.noun === '规则' ? '并删除该规则，此操作不可撤销' : '，并进入删除确认'}。`
              : `将删除「${currentSlug ?? ''}」，此操作不可撤销。`
            : `「${currentSlug ?? labels.createTitle}」还有未保存的内容，继续后会丢失。`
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
const EMPTY_STYLE: OutputStyleFormValues = {
  slug: '',
  description: '',
  keepCodingInstructions: false,
  body: '',
};
const styleValues = (s: OutputStyle): OutputStyleFormValues => ({
  slug: s.slug,
  description: s.description,
  keepCodingInstructions: s.keepCodingInstructions,
  body: s.body,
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
  const [creating, setCreating] = useState(false);
  const form = useZodForm(outputStyleFormSchema, { defaultValues: EMPTY_STYLE });
  const save = useWriteAgentOutputStyle(agentId);
  const unselect = useUnselectAgentOutputStyle(agentId);
  const remove = useDeleteAgentOutputStyle(agentId);
  const pending = save.isPending || unselect.isPending || remove.isPending;
  const disabled = pending || !canWrite;
  const current = styles.data?.find((s) => s.slug === selected) ?? null;

  const deleting = useActionConfirm<string>(async (slug) => {
    if (!canWrite) return;
    await remove.mutateAsync(slug);
    toastSuccess('输出风格已删除');
    setSelected(null);
    setCreating(false);
    form.reset(EMPTY_STYLE);
  });

  const switchGuard = useSwitchGuard<StyleAction>(form.formState.isDirty, pending, (action) => {
    if (action.type === 'open') {
      setSelected(action.style.slug);
      setCreating(false);
      form.reset(styleValues(action.style));
    } else if (canWrite && action.type === 'create') {
      setCreating(true);
      setSelected(null);
      form.reset(EMPTY_STYLE);
    } else if (canWrite && action.type === 'delete') deleting.ask(action.slug);
  });

  useEditStateNotify(form.formState.isDirty, pending, onDirtyChange, onPendingChange);
  useAutoSelectFirst(styles.data, selected === null && !creating, (first) => {
    setSelected(first.slug);
    form.reset(styleValues(first));
  });

  const onSubmit = form.handleSubmit(
    async (values) => {
      if (disabled) return;
      const target = creating ? values.slug : selected;
      if (!target) return;
      try {
        const style = await save.mutateAsync({ ...values, slug: target });
        setSelected(style.slug);
        setCreating(false);
        form.reset(styleValues(style));
        toastSuccess('输出风格已保存');
      } catch (error) {
        if (!applyProblemToForm(form, error)) toastError(error);
      }
    },
    (errs) => {
      if (!errs.slug && !errs.description && errs.body) {
        document.getElementById('output-style-body')?.focus();
      }
    },
  );

  return (
    <>
      <MarkdownSidebarPanel
        query={styles}
        items={(styles.data ?? []).map((s) => ({
          key: s.id,
          value: s.slug,
          label: s.slug,
          trailing: s.isSelected ? (
            <span className="ml-auto shrink-0 text-2xs text-muted-foreground">已启用</span>
          ) : undefined,
        }))}
        selected={selected}
        creating={creating}
        currentSlug={current?.slug}
        pending={pending}
        canWrite={canWrite}
        dirty={form.formState.isDirty}
        saving={save.isPending}
        labels={{
          noun: '风格',
          createBtn: '新建风格',
          createTitle: '新建风格',
          ariaList: '输出风格',
          placeholder: '选择输出风格',
          saveBtn: '风格保存',
          emptyTitle: '选择左侧风格查看或编辑',
          emptyDesc: '启用后会替换专家默认的输出风格。',
        }}
        emptyIcon={<Sparkles className="size-5" aria-hidden="true" />}
        form={form}
        bodyName="body"
        bodyId="output-style-body"
        bodyLabel="风格内容"
        extraHeaderActions={
          current?.isSelected ? (
            <Button
              type="button"
              variant="outline"
              disabled={disabled}
              onClick={() =>
                unselect.mutate(current.slug, {
                  onSuccess: () => toastSuccess('已取消启用'),
                  onError: toastError,
                })
              }
            >
              取消启用
            </Button>
          ) : null
        }
        onCreate={() => canWrite && switchGuard.request({ type: 'create' })}
        onSelectSlug={(slug) => {
          const style = styles.data?.find((i) => i.slug === slug);
          if (style) switchGuard.request({ type: 'open', style });
        }}
        onDelete={(slug) => canWrite && switchGuard.request({ type: 'delete', slug })}
        onSubmit={onSubmit}
        switchGuard={switchGuard as ReturnType<typeof useSwitchGuard<{ type: string }>>}
      >
        <RhfInput
          control={form.control}
          name="slug"
          id="output-style-slug"
          label="风格 slug"
          placeholder="风格 slug，如 concise"
          inputClassName="font-mono"
          disabled={!creating || disabled}
          className="gap-1.5"
        />
        <RhfInput
          control={form.control}
          name="description"
          id="output-style-description"
          label="风格描述"
          placeholder="描述"
          disabled={disabled}
          className="gap-1.5"
        />
        <RhfCheckbox
          control={form.control}
          name="keepCodingInstructions"
          id="output-style-keep-coding"
          label="保留编码指令"
          labelVariant="default"
          disabled={disabled}
        />
      </MarkdownSidebarPanel>
      <ActionConfirm
        state={deleting}
        title="删除输出风格"
        description={(slug) => `将删除「${slug}」，此操作不可撤销。`}
      />
    </>
  );
}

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
const EMPTY_RULE: RuleFormValues = { slug: '', globs: '', content: '' };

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
  const [creating, setCreating] = useState(false);
  const form = useZodForm(ruleFormSchema, { defaultValues: EMPTY_RULE });
  const save = useWriteAgentRule(agentId);
  const remove = useDeleteAgentRule(agentId);
  const pending = save.isPending || remove.isPending;
  const disabled = pending || !canWrite;
  const current = rules.data?.find((i) => i.slug === selected) ?? null;

  const switchGuard = useSwitchGuard<RuleAction>(
    form.formState.isDirty,
    pending,
    async (action) => {
      if (action.type === 'open') {
        setSelected(action.rule.slug);
        setCreating(false);
        form.reset({
          slug: action.rule.slug,
          globs: action.rule.globs,
          content: action.rule.content,
        });
      } else if (canWrite && action.type === 'create') {
        setCreating(true);
        setSelected(null);
        form.reset(EMPTY_RULE);
      } else if (canWrite && action.type === 'delete') {
        await remove.mutateAsync(action.slug);
        toastSuccess('规则已删除');
        setSelected(null);
        setCreating(false);
        form.reset(EMPTY_RULE);
      }
    },
  );

  useEditStateNotify(form.formState.isDirty, pending, onDirtyChange, onPendingChange);
  useAutoSelectFirst(rules.data, selected === null && !creating, (first) => {
    setSelected(first.slug);
    form.reset({ slug: first.slug, globs: first.globs, content: first.content });
  });

  const onSubmit = form.handleSubmit(
    async (values) => {
      if (disabled) return;
      const target = creating ? values.slug : selected;
      if (!target) return;
      try {
        const rule = await save.mutateAsync({ ...values, slug: target });
        setSelected(rule.slug);
        setCreating(false);
        form.reset({ slug: rule.slug, globs: rule.globs, content: rule.content });
        toastSuccess('规则已保存');
      } catch (error) {
        if (!applyProblemToForm(form, error)) toastError(error);
      }
    },
    (errs) => {
      if (!errs.slug && !errs.globs && errs.content) {
        document.getElementById('rule-content')?.focus();
      }
    },
  );

  return (
    <MarkdownSidebarPanel
      query={rules}
      items={(rules.data ?? []).map((r) => ({ key: r.id, value: r.slug, label: r.slug }))}
      selected={selected}
      creating={creating}
      currentSlug={current?.slug}
      pending={pending}
      canWrite={canWrite}
      dirty={form.formState.isDirty}
      saving={save.isPending}
      labels={{
        noun: '规则',
        createBtn: '新建规则',
        createTitle: '新建规则',
        ariaList: '项目规则',
        placeholder: '选择规则',
        saveBtn: '保存规则',
        emptyTitle: '选择左侧规则查看或编辑',
        emptyDesc: '规则会写入 .claude/rules/，按路径作用域在运行期自动加载。',
      }}
      emptyIcon={<FileText className="size-5" aria-hidden="true" />}
      form={form}
      bodyName="content"
      bodyId="rule-content"
      bodyLabel="规则内容（Markdown）"
      onCreate={() => canWrite && switchGuard.request({ type: 'create' })}
      onSelectSlug={(slug) => {
        const rule = rules.data?.find((i) => i.slug === slug);
        if (rule) switchGuard.request({ type: 'open', rule });
      }}
      onDelete={(slug) => canWrite && switchGuard.request({ type: 'delete', slug }, true)}
      onSubmit={onSubmit}
      switchGuard={switchGuard as ReturnType<typeof useSwitchGuard<{ type: string }>>}
    >
      {creating ? (
        <RhfInput
          control={form.control}
          name="slug"
          id="rule-slug"
          label="规则 slug"
          placeholder="no-console"
          inputClassName="font-mono"
          disabled={disabled}
          className="gap-1.5"
        />
      ) : null}
      <RhfInput
        control={form.control}
        name="globs"
        id="rule-globs"
        label="路径作用域（可选）"
        placeholder="src/**/*.ts, docs/**"
        inputClassName="font-mono"
        disabled={disabled}
        className="gap-1.5"
      />
    </MarkdownSidebarPanel>
  );
}
