import {
  type ConnectorCatalogItem,
  type Server,
  type ServerInput,
  serverInputSchema,
} from '@agentport/shared';
import { useState } from 'react';
import { z } from 'zod';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormDialog, RhfInput, RhfTextarea } from '../../components/form-fields.js';
import { Button } from '../../components/ui/button.js';
import { FieldError, FieldLegend, FieldSet } from '../../components/ui/field.js';
import { ToggleGroup, ToggleGroupItem } from '../../components/ui/toggle-group.js';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import { applyProblemToForm, fieldErrors } from '../../lib/form.js';
import { useCreateServer, useUpdateServer } from '../../lib/queries.js';
import { parsePairs } from '../../lib/resource-form.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

type Kind = ServerInput['kind'];

export const kindMeta: Record<Server['kind'], { label: string; newHint: string }> = {
  stdio: { label: '本地命令', newHint: '在沙盒里启动一个 MCP 进程，例如 npx 包或本地脚本。' },
  http: { label: '远程 MCP', newHint: '直接连接一个已经实现了 MCP 协议的 HTTP 服务。' },
  generated: {
    label: 'HTTP API 转 MCP',
    newHint: '逐个声明上游 HTTP 端点，平台替你生成可调用的 MCP 工具。',
  },
  knowledge: { label: '知识库', newHint: '' },
  data_domain: { label: '数据域', newHint: '' },
};

const creatableKinds = ['stdio', 'http', 'generated'] as const;

interface ServerFormValues {
  kind: Kind | null;
  name: string;
  description: string;
  command: string;
  args: string;
  url: string;
  baseUrl: string;
  pairs: string;
}

const emptyServerForm: ServerFormValues = {
  kind: null,
  name: '',
  description: '',
  command: '',
  args: '',
  url: '',
  baseUrl: '',
  pairs: '',
};

const formatPairs = (pairs: Record<string, string>) =>
  Object.entries(pairs)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

function buildServerInput(values: ServerFormValues, pairs: Record<string, string>): ServerInput {
  const common = { name: values.name, description: values.description };
  if (values.kind === 'stdio') {
    return {
      ...common,
      kind: 'stdio',
      command: values.command,
      args: values.args
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
      env: pairs,
    };
  }
  if (values.kind === 'http') return { ...common, kind: 'http', url: values.url, headers: pairs };
  return { ...common, kind: 'generated', baseUrl: values.baseUrl, headers: pairs };
}

const serverFormSchema = z
  .object({
    kind: z.enum(['stdio', 'http', 'generated']).nullable(),
    name: z.string(),
    description: z.string(),
    command: z.string(),
    args: z.string(),
    url: z.string(),
    baseUrl: z.string(),
    pairs: z.string(),
  })
  .superRefine((values, ctx) => {
    if (!values.kind) return;
    let pairs: Record<string, string>;
    try {
      pairs = parsePairs(values.pairs, values.kind === 'stdio' ? 'env' : 'headers');
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        path: ['pairs'],
        message: error instanceof Error ? error.message : '请检查 KEY=value 格式',
      });
      return;
    }
    const parsed = serverInputSchema.safeParse(buildServerInput(values, pairs));
    if (parsed.success) return;
    for (const issue of parsed.error.issues) {
      ctx.addIssue({
        code: 'custom',
        path: issue.path as (string | number)[],
        message: Object.values(fieldErrors([issue]))[0] ?? issue.message,
      });
    }
  });

function serverToForm(server: Server): ServerFormValues {
  if (server.kind === 'knowledge' || server.kind === 'data_domain') return emptyServerForm;
  const common = { kind: server.kind, name: server.name, description: server.description };
  if (server.kind === 'stdio') {
    return {
      ...emptyServerForm,
      ...common,
      command: server.command,
      args: server.args.join('\n'),
      pairs: formatPairs(server.env),
    };
  }
  if (server.kind === 'http')
    return { ...emptyServerForm, ...common, url: server.url, pairs: formatPairs(server.headers) };
  return {
    ...emptyServerForm,
    ...common,
    baseUrl: server.baseUrl,
    pairs: formatPairs(server.headers),
  };
}

