import {
  type ConnectorCatalogItem,
  type RuntimeEnvironment,
  SECRET_MASK,
  type Server,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { KeyRound, RefreshCw } from 'lucide-react';
import { useRef, useState } from 'react';
import { CodeBlock } from '../../components/code-block.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormDialog, FormField, SelectInput } from '../../components/form-fields.js';
import {
  ActionConfirm,
  ListStateBoundary,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { ErrorState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { FieldDescription } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { runtimeEnvironmentOptions } from '../../lib/format.js';
import { errorMessage } from '../../lib/orpc.js';
import {
  connectorCatalogQuery,
  useDeleteServer,
  useDrainPages,
  useRotateServerToken,
  useRuntimeEnvironments,
  useServerImpact,
  useServerToken,
  useTestServer,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { ServerFormDialog } from './server-form-dialog.js';
import { type LastTest, ToolCatalogDialog, ToolEditorDialog } from './tool-dialogs.js';

export type ServerModal =
  | { kind: 'catalog' }
  | { kind: 'form'; server: Server | null; initial: ConnectorCatalogItem | null }
  | { kind: 'tools-catalog'; server: Server }
  | { kind: 'tools-editor'; server: Server }
  | { kind: 'test-env'; server: Server }
  | { kind: 'connection'; server: Server }
  | { kind: 'delete'; server: Server }
  | null;

export function useServerController(fallbackFocus: () => HTMLElement | null) {
  const [modal, setModal] = useState<ServerModal>(null);
  const [tested, setTested] = useState<Map<string, LastTest>>(() => new Map());
  const triggerRef = useRef<HTMLElement | null>(null);
  const test = useTestServer();
  const environments = useRuntimeEnvironments();
  useDrainPages(environments);

  const focusTrigger = () =>
    triggerRef.current?.isConnected ? triggerRef.current : fallbackFocus();

  const openModal = (next: ServerModal, trigger?: HTMLElement | null) => {
    if (trigger !== undefined) triggerRef.current = trigger;
    setModal(next);
  };

  const clearTested = (id: string) =>
    setTested((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });

  const runTest = (server: Server, environmentId: string | null = null) => {
    if (test.isPending) return;
    test.mutate(
      { id: server.id, runtimeEnvironmentId: server.kind === 'stdio' ? environmentId : null },
      {
        onSuccess: (result) => {
          setTested((prev) =>
            new Map(prev).set(server.id, { at: new Date().toISOString(), result }),
          );
          if (!result.ok) {
            toastError(
              new Error(
                `没有连上 ${server.name}：${result.error ?? '服务没有返回原因，请检查地址与网络后重试'}`,
              ),
            );
          }
        },
        onError: (error) => {
          setTested((prev) =>
            new Map(prev).set(server.id, {
              at: new Date().toISOString(),
              result: { ok: false, tools: [], error: errorMessage(error), durationMs: 0 },
            }),
          );
          toastError(error);
        },
      },
    );
  };

  const startTest = (server: Server, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    if (server.kind === 'stdio') setModal({ kind: 'test-env', server });
    else runTest(server);
  };

  return {
    modal,
    setModal,
    openModal,
    focusTrigger,
    tested,
    testingId: test.isPending ? (test.variables?.id ?? null) : null,
    testPending: test.isPending,
    startTest,
    runTest,
    clearTested,
    environments,
  };
}

function ConnectorCatalogDialog(p: {
  onClose: () => void;
  onPick: (item: ConnectorCatalogItem) => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const catalog = useQuery(connectorCatalogQuery);
  return (
    <FormDialog
      open
      onClose={p.onClose}
      title="连接器目录"
      description="策划清单，仅用于预填创建表单；不会自动执行任何命令。"
      finalFocus={p.getReturnFocus}
      className="max-w-2xl sm:max-w-2xl"
      footer={null}
    >
      <ListStateBoundary
        isLoading={catalog.isPending}
        error={catalog.error}
        onRetry={() => void catalog.refetch()}
        loadingRows={3}
        isEmpty={catalog.data?.length === 0}
      >
        <ul aria-label="连接器目录" className="flex flex-col divide-y border-y">
          {(catalog.data ?? []).map((item) => (
            <li key={item.slug} className="flex flex-col gap-2 py-3">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-sm font-medium text-fg">{item.name}</span>
                <Badge variant="secondary">{item.kind === 'http' ? 'HTTP' : 'stdio'}</Badge>
                <Button
                  variant="outline"
                  size="sm"
                  className="ml-auto"
                  onClick={() => p.onPick(item)}
                >
                  使用
                </Button>
              </div>
              <p className="text-sm text-muted-foreground">{item.description}</p>
              {item.kind === 'stdio' ? (
                <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                  <code className="break-words font-mono text-fg">
                    {[item.command, ...(item.args ?? [])].filter(Boolean).join(' ')}
                  </code>
                  {item.envKeys?.length ? (
                    <p className="break-words font-mono">需要环境变量：{item.envKeys.join('、')}</p>
                  ) : null}
                  <p className="text-danger">
                    保存并测试时会在隔离沙盒中执行上述命令；仍请确认命令来源可信。
                  </p>
                </div>
              ) : null}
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
      </ListStateBoundary>
    </FormDialog>
  );
}

function ConnectionDialog(p: {
  server: Server;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const token = useServerToken(p.server.id);
  const rotate = useRotateServerToken(p.server.id);
  const [revealed, setRevealed] = useState<{ token: string; endpoint: string } | null>(null);
  const confirmRotate = useActionConfirm<boolean>(async () =>
    setRevealed(await rotate.mutateAsync(undefined)),
  );
  const data = revealed ?? token.data;

  const retryBox = (label: string) => (
    <p className="flex items-center gap-2 text-xs text-muted-foreground">
      {label} 读取失败。
      <Button variant="outline" size="sm" onClick={() => void token.refetch()}>
        <RefreshCw className="size-3.5" aria-hidden="true" /> 重试
      </Button>
    </p>
  );

  return (
    <FormDialog
      open
      onClose={p.onClose}
      title={`连接「${p.server.name}」`}
      description="外部 Host 用这个端点与 Bearer token 访问；token 只在这里轮换时才显示明文。"
      finalFocus={p.getReturnFocus}
      isSubmitting={rotate.isPending}
      footer={null}
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">Endpoint</span>
          {token.isError && !revealed ? (
            retryBox('Endpoint')
          ) : (
            <CodeBlock code={data?.endpoint ?? '加载中…'} copyLabel="复制 Endpoint" />
          )}
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">Token</span>
          {data ? (
            data.token === SECRET_MASK || !revealed ? (
              <p className="text-sm text-muted-foreground">
                {SECRET_MASK} 已配置。点「轮换 Token」生成新的明文，旧的立即失效。
              </p>
            ) : (
              <div data-agent-secret className="min-w-0">
                <CodeBlock code={data.token} copyLabel="复制 Token" />
              </div>
            )
          ) : token.isError ? (
            retryBox('Token')
          ) : (
            <p className="text-xs text-muted-foreground">加载中…</p>
          )}
          {revealed ? (
            <p role="status" className="text-sm text-warning">
              只显示这一次，请立即保存；旧 token 已失效。
            </p>
          ) : null}
        </div>
        <div className="flex justify-end">
          <Button
            variant="outline"
            size="sm"
            disabled={rotate.isPending}
            aria-busy={rotate.isPending}
            onClick={() => confirmRotate.ask(true)}
          >
            <KeyRound className="size-3.5" /> {rotate.isPending ? '轮换中' : '轮换'}
          </Button>
        </div>
      </div>
      <ActionConfirm
        state={confirmRotate}
        title="轮换 token？"
        description="旧 token 立即失效，正在使用的外部 Host 会中断。旧值不会再显示，只能把新 token 配置到每个 Host。"
        confirmLabel="轮换 token"
      />
    </FormDialog>
  );
}

function DeleteServerDialog(p: {
  server: Server;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const remove = useDeleteServer();
  const impact = useServerImpact(p.server.id);
  const [typed, setTyped] = useState('');
  const bound = impact.data?.agents ?? [];
  const hiddenCount = impact.data?.hiddenCount ?? 0;
  const total = bound.length + hiddenCount;
  const toolCount = impact.data?.toolCount ?? 0;
  const loading = impact.isPending || impact.isFetching || !impact.isFetchedAfterMount;
  const unknown = impact.isError;
  const risky = total > 0 || toolCount > 0;

  return (
    <ConfirmDialog
      open
      onClose={p.onClose}
      finalFocus={p.getReturnFocus}
      title={`删除 server「${p.server.name}」`}
      description="删除后无法恢复；绑定它的智能体会立即失去这个工具来源。"
      confirmLabel="删除"
      confirmDisabled={loading || unknown || (risky && typed.trim() !== p.server.name)}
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
          ) : unknown ? (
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
              {bound.length > 0 ? (
                <ul className="mt-2 flex flex-col gap-0.5 border-t border-line pt-2 text-sm text-fg">
                  {bound.map((agent) => (
                    <li key={agent.id}>· {agent.name}</li>
                  ))}
                </ul>
              ) : null}
              {hiddenCount > 0 ? (
                <p className="mt-2 text-xs text-muted-foreground">
                  另有 <span className="font-mono tabular-nums">{hiddenCount}</span>{' '}
                  个无权查看的智能体
                </p>
              ) : null}
            </>
          )}
        </div>
        {bound.length > 0 ? (
          <Link
            to="/agents"
            className="inline-block self-start text-xs font-medium text-fg underline decoration-line-strong underline-offset-2"
          >
            先去解绑
          </Link>
        ) : null}
        {risky && !loading && !unknown ? (
          <FormField
            label={
              <>
                输入 <span className="font-mono">{p.server.name}</span> 以确认
              </>
            }
            htmlFor="delete-server-confirm"
            required
            description="名称必须完全一致；误删后绑定的智能体不会自动恢复。"
            descriptionId="delete-server-confirm-hint"
            className="gap-1.5"
          >
            <Input
              id="delete-server-confirm"
              value={typed}
              autoComplete="off"
              aria-required
              aria-describedby="delete-server-confirm-hint"
              onChange={(e) => setTyped(e.target.value)}
            />
          </FormField>
        ) : null}
      </div>
    </ConfirmDialog>
  );
}

function TestEnvironmentDialog(p: {
  server: Server;
  lastTest: LastTest | null;
  environments: RuntimeEnvironment[];
  environmentsLoading: boolean;
  environmentsError: unknown;
  onRetryEnvironments: () => void;
  getReturnFocus: () => HTMLElement | null;
  onClose: () => void;
  onConfirm: (environmentId: string) => void;
}) {
  const lastEnvId =
    (p.lastTest ? p.lastTest.result.runtimeEnvironment : p.server.lastTestRuntimeEnvironment)
      ?.environmentId ?? null;
  const lastEnvironmentMissing =
    lastEnvId !== null && !p.environments.some((e) => e.id === lastEnvId);
  const initialEnvId =
    lastEnvId !== null && p.environments.some((e) => e.id === lastEnvId && !e.isDefault)
      ? lastEnvId
      : 'default';
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<string | null>(null);
  const environmentId = selectedEnvironmentId ?? initialEnvId;

  return (
    <FormDialog
      open
      onClose={p.onClose}
      title={`测试 ${p.server.name}`}
      size="sm"
      finalFocus={p.getReturnFocus}
      onSubmit={() => p.onConfirm(environmentId)}
      submitLabel="开始测试"
      submitDisabled={p.environmentsLoading || p.environmentsError !== null}
    >
      <FormField
        label="运行环境"
        htmlFor="server-test-environment"
        description={
          lastEnvironmentMissing
            ? '上次使用的环境已不在当前列表中，已预选默认环境；确认后按所选环境测试。'
            : undefined
        }
        descriptionId="server-test-environment-hint"
      >
        {p.environmentsLoading ? (
          <FieldDescription role="status">正在加载运行环境…</FieldDescription>
        ) : p.environmentsError !== null ? (
          <ErrorState
            title="运行环境列表没有加载出来"
            error={p.environmentsError}
            onRetry={p.onRetryEnvironments}
          />
        ) : (
          <SelectInput
            id="server-test-environment"
            value={environmentId}
            onValueChange={setSelectedEnvironmentId}
            options={runtimeEnvironmentOptions(p.environments)}
            aria-describedby={lastEnvironmentMissing ? 'server-test-environment-hint' : undefined}
          />
        )}
      </FormField>
    </FormDialog>
  );
}

export function ServerDialogs({
  ctrl,
  canUpdate,
  canTest,
}: {
  ctrl: ReturnType<typeof useServerController>;
  canUpdate: boolean;
  canTest: boolean;
}) {
  const { modal, setModal, focusTrigger, tested, testPending, testingId, environments } = ctrl;
  const close = () => setModal(null);
  if (!modal) return null;

  switch (modal.kind) {
    case 'catalog':
      return (
        <ConnectorCatalogDialog
          getReturnFocus={focusTrigger}
          onClose={close}
          onPick={(item) => setModal({ kind: 'form', server: null, initial: item })}
        />
      );
    case 'form':
      return (
        <ServerFormDialog
          key={modal.server?.id ?? (modal.initial ? `catalog-${modal.initial.slug}` : 'new')}
          getReturnFocus={focusTrigger}
          server={modal.server}
          initial={modal.initial}
          readOnly={modal.server !== null && !canUpdate}
          onClose={close}
          onSaved={(saved, created) => {
            ctrl.clearTested(saved.id);
            setModal(
              created && saved.kind === 'generated'
                ? { kind: 'tools-editor', server: saved }
                : null,
            );
          }}
        />
      );
    case 'tools-catalog':
      return (
        <ToolCatalogDialog
          server={modal.server}
          lastTest={tested.get(modal.server.id) ?? null}
          pending={testPending}
          testing={testPending && testingId === modal.server.id}
          canTest={canTest}
          onRetest={(trigger) => ctrl.startTest(modal.server, trigger)}
          getReturnFocus={focusTrigger}
          onClose={close}
        />
      );
    case 'tools-editor':
      return (
        <ToolEditorDialog
          server={modal.server}
          getReturnFocus={focusTrigger}
          onClose={() => {
            ctrl.clearTested(modal.server.id);
            close();
          }}
        />
      );
    case 'test-env':
      return (
        <TestEnvironmentDialog
          server={modal.server}
          lastTest={tested.get(modal.server.id) ?? null}
          environments={environments.data ?? []}
          environmentsLoading={environments.isFetching && environments.data === undefined}
          environmentsError={environments.isError ? environments.error : null}
          onRetryEnvironments={() => void environments.refetch()}
          getReturnFocus={focusTrigger}
          onClose={close}
          onConfirm={(envId) => {
            close();
            ctrl.runTest(modal.server, envId === 'default' ? null : envId);
          }}
        />
      );
    case 'connection':
      return (
        <ConnectionDialog server={modal.server} getReturnFocus={focusTrigger} onClose={close} />
      );
    case 'delete':
      return (
        <DeleteServerDialog server={modal.server} getReturnFocus={focusTrigger} onClose={close} />
      );
  }
}
