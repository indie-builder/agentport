import { type ConversationSummary, INDEX_FILE_NAME, type MemoryReview } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { MessageSquare, X } from 'lucide-react';
import { type RefObject, useEffect, useId, useRef, useState } from 'react';
import type { UseFormReturn } from 'react-hook-form';
import { type AgentSummary, errorMessage } from '../../../lib/api.js';
import {
  agentMemoryQuery,
  agentRulesQuery,
  useAgentsTruncated,
  useCreateMemoryReview,
  usePersonalConversations,
} from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import { AgentPicker } from '../../agent/agent-picker.js';
import { FilterSelect } from '../../filter-select.js';
import { FormDialog, FormField, SelectInput } from '../../form-fields.js';
import { RecordRows } from '../../record-rows.js';
import { EmptyState, ErrorState, LoadingState } from '../../states.js';
import { Button, buttonVariants } from '../../ui/button.js';
import { Checkbox } from '../../ui/checkbox.js';
import { Field, FieldError, FieldTitle } from '../../ui/field.js';
import { Input } from '../../ui/input.js';
import { Textarea } from '../../ui/textarea.js';
import {
  allTargetKindOptions,
  buildCreateReviewInput,
  buildReviewTarget,
  type CreateMemoryReviewFormValues,
  createInitialReviewState,
  createMemoryReviewFormSchema,
  formatTimeout,
  getTargetSubError,
  getTargetSubOptions,
  INSTRUCTION_MAX_CHARS,
  MAX_SOURCES,
  NEW_MEMORY_CHOICE,
  NEW_RULE_CHOICE,
  nextToggledSources,
  type TargetKind,
  targetDisplay,
} from './review-shared.js';

