import { INDEX_FILE_NAME } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import type { UseFormReturn } from 'react-hook-form';
import type { AgentSummary } from '../../../lib/api.js';
import { agentMemoryQuery, agentRulesQuery, useAgentsTruncated } from '../../../lib/queries.js';
import { AgentPicker } from '../../agent/agent-picker.js';
import { FormField, SelectInput } from '../../form-fields.js';
import { ErrorState } from '../../states.js';
import { Field, FieldError, FieldLabel } from '../../ui/field.js';
import { Input } from '../../ui/input.js';
import { Textarea } from '../../ui/textarea.js';
import {
  allTargetKindOptions,
  type CreateMemoryReviewFormValues,
  formatTimeout,
  getTargetSubError,
  getTargetSubOptions,
  INSTRUCTION_MAX_CHARS,
  NEW_MEMORY_CHOICE,
  NEW_RULE_CHOICE,
  type TargetKind,
} from './review-shared.js';

export function ReviewTargetStep({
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

  const renderPicker = (
    label: string,
    id: string,
    errId: string,
    agentId: string,
    err: string | undefined,
    off: boolean,
    onSelect: (id: string) => void,
  ) => (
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
        {renderPicker(
          '执行专家',
          'memory-review-model',
          'memory-review-model-error',
          v.modelAgentId,
          errors.modelAgentId?.message,
          disabled || !canUseAgents,
          (id) => setDirty('modelAgentId', id, ['modelAgentId']),
        )}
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
          {renderPicker(
            '目标专家',
            'memory-review-target-agent',
            'memory-review-target-error',
            v.targetAgentId,
            errors.targetAgentId?.message,
            disabled,
            (id) => {
              setDirty('targetAgentId', id, ['targetAgentId', 'newRuleSlug', 'newMemoryName']);
              resetSubfields();
            },
          )}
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

      <Field data-disabled={disabled} data-invalid={instructionError ? true : undefined}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <FieldLabel htmlFor="memory-review-instruction">审核指令（可选）</FieldLabel>
          <span
            id="memory-review-instruction-count"
            className={
              v.instruction.length > INSTRUCTION_MAX_CHARS
                ? 'text-xs text-danger'
                : 'text-xs text-muted-foreground'
            }
          >
            {v.instruction.length} / {INSTRUCTION_MAX_CHARS}
          </span>
        </div>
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
        {instructionError ? (
          <FieldError id="memory-review-instruction-error">{instructionError}</FieldError>
        ) : null}
      </Field>

      {modelAgent ? (
        <p className="text-sm text-muted-foreground">
          将使用「{modelAgent.name}」{modelAgent.model ? `（${modelAgent.model}）` : ''}
          {modelAgent.maxBudgetUsd === undefined
            ? ''
            : `，单次预算上限 $${modelAgent.maxBudgetUsd}`}
          {modelAgent.timeoutMs === undefined
            ? ''
            : ` / 超时 ${formatTimeout(modelAgent.timeoutMs)}`}
          。
        </p>
      ) : null}
    </>
  );
}
