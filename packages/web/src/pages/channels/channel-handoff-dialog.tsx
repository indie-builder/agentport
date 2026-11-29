import { channelHandoffInputSchema } from '@agentport/shared';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { FormDialog, FormField, SelectInput } from '../../components/form-fields.js';
import { Textarea } from '../../components/ui/textarea.js';
import { useChannelHandoff } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const handoffSchema = z.object({
  targetAgentId: z.string().min(1, '请选择目标智能体'),
  note: channelHandoffInputSchema.shape.note,
});

export function ChannelHandoffDialog({
  channelId,
  sourceRunId,
  sourceAgentId,
  agents,
  onClose,
}: {
  channelId: string;
  sourceRunId: string;
  sourceAgentId: string;
  agents: { agentId: string; name: string }[];
  onClose: () => void;
}) {
  const handoff = useChannelHandoff(channelId);
  const targets = agents.filter((agent) => agent.agentId !== sourceAgentId);
  const {
    control,
    register,
    handleSubmit,
    formState: { errors },
  } = useZodForm(handoffSchema, { defaultValues: { targetAgentId: '', note: '' } });
  const pending = handoff.isPending;
  const formId = `channel-handoff-${sourceRunId}`;
  const options = targets.map((agent) => ({ value: agent.agentId, label: agent.name }));

  return (
    <FormDialog
      title="交接运行"
      description="交接消息、上下文摘要和成果附件将发送到本频道，频道成员可见。"
      size="md"
      formId={formId}
      isSubmitting={pending}
      submitLabel="确认交接"
      submittingLabel="交接中…"
      onClose={onClose}
      onSubmit={handleSubmit(async (values) => {
        try {
          await handoff.mutateAsync({
            sourceRunId,
            targetAgentId: values.targetAgentId,
            ...(values.note ? { note: values.note } : {}),
          });
          toastSuccess('已交接');
          onClose();
        } catch (error) {
          toastError(error);
        }
      })}
    >
      <FormField
        label="目标智能体"
        htmlFor={`${formId}-target`}
        error={errors.targetAgentId?.message}
        disabled={pending}
      >
        <Controller
          control={control}
          name="targetAgentId"
          render={({ field }) => (
            <SelectInput
              id={`${formId}-target`}
              value={field.value}
              onValueChange={field.onChange}
              onBlur={field.onBlur}
              triggerRef={field.ref}
              options={options}
              placeholder="选择目标智能体"
              disabled={pending}
              aria-invalid={Boolean(errors.targetAgentId)}
              aria-describedby={errors.targetAgentId ? `${formId}-target-error` : undefined}
            />
          )}
        />
      </FormField>
      <FormField
        label="备注"
        htmlFor={`${formId}-note`}
        error={errors.note?.message}
        disabled={pending}
      >
        <Textarea
          {...register('note')}
          id={`${formId}-note`}
          rows={4}
          placeholder="交接原因或需要对方优先处理的事项"
          disabled={pending}
          aria-invalid={Boolean(errors.note)}
          aria-describedby={errors.note ? `${formId}-note-error` : undefined}
        />
      </FormField>
    </FormDialog>
  );
}