function ReviewSourceStep({
  rhf,
  agents,
  disabled,
  sourcesBoxRef,
}: {
  rhf: UseFormReturn<CreateMemoryReviewFormValues>;
  agents: AgentSummary[];
  disabled: boolean;
  sourcesBoxRef: RefObject<HTMLDivElement | null>;
}) {
  const sourceExpertId = rhf.watch('sourceExpertId');
  const sources = rhf.watch('sources');
  const sourcesError = rhf.formState.errors.sources?.message;
  const conversations = usePersonalConversations(sourceExpertId || null);
  const agentOptions = agents.filter((a) => a.enabled).map((a) => ({ value: a.id, label: a.name }));

  const onChangeExpert = (next: string) => {
    if (next === sourceExpertId) return;
    rhf.setValue('sourceExpertId', next, { shouldDirty: true });
    rhf.setValue('sources', [], { shouldDirty: true });
    rhf.clearErrors('sources');
    rhf.clearErrors('root');
  };
  const onRemoveSource = (id: string) =>
    rhf.setValue(
      'sources',
      sources.filter((item) => item.conversationId !== id),
      { shouldDirty: true },
    );
  const onToggleSource = (conversation: ConversationSummary) => {
    rhf.clearErrors('sources');
    rhf.clearErrors('root');
    const res = nextToggledSources(rhf.getValues('sources'), conversation);
    if ('error' in res) rhf.setError('sources', { message: res.error });
    else rhf.setValue('sources', res.next, { shouldDirty: true });
  };

  return (
    <>
      <div>
        <h3 className="text-base font-medium text-fg">来源</h3>
        <p className="mt-0.5 text-sm text-muted-foreground">
          先选来源专家，再从该专家的本人会话中选择最多 {MAX_SOURCES} 段。
        </p>
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <FieldTitle id="memory-review-sources-label">来源会话</FieldTitle>
          <span className="text-xs text-muted-foreground">
            已选 {sources.length} / {MAX_SOURCES}
          </span>
        </div>

        <Field data-disabled={disabled}>
          <FilterSelect
            value={sourceExpertId}
            onValueChange={onChangeExpert}
            options={agentOptions}
            label="来源专家"
            className="w-full sm:w-56"
          />
        </Field>

        {sources.length > 0 ? (
          <ul aria-label="已选来源会话" className="flex flex-wrap gap-2">
            {sources.map((source) => {
              const agentName = agents.find((a) => a.id === source.agentId)?.name ?? source.agentId;
              return (
                <li
                  key={source.conversationId}
                  className="inline-flex max-w-full items-center gap-1 rounded-tag bg-sunken px-2 py-1 text-xs text-fg"
                >
                  <span className="truncate" title={`${agentName} · ${source.title}`}>
                    {source.title || source.conversationId}
                    <span className="ml-1 text-muted-foreground">{agentName}</span>
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`移除来源会话 ${source.title || source.conversationId}`}
                    disabled={disabled}
                    onClick={() => onRemoveSource(source.conversationId)}
                  >
                    <X aria-hidden="true" />
                  </Button>
                </li>
              );
            })}
          </ul>
        ) : null}

        <Field
          className="gap-1.5"
          data-disabled={disabled}
          data-invalid={sourcesError ? true : undefined}
          aria-labelledby="memory-review-sources-label"
        >
          <div
            ref={sourcesBoxRef}
            className="max-h-52 overflow-y-auto overscroll-contain rounded-lg border border-line"
            aria-invalid={sourcesError ? true : undefined}
            aria-describedby={sourcesError ? 'memory-review-sources-error' : undefined}
            tabIndex={sourcesError ? -1 : undefined}
          >
            {conversations.isPending ? <LoadingState rows={3} /> : null}
            {conversations.isError ? (
              <div className="p-3">
                <ErrorState
                  error={conversations.error}
                  onRetry={() => void conversations.refetch()}
                />
              </div>
            ) : null}
            {conversations.data ? (
              conversations.data.length === 0 ? (
                <EmptyState
                  variant="idle"
                  scale="inline"
                  icon={<MessageSquare className="size-4" aria-hidden="true" />}
                  title="还没有与这位专家的对话记录"
                  description="先发起对话后再来整理记忆提案。"
                  action={
                    <Link
                      to="/chat"
                      search={sourceExpertId ? { agent: sourceExpertId } : {}}
                      className={buttonVariants({ variant: 'link', size: 'sm' })}
                    >
                      去对话
                    </Link>
                  }
                />
              ) : (
                <ul className="divide-y">
                  {conversations.data.map((conversation) => {
                    const checked = sources.some((s) => s.conversationId === conversation.id);
                    return (
                      <li
                        key={conversation.id}
                        className="flex items-center gap-2 px-3 py-2 text-sm transition-colors duration-150 ease-out-soft hover:bg-hover"
                      >
                        <Checkbox
                          id={`memory-review-source-${conversation.id}`}
                          checked={checked}
                          disabled={disabled || (!checked && sources.length >= MAX_SOURCES)}
                          onCheckedChange={() => onToggleSource(conversation)}
                        />
                        <label
                          htmlFor={`memory-review-source-${conversation.id}`}
                          className="min-w-0 flex-1 cursor-pointer truncate text-fg"
                        >
                          {conversation.title || conversation.id}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : null}
          </div>
          {sourcesError ? (
            <FieldError id="memory-review-sources-error">{sourcesError}</FieldError>
          ) : null}
        </Field>
      </div>
    </>
  );
}

function ReviewTargetStep({
  rhf,
  agents,
  disabled,
  canUseAgents,
  canUseAgentMemoryTarget,
  canUseAgentRuleTarget,
  canReadAgentMemory,
  canReadAgentRules,
}: {
  rhf: UseFormReturn<CreateMemoryReviewFormValues>;
  agents: AgentSummary[];
  disabled: boolean;
  canUseAgents: boolean;
  canUseAgentMemoryTarget: boolean;
  canUseAgentRuleTarget: boolean;
  canReadAgentMemory: boolean;
  canReadAgentRules: boolean;
}) {
  const v = rhf.watch();
  const errors = rhf.formState.errors;
  const enabled = agents.filter((a) => a.enabled);
  const agentOptions = enabled.map((a) => ({ value: a.id, label: a.name, agent: a }));
  const truncated = useAgentsTruncated().data ?? false;
  const modelAgent = agents.find((a) => a.id === v.modelAgentId);
  const isRule = v.targetKind === 'agent_rule';

  const rules = useQuery({
    ...agentRulesQuery(v.targetAgentId),
    enabled: isRule && Boolean(v.targetAgentId) && canReadAgentRules,
  });
  const memory = useQuery({
    ...agentMemoryQuery(v.targetAgentId),
    enabled: v.targetKind === 'agent_memory' && Boolean(v.targetAgentId) && canReadAgentMemory,
  });

  const targetKindOptions = allTargetKindOptions.filter(
    (o) =>
      o.value === 'personal' ||
      (o.value === 'agent_memory' ? canUseAgentMemoryTarget : canUseAgentRuleTarget),
  );
  const subOptions = getTargetSubOptions(
    isRule,
    (rules.data ?? []).map((r) => r.slug),
    (memory.data?.files ?? []).map((f) => f.name),
    isRule ? v.ruleChoice : v.memoryChoice,
  );
  const subError = getTargetSubError(v, errors.newRuleSlug?.message, errors.newMemoryName?.message);
  const instructionError =
    v.instruction.length > INSTRUCTION_MAX_CHARS
      ? `最多 ${INSTRUCTION_MAX_CHARS} 个字符，请精简后再提交。`
      : errors.instruction?.message;

  const setDirty = <K extends keyof CreateMemoryReviewFormValues>(
    key: K,
    val: CreateMemoryReviewFormValues[K],
    clear?: (keyof CreateMemoryReviewFormValues)[],
  ) => {
    rhf.setValue(key, val as never, { shouldDirty: true });
    if (clear) {
      rhf.clearErrors(clear);
      rhf.clearErrors('root');
    }
  };
  const resetSubfields = () => {
    setDirty('ruleChoice', NEW_RULE_CHOICE);
    setDirty('newRuleSlug', '');
    setDirty('memoryChoice', INDEX_FILE_NAME);
    setDirty('newMemoryName', '');
  };

  const pickers = [
    [
      '执行专家',
      'memory-review-model',
      'memory-review-model-error',
      v.modelAgentId,
      errors.modelAgentId?.message,
      disabled || !canUseAgents,
      (id: string) => setDirty('modelAgentId', id, ['modelAgentId']),
    ],
    [
      '目标专家',
      'memory-review-target-agent',
      'memory-review-target-error',
      v.targetAgentId,
      errors.targetAgentId?.message,
      disabled,
      (id: string) => {
        setDirty('targetAgentId', id, ['targetAgentId', 'newRuleSlug', 'newMemoryName']);
        resetSubfields();
      },
    ],
  ] as const;

  const renderPicker = (p: (typeof pickers)[number]) => {
    const [label, id, errId, agentId, err, off, onSelect] = p;
    return (
      <FormField label={label} htmlFor={id} error={err} errorId={errId} disabled={off}>
        <AgentPicker
          triggerVariant="field"
          agent={enabled.find((a) => a.id === agentId) ?? null}
          agentId={agentId}
          agentOptions={agentOptions}
          truncated={truncated}
          onSwitchAgent={onSelect}
          placeholder="选择专家"
          triggerId={id}
          triggerAriaLabel={label}
          triggerClassName="w-full"
          disabled={off}
          ariaInvalid={err ? true : undefined}
          ariaDescribedby={err ? errId : undefined}
        />
      </FormField>
    );
  };

  const subField = isRule ? 'newRuleSlug' : 'newMemoryName';
  const showNewInput = isRule
    ? v.ruleChoice === NEW_RULE_CHOICE
    : v.memoryChoice === NEW_MEMORY_CHOICE;

  return (
    <>
      <div>
        <h3 className="text-base font-medium text-fg">写入目标与执行方式</h3>
        <p className="mt-0.5 text-sm text-muted-foreground">
          默认写入个人记忆；专家目标会写入该专家的共享文件。
        </p>
      </div>
      <div className="grid gap-5 sm:grid-cols-2">
        {renderPicker(pickers[0])}
        <FormField label="目标" htmlFor="memory-review-target-kind" disabled={disabled}>
          <SelectInput
            id="memory-review-target-kind"
            aria-label="目标"
            value={v.targetKind}
            options={targetKindOptions}
            disabled={disabled}
            onValueChange={(next) => {
              setDirty('targetKind', next as TargetKind);
              resetSubfields();
              rhf.clearErrors();
            }}
          />
        </FormField>
      </div>

      {v.targetKind !== 'personal' ? (
        <div className="grid gap-5 sm:grid-cols-2">
          {renderPicker(pickers[1])}
          <div className="flex flex-col gap-2">
            <FormField
              label={isRule ? '规则' : '记忆文件'}
              htmlFor={isRule ? 'memory-review-rule' : 'memory-review-memory-file'}
              disabled={disabled}
            >
              <SelectInput
                id={isRule ? 'memory-review-rule' : 'memory-review-memory-file'}
                aria-label={isRule ? '规则' : '记忆文件'}
                value={isRule ? v.ruleChoice : v.memoryChoice}
                options={subOptions}
                placeholder={isRule ? undefined : '选择记忆文件'}
                disabled={disabled}
                onValueChange={(next) =>
                  setDirty(isRule ? 'ruleChoice' : 'memoryChoice', next, [subField])
                }
              />
              {!isRule && memory.isError ? (
                <ErrorState error={memory.error} onRetry={() => void memory.refetch()} />
              ) : null}
            </FormField>
            {showNewInput ? (
              <Field data-disabled={disabled} data-invalid={subError ? true : undefined}>
                <Input
                  id={isRule ? 'memory-review-rule-slug' : 'memory-review-new-file'}
                  value={isRule ? v.newRuleSlug : v.newMemoryName}
                  aria-label={isRule ? '新规则 slug' : '新主题文件名'}
                  aria-invalid={subError ? true : undefined}
                  placeholder={
                    isRule ? '新规则 slug，如 memory-review' : '新主题文件名，如 deployment.md'
                  }
                  className="font-mono"
                  disabled={disabled}
                  onChange={(e) => setDirty(subField, e.target.value, [subField])}
                />
                {subError ? (
                  <FieldError
                    id={isRule ? 'memory-review-rule-error' : 'memory-review-memory-file-error'}
                  >
                    {subError}
                  </FieldError>
                ) : null}
              </Field>
            ) : null}
          </div>
        </div>
      ) : null}

      <FormField
        label={
          <span className="flex w-full flex-wrap items-center justify-between gap-2">
            <span>审核指令（可选）</span>
            <span
              id="memory-review-instruction-count"
              className={
                v.instruction.length > INSTRUCTION_MAX_CHARS
                  ? 'text-xs font-normal text-danger'
                  : 'text-xs font-normal text-muted-foreground'
              }
            >
              {v.instruction.length} / {INSTRUCTION_MAX_CHARS}
            </span>
          </span>
        }
        htmlFor="memory-review-instruction"
        error={instructionError}
        errorId="memory-review-instruction-error"
        disabled={disabled}
      >
        <Textarea
          id="memory-review-instruction"
          value={v.instruction}
          disabled={disabled}
          placeholder="例如：只整理长期有效的偏好"
          aria-invalid={instructionError ? true : undefined}
          aria-describedby="memory-review-instruction-count"
          onChange={(e) => {
            setDirty('instruction', e.target.value);
            rhf.clearErrors('instruction');
          }}
        />
      </FormField>

      {modelAgent ? (
        <p className="text-sm text-muted-foreground">
          {[
            `将使用「${modelAgent.name}」${modelAgent.model ? `（${modelAgent.model}）` : ''}`,
            modelAgent.maxBudgetUsd === undefined
              ? ''
              : `，单次预算上限 $${modelAgent.maxBudgetUsd}`,
            modelAgent.timeoutMs === undefined
              ? ''
              : ` / 超时 ${formatTimeout(modelAgent.timeoutMs)}`,
            '。',
          ].join('')}
        </p>
      ) : null}
    </>
  );
}

function ReviewSummaryStep({
  values,
  agents,
}: {
  values: CreateMemoryReviewFormValues;
  agents: AgentSummary[];
}) {
  const sourceAgent = agents.find((agent) => agent.id === values.sourceExpertId);
  const modelAgent = agents.find((agent) => agent.id === values.modelAgentId);
  const target = targetDisplay(buildReviewTarget(values), agents);

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h3 className="text-base font-medium text-fg">确认生成</h3>
        <p className="mt-0.5 text-sm text-muted-foreground">
          核对来源、写入目标与执行专家后再生成；生成结果仍需审核才会写入。
        </p>
      </div>
      <RecordRows
        className="text-sm [&_dd]:text-left"
        rows={[
          {
            label: '来源专家',
            value: (
              <>
                {sourceAgent?.name ?? values.sourceExpertId}
                <ul className="mt-1 flex flex-col gap-1 text-muted-foreground">
                  {values.sources.map((s) => (
                    <li key={s.conversationId} className="break-words">
                      {s.title || s.conversationId}
                    </li>
                  ))}
                </ul>
              </>
            ),
          },
          {
            label: '写入目标',
            value: (
              <>
                {target.label}
                {target.detail ? (
                  <span className="ml-1.5 text-muted-foreground">{target.detail}</span>
                ) : null}
                {target.shared ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    这是专家的共享目标，不是个人记忆。
                  </p>
                ) : null}
              </>
            ),
          },
          {
            label: '执行专家',
            value: (
              <>
                {modelAgent?.name ?? values.modelAgentId}
                {[
                  modelAgent?.model,
                  modelAgent?.maxBudgetUsd === undefined
                    ? null
                    : `单次预算上限 $${modelAgent.maxBudgetUsd}`,
                  modelAgent?.timeoutMs === undefined
                    ? null
                    : `超时 ${formatTimeout(modelAgent.timeoutMs)}`,
                ]
                  .filter(Boolean)
                  .map((meta) => (
                    <span key={meta} className="ml-1.5 text-muted-foreground">
                      {meta}
                    </span>
                  ))}
              </>
            ),
          },
          {
            label: '可选要求',
            value: values.instruction.trim() === '' ? '无' : values.instruction,
          },
        ]}
      />
    </div>
  );
}

export function CreateMemoryReviewDialog({
  agents,
  defaultAgentId,
  seed,
  canUseAgents,
  canUseAgentMemoryTarget,
  canUseAgentRuleTarget,
  canReadAgentMemory,
  canReadAgentRules,
  onClose,
  finalFocus,
}: {
  agents: AgentSummary[];
  defaultAgentId: string | null;
  seed: MemoryReview | null;
  canUseAgents: boolean;
  canUseAgentMemoryTarget: boolean;
  canUseAgentRuleTarget: boolean;
  canReadAgentMemory: boolean;
  canReadAgentRules: boolean;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const formId = useId();
  const [initial] = useState(() => createInitialReviewState(agents, defaultAgentId, seed));
  const rhf = useZodForm(createMemoryReviewFormSchema, { defaultValues: initial });
  const values = rhf.watch();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const idempotency = useRef<{ fingerprint: string; key: string } | null>(null);
  const sourcesBoxRef = useRef<HTMLDivElement>(null);
  const finishRef = useRef<(() => void) | null>(null);
  const create = useCreateMemoryReview();

  const sourcesError = rhf.formState.errors.sources?.message;
  useEffect(() => {
    if (sourcesError) sourcesBoxRef.current?.focus();
  }, [sourcesError]);

  const goNext = async () => {
    if (step === 1) {
      if (await rhf.trigger('sources')) setStep(2);
      else sourcesBoxRef.current?.focus();
    } else if (
      step === 2 &&
      (await rhf.trigger([
        'modelAgentId',
        'targetAgentId',
        'newRuleSlug',
        'newMemoryName',
        'instruction',
      ]))
    ) {
      setStep(3);
    }
  };

  const submit = rhf.handleSubmit(
    (data) => {
      if (!canUseAgents) return;
      const input = buildCreateReviewInput(data);
      const fingerprint = JSON.stringify(input);
      if (idempotency.current?.fingerprint !== fingerprint) {
        idempotency.current = { fingerprint, key: crypto.randomUUID() };
      }
      create.mutate(
        { input, idempotencyKey: idempotency.current.key },
        {
          onSuccess: () => {
            toastSuccess('已发起记忆提案');
            finishRef.current?.();
          },
          onError: (error) => rhf.setError('root', { message: errorMessage(error) }),
        },
      );
    },
    (errs) => setStep(errs.sources ? 1 : 2),
  );

  return (
    <FormDialog
      title="新建记忆提案"
      formId={formId}
      formClassName="gap-5"
      finalFocus={finalFocus}
      isDirty={rhf.formState.isDirty}
      isSubmitting={create.isPending}
      error={rhf.formState.errors.root?.message}
      onClose={onClose}
      onSubmit={() => (step < 3 ? goNext() : submit())}
      confirmDiscard={{
        title: '放弃新建的提案？',
        description: '离开后，已填写的内容不会保留。',
        closeDraft: '关闭后，已填写的内容不会保留。',
      }}
      footer={(controls) => (
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto text-xs text-muted-foreground">第 {step} / 3 步</span>
          <Button
            type="button"
            variant="outline"
            disabled={create.isPending}
            onClick={controls.close}
          >
            取消
          </Button>
          {step > 1 ? (
            <Button
              type="button"
              variant="outline"
              disabled={create.isPending}
              onClick={() => setStep(step === 3 ? 2 : 1)}
            >
              上一步
            </Button>
          ) : null}
          {step < 3 ? (
            <Button type="button" onClick={() => void goNext()}>
              下一步
            </Button>
          ) : (
            <Button
              type="submit"
              form={formId}
              disabled={create.isPending || !canUseAgents}
              aria-busy={create.isPending}
            >
              {create.isPending ? '提交中…' : '生成提案'}
            </Button>
          )}
        </div>
      )}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        if (step === 1) {
          return (
            <ReviewSourceStep
              rhf={rhf}
              agents={agents}
              disabled={create.isPending}
              sourcesBoxRef={sourcesBoxRef}
            />
          );
        }
        if (step === 2) {
          return (
            <ReviewTargetStep
              rhf={rhf}
              agents={agents}
              disabled={create.isPending}
              canUseAgents={canUseAgents}
              canUseAgentMemoryTarget={canUseAgentMemoryTarget}
              canUseAgentRuleTarget={canUseAgentRuleTarget}
              canReadAgentMemory={canReadAgentMemory}
              canReadAgentRules={canReadAgentRules}
            />
          );
        }
        return <ReviewSummaryStep values={values} agents={agents} />;
      }}
    </FormDialog>
  );
}
