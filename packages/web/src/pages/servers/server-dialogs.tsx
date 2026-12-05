import * as S from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type ComponentProps, type ReactNode, useState } from 'react';
import {
  type Control,
  Controller,
  type FieldPath,
  type FieldValues,
  type UseFormReturn,
} from 'react-hook-form';
import { z } from 'zod';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { DialogShell } from '../../components/dialog-shell.js';
import { FormDialog, TextareaField } from '../../components/form-dialog.js';
import { RequiredMark } from '../../components/required-mark.js';
import * as ST from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Dialog } from '../../components/ui/dialog.js';
import * as F from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { defined } from '../../components/ui/part-class.js';
import * as Sel from '../../components/ui/select.js';
import { ToggleGroup, ToggleGroupItem } from '../../components/ui/toggle-group.js';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { fieldErrors } from '../../lib/form.js';
import * as Q from '../../lib/queries.js';
import { parsePairs } from '../../lib/resource-form.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

type Kind = S.ServerInput['kind'];
export type LastTest = { at: string; result: S.ServerTestResult };

export const APPROVAL_OPTIONS = [
  { value: 'allow', label: '允许' },
  { value: 'ask', label: '需要审批' },
  { value: 'deny', label: '禁止' },
] satisfies { value: S.ApiTool['approvalMode']; label: string }[];

export const KIND_META: Record<S.Server['kind'], { label: string; newHint: string }> = {
  stdio: { label: '本地命令', newHint: '在沙盒里启动一个 MCP 进程，例如 npx 包或本地脚本。' },
  http: { label: '远程 MCP', newHint: '直接连接一个已经实现了 MCP 协议的 HTTP 服务。' },
  generated: {
    label: 'HTTP API 转 MCP',
    newHint: '逐个声明上游 HTTP 端点，平台替你生成可调用的 MCP 工具。',
  },
  knowledge: { label: '知识库', newHint: '' },
  data_domain: { label: '数据域', newHint: '' },
};

export function detailOf(s: S.Server) {
  switch (s.kind) {
    case 'stdio':
      return [s.command, ...s.args].join(' ');
    case 'http':
      return s.url;
    case 'generated':
      return s.baseUrl;
    case 'knowledge':
      return s.config.knowledgeBaseId;
    case 'data_domain':
      return s.config.dataDomainId;
  }
}

export function ModalBox(
  p: Omit<ComponentProps<typeof DialogShell>, 'closeDisabled' | 'children' | 'footer'> & {
    onClose: () => void;
    pending?: boolean;
    onTryClose?: (close: () => void) => void;
    footer?: ReactNode | ((close: () => void, finish: (fn: () => void) => void) => ReactNode);
    children: ReactNode | ((close: () => void, finish: (fn: () => void) => void) => ReactNode);
  },
) {
  const { onClose, pending = false, onTryClose, footer, children, ...shell } = p;
  const dialog = useDialogClose(onClose);
  const close = () => (onTryClose ? onTryClose(dialog.close) : dialog.close());
  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(pending, close)}
    >
      <DialogShell
        {...shell}
        closeDisabled={pending}
        footer={typeof footer === 'function' ? footer(dialog.close, dialog.finish) : footer}
      >
        {typeof children === 'function' ? children(dialog.close, dialog.finish) : children}
      </DialogShell>
    </Dialog>
  );
}

export function SimpleSelect(p: {
  id?: string;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
  disabled?: boolean;
  ariaLabel?: string;
  describedBy?: string | undefined;
}) {
  return (
    <Sel.Select
      value={p.value}
      items={[...p.options]}
      onValueChange={(v) => v !== null && p.onChange(v)}
      {...defined({ disabled: p.disabled })}
    >
      <Sel.SelectTrigger
        className="w-full"
        {...defined({ id: p.id, 'aria-label': p.ariaLabel, 'aria-describedby': p.describedBy })}
      >
        <Sel.SelectValue />
      </Sel.SelectTrigger>
      <Sel.SelectContent>
        <Sel.SelectGroup>
          {p.options.map((o) => (
            <Sel.SelectItem key={o.value} value={o.value}>
              {o.label}
            </Sel.SelectItem>
          ))}
        </Sel.SelectGroup>
      </Sel.SelectContent>
    </Sel.Select>
  );
}

