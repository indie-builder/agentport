import type { ApiTool, ApiToolInput } from '@agentport/shared';
import { apiToolApprovalModeSchema, apiToolParamsInSchema } from '@agentport/shared';
import { Plus } from 'lucide-react';
import { useEffect } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { FormField, SelectInput } from '../../components/form-fields.js';
import { SourceEditor } from '../../components/source-editor.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { useCreateTool, useUpdateTool } from '../../lib/queries.js';
import { validateToolInput } from '../../lib/resource-form.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { approvalOptions } from './shared.js';

interface ToolFormValues {
  name: string;
  description: string;
  method: ApiToolInput['method'];
  pathTemplate: string;
  inputSchema: string;
  paramsIn: ApiToolInput['paramsIn'];
  approvalMode: ApiToolInput['approvalMode'];
}

const blankSchemaText = '{\n  "type": "object",\n  "properties": {}\n}';

const blankToolForm: ToolFormValues = {
  name: '',
  description: '',
  method: 'GET',
  pathTemplate: '/',
  inputSchema: blankSchemaText,
  paramsIn: 'query',
  approvalMode: 'allow',
};

const methodOptions = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => ({
  value: m,
  label: m,
}));
const paramsOptions = [
  { value: 'query', label: 'query' },
  { value: 'body', label: 'body' },
];

function toolPayload(values: ToolFormValues): ApiToolInput {
  return {
    name: values.name,
    description: values.description,
    method: values.method,
    pathTemplate: values.pathTemplate,
    inputSchema: {},
    paramsIn: values.paramsIn,
    approvalMode: values.approvalMode,
  };
}

const toolFormSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    pathTemplate: z.string(),
    inputSchema: z.string(),
    paramsIn: apiToolParamsInSchema,
    approvalMode: apiToolApprovalModeSchema,
  })
  .superRefine((values, ctx) => {
    const result = validateToolInput(toolPayload(values), values.inputSchema);
    if (result.data) return;
    for (const [key, message] of Object.entries(result.errors)) {
      ctx.addIssue({ code: 'custom', path: [key], message });
    }
  });

function toolToForm(tool: ApiTool): ToolFormValues {
  return {
    name: tool.name,
    description: tool.description,
    method: tool.method,
    pathTemplate: tool.pathTemplate,
    inputSchema: JSON.stringify(tool.inputSchema, null, 2),
    paramsIn: tool.paramsIn,
    approvalMode: tool.approvalMode,
  };
}

