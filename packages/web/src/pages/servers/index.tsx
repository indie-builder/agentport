import type * as S from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import * as I from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { CrudCollection } from '../../components/crud-collection.js';
import type { DataColumn } from '../../components/data-table.js';
import { useInspector } from '../../components/detail-inspector.js';
import { FilterSelect } from '../../components/filter-select.js';
import * as ST from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import * as DM from '../../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput } from '../../components/ui/file-input.js';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { cn } from '../../lib/cn.js';
import { formatDateTime, formatRelative, shortId } from '../../lib/format.js';
import { errorMessage } from '../../lib/orpc.js';
import * as Q from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import {
  ConnectorCatalogDialog,
  DeleteServerDialog,
  detailOf,
  KIND_META,
  type LastTest,
  ServerFormDialog,
} from './server-dialogs.js';
import { ConnectionDialog, TestEnvironmentDialog, ToolCatalogDialog } from './tool-dialogs.js';
import { ToolEditorDialog } from './tool-editor-dialog.js';

type ListedKind = Exclude<S.Server['kind'], 'knowledge'>;
type Modal =
  | null
  | { k: 'form'; server: S.Server | null; initial?: S.ConnectorCatalogItem | null }
  | { k: 'catalog' }
  | { k: 'tools' | 'toolCatalog' | 'conn' | 'del' | 'testEnv'; server: S.Server };

const KIND_OPTS = [
  { value: 'all', label: '全部来源' },
  ...(['stdio', 'http', 'generated', 'data_domain'] as const).map((v) => ({
    value: v,
    label: KIND_META[v].label,
  })),
];
const toolCountOf = (s: S.Server, t: LastTest | null) =>
  t?.result ? (t.result.ok ? t.result.tools.length : null) : (s.lastToolCount ?? null);
const col = (
  id: string,
  header: string,
  width: string,
  cell: NonNullable<DataColumn<S.Server>['cell']>,
  extra?: Pick<DataColumn<S.Server>, 'locked' | 'numeric' | 'align'>,
): DataColumn<S.Server> => ({ id, header, width, cell, ...extra });

