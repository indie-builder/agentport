import {
  type ApiTool,
  type ApiToolInput,
  apiToolApprovalModeSchema,
  apiToolParamsInSchema,
  type Server,
} from '@agentport/shared';
import { CircleAlert, Plus, Upload } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { FormDialog, FormField, RhfInput, RhfSelect } from '../../components/form-fields.js';
import { SourceEditor } from '../../components/source-editor.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import { FileInput, FileInputTrigger } from '../../components/ui/file-input.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table.js';
import { Textarea } from '../../components/ui/textarea.js';
import { errorMessage } from '../../lib/orpc.js';
import {
  useCreateTool,
  useImportOpenApi,
  usePreviewOpenApi,
  useUpdateTool,
} from '../../lib/queries.js';
import { validateToolInput } from '../../lib/resource-form.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

export const approvalOptions = [
  { value: 'allow', label: '允许' },
  { value: 'ask', label: '需要审批' },
  { value: 'deny', label: '禁止' },
] satisfies { value: ApiTool['approvalMode']; label: string }[];

interface ToolFormValues {
  name: string;
  description: string;
  method: ApiToolInput['method'];
  pathTemplate: string;
  inputSchema: string;
  paramsIn: ApiToolInput['paramsIn'];
  approvalMode: ApiToolInput['approvalMode'];
}

const blankToolForm: ToolFormValues = {
  name: '',
  description: '',
  method: 'GET',
  pathTemplate: '/',
  inputSchema: '{\n  "type": "object",\n  "properties": {}\n}',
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

const toolPayload = (v: ToolFormValues): ApiToolInput => ({
  name: v.name,
  description: v.description,
  method: v.method,
  pathTemplate: v.pathTemplate,
  inputSchema: {},
  paramsIn: v.paramsIn,
  approvalMode: v.approvalMode,
});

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
    if (!result.data) {
      for (const [key, message] of Object.entries(result.errors)) {
        ctx.addIssue({ code: 'custom', path: [key], message });
      }
    }
  });

const toolToForm = (tool: ApiTool): ToolFormValues => ({
  name: tool.name,
  description: tool.description,
  method: tool.method,
  pathTemplate: tool.pathTemplate,
  inputSchema: JSON.stringify(tool.inputSchema, null, 2),
  paramsIn: tool.paramsIn,
  approvalMode: tool.approvalMode,
});

