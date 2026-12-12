import { type ApiTool, apiToolApprovalModeSchema, apiToolParamsInSchema, type Server } from '@agentport/shared';
import { Toolbar, ToolbarButton } from '@ui-sdk/react/toolbar';
import * as I from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Watch } from 'react-hook-form';
import { z } from 'zod';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { DialogShell } from '../../components/dialog-shell.js';
import { FormField, SelectField } from '../../components/form-dialog.js';
import { RequiredMark } from '../../components/required-mark.js';
import { SourceEditor } from '../../components/source-editor.js';
import * as ST from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import { Dialog } from '../../components/ui/dialog.js';
import * as F from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import * as Sel from '../../components/ui/select.js';
import * as Tb from '../../components/ui/table.js';
import { guardedOpenChange, useDialogClose, useTriggerFocus } from '../../lib/dialog-guard.js';
import { useFormBlocker } from '../../lib/form.js';
import * as Q from '../../lib/queries.js';
import { validateToolInput } from '../../lib/resource-form.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { APPROVAL_OPTIONS } from './server-dialogs.js';
import { ImportOpenApiDialog, TestInvokeDialog, toggleSet } from './tool-dialogs.js';

const METHOD_OPTS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => ({ value: m, label: m }));
const PARAMS_OPTS = [
  { value: 'query', label: 'query' },
  { value: 'body', label: 'body' },
];
const TOOL_HEADS: [string, string?][] = [
  ['名称'],
  ['方法', 'w-20'],
  ['路径'],
  ['参数', 'w-20'],
  ['启用', 'w-16'],
  ['审批', 'w-28'],
];

const toolSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    pathTemplate: z.string(),
    inputSchema: z.string(),
    paramsIn: apiToolParamsInSchema,
    approvalMode: apiToolApprovalModeSchema,
  })
  .superRefine((v, ctx) => {
    const res = validateToolInput({ ...v, inputSchema: {} }, v.inputSchema);
    if (!res.data)
      for (const [k, m] of Object.entries(res.errors)) ctx.addIssue({ code: 'custom', path: [k], message: m });
  });

const BLANK_TOOL: z.infer<typeof toolSchema> = {
  name: '',
  description: '',
  method: 'GET',
  pathTemplate: '/',
  inputSchema: '{\n  "type": "object",\n  "properties": {}\n}',
  paramsIn: 'query',
  approvalMode: 'allow',
};