export function IdField<T extends FieldValues, N extends FieldPath<T>>(p: {
  control: Control<T>;
  name: N;
  id: string;
  label: string;
  required?: boolean;
  placeholder?: string;
  description?: ReactNode;
  mono?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  className?: string;
}) {
  return (
    <Controller
      control={p.control}
      name={p.name}
      render={({ field, fieldState }) => {
        const inv = Boolean(fieldState.error);
        const errId = `${p.id}-error`;
        const hintId = `${p.id}-hint`;
        return (
          <F.Field data-disabled={p.disabled} data-invalid={inv} className={p.className}>
            <F.FieldLabel htmlFor={p.id}>
              {p.label}
              {p.required && <RequiredMark />}
            </F.FieldLabel>
            <Input
              {...field}
              id={p.id}
              value={field.value ?? ''}
              aria-required={p.required}
              aria-invalid={inv}
              aria-describedby={inv ? errId : p.description ? hintId : undefined}
              className={p.mono ? 'font-mono text-xs' : undefined}
              {...defined({
                placeholder: p.placeholder,
                disabled: p.disabled,
                readOnly: p.readOnly,
              })}
            />
            {inv ? (
              <F.FieldError id={errId}>{fieldState.error?.message}</F.FieldError>
            ) : (
              p.description && <F.FieldDescription id={hintId}>{p.description}</F.FieldDescription>
            )}
          </F.Field>
        );
      }}
    />
  );
}

type FormVals = {
  kind: Kind | null;
  name: string;
  description: string;
  command: string;
  args: string;
  url: string;
  baseUrl: string;
  pairs: string;
};

const EMPTY_FORM: FormVals = {
  kind: null,
  name: '',
  description: '',
  command: '',
  args: '',
  url: '',
  baseUrl: '',
  pairs: '',
};
const fmtPairs = (m: Record<string, string>) =>
  Object.entries(m)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
const toInput = (v: FormVals, pairs: Record<string, string>): S.ServerInput => {
  const base = { name: v.name, description: v.description };
  if (v.kind === 'stdio')
    return {
      ...base,
      kind: 'stdio',
      command: v.command,
      args: v.args
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
      env: pairs,
    };
  return v.kind === 'http'
    ? { ...base, kind: 'http', url: v.url, headers: pairs }
    : { ...base, kind: 'generated', baseUrl: v.baseUrl, headers: pairs };
};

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
  .superRefine((v, ctx) => {
    if (!v.kind) return;
    let pairs: Record<string, string>;
    try {
      pairs = parsePairs(v.pairs, v.kind === 'stdio' ? 'env' : 'headers');
    } catch (e) {
      ctx.addIssue({
        code: 'custom',
        path: ['pairs'],
        message: e instanceof Error ? e.message : '请检查 KEY=value 格式',
      });
      return;
    }
    const parsed = S.serverInputSchema.safeParse(toInput(v, pairs));
    if (parsed.success) return;
    for (const issue of parsed.error.issues)
      ctx.addIssue({
        code: 'custom',
        path: issue.path as (string | number)[],
        message: Object.values(fieldErrors([issue]))[0] ?? issue.message,
      });
  });

const serverToForm = (s: S.Server): FormVals => {
  if (s.kind === 'knowledge' || s.kind === 'data_domain') return EMPTY_FORM;
  const base = { ...EMPTY_FORM, kind: s.kind, name: s.name, description: s.description };
  if (s.kind === 'stdio')
    return { ...base, command: s.command, args: s.args.join('\n'), pairs: fmtPairs(s.env) };
  return s.kind === 'http'
    ? { ...base, url: s.url, pairs: fmtPairs(s.headers) }
    : { ...base, baseUrl: s.baseUrl, pairs: fmtPairs(s.headers) };
};

const catalogToForm = (c: S.ConnectorCatalogItem): FormVals => ({
  ...EMPTY_FORM,
  kind: c.kind,
  name: c.slug,
  description: c.description,
  ...(c.kind === 'stdio'
    ? { command: c.command ?? '', args: (c.args ?? []).join('\n') }
    : { url: c.url ?? '' }),
});