export function ToolForm(p: {
  serverId: string;
  tool: ApiTool | null;
  disabled: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onPendingChange: (pending: boolean) => void;
  onDone: () => void;
  onCancel: () => void;
}) {
  const create = useCreateTool(p.serverId);
  const update = useUpdateTool(p.serverId);
  const { control, handleSubmit, reset, watch, formState } = useZodForm(toolFormSchema, {
    defaultValues: p.tool ? toolToForm(p.tool) : blankToolForm,
  });
  const { errors, isDirty } = formState;
  const name = watch('name');
  const formPending = create.isPending || update.isPending;
  const pending = p.disabled || formPending;

  useEffect(() => {
    p.onDirtyChange(isDirty);
  }, [isDirty, p.onDirtyChange]);
  useEffect(() => {
    p.onPendingChange(formPending);
  }, [formPending, p.onPendingChange]);
  useEffect(
    () => () => {
      p.onDirtyChange(false);
      p.onPendingChange(false);
    },
    [p.onDirtyChange, p.onPendingChange],
  );

  const submit = handleSubmit((values) => {
    if (pending) return;
    const result = validateToolInput(toolPayload(values), values.inputSchema);
    if (!result.data) return;
    if (!p.tool) {
      create.mutate(result.data, {
        onSuccess: () => {
          reset(blankToolForm);
          toastSuccess('工具已添加');
        },
        onError: toastError,
      });
    } else {
      update.mutate(
        { toolId: p.tool.id, patch: result.data },
        {
          onSuccess: () => {
            toastSuccess('工具已更新');
            p.onDone();
          },
          onError: toastError,
        },
      );
    }
  });

  return (
    <form
      className="grid gap-3 border-t pt-5 sm:grid-cols-6"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      noValidate
    >
      <div className="flex items-baseline justify-between gap-2 sm:col-span-6">
        <h3 className="text-base font-medium text-fg">
          {p.tool ? `编辑工具 ${p.tool.name}` : '添加工具'}
        </h3>
        {p.tool ? (
          <Button type="button" variant="outline" size="sm" onClick={p.onCancel} disabled={pending}>
            取消编辑
          </Button>
        ) : null}
      </div>
      <RhfInput
        control={control}
        name="name"
        id={`tool-name-${p.serverId}`}
        label="名称"
        required
        disabled={pending}
        placeholder="list-users"
        className="gap-1.5 sm:col-span-2"
      />
      <RhfSelect
        control={control}
        name="method"
        id={`tool-method-${p.serverId}`}
        label="方法"
        options={methodOptions}
        disabled={pending}
        className="gap-1.5"
      />
      <RhfInput
        control={control}
        name="pathTemplate"
        id={`tool-path-${p.serverId}`}
        label="路径"
        required
        disabled={pending}
        placeholder="/users/{id}"
        className="gap-1.5 sm:col-span-2"
      />
      <RhfSelect
        control={control}
        name="paramsIn"
        id={`tool-params-${p.serverId}`}
        label="参数位置"
        options={paramsOptions}
        disabled={pending}
        className="gap-1.5"
      />
      <RhfInput
        control={control}
        name="description"
        id={`tool-desc-${p.serverId}`}
        label="描述"
        disabled={pending}
        placeholder="告诉智能体这个工具做什么、何时用"
        className="gap-1.5 sm:col-span-5"
      />
      <FormField
        label="inputSchema (JSON)"
        htmlFor={`tool-schema-${p.serverId}`}
        disabled={pending}
        error={errors.inputSchema?.message}
        errorId={`tool-schema-error-${p.serverId}`}
        className="gap-1.5 sm:col-span-5"
      >
        <Controller
          control={control}
          name="inputSchema"
          render={({ field }) => (
            <SourceEditor
              id={`tool-schema-${p.serverId}`}
              value={field.value}
              onChange={field.onChange}
              onBlur={field.onBlur}
              language="json"
              aria-label="inputSchema (JSON)"
              aria-invalid={Boolean(errors.inputSchema)}
              aria-describedby={errors.inputSchema ? `tool-schema-error-${p.serverId}` : undefined}
              disabled={pending}
              className="min-h-40"
            />
          )}
        />
      </FormField>
      <RhfSelect
        control={control}
        name="approvalMode"
        id={`tool-approval-${p.serverId}`}
        label="审批策略"
        options={approvalOptions}
        disabled={pending}
        className="gap-1.5 sm:col-span-2"
      />
      <div className="flex items-start pt-2">
        <Button type="submit" size="sm" disabled={pending || !name}>
          {pending ? (
            '保存中…'
          ) : p.tool ? (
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

export function ImportOpenApiDialog(p: {
  server: Server;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const preview = usePreviewOpenApi(p.server.id);
  const importTools = useImportOpenApi(p.server.id);
  const [spec, setSpec] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const result = preview.data ?? null;
  const pending = importTools.isPending;
  const specId = `openapi-spec-${p.server.id}`;

  const replaceSpec = (value: string) => {
    setSpec(value);
    setSelected(new Set());
    preview.reset();
  };

  return (
    <FormDialog
      open
      onClose={p.onClose}
      title="导入 OpenAPI 接口"
      description="每个 operation 转成一个 MCP 工具，导入前可挑选需要的接口。"
      finalFocus={p.getReturnFocus}
      isSubmitting={pending}
      className="max-w-3xl sm:max-w-3xl"
      onSubmit={() => {
        if (selected.size > 0 && !pending) {
          importTools.mutate(
            { spec: spec.trim(), selectedNames: [...selected] },
            {
              onSuccess: (data) => {
                toastSuccess(`已导入 ${data.created.length} 个工具`);
                p.onClose();
              },
              onError: toastError,
            },
          );
        }
      }}
      submitLabel={`导入选中 (${selected.size})`}
      submittingLabel="导入中…"
      submitDisabled={selected.size === 0}
    >
      <div className="flex flex-col gap-5">
        <FormField
          label="OpenAPI / Swagger 文档"
          htmlFor={specId}
          disabled={pending || preview.isPending}
          description="支持 OpenAPI 3.x 与 Swagger 2.0，JSON 或 YAML。"
        >
          <Textarea
            id={specId}
            value={spec}
            disabled={pending || preview.isPending}
            rows={6}
            className="min-h-40 font-mono text-xs"
            placeholder="粘贴 JSON 或 YAML 文档内容…"
            onChange={(e) => replaceSpec(e.target.value)}
          />
        </FormField>

        <div className="flex flex-wrap items-center gap-2">
          <FileInput
            accept=".json,.yaml,.yml,application/json"
            disabled={pending || preview.isPending}
            className="contents"
            onValueChange={(files, details) => {
              details.cancel();
              if (files[0])
                files[0]
                  .text()
                  .then(replaceSpec)
                  .catch((error: unknown) => toastError(error));
            }}
          >
            <FileInputTrigger variant="outline" size="sm">
              <Upload data-icon="inline-start" aria-hidden="true" /> 选择文件
            </FileInputTrigger>
          </FileInput>
          <Button
            type="button"
            size="sm"
            disabled={!spec.trim() || preview.isPending || pending}
            aria-busy={preview.isPending}
            onClick={() => {
              const value = spec.trim();
              if (value && !preview.isPending && !pending) {
                preview.mutate(value, {
                  onSuccess: (data) => setSelected(new Set(data.tools.map((t) => t.name))),
                  onError: toastError,
                });
              }
            }}
          >
            {preview.isPending ? '解析中…' : '解析预览'}
          </Button>
        </div>

        {preview.isError ? (
          <p role="alert" className="text-sm text-danger">
            {errorMessage(preview.error)}
          </p>
        ) : null}

        {result && result.warnings.length > 0 ? (
          <ul
            aria-label="解析警告"
            className="flex flex-col gap-1 rounded-lg bg-warning-soft px-3 py-2 text-xs text-warning"
          >
            {result.warnings.map((w) => (
              <li key={w} className="flex gap-1.5">
                <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span className="break-words">{w}</span>
              </li>
            ))}
          </ul>
        ) : null}

        {result && result.tools.length === 0 ? (
          <p className="text-sm text-muted-foreground">未解析到任何接口。</p>
        ) : null}

        {result && result.tools.length > 0 ? (
          <div className="flex flex-col gap-2">
            <p className="text-sm text-muted-foreground">
              已选 {selected.size} / 共 {result.total}
            </p>
            <div className="max-h-80 overflow-y-auto rounded-lg border">
              <Table>
                <caption className="sr-only">解析出的接口</caption>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10">
                      <span className="sr-only">选择</span>
                    </TableHead>
                    <TableHead>名称</TableHead>
                    <TableHead className="w-20">方法</TableHead>
                    <TableHead>路径</TableHead>
                    <TableHead>描述</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {result.tools.map((tool) => (
                    <TableRow key={tool.name}>
                      <TableCell>
                        <Checkbox
                          className="size-3.5"
                          aria-label={`导入工具 ${tool.name}`}
                          checked={selected.has(tool.name)}
                          disabled={pending}
                          onCheckedChange={(checked) =>
                            setSelected((prev) => {
                              const next = new Set(prev);
                              if (checked) next.add(tool.name);
                              else next.delete(tool.name);
                              return next;
                            })
                          }
                        />
                      </TableCell>
                      <TableCell className="font-mono text-xs text-fg">{tool.name}</TableCell>
                      <TableCell>
                        <Badge variant="mono">
                          <span className="text-2xs">{tool.method}</span>
                        </Badge>
                      </TableCell>
                      <TableCell className="font-mono text-2xs text-muted-foreground">
                        {tool.pathTemplate}
                      </TableCell>
                      <TableCell
                        className="max-w-60 truncate text-2xs text-muted-foreground"
                        title={tool.description}
                      >
                        {tool.description || '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
        ) : null}
      </div>
    </FormDialog>
  );
}