export function ToolEditorDialog(p: { server: Server; onClose: () => void; finalFocus: () => HTMLElement | null }) {
  const { server } = p;
  const d = useDialogClose(p.onClose);
  const tools = Q.useTools(server.id);
  const remove = Q.useDeleteTool(server.id);
  const setEnabled = Q.useSetToolEnabled(server.id);
  const batchSet = Q.useBatchSetToolsEnabled(server.id);
  const [editing, setEditing] = useState<ApiTool | null>(null);
  const [deleting, setDeleting] = useState<ApiTool | null>(null);
  const [testing, setTesting] = useState<ApiTool | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const testTrig = useTriggerFocus();
  const switching = useRef(false);
  const [formDirty, setFormDirty] = useState(false);
  const [formPending, setFormPending] = useState(false);
  const [discard, setDiscard] = useState<{ run: () => void } | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);

  const rows = tools.data ?? [];
  const selectedIds = rows.filter((t) => selected.has(t.id)).map((t) => t.id);
  const allSel = rows.length > 0 && selectedIds.length === rows.length;
  const busy = formPending || setEnabled.isPending || remove.isPending || batchRunning;
  const guarded = (run: () => void) => {
    if (busy) return;
    if (formDirty) setDiscard({ run });
    else run();
  };
  const runBatch = async (enabled: boolean) => {
    if (!selectedIds.length || batchRunning) return;
    setBatchRunning(true);
    let updated = 0;
    try {
      for (let i = 0; i < selectedIds.length; i += 200)
        updated += (await batchSet.mutateAsync({ toolIds: selectedIds.slice(i, i + 200), enabled })).updated;
      toastSuccess(`已更新 ${updated} 个工具`);
      setSelected(new Set());
    } catch (e) {
      toastError(e);
    } finally {
      setBatchRunning(false);
    }
  };
  const setTool = async (vars: { toolId: string; enabled?: boolean; approvalMode?: ApiTool['approvalMode'] }) => {
    if (switching.current || busy) return;
    switching.current = true;
    try {
      await setEnabled.mutateAsync(vars);
    } catch (e) {
      toastError(e);
    } finally {
      switching.current = false;
    }
  };

  return (
    <Dialog
      open={d.open}
      onOpenChangeComplete={d.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(busy, () => guarded(d.close))}
    >
      <DialogShell
        title={`工具定义「${server.name}」`}
        description="每个上游 HTTP 端点对应一个 MCP 工具。路径里的 {param} 必须在 inputSchema.properties 中有同名属性。"
        finalFocus={p.finalFocus}
        closeDisabled={busy}
        className="max-w-3xl sm:max-w-3xl"
      >
        <div className="flex flex-col gap-5">
          {server.kind === 'generated' && (
            <div className="flex justify-end">
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setImportOpen(true)}>
                <I.Upload data-icon="inline-start" /> 导入 OpenAPI
              </Button>
            </div>
          )}
          {tools.isPending && <ST.LoadingState rows={2} />}
          {tools.isError && <ST.ErrorState error={tools.error} onRetry={() => void tools.refetch()} />}
          {tools.data?.length === 0 && (
            <ST.EmptyState
              variant="idle"
              scale="inline"
              icon={<I.Globe />}
              title="尚未声明 HTTP 端点"
              description="在下方添加第一个端点，保存后即可被专家调用。"
            />
          )}
          {rows.length > 0 && (
            <div className="flex flex-col gap-2">
              {selectedIds.length > 0 && (
                <Toolbar aria-label="批量操作" className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground">已选 {selectedIds.length} 个</span>
                  {(
                    [
                      ['启用选中', 'outline', true, () => void runBatch(true)],
                      ['停用选中', 'outline', true, () => void runBatch(false)],
                      ['清除选择', 'ghost', false, () => setSelected(new Set())],
                    ] as const
                  ).map(([label, variant, trackBusy, onClick]) => (
                    <ToolbarButton
                      key={label}
                      className={buttonVariants({ variant, size: 'sm' })}
                      disabled={busy}
                      aria-busy={trackBusy ? batchRunning : undefined}
                      onClick={onClick}
                    >
                      {label}
                    </ToolbarButton>
                  ))}
                </Toolbar>
              )}
              <Tb.Table>
                <caption className="sr-only">生成的工具定义</caption>
                <Tb.TableHeader>
                  <Tb.TableRow>
                    <Tb.TableHead className="w-10">
                      <Checkbox
                        className="size-3.5"
                        aria-label="选择全部工具"
                        checked={allSel}
                        indeterminate={selectedIds.length > 0 && !allSel}
                        disabled={busy}
                        onCheckedChange={(c) => setSelected(c ? new Set(rows.map((t) => t.id)) : new Set())}
                      />
                    </Tb.TableHead>
                    {TOOL_HEADS.map(([h, cls]) => (
                      <Tb.TableHead key={h} className={cls}>
                        {h}
                      </Tb.TableHead>
                    ))}
                    <Tb.TableHead className="w-20">
                      <span className="sr-only">操作</span>
                    </Tb.TableHead>
                  </Tb.TableRow>
                </Tb.TableHeader>
                <Tb.TableBody>
                  {rows.map((t) => (
                    <Tb.TableRow key={t.id} className="h-14">
                      <Tb.TableCell>
                        <Checkbox
                          className="size-3.5"
                          aria-label={`选择工具 ${t.name}`}
                          checked={selected.has(t.id)}
                          disabled={busy}
                          onCheckedChange={(c) => setSelected((prev) => toggleSet(prev, t.id, c))}
                        />
                      </Tb.TableCell>
                      <Tb.TableCell>
                        <span className="font-mono text-xs text-fg">{t.name}</span>
                        {t.description && (
                          <div className="max-w-xs truncate text-2xs text-muted-foreground">{t.description}</div>
                        )}
                      </Tb.TableCell>
                      <Tb.TableCell>
                        <span className="rounded-tag bg-chip px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                          {t.method}
                        </span>
                      </Tb.TableCell>
                      <Tb.TableCell className="font-mono text-2xs text-muted-foreground">{t.pathTemplate}</Tb.TableCell>
                      <Tb.TableCell className="text-2xs text-muted-foreground">{t.paramsIn}</Tb.TableCell>
                      <Tb.TableCell>
                        <Checkbox
                          className="size-3.5"
                          aria-label={`启用工具 ${t.name}`}
                          checked={t.enabled}
                          disabled={busy}
                          onCheckedChange={(enabled) => void setTool({ toolId: t.id, enabled })}
                        />
                      </Tb.TableCell>
                      <Tb.TableCell>
                        <Sel.Select
                          value={t.approvalMode}
                          items={APPROVAL_OPTIONS}
                          disabled={editing?.id === t.id || busy}
                          onValueChange={(v) =>
                            v !== null && void setTool({ toolId: t.id, approvalMode: v as ApiTool['approvalMode'] })
                          }
                        >
                          <Sel.SelectTrigger className="w-full" aria-label={`审批策略 ${t.name}`}>
                            <Sel.SelectValue />
                          </Sel.SelectTrigger>
                          <Sel.SelectContent>
                            <Sel.SelectGroup>
                              {APPROVAL_OPTIONS.map((o) => (
                                <Sel.SelectItem key={o.value} value={o.value}>
                                  {o.label}
                                </Sel.SelectItem>
                              ))}
                            </Sel.SelectGroup>
                          </Sel.SelectContent>
                        </Sel.Select>
                      </Tb.TableCell>
                      <Tb.TableCell>
                        <div className="flex items-center gap-1">
                          {(
                            [
                              [
                                `试跑工具 ${t.name}`,
                                'ghost',
                                I.Play,
                                (e: { currentTarget: HTMLElement }) => {
                                  testTrig.track(e);
                                  setTesting(t);
                                },
                              ],
                              [`编辑工具 ${t.name}`, 'ghost', I.Pencil, () => guarded(() => setEditing(t))],
                              [
                                `删除工具 ${t.name}`,
                                'destructive',
                                I.Trash2,
                                () => !busy && !switching.current && setDeleting(t),
                              ],
                            ] as const
                          ).map(([label, variant, Icon, onClick]) => (
                            <Button
                              key={label}
                              variant={variant}
                              size="icon-sm"
                              aria-label={label}
                              disabled={busy}
                              onClick={onClick}
                            >
                              <Icon className="size-3.5" />
                            </Button>
                          ))}
                        </div>
                      </Tb.TableCell>
                    </Tb.TableRow>
                  ))}
                </Tb.TableBody>
              </Tb.Table>
            </div>
          )}
          <ToolForm
            key={editing?.id ?? 'new'}
            serverId={server.id}
            tool={editing}
            disabled={busy}
            onDirtyChange={setFormDirty}
            onPendingChange={setFormPending}
            onDone={() => setEditing(null)}
            onCancel={() => guarded(() => setEditing(null))}
          />
          <ConfirmDialog
            open={deleting !== null}
            onClose={() => setDeleting(null)}
            title={`删除工具「${deleting?.name ?? ''}」`}
            description="智能体将无法再调用该工具。此操作不可撤销。"
            onConfirm={async () => {
              if (!deleting || formPending || switching.current) return;
              await remove.mutateAsync(deleting.id);
              if (editing?.id === deleting.id) setEditing(null);
            }}
          />
          <ConfirmDialog
            open={discard !== null}
            onClose={() => setDiscard(null)}
            title="放弃未保存的更改？"
            description="关闭后这个工具的修改会丢失。"
            confirmLabel="放弃"
            onConfirm={async () => discard?.run()}
          />
          {importOpen && (
            <ImportOpenApiDialog server={server} finalFocus={p.finalFocus} onClose={() => setImportOpen(false)} />
          )}
          {testing && (
            <TestInvokeDialog
              server={server}
              tool={testing}
              finalFocus={() => testTrig.finalFocus() ?? p.finalFocus()}
              onClose={() => setTesting(null)}
            />
          )}
        </div>
      </DialogShell>
    </Dialog>
  );
}