function ServerFields(p: {
  form: UseFormReturn<FormVals>;
  creating: boolean;
  viewOnly: boolean;
  pending: boolean;
  onKind: (k: Kind) => void;
}) {
  const { form, creating, viewOnly, pending } = p;
  const kind = form.watch('kind');
  const secretHint = viewOnly
    ? '密钥只以 •••• 显示。'
    : '保存后密钥只以 •••• 返回；保持 •••• 不动即沿用原值。';
  const common = { control: form.control, disabled: pending, readOnly: viewOnly };
  return (
    <>
      {creating && (
        <F.FieldSet className="gap-2.5" disabled={pending} data-disabled={pending}>
          <F.FieldLegend variant="label" tone="muted" className="mb-2.5">
            来源类型
          </F.FieldLegend>
          <ToggleGroup
            disabled={pending}
            aria-label="来源类型"
            variant="outline"
            value={kind ? [kind] : []}
            className="grid w-full grid-cols-1 sm:grid-cols-3"
            onValueChange={(vals) => {
              const next = vals[0];
              if (next === 'stdio' || next === 'http' || next === 'generated') {
                form.setValue('kind', next, { shouldDirty: true });
                form.clearErrors();
                p.onKind(next);
              }
            }}
          >
            {(['stdio', 'http', 'generated'] as const).map((k) => (
              <ToggleGroupItem key={k} value={k} size="tile">
                <span>{KIND_META[k].label}</span>
                <span className="text-sm font-normal text-muted-foreground">
                  {KIND_META[k].newHint}
                </span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </F.FieldSet>
      )}
      {kind && (
        <>
          <IdField
            {...common}
            name="name"
            id="server-name"
            label="名称"
            required
            placeholder="filesystem"
            description="小写字母、数字、- 和 _。"
          />
          <IdField
            {...common}
            name="description"
            id="server-desc"
            label="描述"
            placeholder="一句话说明它提供什么能力"
          />
          {kind === 'stdio' ? (
            <>
              <IdField
                {...common}
                name="command"
                id="server-command"
                label="命令"
                required
                mono
                placeholder="npx"
              />
              <TextareaField
                control={form.control}
                name="args"
                label="参数（每行一个）"
                rows={2}
                mono
                disabled={pending || viewOnly}
                placeholder={'-y\n@modelcontextprotocol/server-filesystem\n/tmp'}
              />
              <TextareaField
                control={form.control}
                name="pairs"
                label="环境变量（每行 KEY=value）"
                rows={2}
                mono
                disabled={pending || viewOnly}
                placeholder="TOKEN=…"
                description={secretHint}
              />
            </>
          ) : (
            <>
              <IdField
                {...common}
                name={kind === 'http' ? 'url' : 'baseUrl'}
                id="server-url"
                label={kind === 'http' ? 'URL' : 'Base URL'}
                required
                mono
                placeholder={
                  kind === 'http' ? 'https://example.com/mcp' : 'https://api.example.com/v1'
                }
                description={
                  kind === 'http'
                    ? 'MCP 端点地址，平台直接与它通信。'
                    : '上游 API 的根地址；工具路径会拼在它后面。'
                }
              />
              <TextareaField
                control={form.control}
                name="pairs"
                label="Headers（每行 KEY=value）"
                rows={2}
                mono
                disabled={pending || viewOnly}
                placeholder="Authorization=Bearer …"
                description={secretHint}
              />
              {kind === 'generated' && !viewOnly && (
                <p className="rounded-item bg-chip p-3 text-sm text-muted-foreground">
                  保存后会直接打开工具编辑，把上游 HTTP API 的端点声明成 MCP 工具。
                </p>
              )}
            </>
          )}
        </>
      )}
    </>
  );
}

export function ServerFormDialog(p: {
  server: S.Server | null;
  initial?: S.ConnectorCatalogItem | null;
  onClose: () => void;
  onSaved: (server: S.Server, created: boolean) => void;
  getReturnFocus: () => HTMLElement | null;
  readOnly?: boolean;
}) {
  const creating = p.server === null;
  const viewOnly = Boolean(p.readOnly) && !creating;
  const defaults = p.server
    ? serverToForm(p.server)
    : p.initial
      ? catalogToForm(p.initial)
      : EMPTY_FORM;
  const create = Q.useCreateServer();
  const update = Q.useUpdateServer();
  const [baseline, setBaseline] = useState(p.server);
  const [kind, setKind] = useState<Kind | null>(defaults.kind);
  const [conflict, setConflict] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadErr, setReloadErr] = useState<string | null>(null);
  const readonlyForm = useZodForm(serverFormSchema, { defaultValues: defaults });

  if (viewOnly && p.server) {
    return (
      <ModalBox
        title={`查看「${p.server.name}」`}
        description="只读查看，不能修改或保存。"
        finalFocus={p.getReturnFocus}
        onClose={p.onClose}
        footer={(close) => (
          <div className="flex justify-end">
            <Button variant="outline" onClick={close}>
              关闭
            </Button>
          </div>
        )}
      >
        <F.FieldGroup className="gap-4">
          <ServerFields
            form={readonlyForm}
            creating={false}
            viewOnly
            pending={false}
            onKind={setKind}
          />
        </F.FieldGroup>
      </ModalBox>
    );
  }

  return (
    <FormDialog
      title={creating ? '新建连接器' : `编辑「${p.server?.name ?? ''}」`}
      description={creating ? undefined : '来源类型不可修改。'}
      finalFocus={p.getReturnFocus}
      schema={serverFormSchema}
      defaultValues={defaults}
      pending={reloading}
      submitDisabled={kind === null}
      submitLabel={creating ? '创建' : '保存更改'}
      draft="这个 Server 的修改会丢失，密钥需要重新填写。"
      onClose={p.onClose}
      onSubmit={async (v) => {
        if (!v.kind) return;
        const parsed = S.serverInputSchema.safeParse(
          toInput(v, parsePairs(v.pairs, v.kind === 'stdio' ? 'env' : 'headers')),
        );
        if (!parsed.success) return;
        try {
          const saved = baseline
            ? await update.mutateAsync({
                id: baseline.id,
                input: parsed.data,
                expectedUpdatedAt: baseline.updatedAt,
              })
            : await create.mutateAsync(parsed.data);
          toastSuccess(baseline ? 'Server 已更新' : 'Server 已创建');
          p.onSaved(saved, !baseline);
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) {
            setConflict(true);
            throw new Error('配置已被修改；当前草稿已保留，请加载最新配置后重新编辑。');
          }
          throw err;
        }
      }}
    >
      {(form, { pending }) => (
        <>
          {conflict && (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
              <p>配置已被修改，当前草稿已保留。加载最新配置会放弃此草稿。</p>
              <Button
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => {
                  setConfirmReload(true);
                  setReloadErr(null);
                }}
              >
                加载最新配置
              </Button>
            </div>
          )}
          <ConfirmDialog
            open={confirmReload}
            onClose={() => {
              if (!pending) {
                setConfirmReload(false);
                setReloadErr(null);
              }
            }}
            title="放弃草稿并加载最新配置？"
            description="当前未保存的更改会丢失。加载失败时会保留当前草稿。"
            confirmLabel="放弃并加载"
            confirmDisabled={pending}
            onError={(e) => setReloadErr(errorMessage(e))}
            onConfirm={async () => {
              if (!baseline || pending) return;
              setReloading(true);
              try {
                const latest = await api.server(baseline.id);
                if (!latest) throw new Error('该连接器已不存在，请关闭配置并刷新列表');
                setBaseline(latest);
                form.reset(serverToForm(latest));
                setConflict(false);
                setConfirmReload(false);
                setReloadErr(null);
              } finally {
                setReloading(false);
              }
            }}
          >
            {reloadErr && <F.FieldError>{reloadErr}</F.FieldError>}
          </ConfirmDialog>
          <ServerFields
            form={form}
            creating={creating}
            viewOnly={false}
            pending={pending}
            onKind={setKind}
          />
        </>
      )}
    </FormDialog>
  );
}