export function ServersPage() {
  const me = useQuery(Q.meQuery);
  const allow = (p: Parameters<typeof can>[1]) => can(me.data, p);
  const canCreate = allow('servers.create');
  const canImport = allow('servers.import');
  const canUpdate = allow('servers.update');
  const canTest = allow('servers.test');
  const servers = Q.useServers();
  const catalog = useQuery(Q.connectorCatalogQuery);
  const agents = Q.useAgents();
  const envs = Q.useRuntimeEnvironments();
  Q.useDrainPages(envs);
  const test = Q.useTestServer();
  const importMcp = Q.useImportMcpFile();
  const search = useSearch({ from: '/_shell/servers' });
  const navigate = useNavigate({ from: '/servers' });
  const query = search.q ?? '';
  const kind = search.kind ?? 'all';
  const sort = search.sort ?? 'newest';
  const view: ListView = search.view ?? 'cards';
  const setFilter = (
    patch: {
      q?: string | undefined;
      kind?: ListedKind | undefined;
      sort?: 'newest' | 'name' | undefined;
      view?: ListView | undefined;
    },
    replace = false,
  ) => void navigate({ to: '/servers', search: (prev) => ({ ...prev, ...patch }), replace });

  const inspector = useInspector<S.Server>();
  const [modal, setModal] = useState<Modal>(null);
  const [tested, setTested] = useState<Map<string, LastTest>>(() => new Map());
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const [importCtrl] = useState(createFileInputController);
  const [rowMenu] = useState(() => createMenuController<S.Server>());
  const focusBack = () =>
    triggerRef.current?.isConnected
      ? triggerRef.current
      : (createBtnRef.current ?? moreRef.current);

  const all = servers.data ?? [];
  const fullyLoaded = servers.data !== undefined && !servers.hasNextPage;
  const catalogNames = useMemo(
    () => new Map((catalog.data ?? []).map((i) => [i.slug, i.name])),
    [catalog.data],
  );
  const displayName = (s: S.Server) => catalogNames.get(s.name) ?? s.name;

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return all
      .filter(
        (s) =>
          (kind === 'all' || s.kind === kind) &&
          [s.name, catalogNames.get(s.name), s.description, detailOf(s)]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
            .includes(needle),
      )
      .sort((a, b) =>
        sort === 'name'
          ? (catalogNames.get(a.name) ?? a.name).localeCompare(
              catalogNames.get(b.name) ?? b.name,
              'zh-CN',
            )
          : Date.parse(b.createdAt) - Date.parse(a.createdAt),
      );
  }, [all, catalogNames, kind, query, sort]);

  const agentNames = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const a of agents.data ?? []) {
      for (const sid of a.serverIds ?? []) {
        const list = map.get(sid);
        if (list) list.push(a.name);
        else map.set(sid, [a.name]);
      }
    }
    return map;
  }, [agents.data]);

  const clearTested = (id: string) =>
    setTested((p) => {
      const n = new Map(p);
      n.delete(id);
      return n;
    });

  const runTest = (s: S.Server, envId: string | null = null) => {
    if (test.isPending) return;
    test.mutate(
      { id: s.id, runtimeEnvironmentId: s.kind === 'stdio' ? envId : null },
      {
        onSuccess: (result) => {
          setTested((p) => new Map(p).set(s.id, { at: new Date().toISOString(), result }));
          if (!result.ok)
            toastError(
              new Error(
                `没有连上 ${s.name}：${result.error ?? '服务没有返回原因，请检查地址与网络后重试'}`,
              ),
            );
        },
        onError: (e) => {
          setTested((p) =>
            new Map(p).set(s.id, {
              at: new Date().toISOString(),
              result: { ok: false, tools: [], error: errorMessage(e), durationMs: 0 },
            }),
          );
          toastError(e);
        },
      },
    );
  };

  const startTest = (s: S.Server, el: HTMLElement | null) => {
    triggerRef.current = el;
    if (s.kind === 'stdio') setModal({ k: 'testEnv', server: s });
    else runTest(s);
  };

  const importFile = async (file: File) => {
    if (file.size > 1_048_576)
      return toastError(new Error('导入文件不能超过 1 MB，请精简后重试。'));
    try {
      const res = await importMcp.mutateAsync(await file.text());
      toastSuccess(`已导入 ${res.servers.length} 个连接器`);
      for (const w of res.warnings) toast.info(w);
    } catch (e) {
      toastError(e);
    }
  };

  const renderStatus = (s: S.Server, alignEnd = false) => {
    if (s.kind === 'data_domain')
      return <span className="text-sm text-muted-foreground">平台托管</span>;
    const last = tested.get(s.id) ?? null;
    if (test.isPending && test.variables?.id === s.id) {
      return (
        <span
          className={cn(
            'inline-flex items-center gap-1.5 text-sm text-muted-foreground',
            alignEnd && 'justify-end',
          )}
        >
          <I.LoaderCircle className="size-3.5 shrink-0 animate-spin" /> 测试中…
        </span>
      );
    }
    const res = last?.result ?? null;
    const at = last?.at ?? s.lastTestedAt ?? null;
    if (!at) return <span className="text-sm text-muted-foreground">未测试</span>;
    const ok = res ? res.ok : s.lastTestOk === true;
    const env = res ? (res.runtimeEnvironment ?? null) : (s.lastTestRuntimeEnvironment ?? null);
    const Icon = ok ? I.CircleCheck : I.CircleAlert;
    return (
      <div className={cn('flex min-w-0 flex-col gap-0.5', alignEnd && 'items-end')}>
        <span
          className={cn(
            'inline-flex items-center gap-1.5 text-sm',
            ok ? 'text-success' : 'text-danger',
          )}
        >
          <Icon className="size-3.5 shrink-0" /> {ok ? '试连成功' : '未能连接'}
        </span>
        <span
          className="font-mono text-xs tabular-nums text-muted-foreground"
          title={formatDateTime(at)}
        >
          {formatRelative(at)}
        </span>
        {env && (
          <span
            className="max-w-full truncate font-mono text-xs text-muted-foreground"
            title={`${env.environmentName} · ${env.versionId} · ${env.imageId}`}
          >
            环境 {env.environmentName} · {shortId(env.versionId)}
          </span>
        )}
      </div>
    );
  };

  const renderAgents = (s: S.Server) => {
    if (agents.isError) return '未知';
    if (agents.isPending) return '加载中…';
    const names = agentNames.get(s.id) ?? [];
    if (!names.length) return 0;
    return (
      <Popover>
        <PopoverTrigger
          onClick={(e) => e.stopPropagation()}
          render={
            <Button
              variant="ghost"
              size="none"
              aria-label={`查看使用该连接器的 ${names.length} 个专家`}
            >
              <span className="px-1.5 font-normal tabular-nums">{names.length}</span>
            </Button>
          }
        />
        <PopoverContent align="end" className="w-64" onClick={(e) => e.stopPropagation()}>
          <p className="text-xs text-muted-foreground">使用该连接器的专家</p>
          <ul className="flex flex-col gap-1">
            {names.map((n) => (
              <li key={n} className="text-sm break-words text-fg">
                {n}
              </li>
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    );
  };

  const renderActions = (s: S.Server) =>
    s.kind === 'data_domain' ? null : (
      <DM.DropdownMenuTrigger
        controller={rowMenu}
        payload={s}
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`操作 ${displayName(s)}`}
            onClick={(e) => {
              e.stopPropagation();
              triggerRef.current = e.currentTarget;
            }}
          >
            <I.EllipsisVertical />
          </Button>
        }
      />
    );

  const renderName = (s: S.Server, cardMode = false) => {
    const label = displayName(s);
    return (
      <div className="flex min-w-0 flex-col gap-0.5">
        {s.kind === 'data_domain' ? (
          <span
            className={cn('font-medium text-fg', cardMode ? 'truncate' : 'text-base break-words')}
            title={label}
          >
            {label}
          </span>
        ) : (
          <Button
            variant="ghost"
            size="none"
            aria-label={`查看连接器 ${label}`}
            className={cn(
              'w-full min-w-0 justify-start text-left',
              !cardMode && 'whitespace-normal',
            )}
            onClick={(e) => {
              e.stopPropagation();
              triggerRef.current = e.currentTarget;
              setModal({ k: 'form', server: s });
            }}
          >
            <span
              className={cardMode ? 'block min-w-0 truncate' : 'break-words text-base'}
              title={label}
            >
              {label}
            </span>
          </Button>
        )}
        {label !== s.name && (
          <code
            className={cn(
              'font-mono text-xs text-muted-foreground',
              cardMode ? 'truncate' : 'break-all',
            )}
            title={s.name}
          >
            {s.name}
          </code>
        )}
      </div>
    );
  };

  const serverRows = (s: S.Server) => {
    const d = detailOf(s);
    return [
      { label: '来源', value: KIND_META[s.kind].label },
      {
        label: '地址',
        value: <span className="block truncate">{d || '—'}</span>,
        mono: true,
        title: d,
      },
      { label: '连通状态', value: renderStatus(s, true) },
      { label: '工具', value: toolCountOf(s, tested.get(s.id) ?? null) ?? '—' },
      { label: '专家', value: renderAgents(s) },
    ];
  };

  const columns = [
    col('name', '名称', 'minmax(160px,1.4fr)', (s) => renderName(s), { locked: true }),
    col('kind', '来源', '140px', (s) => (
      <span className="text-sm text-muted-foreground">{KIND_META[s.kind].label}</span>
    )),
    col('address', '地址', 'minmax(180px,1.8fr)', (s) => (
      <code
        className="block overflow-hidden text-ellipsis whitespace-nowrap font-mono text-sm text-muted-foreground"
        title={detailOf(s)}
      >
        {detailOf(s) || '—'}
      </code>
    )),
    col('status', '连通状态', '150px', (s) => renderStatus(s)),
    col('tools', '工具', '72px', (s) => toolCountOf(s, tested.get(s.id) ?? null) ?? '—', {
      numeric: true,
    }),
    col('agents', '专家', '72px', renderAgents, { numeric: true }),
    col('actions', '操作', '32px', renderActions, { align: 'end' }),
  ];

  const createBtn = (ref?: typeof createBtnRef) => (
    <Button
      ref={ref}
      onClick={(e) => {
        triggerRef.current = e.currentTarget;
        setModal({ k: 'form', server: null });
      }}
    >
      <I.Plus data-icon="inline-start" /> 新建连接器
    </Button>
  );

  const headerActions = (
    <>
      <FileInput
        controller={importCtrl}
        aria-label="导入连接器配置"
        accept="application/json,.json"
        disabled={importMcp.isPending}
        className="contents"
        onValueChange={(fs, d) => {
          d.cancel();
          if (fs[0]) void importFile(fs[0]);
        }}
      />
      {canCreate && !(servers.data && all.length === 0) && createBtn(createBtnRef)}
      {(canCreate || canImport) && (
        <DM.DropdownMenu>
          <DM.DropdownMenuTrigger
            render={
              <Button ref={moreRef} variant="ghost" size="icon" aria-label="更多操作">
                <I.EllipsisVertical />
              </Button>
            }
          />
          <DM.DropdownMenuContent align="end" sideOffset={4} className="w-44">
            <DM.DropdownMenuGroup>
              {canCreate && (
                <DM.DropdownMenuItem
                  onSelect={() => {
                    triggerRef.current = moreRef.current;
                    setModal({ k: 'catalog' });
                  }}
                >
                  <I.LibraryBig /> 浏览目录
                </DM.DropdownMenuItem>
              )}
              {canImport && (
                <DM.DropdownMenuItem
                  disabled={importMcp.isPending}
                  aria-busy={importMcp.isPending}
                  onSelect={() => {
                    triggerRef.current = moreRef.current;
                    importCtrl.open();
                  }}
                >
                  <I.Upload /> {importMcp.isPending ? '导入中…' : '导入 .mcp.json'}
                </DM.DropdownMenuItem>
              )}
            </DM.DropdownMenuGroup>
          </DM.DropdownMenuContent>
        </DM.DropdownMenu>
      )}
    </>
  );

  const chips: ST.EmptyFilterChip[] = [
    ...(query.trim()
      ? [
          {
            key: 'q',
            label: '关键词',
            value: query.trim(),
            onRemove: () => setFilter({ q: undefined }, true),
          },
        ]
      : []),
    ...(kind !== 'all'
      ? [
          {
            key: 'kind',
            label: '来源',
            value: KIND_META[kind].label,
            onRemove: () => setFilter({ kind: undefined }),
          },
        ]
      : []),
  ];

  const extra = (
    <>
      <DM.DropdownMenu controller={rowMenu}>
        <DM.DropdownMenuContent
          align="end"
          sideOffset={4}
          className="w-40"
          onClick={(e) => e.stopPropagation()}
        >
          {(state) => {
            const s = state.payload as S.Server | undefined;
            if (!s) return null;
            const testing = test.isPending && test.variables?.id === s.id;
            return (
              <>
                <DM.DropdownMenuGroup>
                  {canTest && (
                    <DM.DropdownMenuItem
                      disabled={test.isPending}
                      onSelect={() => startTest(s, triggerRef.current)}
                    >
                      <I.Plug /> {testing ? '测试中…' : '测试连接'}
                    </DM.DropdownMenuItem>
                  )}
                  <DM.DropdownMenuItem onSelect={() => setModal({ k: 'toolCatalog', server: s })}>
                    <I.Wrench /> 工具与测试
                  </DM.DropdownMenuItem>
                  {s.kind === 'generated' && allow('servers.tools.manage') && (
                    <DM.DropdownMenuItem onSelect={() => setModal({ k: 'tools', server: s })}>
                      <I.Wrench /> 工具定义
                    </DM.DropdownMenuItem>
                  )}
                  {s.kind === 'generated' && allow('servers.tokens.read') && (
                    <DM.DropdownMenuItem onSelect={() => setModal({ k: 'conn', server: s })}>
                      <I.KeyRound /> 连接信息
                    </DM.DropdownMenuItem>
                  )}
                </DM.DropdownMenuGroup>
                {allow('servers.delete') && (
                  <>
                    <DM.DropdownMenuSeparator />
                    <DM.DropdownMenuGroup>
                      <DM.DropdownMenuItem
                        variant="destructive"
                        onSelect={() => setModal({ k: 'del', server: s })}
                      >
                        <I.Trash2 /> 删除
                      </DM.DropdownMenuItem>
                    </DM.DropdownMenuGroup>
                  </>
                )}
              </>
            );
          }}
        </DM.DropdownMenuContent>
      </DM.DropdownMenu>
      {modal?.k === 'catalog' && (
        <ConnectorCatalogDialog
          getReturnFocus={focusBack}
          onClose={() => setModal(null)}
          onPick={(item) => setModal({ k: 'form', server: null, initial: item })}
        />
      )}
      {modal?.k === 'form' && (
        <ServerFormDialog
          key={modal.server?.id ?? (modal.initial ? `catalog-${modal.initial.slug}` : 'new')}
          getReturnFocus={focusBack}
          server={modal.server}
          initial={modal.initial ?? null}
          readOnly={modal.server !== null && !canUpdate}
          onClose={() => setModal(null)}
          onSaved={(saved, created) => {
            clearTested(saved.id);
            setModal(created && saved.kind === 'generated' ? { k: 'tools', server: saved } : null);
          }}
        />
      )}
      {modal?.k === 'toolCatalog' && (
        <ToolCatalogDialog
          server={modal.server}
          lastTest={tested.get(modal.server.id) ?? null}
          pending={test.isPending}
          testing={test.isPending && test.variables?.id === modal.server.id}
          canTest={canTest}
          onRetest={(el) => startTest(modal.server, el)}
          getReturnFocus={focusBack}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.k === 'tools' && (
        <ToolEditorDialog
          server={modal.server}
          getReturnFocus={focusBack}
          onClose={() => {
            clearTested(modal.server.id);
            setModal(null);
          }}
        />
      )}
      {modal?.k === 'testEnv' && (
        <TestEnvironmentDialog
          server={modal.server}
          lastTest={tested.get(modal.server.id) ?? null}
          environments={envs.data ?? []}
          loading={envs.isFetching && envs.data === undefined}
          error={envs.isError ? envs.error : null}
          onRetry={() => void envs.refetch()}
          getReturnFocus={focusBack}
          onClose={() => setModal(null)}
          onConfirm={(envId) => {
            const srv = modal.server;
            setModal(null);
            runTest(srv, envId === 'default' ? null : envId);
          }}
        />
      )}
      {modal?.k === 'conn' && (
        <ConnectionDialog
          server={modal.server}
          getReturnFocus={focusBack}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.k === 'del' && (
        <DeleteServerDialog
          server={modal.server}
          getReturnFocus={focusBack}
          onClose={() => setModal(null)}
        />
      )}
    </>
  );

  return (
    <CrudCollection
      section="servers"
      search={query}
      onSearchChange={(q) => setFilter({ q: q || undefined }, true)}
      sort={sort}
      onSortChange={(next) => setFilter({ sort: next === 'newest' ? undefined : next })}
      view={view}
      onViewChange={
        filtered.length > 0 ? (v) => setFilter({ view: v === 'cards' ? undefined : v }) : undefined
      }
      menuFilters={
        <FilterSelect
          value={kind}
          onValueChange={(n) => setFilter({ kind: n === 'all' ? undefined : (n as ListedKind) })}
          options={KIND_OPTS}
          label="按来源筛选"
          className="w-full"
        />
      }
      activeFilterCount={kind === 'all' ? 0 : 1}
      filterChips={chips}
      onClearFilters={() => setFilter({ q: undefined, kind: undefined })}
      rows={filtered}
      rowKey={(s) => s.id}
      rowLabel={displayName}
      tableLabel="连接器列表"
      columns={columns}
      rowInteractive={(s) => s.kind !== 'data_domain'}
      onRowClick={inspector.open}
      cardGridClassName="grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))]"
      card={{ title: (s) => renderName(s, true), actions: renderActions, rows: serverRows }}
      status={servers.status}
      error={servers.error}
      onRetry={() => void servers.refetch()}
      count={fullyLoaded ? filtered.length : undefined}
      beforeContent={
        agents.isError ? (
          <ST.ErrorState error={agents.error} onRetry={() => void agents.refetch()} />
        ) : undefined
      }
      headerActions={headerActions}
      empty={{
        variant: 'stage',
        scale: 'page',
        specimen: 'connectors',
        title: '还没有连接器',
        description: '连接 MCP 服务或外部 HTTP API，让专家调用真实工具。',
        action: canCreate ? createBtn() : undefined,
        secondaryAction: canCreate ? (
          <Button
            variant="outline"
            onClick={(e) => {
              triggerRef.current = e.currentTarget;
              setModal({ k: 'catalog' });
            }}
          >
            从目录浏览
          </Button>
        ) : undefined,
        footer: canCreate ? undefined : '当前账户没有创建连接器的权限。',
      }}
      filteredEmpty={
        all.length > 0
          ? {
              variant: 'filter',
              scale: 'section',
              title: '没有匹配的连接器',
              action: (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setFilter({ q: undefined, kind: undefined })}
                >
                  清除全部筛选
                </Button>
              ),
            }
          : undefined
      }
      cursorFooter={{ query: servers, errorTitle: '列表没有加载完' }}
      inspector={{
        item: inspector.item,
        onClose: inspector.close,
        triggerRef: inspector.triggerRef,
        title: displayName,
        description: (s) => s.description || s.name,
        rows: serverRows,
        footer: (s) =>
          s.kind === 'data_domain' ? null : (
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  inspector.close();
                  setModal({ k: 'form', server: s });
                }}
              >
                {canUpdate ? '编辑' : '查看'}
              </Button>
              {canTest && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={test.isPending}
                  onClick={(e) => {
                    inspector.close();
                    startTest(s, e.currentTarget);
                  }}
                >
                  <I.Plug data-icon="inline-start" /> 测试连接
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  inspector.close();
                  setModal({ k: 'toolCatalog', server: s });
                }}
              >
                <I.Wrench data-icon="inline-start" /> 工具与测试
              </Button>
              {s.kind === 'generated' && allow('servers.tools.manage') && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    inspector.close();
                    setModal({ k: 'tools', server: s });
                  }}
                >
                  工具定义
                </Button>
              )}
            </div>
          ),
      }}
      extra={extra}
    />
  );
}
