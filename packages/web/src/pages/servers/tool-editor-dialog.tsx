import * as S from '@agentport/shared';
import { Toolbar, ToolbarButton } from '@ui-sdk/react/toolbar';
import * as I from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { SelectField } from '../../components/form-dialog.js';
import { SourceEditor } from '../../components/source-editor.js';
import * as ST from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import * as F from '../../components/ui/field.js';
import * as Tb from '../../components/ui/table.js';
import { useFormBlocker } from '../../lib/form.js';
import * as Q from '../../lib/queries.js';
import { validateToolInput } from '../../lib/resource-form.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { APPROVAL_OPTIONS, IdField, ModalBox, SimpleSelect } from './server-dialogs.js';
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

type ToolFormVals = {
  name: string;
  description: string;
  method: S.ApiToolInput['method'];
  pathTemplate: string;
  inputSchema: string;
  paramsIn: S.ApiToolInput['paramsIn'];
  approvalMode: S.ApiToolInput['approvalMode'];
};

const BLANK_TOOL: ToolFormVals = {
  name: '',
  description: '',
  method: 'GET',
  pathTemplate: '/',
  inputSchema: '{\n  "type": "object",\n  "properties": {}\n}',
  paramsIn: 'query',
  approvalMode: 'allow',
};

const toPayload = (v: ToolFormVals): S.ApiToolInput => ({ ...v, inputSchema: {} });

const toolSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    pathTemplate: z.string(),
    inputSchema: z.string(),
    paramsIn: S.apiToolParamsInSchema,
    approvalMode: S.apiToolApprovalModeSchema,
  })
  .superRefine((v, ctx) => {
    const res = validateToolInput(toPayload(v), v.inputSchema);
    if (!res.data)
      for (const [k, m] of Object.entries(res.errors))
        ctx.addIssue({ code: 'custom', path: [k], message: m });
  });

export function ToolEditorDialog(p: {
  server: S.Server;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const { server } = p;
  const tools = Q.useTools(server.id);
  const remove = Q.useDeleteTool(server.id);
  const setEnabled = Q.useSetToolEnabled(server.id);
  const batchSet = Q.useBatchSetToolsEnabled(server.id);
  const [editing, setEditing] = useState<S.ApiTool | null>(null);
  const [deleting, setDeleting] = useState<S.ApiTool | null>(null);
  const [testing, setTesting] = useState<S.ApiTool | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const testTrig = useRef<HTMLElement | null>(null);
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
        updated += (await batchSet.mutateAsync({ toolIds: selectedIds.slice(i, i + 200), enabled }))
          .updated;
      toastSuccess(`已更新 ${updated} 个工具`);
      setSelected(new Set());
    } catch (e) {
      toastError(e);
    } finally {
      setBatchRunning(false);
    }
  };
  const setTool = async (vars: {
    toolId: string;
    enabled?: boolean;
    approvalMode?: S.ApiTool['approvalMode'];
  }) => {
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
    <ModalBox
      title={`工具定义「${server.name}」`}
      description="每个上游 HTTP 端点对应一个 MCP 工具。路径里的 {param} 必须在 inputSchema.properties 中有同名属性。"
      finalFocus={p.getReturnFocus}
      pending={busy}
      onClose={p.onClose}
      onTryClose={(close) => guarded(close)}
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
        {tools.isError && (
          <ST.ErrorState error={tools.error} onRetry={() => void tools.refetch()} />
        )}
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
                <ToolbarButton
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  disabled={busy}
                  aria-busy={batchRunning}
                  onClick={() => void runBatch(true)}
                >
                  启用选中
                </ToolbarButton>
                <ToolbarButton
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  disabled={busy}
                  aria-busy={batchRunning}
                  onClick={() => void runBatch(false)}
                >
                  停用选中
                </ToolbarButton>
                <ToolbarButton
                  className={buttonVariants({ variant: 'ghost', size: 'sm' })}
                  disabled={busy}
                  onClick={() => setSelected(new Set())}
                >
                  清除选择
                </ToolbarButton>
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
                      onCheckedChange={(c) =>
                        setSelected(c ? new Set(rows.map((t) => t.id)) : new Set())
                      }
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
                        <div className="max-w-xs truncate text-2xs text-muted-foreground">
                          {t.description}
                        </div>
                      )}
                    </Tb.TableCell>
                    <Tb.TableCell>
                      <span className="rounded-tag bg-chip px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                        {t.method}
                      </span>
                    </Tb.TableCell>
                    <Tb.TableCell className="font-mono text-2xs text-muted-foreground">
                      {t.pathTemplate}
                    </Tb.TableCell>
                    <Tb.TableCell className="text-2xs text-muted-foreground">
                      {t.paramsIn}
                    </Tb.TableCell>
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
                      <SimpleSelect
                        value={t.approvalMode}
                        options={APPROVAL_OPTIONS}
                        disabled={editing?.id === t.id || busy}
                        ariaLabel={`审批策略 ${t.name}`}
                        onChange={(v) =>
                          void setTool({
                            toolId: t.id,
                            approvalMode: v as S.ApiTool['approvalMode'],
                          })
                        }
                      />
                    </Tb.TableCell>
                    <Tb.TableCell>
                      <div className="flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`试跑工具 ${t.name}`}
                          disabled={busy}
                          onClick={(e) => {
                            testTrig.current = e.currentTarget;
                            setTesting(t);
                          }}
                        >
                          <I.Play className="size-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`编辑工具 ${t.name}`}
                          disabled={busy}
                          onClick={() => guarded(() => setEditing(t))}
                        >
                          <I.Pencil className="size-3.5" />
                        </Button>
                        <Button
                          variant="destructive"
                          size="icon-sm"
                          aria-label={`删除工具 ${t.name}`}
                          disabled={busy}
                          onClick={() => !busy && !switching.current && setDeleting(t)}
                        >
                          <I.Trash2 className="size-3.5" />
                        </Button>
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
          <ImportOpenApiDialog
            server={server}
            getReturnFocus={p.getReturnFocus}
            onClose={() => setImportOpen(false)}
          />
        )}
        {testing && (
          <TestInvokeDialog
            server={server}
            tool={testing}
            getReturnFocus={() =>
              testTrig.current?.isConnected ? testTrig.current : p.getReturnFocus()
            }
            onClose={() => setTesting(null)}
          />
        )}
      </div>
    </ModalBox>
  );
}