export function ToolForm({
  serverId,
  tool,
  disabled,
  onDirtyChange,
  onPendingChange,
  onDone,
  onCancel,
}: {
  serverId: string;
  tool: ApiTool | null;
  disabled: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onPendingChange: (pending: boolean) => void;
  onDone: () => void;
  onCancel: () => void;
}) {
  const create = useCreateTool(serverId);
  const update = useUpdateTool(serverId);
  const { register, control, handleSubmit, reset, watch, formState } = useZodForm(toolFormSchema, {
    defaultValues: tool ? toolToForm(tool) : blankToolForm,
  });
  const { errors, isDirty } = formState;
  const watched = watch();
  const formPending = create.isPending || update.isPending;
  const pending = disabled || formPending;

  useEffect(() => {
    onDirtyChange(isDirty);
  }, [isDirty, onDirtyChange]);
  useEffect(() => {
    onPendingChange(formPending);
  }, [formPending, onPendingChange]);
  useEffect(
    () => () => {
      onDirtyChange(false);
      onPendingChange(false);
    },
    [onDirtyChange, onPendingChange],
  );

  const submit = handleSubmit((values) => {
    if (pending) return;
    const result = validateToolInput(toolPayload(values), values.inputSchema);
    if (!result.data) return;
    const payload = result.data;

    if (!tool) {
      create.mutate(payload, {
        onSuccess: () => {
          reset(blankToolForm);
          toastSuccess('工具已添加');
        },
        onError: toastError,
      });
      return;
    }

    update.mutate(
      { toolId: tool.id, patch: payload },
      {
        onSuccess: () => {
          toastSuccess('工具已更新');
          onDone();
        },
        onError: toastError,
      },
    );
  });

  return (
    <form
      className="grid gap-3 border-t pt-5 sm:grid-cols-6"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      noValidate
    >
      <div className="flex items-baseline justify-between gap-2 sm:col-span-6">
        <h3 className="text-base font-medium text-fg">
          {tool ? `编辑工具 ${tool.name}` : '添加工具'}
        </h3>
        {tool ? (
          <Button type="button" variant="outline" size="sm" onClick={onCancel} disabled={pending}>
            取消编辑
          </Button>
        ) : null}
      </div>
      <FormField
        label="名称"
        htmlFor={`tool-name-${serverId}`}
        required
        disabled={pending}
        error={errors.name?.message}
        errorId={`tool-name-error-${serverId}`}
        className="gap-1.5 sm:col-span-2"
      >
        <Input
          {...register('name')}
          value={watched.name}
          disabled={pending}
          id={`tool-name-${serverId}`}
          placeholder="list-users"
          aria-required
          aria-invalid={Boolean(errors.name)}
          aria-describedby={errors.name ? `tool-name-error-${serverId}` : undefined}
        />
      </FormField>
      <FormField
        label="方法"
        htmlFor={`tool-method-${serverId}`}
        disabled={pending}
        className="gap-1.5"
      >
        <Controller
          control={control}
          name="method"
          render={({ field }) => (
            <SelectInput
              id={`tool-method-${serverId}`}
              value={field.value}
              onValueChange={field.onChange}
              options={methodOptions}
              disabled={pending}
              triggerRef={field.ref}
              onBlur={field.onBlur}
            />
          )}
        />
      </FormField>
      <FormField
        label="路径"
        htmlFor={`tool-path-${serverId}`}
        required
        disabled={pending}
        error={errors.pathTemplate?.message}
        errorId={`tool-path-error-${serverId}`}
        className="gap-1.5 sm:col-span-2"
      >
        <Input
          {...register('pathTemplate')}
          value={watched.pathTemplate}
          disabled={pending}
          id={`tool-path-${serverId}`}
          placeholder="/users/{id}"
          aria-required
          aria-invalid={Boolean(errors.pathTemplate)}
          aria-describedby={errors.pathTemplate ? `tool-path-error-${serverId}` : undefined}
        />
      </FormField>
      <FormField
        label="参数位置"
        htmlFor={`tool-params-${serverId}`}
        disabled={pending}
        className="gap-1.5"
      >
        <Controller
          control={control}
          name="paramsIn"
          render={({ field }) => (
            <SelectInput
              id={`tool-params-${serverId}`}
              value={field.value}
              onValueChange={field.onChange}
              options={paramsOptions}
              disabled={pending}
              triggerRef={field.ref}
              onBlur={field.onBlur}
            />
          )}
        />
      </FormField>
      <FormField
        label="描述"
        htmlFor={`tool-desc-${serverId}`}
        disabled={pending}
        error={errors.description?.message}
        errorId={`tool-desc-error-${serverId}`}
        className="gap-1.5 sm:col-span-5"
      >
        <Input
          {...register('description')}
          value={watched.description}
          disabled={pending}
          id={`tool-desc-${serverId}`}
          aria-invalid={Boolean(errors.description)}
          aria-describedby={errors.description ? `tool-desc-error-${serverId}` : undefined}
          placeholder="告诉智能体这个工具做什么、何时用"
        />
      </FormField>
      <FormField
        label="inputSchema (JSON)"
        htmlFor={`tool-schema-${serverId}`}
        disabled={pending}
        error={errors.inputSchema?.message}
        errorId={`tool-schema-error-${serverId}`}
        className="gap-1.5 sm:col-span-5"
      >
        <Controller
          control={control}
          name="inputSchema"
          render={({ field }) => (
            <SourceEditor
              id={`tool-schema-${serverId}`}
              value={field.value}
              onChange={field.onChange}
              onBlur={field.onBlur}
              language="json"
              aria-label="inputSchema (JSON)"
              aria-invalid={Boolean(errors.inputSchema)}
              aria-describedby={errors.inputSchema ? `tool-schema-error-${serverId}` : undefined}
              disabled={pending}
              className="min-h-40"
            />
          )}
        />
      </FormField>
      <FormField
        label="审批策略"
        htmlFor={`tool-approval-${serverId}`}
        disabled={pending}
        className="gap-1.5 sm:col-span-2"
      >
        <Controller
          control={control}
          name="approvalMode"
          render={({ field }) => (
            <SelectInput
              id={`tool-approval-${serverId}`}
              value={field.value}
              onValueChange={field.onChange}
              options={approvalOptions}
              disabled={pending}
              triggerRef={field.ref}
              onBlur={field.onBlur}
            />
          )}
        />
      </FormField>
      <div className="flex items-start pt-2">
        <Button type="submit" size="sm" disabled={pending || !watched.name}>
          {pending ? (
            '保存中…'
          ) : tool ? (
            '保存更改'
          ) : (
            <>
              <Plus /> 添加
            </>
          )}
        </Button>
      </div>
    </form>
  );
}
