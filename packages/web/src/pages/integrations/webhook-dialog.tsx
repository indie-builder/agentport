import {
  type WebhookEndpointCreateResult,
  webhookDirectionSchema,
  webhookEndpointCreateInputSchema,
} from '@agentport/shared';
import { useState } from 'react';
import { Controller } from 'react-hook-form';
import { FormDialog, FormField, SelectInput } from '../../components/form-fields.js';
import { Button } from '../../components/ui/button.js';
import { FieldError, FieldGroup } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { errorMessage } from '../../lib/api.js';
import { useAgents, useCreateWebhookEndpoint } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import {
  CheckboxGroupField,
  CopyInputField,
  DIRECTION_OPTIONS,
  EVENT_OPTIONS,
  inboundWebhookUrl,
} from './shared.js';

export function WebhookDialog({ onClose }: { onClose: () => void }) {
  const create = useCreateWebhookEndpoint();
  const agents = useAgents();
  const { register, control, handleSubmit, setValue, watch, formState } = useZodForm(
    webhookEndpointCreateInputSchema,
    {
      defaultValues: {
        name: '',
        direction: 'inbound',
        agentId: undefined,
        url: undefined,
        events: [],
      },
    },
  );
  const { errors, isDirty } = formState;
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<WebhookEndpointCreateResult | null>(null);
  const pending = create.isPending && !created;
  const direction = watch('direction');
  const agentOptions = (agents.data ?? []).map((a) => ({ value: a.id, label: a.name }));

  const submit = handleSubmit(
    async (values) => {
      if (pending) return;
      setError(null);
      try {
        const input =
          values.direction === 'inbound'
            ? {
                name: values.name,
                direction: 'inbound' as const,
                ...(values.agentId ? { agentId: values.agentId } : {}),
              }
            : {
                name: values.name,
                direction: 'outbound' as const,
                ...(values.url ? { url: values.url } : {}),
                events: values.events ?? [],
              };
        const result = await create.mutateAsync(input);
        setCreated(result);
        create.reset();
        toastSuccess('端点已创建');
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    () => setError(null),
  );

  return (
    <FormDialog
      onClose={onClose}
      title={created ? '复制签名密钥' : '新建 Webhook'}
      description={
        created
          ? '密钥只显示一次，关闭后无法再次查看。'
          : '入站端点接收外部触发，出站端点推送运行事件。'
      }
      size="md"
      isDirty={!created && isDirty}
      isSubmitting={pending}
      {...(created ? {} : { onSubmit: submit })}
      submitLabel="新建 Webhook"
      submittingLabel="正在创建…"
      error={error}
      {...(created
        ? {
            footer: (controls) => (
              <div className="flex justify-end">
                <Button onClick={controls.finish}>完成</Button>
              </div>
            ),
          }
        : {})}
    >
      {created ? (
        <FieldGroup className="gap-5">
          {created.direction === 'inbound' ? (
            <CopyInputField
              id="webhook-inbound-url"
              label="入站 URL"
              value={inboundWebhookUrl(created.id)}
              copyLabel="复制 URL"
            />
          ) : null}
          <CopyInputField
            id="webhook-secret-value"
            label="签名密钥"
            value={created.secret}
            copyLabel="复制密钥"
            description="入站验签与出站签名都使用这把密钥。"
            secret
          />
        </FieldGroup>
      ) : (
        <FieldGroup className="gap-5">
          <FormField
            label="名称"
            htmlFor="webhook-name"
            required
            disabled={pending}
            error={errors.name?.message}
            errorId="webhook-name-error"
          >
            <Input
              id="webhook-name"
              autoComplete="off"
              disabled={pending}
              aria-invalid={Boolean(errors.name)}
              aria-describedby={errors.name ? 'webhook-name-error' : undefined}
              {...register('name')}
            />
          </FormField>
          <FormField label="方向" htmlFor="webhook-direction" disabled={pending}>
            <Controller
              control={control}
              name="direction"
              render={({ field }) => (
                <SelectInput
                  id="webhook-direction"
                  value={field.value}
                  options={DIRECTION_OPTIONS}
                  disabled={pending}
                  triggerRef={field.ref}
                  onBlur={field.onBlur}
                  onValueChange={(next) => {
                    const parsed = webhookDirectionSchema.safeParse(next);
                    if (!parsed.success) return;
                    field.onChange(parsed.data);
                    setValue('agentId', undefined, { shouldDirty: true });
                    setValue('url', undefined, { shouldDirty: true });
                    setValue('events', [], { shouldDirty: true });
                  }}
                />
              )}
            />
          </FormField>

          {direction === 'inbound' ? (
            <FormField
              label="专家"
              htmlFor="webhook-agent"
              required
              disabled={pending || agents.isPending}
              error={errors.agentId?.message}
              errorId="webhook-agent-error"
            >
              <Controller
                control={control}
                name="agentId"
                render={({ field }) => (
                  <SelectInput
                    id="webhook-agent"
                    value={field.value ?? ''}
                    options={agentOptions}
                    placeholder={agents.isPending ? '加载中…' : '选择专家'}
                    emptyLabel={agents.isPending ? '加载中…' : '没有可选专家'}
                    disabled={pending || agents.isPending}
                    triggerRef={field.ref}
                    onBlur={field.onBlur}
                    aria-invalid={Boolean(errors.agentId)}
                    aria-describedby={errors.agentId ? 'webhook-agent-error' : undefined}
                    onValueChange={(next) => field.onChange(next || undefined)}
                  />
                )}
              />
              {agents.isError ? <FieldError>{errorMessage(agents.error)}</FieldError> : null}
            </FormField>
          ) : (
            <>
              <FormField
                label="目标 URL"
                htmlFor="webhook-url"
                required
                disabled={pending}
                error={errors.url?.message}
                errorId="webhook-url-error"
              >
                <Controller
                  control={control}
                  name="url"
                  render={({ field }) => (
                    <Input
                      id="webhook-url"
                      type="url"
                      placeholder="https://example.com/hooks/runs"
                      autoComplete="off"
                      disabled={pending}
                      ref={field.ref}
                      name={field.name}
                      value={field.value ?? ''}
                      onBlur={field.onBlur}
                      onChange={(e) => field.onChange(e.target.value || undefined)}
                      aria-invalid={Boolean(errors.url)}
                      aria-describedby={errors.url ? 'webhook-url-error' : undefined}
                    />
                  )}
                />
              </FormField>
              <CheckboxGroupField
                control={control}
                name="events"
                idPrefix="webhook-event"
                legend="订阅事件"
                options={EVENT_OPTIONS}
                disabled={pending}
                error={errors.events?.message}
                errorId="webhook-events-error"
              />
            </>
          )}
        </FieldGroup>
      )}
    </FormDialog>
  );
}
