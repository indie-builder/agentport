import type { ApiTool, Server, ServerTestResult } from '@agentport/shared';
import { Toolbar, ToolbarButton } from '@ui-sdk/react/toolbar';
import { Globe, Pencil, Play, PlugZap, RefreshCw, Trash2, Upload, Wrench } from 'lucide-react';
import { useRef, useState } from 'react';
import { JsonBlock } from '../../components/code-block.js';
import { FormDialog, FormField, SelectInput } from '../../components/form-fields.js';
import {
  ActionConfirm,
  ListStateBoundary,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { EmptyState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import { Field } from '../../components/ui/field.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table.js';
import { Textarea } from '../../components/ui/textarea.js';
import { formatDateTime, formatDuration, shortId } from '../../lib/format.js';
import { errorMessage } from '../../lib/orpc.js';
import {
  useBatchSetToolsEnabled,
  useDeleteTool,
  useSetToolEnabled,
  useTestInvokeTool,
  useTools,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { approvalOptions, ImportOpenApiDialog, ToolForm } from './tool-form-and-import.js';

export interface LastTest {
  at: string;
  result: ServerTestResult;
}

export function ToolCatalogDialog(p: {
  server: Server;
  lastTest: LastTest | null;
  pending: boolean;
  testing: boolean;
  canTest: boolean;
  onRetest: (trigger: HTMLElement) => void;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const result = p.lastTest?.result ?? null;
  const tools = result?.ok ? result.tools : [];
  const env = result
    ? (result.runtimeEnvironment ?? null)
    : (p.server.lastTestRuntimeEnvironment ?? null);
  const testedAt = p.lastTest?.at ?? p.server.lastTestedAt ?? null;
  const ok = result ? result.ok : p.server.lastTestOk === true;

  return (
    <FormDialog
      open
      onClose={p.onClose}
      title={`工具与试连「${p.server.name}」`}
      {...(testedAt || result ? { description: '最近一次试连结果，只代表这一个环境版本。' } : {})}
      finalFocus={p.getReturnFocus}
      className="max-w-2xl sm:max-w-2xl"
      footer={null}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
          {env ? (
            <span
              className="font-mono"
              title={`${env.environmentName} · ${env.versionId} · ${env.imageId}`}
            >
              环境 {env.environmentName} · {shortId(env.versionId)}
            </span>
          ) : null}
          {result?.serverInfo ? (
            <span className="font-mono">
              {result.serverInfo.name} {result.serverInfo.version}
            </span>
          ) : null}
          {testedAt ? (
            <span className="font-mono tabular-nums">
              {formatDateTime(testedAt)}
              {result ? ` · ${formatDuration(result.durationMs)}` : ''}
            </span>
          ) : null}
          {p.canTest ? (
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              disabled={p.pending}
              aria-busy={p.testing}
              onClick={(e) => p.onRetest(e.currentTarget)}
            >
              <RefreshCw data-icon="inline-start" />
              {p.testing ? '测试中…' : testedAt || result ? '重新测试' : '测试连接'}
            </Button>
          ) : null}
        </div>

        {result && !result.ok ? (
          <Field className="gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">失败原因</span>
            <p className="break-words rounded-item bg-danger-soft p-3 font-mono text-xs leading-relaxed text-danger">
              {result.error ?? '服务没有返回原因。'}
            </p>
          </Field>
        ) : null}

        {!result ? (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<PlugZap aria-hidden="true" />}
            title={
              p.testing
                ? '正在测试连接…'
                : !testedAt
                  ? '尚未测试连通性'
                  : ok
                    ? '重新测试后查看工具目录'
                    : '重新测试后查看失败原因'
            }
            action={
              p.canTest && !p.testing ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={p.pending}
                  onClick={(e) => p.onRetest(e.currentTarget)}
                >
                  {testedAt ? '重新测试' : '立即测试连接'}
                </Button>
              ) : undefined
            }
          />
        ) : tools.length === 0 && result.ok ? (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<Wrench aria-hidden="true" />}
            title="连接成功，但服务未返回可用工具"
          />
        ) : tools.length > 0 ? (
          <ul aria-label="工具目录" className="flex flex-col divide-y border-y">
            {(() => {
              const seen = new Map<string, number>();
              return tools.map((tool) => {
                const n = (seen.get(tool.name) ?? 0) + 1;
                seen.set(tool.name, n);
                return { tool, key: n === 1 ? tool.name : `${tool.name}#${n}` };
              });
            })().map(({ tool, key }) => (
              <li key={key} className="flex flex-col gap-2 py-3">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-mono text-xs text-fg">{tool.name}</span>
                  {tool.title && tool.title !== tool.name ? (
                    <span className="text-xs text-muted-foreground">{tool.title}</span>
                  ) : null}
                </div>
                {tool.description ? (
                  <p className="text-sm text-muted-foreground">{tool.description}</p>
                ) : null}
                {tool.inputSchema ? <JsonBlock value={tool.inputSchema} maxHeight="12rem" /> : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </FormDialog>
  );
}

function parseInvokeArgs(text: string): { args?: Record<string, unknown>; error?: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { error: `参数不是合法 JSON：${errorMessage(error)}` };
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { args: value as Record<string, unknown> }
    : { error: '参数必须是 JSON 对象' };
}

function TestInvokeDialog(p: {
  server: Server;
  tool: ApiTool;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const run = useTestInvokeTool(p.server.id);
  const [argsText, setArgsText] = useState('{}');
  const parsed = parseInvokeArgs(argsText);
  const pending = run.isPending;
  const result = run.data ?? null;
  const argsId = `test-invoke-args-${p.tool.id}`;
  const errorId = `test-invoke-args-error-${p.tool.id}`;

  return (
    <FormDialog
      open
      onClose={p.onClose}
      title={`试跑工具「${p.tool.name}」`}
      description={`${p.tool.method} ${p.tool.pathTemplate}`}
      finalFocus={p.getReturnFocus}
      isSubmitting={pending}
      readOnly
    >
      <FormField
        label="调用参数"
        htmlFor={argsId}
        disabled={pending}
        error={parsed.error}
        errorId={errorId}
        description={parsed.error ? undefined : 'JSON 对象，对应工具 inputSchema 的属性。'}
      >
        <Textarea
          id={argsId}
          value={argsText}
          disabled={pending}
          rows={5}
          spellCheck={false}
          className="min-h-28 font-mono text-xs"
          aria-invalid={Boolean(parsed.error)}
          aria-describedby={parsed.error ? errorId : undefined}
          onChange={(e) => setArgsText(e.target.value)}
        />
      </FormField>

      <div className="flex items-center gap-2">
        <Button
          type="button"
          disabled={Boolean(parsed.error) || pending}
          aria-busy={pending}
          onClick={() =>
            parsed.args && !pending && run.mutate({ toolId: p.tool.id, args: parsed.args })
          }
        >
          {pending ? '运行中…' : '运行'}
        </Button>
        {pending ? (
          <span className="text-sm text-muted-foreground" aria-live="polite">
            正在调用上游接口…
          </span>
        ) : null}
      </div>

      {run.isError ? (
        <p role="alert" className="text-sm text-danger">
          {errorMessage(run.error)}
        </p>
      ) : null}

      {result ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-sm text-muted-foreground">
            {result.ok ? '调用成功' : '调用失败'} · 耗时 {formatDuration(result.durationMs)}
          </p>
          <pre
            role={result.ok ? undefined : 'alert'}
            className={
              result.ok
                ? 'max-h-60 overflow-y-auto overscroll-contain rounded-lg bg-chip p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-fg'
                : 'max-h-60 overflow-y-auto overscroll-contain rounded-lg bg-danger-soft p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-danger'
            }
          >
            {result.ok ? result.text || '（空响应）' : (result.error ?? result.text ?? '调用失败')}
          </pre>
        </div>
      ) : null}
    </FormDialog>
  );
}

export function ToolEditorDialog(p: {
  server: Server;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const tools = useTools(p.server.id);
  const remove = useDeleteTool(p.server.id);
  const setEnabled = useSetToolEnabled(p.server.id);
  const batchSet = useBatchSetToolsEnabled(p.server.id);
  const [editing, setEditing] = useState<ApiTool | null>(null);
  const [testing, setTesting] = useState<ApiTool | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const testingTrigger = useRef<HTMLElement | null>(null);
  const switching = useRef(false);
  const [formDirty, setFormDirty] = useState(false);
  const [formPending, setFormPending] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);

  const confirmDelete = useActionConfirm<ApiTool>(async (tool) => {
    if (formPending || switching.current) return;
    await remove.mutateAsync(tool.id);
    if (editing?.id === tool.id) setEditing(null);
  });
  const confirmDiscard = useActionConfirm<() => void>(async (run) => run());

  const busy = formPending || setEnabled.isPending || remove.isPending || batchRunning;
  const guarded = (run: () => void) => {
    if (busy) return;
    if (formDirty) confirmDiscard.ask(run);
    else run();
  };

  const rows = tools.data ?? [];
  const selectedIds = rows.filter((t) => selected.has(t.id)).map((t) => t.id);
  const allSelected = rows.length > 0 && selectedIds.length === rows.length;

  const runBatch = async (enabled: boolean) => {
    if (selectedIds.length === 0 || batchRunning) return;
    setBatchRunning(true);
    let updated = 0;
    try {
      for (let i = 0; i < selectedIds.length; i += 200) {
        const data = await batchSet.mutateAsync({
          toolIds: selectedIds.slice(i, i + 200),
          enabled,
        });
        updated += data.updated;
      }
      toastSuccess(`已更新 ${updated} 个工具`);
      setSelected(new Set());
    } catch (error) {
      toastError(error);
    } finally {
      setBatchRunning(false);
    }
  };

  const setTool = async (vars: {
    toolId: string;
    enabled?: boolean;
    approvalMode?: ApiTool['approvalMode'];
  }) => {
    if (switching.current || busy) return;
    switching.current = true;
    try {
      await setEnabled.mutateAsync(vars);
    } catch (error) {
      toastError(error);
    } finally {
      switching.current = false;
    }
  };

  const headers = [
    ['名称', undefined],
    ['方法', 'w-20'],
    ['路径', undefined],
    ['参数', 'w-20'],
    ['启用', 'w-16'],
    ['审批', 'w-28'],
  ] as const;

  return (
    <FormDialog
      open
      onClose={p.onClose}
      title={`工具定义「${p.server.name}」`}
      description="每个上游 HTTP 端点对应一个 MCP 工具。路径里的 {param} 必须在 inputSchema.properties 中有同名属性。"
      className="max-w-3xl sm:max-w-3xl"
      finalFocus={p.getReturnFocus}
      isDirty={formDirty}
      isSubmitting={busy}
      footer={null}
      confirmDiscard={{ closeDraft: '这个工具的修改会丢失。', draft: '工具配置的修改会丢失。' }}
    >
      <div className="flex flex-col gap-5">
        {p.server.kind === 'generated' ? (
          <div className="flex justify-end">
            <Button
              variant="outline"
              size="sm"
              disabled={formPending || setEnabled.isPending || remove.isPending}
              onClick={() => setImportOpen(true)}
            >
              <Upload data-icon="inline-start" aria-hidden="true" /> 导入 OpenAPI
            </Button>
          </div>
        ) : null}

        <ListStateBoundary
          isLoading={tools.isPending}
          error={tools.error}
          onRetry={() => void tools.refetch()}
          loadingRows={2}
          isEmpty={rows.length === 0}
          empty={{
            scale: 'inline',
            icon: <Globe aria-hidden="true" />,
            title: '尚未声明 HTTP 端点',
            description: '在下方添加第一个端点，保存后即可被专家调用。',
          }}
        >
          <div className="flex flex-col gap-2">
            {selectedIds.length > 0 ? (
              <Toolbar aria-label="批量操作" className="flex items-center gap-2">
                <span className="text-sm text-muted-foreground">已选 {selectedIds.length} 个</span>
                {(
                  [
                    ['启用选中', true],
                    ['停用选中', false],
                  ] as const
                ).map(([label, enabled]) => (
                  <ToolbarButton
                    key={label}
                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                    disabled={busy}
                    aria-busy={batchRunning}
                    onClick={() => void runBatch(enabled)}
                  >
                    {label}
                  </ToolbarButton>
                ))}
                <ToolbarButton
                  className={buttonVariants({ variant: 'ghost', size: 'sm' })}
                  disabled={busy}
                  onClick={() => setSelected(new Set())}
                >
                  清除选择
                </ToolbarButton>
              </Toolbar>
            ) : null}
            <Table>
              <caption className="sr-only">生成的工具定义</caption>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    <Checkbox
                      className="size-3.5"
                      aria-label="选择全部工具"
                      checked={allSelected}
                      indeterminate={selectedIds.length > 0 && !allSelected}
                      disabled={busy}
                      onCheckedChange={(checked) =>
                        setSelected(checked ? new Set(rows.map((t) => t.id)) : new Set())
                      }
                    />
                  </TableHead>
                  {headers.map(([label, cls]) => (
                    <TableHead key={label} className={cls}>
                      {label}
                    </TableHead>
                  ))}
                  <TableHead className="w-20">
                    <span className="sr-only">操作</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((tool) => (
                  <TableRow key={tool.id} className="h-14">
                    <TableCell>
                      <Checkbox
                        className="size-3.5"
                        aria-label={`选择工具 ${tool.name}`}
                        checked={selected.has(tool.id)}
                        disabled={busy}
                        onCheckedChange={(checked) =>
                          setSelected((prev) => {
                            const next = new Set(prev);
                            if (checked) next.add(tool.id);
                            else next.delete(tool.id);
                            return next;
                          })
                        }
                      />
                    </TableCell>
                    <TableCell>
                      <span className="font-mono text-xs text-fg">{tool.name}</span>
                      {tool.description ? (
                        <div className="max-w-xs truncate text-2xs text-muted-foreground">
                          {tool.description}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <span className="rounded-tag bg-chip px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                        {tool.method}
                      </span>
                    </TableCell>
                    <TableCell className="font-mono text-2xs text-muted-foreground">
                      {tool.pathTemplate}
                    </TableCell>
                    <TableCell className="text-2xs text-muted-foreground">
                      {tool.paramsIn}
                    </TableCell>
                    <TableCell>
                      <Checkbox
                        className="size-3.5"
                        aria-label={`启用工具 ${tool.name}`}
                        checked={tool.enabled}
                        disabled={busy}
                        onCheckedChange={(enabled) => void setTool({ toolId: tool.id, enabled })}
                      />
                    </TableCell>
                    <TableCell>
                      <SelectInput
                        value={tool.approvalMode}
                        options={approvalOptions}
                        disabled={editing?.id === tool.id || busy}
                        aria-label={`审批策略 ${tool.name}`}
                        onValueChange={(mode) =>
                          void setTool({
                            toolId: tool.id,
                            approvalMode: mode as ApiTool['approvalMode'],
                          })
                        }
                      />
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`试跑工具 ${tool.name}`}
                          disabled={busy}
                          onClick={(e) => {
                            testingTrigger.current = e.currentTarget;
                            setTesting(tool);
                          }}
                        >
                          <Play className="size-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`编辑工具 ${tool.name}`}
                          disabled={busy}
                          onClick={() => guarded(() => setEditing(tool))}
                        >
                          <Pencil className="size-3.5" />
                        </Button>
                        <Button
                          variant="destructive"
                          size="icon-sm"
                          aria-label={`删除工具 ${tool.name}`}
                          disabled={busy}
                          onClick={() => !busy && !switching.current && confirmDelete.ask(tool)}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </ListStateBoundary>

        <ToolForm
          key={editing?.id ?? 'new'}
          serverId={p.server.id}
          tool={editing}
          disabled={busy}
          onDirtyChange={setFormDirty}
          onPendingChange={setFormPending}
          onDone={() => setEditing(null)}
          onCancel={() => guarded(() => setEditing(null))}
        />

        <ActionConfirm
          state={confirmDelete}
          title={(tool) => `删除工具「${tool.name}」`}
          description="智能体将无法再调用该工具。此操作不可撤销。"
        />
        <ActionConfirm
          state={confirmDiscard}
          title="放弃未保存的更改？"
          description="关闭后这个工具的修改会丢失。"
          confirmLabel="放弃"
        />
        {importOpen ? (
          <ImportOpenApiDialog
            server={p.server}
            getReturnFocus={p.getReturnFocus}
            onClose={() => setImportOpen(false)}
          />
        ) : null}
        {testing ? (
          <TestInvokeDialog
            server={p.server}
            tool={testing}
            getReturnFocus={() =>
              testingTrigger.current?.isConnected ? testingTrigger.current : p.getReturnFocus()
            }
            onClose={() => setTesting(null)}
          />
        ) : null}
      </div>
    </FormDialog>
  );
}
