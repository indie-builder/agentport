import type { MemoryReview } from '@agentport/shared';
import { useEffect, useId, useRef, useState } from 'react';
import { type AgentSummary, errorMessage } from '../../../lib/api.js';
import { useCreateMemoryReview } from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import { FormDialog } from '../../form-fields.js';
import { Button } from '../../ui/button.js';
import {
  buildCreateReviewInput,
  createInitialReviewState,
  createMemoryReviewFormSchema,
  nextToggledSources,
} from './review-shared.js';
import { ReviewSourceStep } from './review-source-step.js';
import { ReviewSummaryStep } from './review-summary-step.js';
import { ReviewTargetStep } from './review-target-step.js';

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
              agents={agents}
              sourceExpertId={values.sourceExpertId}
              sources={values.sources}
              sourcesError={sourcesError}
              disabled={create.isPending}
              sourcesBoxRef={sourcesBoxRef}
              onChangeExpert={(next) => {
                if (next === values.sourceExpertId) return;
                rhf.setValue('sourceExpertId', next, { shouldDirty: true });
                rhf.setValue('sources', [], { shouldDirty: true });
                rhf.clearErrors('sources');
                rhf.clearErrors('root');
              }}
              onRemoveSource={(id) =>
                rhf.setValue(
                  'sources',
                  values.sources.filter((item) => item.conversationId !== id),
                  { shouldDirty: true },
                )
              }
              onToggleSource={(conversation) => {
                rhf.clearErrors('sources');
                rhf.clearErrors('root');
                const res = nextToggledSources(rhf.getValues('sources'), conversation);
                if ('error' in res) rhf.setError('sources', { message: res.error });
                else rhf.setValue('sources', res.next, { shouldDirty: true });
              }}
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
