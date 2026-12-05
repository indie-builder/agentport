import {
  type ConversationSummary,
  type CreateMemoryReviewInput,
  INDEX_FILE_NAME,
  type MemoryReview,
  type MemoryReviewTarget,
  memoryFileNameSchema,
  slugSchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { MessageSquare, X } from 'lucide-react';
import { useRef, useState } from 'react';
import type { UseFormReturn } from 'react-hook-form';
import { z } from 'zod';
import type { AgentSummary } from '../../lib/api.js';
import {
  agentMemoryQuery,
  agentRulesQuery,
  useAgentsTruncated,
  useCreateMemoryReview,
  usePersonalConversations,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { AgentPicker } from '../agent/agent-picker.js';
import { FilterSelect } from '../filter-select.js';
import { FormDialog, FormField, SelectField, TextareaField } from '../form-dialog.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { buttonVariants } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Field, FieldError, FieldTitle } from '../ui/field.js';

const MAX_INSTR = 4000;
const MAX_SRC = 10;
const NEW_KEY = '__new__';
const TARGET_OPTS = [
  { value: 'personal', label: '个人记忆' },
  { value: 'agent_memory', label: '专家记忆' },
  { value: 'agent_rule', label: '专家规则' },
] as const;

const mdName = (v: string) => {
  const t = v.trim();
  return t.endsWith('.md') ? t : `${t}.md`;
};
const fmtTimeout = (ms: number) =>
  ms % 60_000 === 0 ? `${ms / 60_000} 分钟` : `${Math.round(ms / 1000)} 秒`;
const ensureOpt = (list: { value: string; label: string }[], cur: string) =>
  list.some((o) => o.value === cur) ? list : [{ value: cur, label: cur }, ...list];

const createSchema = z
  .object({
    modelAgentId: z.string().min(1, '选择执行专家。'),
    targetKind: z.enum(['personal', 'agent_memory', 'agent_rule']),
    targetAgentId: z.string(),
    ruleChoice: z.string(),
    newRuleSlug: z.string(),
    memoryChoice: z.string(),
    newMemoryName: z.string(),
    sourceExpertId: z.string(),
    sources: z
      .array(z.object({ conversationId: z.string(), title: z.string(), agentId: z.string() }))
      .min(1, '至少选择一段来源会话。')
      .max(MAX_SRC, `最多选择 ${MAX_SRC} 段来源会话。`),
    instruction: z.string().max(MAX_INSTR, `最多 ${MAX_INSTR} 个字符，请精简后再提交。`),
  })
  .superRefine((v, ctx) => {
    const add = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if (v.targetKind !== 'personal' && !v.targetAgentId) add('targetAgentId', '选择目标专家。');
    if (v.targetKind === 'agent_rule') {
      const slug = v.ruleChoice === NEW_KEY ? v.newRuleSlug.trim() : v.ruleChoice;
      const r = slug ? slugSchema.safeParse(slug) : null;
      if (!slug) add('newRuleSlug', '选择已有规则或填写新规则 slug。');
      else if (r && !r.success)
        add('newRuleSlug', `规则 slug ${r.error.issues[0]?.message ?? '格式不正确'}。`);
    }
    if (v.targetKind === 'agent_memory') {
      const raw = v.memoryChoice === NEW_KEY ? v.newMemoryName : v.memoryChoice;
      const r = raw.trim() ? memoryFileNameSchema.safeParse(mdName(raw)) : null;
      if (v.memoryChoice === NEW_KEY && !v.newMemoryName.trim())
        add('newMemoryName', '填写新主题文件名。');
      else if (r && !r.success)
        add('newMemoryName', r.error.issues[0]?.message ?? '记忆文件名格式不正确');
    }
  });

type CreateValues = z.infer<typeof createSchema>;
type CreateForm = UseFormReturn<CreateValues, unknown, CreateValues>;
type CreateProps = {
  agents: AgentSummary[];
  defaultAgentId: string | null;
  seed: MemoryReview | null;
  canUseAgents: boolean;
  canUseMem: boolean;
  canUseRule: boolean;
  canReadMem: boolean;
  canReadRule: boolean;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
};

function CreateFields({
  form,
  pending,
  p,
}: {
  form: CreateForm;
  pending: boolean;
  p: CreateProps;
}) {
  const v = form.watch();
  const convs = usePersonalConversations(v.sourceExpertId || null);
  const rules = useQuery({
    ...agentRulesQuery(v.targetAgentId),
    enabled: v.targetKind === 'agent_rule' && Boolean(v.targetAgentId) && p.canReadRule,
  });
  const memory = useQuery({
    ...agentMemoryQuery(v.targetAgentId),
    enabled: v.targetKind === 'agent_memory' && Boolean(v.targetAgentId) && p.canReadMem,
  });
  const truncated = useAgentsTruncated().data ?? false;
  const enabled = p.agents.filter((a) => a.enabled);
  const agentOpts = enabled.map((a) => ({ value: a.id, label: a.name, agent: a }));
  const targetOpts = TARGET_OPTS.filter(
    (o) => o.value === 'personal' || (o.value === 'agent_memory' ? p.canUseMem : p.canUseRule),
  );
  const ruleOpts = ensureOpt(
    [
      ...(rules.data ?? []).map((r) => ({ value: r.slug, label: r.slug })),
      { value: NEW_KEY, label: '新规则…' },
    ],
    v.ruleChoice,
  );
  const memOpts = ensureOpt(
    [
      ...[
        INDEX_FILE_NAME,
        ...(memory.data?.files ?? []).map((f) => f.name).filter((n) => n !== INDEX_FILE_NAME),
      ].map((n) => ({ value: n, label: n })),
      { value: NEW_KEY, label: '新主题…' },
    ],
    v.memoryChoice,
  );
  const modelAgent = p.agents.find((a) => a.id === v.modelAgentId);
  const srcErr = form.formState.errors.sources?.message;

  const setSources = (next: CreateValues['sources']) =>
    form.setValue('sources', next, { shouldDirty: true });
  const toggle = (c: ConversationSummary) => {
    form.clearErrors('sources');
    const cur = form.getValues('sources');
    if (cur.some((s) => s.conversationId === c.id))
      return setSources(cur.filter((s) => s.conversationId !== c.id));
    if (cur.length >= MAX_SRC)
      return form.setError('sources', { message: `最多选择 ${MAX_SRC} 段来源会话。` });
    setSources([...cur, { conversationId: c.id, title: c.title, agentId: c.agentId }]);
  };
  const agentField = (
    name: 'modelAgentId' | 'targetAgentId',
    label: string,
    disabled: boolean,
    onChange?: () => void,
  ) => (
    <FormField control={form.control} name={name} label={label} disabled={disabled}>
      {(field, { id, invalid, describedBy }) => (
        <AgentPicker
          triggerVariant="field"
          agent={enabled.find((a) => a.id === field.value) ?? null}
          agentId={field.value}
          agentOptions={agentOpts}
          truncated={truncated}
          placeholder="选择专家"
          triggerId={id}
          triggerAriaLabel={label}
          triggerClassName="w-full"
          disabled={disabled}
          ariaInvalid={invalid || undefined}
          ariaDescribedby={describedBy}
          onSwitchAgent={(n) => {
            field.onChange(n);
            form.clearErrors(name);
            onChange?.();
          }}
        />
      )}
    </FormField>
  );

  return (
    <>
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <FieldTitle id="memory-review-sources-label">来源会话</FieldTitle>
          <span className="text-xs text-muted-foreground">
            已选 {v.sources.length} / {MAX_SRC}
          </span>
        </div>
        <FilterSelect
          value={v.sourceExpertId}
          options={agentOpts}
          label="来源专家"
          className="w-full sm:w-56"
          onValueChange={(n) => {
            if (n !== v.sourceExpertId) {
              form.setValue('sourceExpertId', n, { shouldDirty: true });
              setSources([]);
              form.clearErrors('sources');
            }
          }}
        />
        {v.sources.length > 0 && (
          <ul aria-label="已选来源会话" className="flex flex-wrap gap-1.5">
            {v.sources.map((s) => {
              const name = p.agents.find((a) => a.id === s.agentId)?.name ?? s.agentId;
              return (
                <li
                  key={s.conversationId}
                  className="inline-flex max-w-full items-center gap-1 rounded-tag bg-sunken px-2 py-0.5 text-xs text-fg"
                >
                  <span className="truncate" title={`${name} · ${s.title}`}>
                    {s.title || s.conversationId}
                    <span className="ml-1 text-muted-foreground">{name}</span>
                  </span>
                  <ButtonPrimitive
                    aria-label={`移除来源会话 ${s.title || s.conversationId}`}
                    disabled={pending}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-icon text-muted-foreground hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() =>
                      setSources(v.sources.filter((i) => i.conversationId !== s.conversationId))
                    }
                  >
                    <X className="size-3" aria-hidden="true" />
                  </ButtonPrimitive>
                </li>
              );
            })}
          </ul>
        )}
        <Field className="gap-1.5" data-disabled={pending} data-invalid={Boolean(srcErr)}>
          <div className="max-h-44 overflow-y-auto overscroll-contain rounded-lg border border-line">
            {convs.isPending && <LoadingState rows={3} />}
            {convs.isError && (
              <div className="p-3">
                <ErrorState error={convs.error} onRetry={() => void convs.refetch()} />
              </div>
            )}
            {convs.data?.length === 0 && (
              <EmptyState
                variant="idle"
                scale="inline"
                icon={<MessageSquare className="size-4" aria-hidden="true" />}
                title="还没有与这位专家的对话记录"
                description="先发起对话后再来整理记忆提案。"
                action={
                  <Link
                    to="/chat"
                    search={v.sourceExpertId ? { agent: v.sourceExpertId } : {}}
                    className={buttonVariants({ variant: 'link', size: 'sm' })}
                  >
                    去对话
                  </Link>
                }
              />
            )}
            {convs.data && convs.data.length > 0 && (
              <ul className="divide-y">
                {convs.data.map((c) => {
                  const checked = v.sources.some((s) => s.conversationId === c.id);
                  return (
                    <li
                      key={c.id}
                      className="flex items-center gap-2 px-3 py-2 text-sm hover:bg-hover"
                    >
                      <Checkbox
                        id={`review-src-${c.id}`}
                        checked={checked}
                        disabled={pending || (!checked && v.sources.length >= MAX_SRC)}
                        onCheckedChange={() => toggle(c)}
                      />
                      <label
                        htmlFor={`review-src-${c.id}`}
                        className="min-w-0 flex-1 cursor-pointer truncate text-fg"
                      >
                        {c.title || c.id}
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <FieldError>{srcErr}</FieldError>
        </Field>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {agentField('modelAgentId', '执行专家', pending || !p.canUseAgents)}
        <SelectField
          control={form.control}
          name="targetKind"
          label="目标"
          options={targetOpts}
          disabled={pending}
        />
      </div>
      {v.targetKind !== 'personal' && (
        <div className="grid gap-4 sm:grid-cols-2">
          {agentField('targetAgentId', '目标专家', pending, () => {
            form.setValue('ruleChoice', NEW_KEY, { shouldDirty: true });
            form.setValue('newRuleSlug', '', { shouldDirty: true });
            form.setValue('memoryChoice', INDEX_FILE_NAME, { shouldDirty: true });
            form.setValue('newMemoryName', '', { shouldDirty: true });
            form.clearErrors(['newRuleSlug', 'newMemoryName']);
          })}
          {v.targetKind === 'agent_rule' ? (
            <div className="flex flex-col gap-2">
              <SelectField
                control={form.control}
                name="ruleChoice"
                label="规则"
                options={ruleOpts}
                disabled={pending}
              />
              {v.ruleChoice === NEW_KEY && (
                <FormField
                  control={form.control}
                  name="newRuleSlug"
                  label="新规则 slug"
                  placeholder="如 memory-review"
                  mono
                  disabled={pending}
                />
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <SelectField
                control={form.control}
                name="memoryChoice"
                label="记忆文件"
                options={memOpts}
                disabled={pending}
              />
              {memory.isError && (
                <ErrorState error={memory.error} onRetry={() => void memory.refetch()} />
              )}
              {v.memoryChoice === NEW_KEY && (
                <FormField
                  control={form.control}
                  name="newMemoryName"
                  label="新主题文件名"
                  placeholder="如 deployment.md"
                  mono
                  disabled={pending}
                />
              )}
            </div>
          )}
        </div>
      )}
      <TextareaField
        control={form.control}
        name="instruction"
        label={`审核指令（可选 · ${v.instruction.length}/${MAX_INSTR}）`}
        placeholder="例如：只整理长期有效的偏好"
        rows={2}
        disabled={pending}
      />
      {modelAgent && (
        <p className="text-xs text-muted-foreground">
          将使用「{modelAgent.name}」{modelAgent.model ? `（${modelAgent.model}）` : ''}
          {modelAgent.maxBudgetUsd === undefined
            ? ''
            : `，单次预算上限 $${modelAgent.maxBudgetUsd}`}
          {modelAgent.timeoutMs === undefined ? '' : ` / 超时 ${fmtTimeout(modelAgent.timeoutMs)}`}
          ；生成结果仍需审核才会写入。
        </p>
      )}
    </>
  );
}

export function CreateReviewDialog(p: CreateProps) {
  const [defaults] = useState<CreateValues>(() => {
    const base =
      (
        p.agents.find((a) => a.enabled && a.id === p.defaultAgentId) ??
        p.agents.find((a) => a.enabled)
      )?.id ?? '';
    const t = p.seed?.target;
    const aid = !t || t.kind === 'personal' ? base : t.agentId;
    return {
      modelAgentId: p.seed?.modelAgentId ?? base,
      targetKind: t?.kind ?? 'personal',
      targetAgentId: aid,
      ruleChoice: t?.kind === 'agent_rule' ? t.slug : NEW_KEY,
      newRuleSlug: '',
      memoryChoice: t?.kind === 'agent_memory' ? t.name : INDEX_FILE_NAME,
      newMemoryName: '',
      sourceExpertId: aid,
      sources: (p.seed?.sources ?? []).map((s) => ({
        conversationId: s.conversationId,
        title: s.title,
        agentId: aid,
      })),
      instruction: '',
    };
  });
  const idem = useRef<{ fp: string; key: string } | null>(null);
  const create = useCreateMemoryReview();

  return (
    <FormDialog
      title="新建记忆提案"
      description="从历史对话提炼记忆；默认写入个人记忆，专家目标写入该专家的共享文件。"
      className="max-w-2xl"
      onClose={p.onClose}
      finalFocus={p.finalFocus}
      schema={createSchema}
      defaultValues={defaults}
      submitLabel="生成提案"
      pendingLabel="提交中…"
      submitDisabled={!p.canUseAgents}
      draft="已填写的提案配置不会保留。"
      onSubmit={async (d) => {
        if (!p.canUseAgents) return;
        const target: MemoryReviewTarget =
          d.targetKind === 'personal'
            ? { kind: 'personal' }
            : d.targetKind === 'agent_memory'
              ? {
                  kind: 'agent_memory',
                  agentId: d.targetAgentId,
                  name: d.memoryChoice === NEW_KEY ? mdName(d.newMemoryName) : d.memoryChoice,
                }
              : {
                  kind: 'agent_rule',
                  agentId: d.targetAgentId,
                  slug: d.ruleChoice === NEW_KEY ? d.newRuleSlug.trim() : d.ruleChoice,
                };
        const input: CreateMemoryReviewInput = {
          modelAgentId: d.modelAgentId,
          target,
          sources: d.sources.map((s) => ({ conversationId: s.conversationId })),
          instruction: d.instruction,
        };
        const fp = JSON.stringify(input);
        if (idem.current?.fp !== fp) idem.current = { fp, key: crypto.randomUUID() };
        await create.mutateAsync({ input, idempotencyKey: idem.current.key });
        toastSuccess('已发起记忆提案');
      }}
    >
      {(form, { pending }) => <CreateFields form={form} pending={pending} p={p} />}
    </FormDialog>
  );
}