export function ConnectorCatalogDialog(p: {
  onClose: () => void;
  onPick: (item: S.ConnectorCatalogItem) => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const catalog = useQuery(Q.connectorCatalogQuery);
  return (
    <ModalBox
      title="连接器目录"
      description="策划清单，仅用于预填创建表单；不会自动执行任何命令。"
      finalFocus={p.getReturnFocus}
      className="max-w-2xl sm:max-w-2xl"
      onClose={p.onClose}
    >
      {(_, finish) => (
        <>
          {catalog.isPending && <ST.LoadingState rows={3} />}
          {catalog.isError && (
            <ST.ErrorState error={catalog.error} onRetry={() => void catalog.refetch()} />
          )}
          {catalog.data && (
            <ul aria-label="连接器目录" className="flex flex-col divide-y border-y">
              {catalog.data.map((item) => (
                <li key={item.slug} className="flex flex-col gap-2 py-3">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-sm font-medium text-fg">{item.name}</span>
                    <Badge variant="secondary">{item.kind === 'http' ? 'HTTP' : 'stdio'}</Badge>
                    <Button
                      variant="outline"
                      size="sm"
                      className="ml-auto"
                      onClick={() => finish(() => p.onPick(item))}
                    >
                      使用
                    </Button>
                  </div>
                  <p className="text-sm text-muted-foreground">{item.description}</p>
                  {item.kind === 'stdio' && (
                    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                      <code className="break-words font-mono text-fg">
                        {[item.command, ...(item.args ?? [])].filter(Boolean).join(' ')}
                      </code>
                      {item.envKeys?.length ? (
                        <p className="break-words font-mono">
                          需要环境变量：{item.envKeys.join('、')}
                        </p>
                      ) : null}
                      <p className="text-danger">
                        保存并测试时会在隔离沙盒中执行上述命令；仍请确认命令来源可信。
                      </p>
                    </div>
                  )}
                  <a
                    href={item.sourceUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="w-fit text-xs text-muted-foreground underline underline-offset-4 hover:text-fg"
                  >
                    来源
                  </a>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </ModalBox>
  );
}

export function DeleteServerDialog(p: {
  server: S.Server;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const remove = Q.useDeleteServer();
  const impact = Q.useServerImpact(p.server.id);
  const [typed, setTyped] = useState('');
  const bound = impact.data?.agents ?? [];
  const hidden = impact.data?.hiddenCount ?? 0;
  const total = bound.length + hidden;
  const toolCount = impact.data?.toolCount ?? 0;
  const loading = impact.isPending || impact.isFetching || !impact.isFetchedAfterMount;
  const risky = total > 0 || toolCount > 0;
  return (
    <ConfirmDialog
      open
      onClose={p.onClose}
      finalFocus={p.getReturnFocus}
      title={`删除 server「${p.server.name}」`}
      description="删除后无法恢复；绑定它的智能体会立即失去这个工具来源。"
      confirmLabel="删除"
      confirmDisabled={loading || impact.isError || (risky && typed.trim() !== p.server.name)}
      onConfirm={async () => {
        await remove.mutateAsync(p.server.id);
        toastSuccess('Server 已删除');
      }}
    >
      <div className="flex flex-col gap-4">
        <div className="rounded-item bg-danger-soft p-3">
          <p className="text-xs text-danger">影响范围</p>
          {loading ? (
            <p className="mt-1 text-sm text-muted-foreground">正在读取绑定关系…</p>
          ) : impact.isError ? (
            <p className="mt-1 text-sm text-danger">
              读取不到完整的绑定关系，暂时无法安全删除。请刷新后重试，或先到智能体页确认。
            </p>
          ) : (
            <>
              <ul className="mt-1 flex flex-col gap-0.5 text-sm text-fg">
                <li>
                  工具 <span className="font-mono tabular-nums">{toolCount}</span> 个
                  {toolCount > 0 ? '，会一并删除' : ''}
                </li>
                <li>
                  智能体 <span className="font-mono tabular-nums">{total}</span> 个
                  {total > 0 ? '，会失去这些工具' : ''}
                </li>
              </ul>
              {bound.length > 0 && (
                <ul className="mt-2 flex flex-col gap-0.5 border-t border-line pt-2 text-sm text-fg">
                  {bound.map((a) => (
                    <li key={a.id}>· {a.name}</li>
                  ))}
                </ul>
              )}
              {hidden > 0 && (
                <p className="mt-2 text-xs text-muted-foreground">
                  另有 <span className="font-mono tabular-nums">{hidden}</span> 个无权查看的智能体
                </p>
              )}
            </>
          )}
        </div>
        {bound.length > 0 && (
          <Link
            to="/agents"
            className="inline-block self-start text-xs font-medium text-fg underline decoration-line-strong underline-offset-2"
          >
            先去解绑
          </Link>
        )}
        {risky && !loading && !impact.isError && (
          <F.Field className="gap-1.5">
            <F.FieldLabel htmlFor="delete-server-confirm">
              输入 <span className="font-mono">{p.server.name}</span> 以确认
              <RequiredMark />
            </F.FieldLabel>
            <Input
              id="delete-server-confirm"
              value={typed}
              autoComplete="off"
              aria-required
              aria-describedby="delete-server-confirm-hint"
              onChange={(e) => setTyped(e.target.value)}
            />
            <F.FieldDescription id="delete-server-confirm-hint">
              名称必须完全一致；误删后绑定的智能体不会自动恢复。
            </F.FieldDescription>
          </F.Field>
        )}
      </div>
    </ConfirmDialog>
  );
}