function catalogToForm(item: ConnectorCatalogItem): ServerFormValues {
  const common = { kind: item.kind, name: item.slug, description: item.description };
  return item.kind === 'stdio'
    ? {
        ...emptyServerForm,
        ...common,
        command: item.command ?? '',
        args: (item.args ?? []).join('\n'),
      }
    : { ...emptyServerForm, ...common, url: item.url ?? '' };
}

export function ServerFormDialog(p: {
  server: Server | null;
  initial?: ConnectorCatalogItem | null;
  onClose: () => void;
  onSaved: (server: Server, created: boolean) => void;
  getReturnFocus: () => HTMLElement | null;
  readOnly?: boolean | undefined;
}) {
  const creating = p.server === null;
  const viewOnly = Boolean(p.readOnly) && !creating;
  const prefill = creating && p.initial ? catalogToForm(p.initial) : null;
  const create = useCreateServer();
  const update = useUpdateServer();
  const form = useZodForm(serverFormSchema, {
    defaultValues: p.server ? serverToForm(p.server) : (prefill ?? emptyServerForm),
  });
  const { control, handleSubmit, reset, setValue, clearErrors, watch, formState } = form;
  const { errors, isDirty } = formState;
  const kind = watch('kind');
  const [baseline, setBaseline] = useState(p.server);
  const [conflict, setConflict] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const pending = create.isPending || update.isPending || reloading;

  const reload = async () => {
    if (!baseline || pending) return;
    setReloading(true);
    try {
      const latest = await api.server(baseline.id);
      if (!latest) throw new Error('该连接器已不存在，请关闭配置并刷新列表');
      setBaseline(latest);
      reset(serverToForm(latest));
      setConflict(false);
      setConfirmReload(false);
      setReloadError(null);
    } finally {
      setReloading(false);
    }
  };

  const submit = handleSubmit((values) => {
    if (!values.kind || pending || viewOnly) return;
    const pairs = parsePairs(values.pairs, values.kind === 'stdio' ? 'env' : 'headers');
    const parsed = serverInputSchema.safeParse(buildServerInput(values, pairs));
    if (!parsed.success) return;
    if (baseline) {
      update.mutate(
        { id: baseline.id, input: parsed.data, expectedUpdatedAt: baseline.updatedAt },
        {
          onSuccess: (saved) => {
            reset(values);
            toastSuccess('Server 已更新');
            p.onSaved(saved, false);
          },
          onError: (error) => {
            applyProblemToForm(form, error);
            if (error instanceof ApiError && error.status === 409) {
              setConflict(true);
              return toastError(
                new Error('配置已被修改；当前草稿已保留，请加载最新配置后重新编辑。'),
              );
            }
            toastError(error);
          },
        },
      );
    } else {
      create.mutate(parsed.data, {
        onSuccess: (saved) => {
          reset(values);
          toastSuccess('Server 已创建');
          p.onSaved(saved, true);
        },
        onError: (error) => {
          applyProblemToForm(form, error);
          toastError(error);
        },
      });
    }
  });

  const isStdio = kind === 'stdio';
  const urlError = errors.url?.message ?? errors.baseUrl?.message;

  return (
    <FormDialog
      open
      onClose={p.onClose}
      title={
        creating
          ? '新建连接器'
          : viewOnly
            ? `查看「${p.server?.name}」`
            : `编辑「${p.server?.name}」`
      }
      {...(!creating
        ? { description: viewOnly ? '只读查看，不能修改或保存。' : '来源类型不可修改。' }
        : {})}
      formId="server-form"
      finalFocus={p.getReturnFocus}
      isDirty={isDirty}
      isSubmitting={pending}
      readOnly={viewOnly}
      submitLabel={creating ? '创建' : '保存更改'}
      submitDisabled={kind === null || (!creating && !isDirty)}
      onSubmit={submit}
      confirmDiscard={{
        closeDraft: '这个 Server 的修改会丢失，密钥需要重新填写。',
        draft: '连接器配置的修改会丢失。',
      }}
    >
      {conflict ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          <p>配置已被修改，当前草稿已保留。加载最新配置会放弃此草稿。</p>
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => {
              setConfirmReload(true);
              setReloadError(null);
            }}
          >
            加载最新配置
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirmReload}
        onClose={() => {
          if (!pending) {
            setConfirmReload(false);
            setReloadError(null);
          }
        }}
        title="放弃草稿并加载最新配置？"
        description="当前未保存的更改会丢失。加载失败时会保留当前草稿。"
        confirmLabel="放弃并加载"
        confirmDisabled={pending}
        onConfirm={reload}
        onError={(error) => setReloadError(errorMessage(error))}
      >
        {reloadError ? <FieldError>{reloadError}</FieldError> : null}
      </ConfirmDialog>
      {creating ? (
        <FieldSet className="gap-2.5" disabled={pending} data-disabled={pending}>
          <FieldLegend variant="label" tone="muted" className="mb-2.5">
            来源类型
          </FieldLegend>
          <ToggleGroup
            disabled={pending}
            aria-label="来源类型"
            variant="outline"
            value={kind ? [kind] : []}
            onValueChange={(values) => {
              const next = values[0];
              if (next === 'stdio' || next === 'http' || next === 'generated') {
                setValue('kind', next, { shouldDirty: true });
                clearErrors();
              }
            }}
            className="grid w-full grid-cols-1 sm:grid-cols-3"
          >
            {creatableKinds.map((value) => (
              <ToggleGroupItem key={value} value={value} size="tile">
                <span>{kindMeta[value].label}</span>
                <span className="text-sm font-normal text-muted-foreground">
                  {kindMeta[value].newHint}
                </span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </FieldSet>
      ) : null}

      {kind === null ? null : (
        <>
          <RhfInput
            control={control}
            name="name"
            id="server-name"
            label="名称"
            required
            disabled={pending}
            readOnly={viewOnly}
            placeholder="filesystem"
            description={errors.name ? undefined : '小写字母、数字、- 和 _。'}
          />
          <RhfInput
            control={control}
            name="description"
            id="server-desc"
            label="描述"
            disabled={pending}
            readOnly={viewOnly}
            placeholder="一句话说明它提供什么能力"
          />
          {isStdio ? (
            <>
              <RhfInput
                control={control}
                name="command"
                id="server-command"
                label="命令"
                required
                disabled={pending}
                readOnly={viewOnly}
                placeholder="npx"
                inputClassName="font-mono"
              />
              <RhfTextarea
                control={control}
                name="args"
                id="server-args"
                label="参数（每行一个）"
                disabled={pending}
                readOnly={viewOnly}
                rows={2}
                inputClassName="font-mono text-xs"
                placeholder={'-y\n@modelcontextprotocol/server-filesystem\n/tmp'}
              />
            </>
          ) : (
            <RhfInput
              control={control}
              name={kind === 'http' ? 'url' : 'baseUrl'}
              id="server-url"
              label={kind === 'http' ? 'URL' : 'Base URL'}
              required
              disabled={pending}
              readOnly={viewOnly}
              placeholder={
                kind === 'http' ? 'https://example.com/mcp' : 'https://api.example.com/v1'
              }
              inputClassName="font-mono text-xs"
              description={
                urlError
                  ? undefined
                  : kind === 'http'
                    ? 'MCP 端点地址，平台直接与它通信。'
                    : '上游 API 的根地址；工具路径会拼在它后面。'
              }
            />
          )}
          <RhfTextarea
            control={control}
            name="pairs"
            id={isStdio ? 'server-env' : 'server-headers'}
            label={isStdio ? '环境变量（每行 KEY=value）' : 'Headers（每行 KEY=value）'}
            disabled={pending}
            readOnly={viewOnly}
            rows={2}
            description={
              viewOnly
                ? '密钥只以 •••• 显示。'
                : '保存后密钥只以 •••• 返回；保持 •••• 不动即沿用原值。'
            }
            inputClassName="font-mono text-xs"
            placeholder={isStdio ? 'TOKEN=…' : 'Authorization=Bearer …'}
            data-agent-secret
          />
          {kind === 'generated' && !viewOnly ? (
            <p className="rounded-item bg-chip p-3 text-sm text-muted-foreground">
              保存后会直接打开工具编辑，把上游 HTTP API 的端点声明成 MCP 工具。
            </p>
          ) : null}
        </>
      )}
    </FormDialog>
  );
}