const TOOL_TEXT_FIELDS = [
  ['name', 'name', '名称', 'list-users', true, 'sm:col-span-2'],
  ['pathTemplate', 'path', '路径', '/users/{id}', true, 'sm:col-span-2'],
  ['description', 'desc', '描述', '告诉智能体这个工具做什么、何时用', false, 'sm:col-span-5'],
] as const;

function ToolForm(p: {
  serverId: string;
  tool: ApiTool | null;
  disabled: boolean;
  onDirtyChange: (d: boolean) => void;
  onPendingChange: (p: boolean) => void;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { serverId, tool, onDirtyChange, onPendingChange } = p;
  const create = Q.useCreateTool(serverId);
  const update = Q.useUpdateTool(serverId);
  const form = useZodForm(toolSchema, {
    defaultValues: tool ? { ...tool, inputSchema: JSON.stringify(tool.inputSchema, null, 2) } : BLANK_TOOL,
  });
  const formPending = create.isPending || update.isPending;
  const pending = p.disabled || formPending;
  const dirty = form.formState.isDirty;
  const blocker = useFormBlocker(dirty, pending);
  const blockerRef = useRef(blocker);
  useEffect(() => {
    blockerRef.current = blocker;
  }, [blocker]);
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useEffect(() => onPendingChange(formPending), [formPending, onPendingChange]);
  useEffect(
    () => () => {
      onDirtyChange(false);
      onPendingChange(false);
      blockerRef.current.reset?.();
    },
    [onDirtyChange, onPendingChange],
  );

  const submit = form.handleSubmit(async (v) => {
    if (pending) return;
    const res = validateToolInput({ ...v, inputSchema: {} }, v.inputSchema);
    if (!res.data) return;
    try {
      if (tool) await update.mutateAsync({ toolId: tool.id, patch: res.data });
      else await create.mutateAsync(res.data);
      blockerRef.current.reset?.();
      toastSuccess(tool ? '工具已更新' : '工具已添加');
      if (tool) p.onDone();
      else form.reset(BLANK_TOOL);
    } catch (e) {
      toastError(e);
    }
  });

  const field = ([name, slug, label, placeholder, req, span]: (typeof TOOL_TEXT_FIELDS)[number]) => {
    const id = `tool-${slug}-${serverId}`;
    const err = form.formState.errors[name]?.message;
    return (
      <F.Field key={name} data-disabled={pending} data-invalid={Boolean(err)} className={`gap-1.5 ${span}`}>
        <F.FieldLabel htmlFor={id}>
          {label}
          {req && <RequiredMark />}
        </F.FieldLabel>
        <Input
          {...form.register(name)}
          id={id}
          placeholder={placeholder}
          disabled={pending}
          aria-required={req}
          aria-invalid={Boolean(err)}
          aria-describedby={err ? `${id}-error` : undefined}
        />
        <F.FieldError id={`${id}-error`}>{err}</F.FieldError>
      </F.Field>
    );
  };

  return (
    <>
      <form
        className="grid gap-3 border-t pt-5 sm:grid-cols-6"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="flex items-baseline justify-between gap-2 sm:col-span-6">
          <h3 className="text-base font-medium text-fg">{tool ? `编辑工具 ${tool.name}` : '添加工具'}</h3>
          {tool && (
            <Button type="button" variant="outline" size="sm" onClick={p.onCancel} disabled={pending}>
              取消编辑
            </Button>
          )}
        </div>
        {field(TOOL_TEXT_FIELDS[0])}
        <SelectField
          control={form.control}
          name="method"
          label="方法"
          options={METHOD_OPTS}
          disabled={pending}
          className="gap-1.5"
        />
        {field(TOOL_TEXT_FIELDS[1])}
        <SelectField
          control={form.control}
          name="paramsIn"
          label="参数位置"
          options={PARAMS_OPTS}
          disabled={pending}
          className="gap-1.5"
        />
        {field(TOOL_TEXT_FIELDS[2])}
        <FormField
          control={form.control}
          name="inputSchema"
          label="inputSchema (JSON)"
          disabled={pending}
          className="gap-1.5 sm:col-span-5"
        >
          {(f, { id, invalid, describedBy }) => (
            <SourceEditor
              id={id}
              value={f.value}
              onChange={f.onChange}
              onBlur={f.onBlur}
              language="json"
              aria-label="inputSchema (JSON)"
              aria-invalid={invalid}
              aria-describedby={describedBy}
              disabled={pending}
              className="min-h-40"
            />
          )}
        </FormField>
        <SelectField
          control={form.control}
          name="approvalMode"
          label="审批策略"
          options={APPROVAL_OPTIONS}
          disabled={pending}
          className="gap-1.5 sm:col-span-2"
        />
        <div className="flex items-start pt-2">
          <Watch
            control={form.control}
            name="name"
            render={(name) => (
              <Button type="submit" size="sm" disabled={pending || !name}>
                {pending ? (
                  '保存中…'
                ) : tool ? (
                  '保存更改'
                ) : (
                  <>
                    <I.Plus /> 添加
                  </>
                )}
              </Button>
            )}
          />
        </div>
      </form>
      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="放弃未保存的更改？"
        description={pending ? '正在保存，请等待请求完成。' : '离开后工具配置的修改会丢失。'}
        confirmLabel="放弃并离开"
        confirmDisabled={pending}
        onConfirm={async () => blocker.proceed()}
      />
    </>
  );
}