function ToolForm(p: {
  serverId: string;
  tool: S.ApiTool | null;
  disabled: boolean;
  onDirtyChange: (d: boolean) => void;
  onPendingChange: (p: boolean) => void;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { serverId, tool } = p;
  const create = Q.useCreateTool(serverId);
  const update = Q.useUpdateTool(serverId);
  const form = useZodForm(toolSchema, {
    defaultValues: tool
      ? { ...tool, inputSchema: JSON.stringify(tool.inputSchema, null, 2) }
      : BLANK_TOOL,
  });
  const formPending = create.isPending || update.isPending;
  const pending = p.disabled || formPending;
  const dirty = form.formState.isDirty;
  const blocker = useFormBlocker(dirty, pending);
  const blockerRef = useRef(blocker);
  useEffect(() => {
    blockerRef.current = blocker;
  }, [blocker]);
  useEffect(() => p.onDirtyChange(dirty), [dirty, p.onDirtyChange]);
  useEffect(() => p.onPendingChange(formPending), [formPending, p.onPendingChange]);
  useEffect(
    () => () => {
      p.onDirtyChange(false);
      p.onPendingChange(false);
      blockerRef.current.reset?.();
    },
    [p.onDirtyChange, p.onPendingChange],
  );

  const submit = form.handleSubmit((v) => {
    if (pending) return;
    const res = validateToolInput(toPayload(v), v.inputSchema);
    if (!res.data) return;
    if (!tool) {
      create.mutate(res.data, {
        onSuccess: () => {
          blockerRef.current.reset?.();
          form.reset(BLANK_TOOL);
          toastSuccess('工具已添加');
        },
        onError: toastError,
      });
    } else {
      update.mutate(
        { toolId: tool.id, patch: res.data },
        {
          onSuccess: () => {
            blockerRef.current.reset?.();
            toastSuccess('工具已更新');
            p.onDone();
          },
          onError: toastError,
        },
      );
    }
  });
  const schemaErr = form.formState.errors.inputSchema?.message;
  const nameVal = form.watch('name');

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
          <h3 className="text-base font-medium text-fg">
            {tool ? `编辑工具 ${tool.name}` : '添加工具'}
          </h3>
          {tool && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={p.onCancel}
              disabled={pending}
            >
              取消编辑
            </Button>
          )}
        </div>
        <IdField
          control={form.control}
          name="name"
          id={`tool-name-${serverId}`}
          label="名称"
          required
          placeholder="list-users"
          disabled={pending}
          className="gap-1.5 sm:col-span-2"
        />
        <SelectField
          control={form.control}
          name="method"
          label="方法"
          options={METHOD_OPTS}
          disabled={pending}
          className="gap-1.5"
        />
        <IdField
          control={form.control}
          name="pathTemplate"
          id={`tool-path-${serverId}`}
          label="路径"
          required
          placeholder="/users/{id}"
          disabled={pending}
          className="gap-1.5 sm:col-span-2"
        />
        <SelectField
          control={form.control}
          name="paramsIn"
          label="参数位置"
          options={PARAMS_OPTS}
          disabled={pending}
          className="gap-1.5"
        />
        <IdField
          control={form.control}
          name="description"
          id={`tool-desc-${serverId}`}
          label="描述"
          placeholder="告诉智能体这个工具做什么、何时用"
          disabled={pending}
          className="gap-1.5 sm:col-span-5"
        />
        <F.Field
          data-disabled={pending}
          className="gap-1.5 sm:col-span-5"
          data-invalid={Boolean(schemaErr)}
        >
          <F.FieldLabel htmlFor={`tool-schema-${serverId}`}>inputSchema (JSON)</F.FieldLabel>
          <Controller
            control={form.control}
            name="inputSchema"
            render={({ field }) => (
              <SourceEditor
                id={`tool-schema-${serverId}`}
                value={field.value}
                onChange={field.onChange}
                onBlur={field.onBlur}
                language="json"
                aria-label="inputSchema (JSON)"
                aria-invalid={Boolean(schemaErr)}
                aria-describedby={schemaErr ? `tool-schema-error-${serverId}` : undefined}
                disabled={pending}
                className="min-h-40"
              />
            )}
          />
          <F.FieldError id={`tool-schema-error-${serverId}`}>{schemaErr}</F.FieldError>
        </F.Field>
        <SelectField
          control={form.control}
          name="approvalMode"
          label="审批策略"
          options={APPROVAL_OPTIONS}
          disabled={pending}
          className="gap-1.5 sm:col-span-2"
        />
        <div className="flex items-start pt-2">
          <Button type="submit" size="sm" disabled={pending || !nameVal}>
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
