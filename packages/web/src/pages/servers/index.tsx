import type * as S from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { useMemo, useRef, useState } from 'react';

import {
  col,
  CrudCollection,
  mkChip,
  RowActionsMenu,
  RowActionTrigger,
  toOpts,
  useRowActionsMenu,
} from '../../components/crud-collection.js';
import { useInspector } from '../../components/detail-inspector.js';
import { FilterSelect } from '../../components/filter-select.js';
import * as ST from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import * as DM from '../../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput } from '../../components/ui/file-input.js';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { cn } from '../../lib/cn.js';
import { focusOf, useTriggerFocus } from '../../lib/dialog-guard.js';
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

const KIND_OPTS = toOpts<ListedKind>(
  {
    stdio: KIND_META.stdio.label,
    http: KIND_META.http.label,
    generated: KIND_META.generated.label,
    data_domain: KIND_META.data_domain.label,
  },
  '全部来源',
);
const toolCountOf = (s: S.Server, t: LastTest | null) =>
  t?.result ? (t.result.ok ? t.result.tools.length : null) : (s.lastToolCount ?? null);

export function ServersPage() {
  const me = useQuery(Q.meQuery);
  const allow = (p: Parameters<typeof can>[1]) => can(me.data, p);
  const [canCreate, canImport, canUpdate, canTest] = [
    allow('servers.create'),
    allow('servers.import'),
    allow('servers.update'),
    allow('servers.test'),
  ];
  const servers = Q.useServers();
  const catalog = useQuery(Q.connectorCatalogQuery);
  const agents = Q.useAgents();
  const envs = Q.useRuntimeEnvironments();
  Q.useDrainPages(envs);
  const test = Q.useTestServer();
  const importMcp = Q.useImportMcpFile();
  const search = useSearch({ from: '/_shell/servers' });
  const location = useLocation();
  const navigate = useNavigate({ from: '/servers' });
  const query = search.q ?? '';
  const kind = search.kind ?? 'all';
  const sort = search.sort ?? 'newest';
  const view: ListView = search.view ?? 'cards';
  const setFilter = (patch: Partial<typeof search>, replace = false) =>
    void navigate({ to: '/servers', search: (prev) => ({ ...prev, ...patch }), replace });

  const inspector = useInspector<S.Server>();
  const [modal, setModal] = useState<Modal>(null);
  const [tested, setTested] = useState<Map<string, LastTest>>(() => new Map());
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const trigger = useTriggerFocus(createBtnRef);
  const focusBack = () => trigger.finalFocus() ?? focusOf(moreRef)();
  const [importCtrl] = useState(createFileInputController);
  const rowMenu = useRowActionsMenu<S.Server>();

  const all = useMemo(() => servers.data ?? [], [servers.data]);
  const fullyLoaded = servers.data !== undefined && !servers.hasNextPage;
  const catalogNames = useMemo(() => new Map((catalog.data ?? []).map((i) => [i.slug, i.name])), [catalog.data]);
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
          ? (catalogNames.get(a.name) ?? a.name).localeCompare(catalogNames.get(b.name) ?? b.name, 'zh-CN')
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
            toastError(new Error(`没有连上 ${s.name}：${result.error ?? '服务没有返回原因，请检查地址与网络后重试'}`));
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
    trigger.capture(el);
    if (s.kind === 'stdio') setModal({ k: 'testEnv', server: s });
    else runTest(s);
  };

  const importFile = async (file: File) => {
    if (file.size > 1_048_576) return toastError(new Error('导入文件不能超过 1 MB，请精简后重试。'));
    try {
      const res = await importMcp.mutateAsync(await file.text());
      toastSuccess(`已导入 ${res.servers.length} 个连接器`);
      for (const w of res.warnings) toast.info(w);
    } catch (e) {
      toastError(e);
    }
  };

  const renderStatus = (s: S.Server) => {
    if (s.kind === 'data_domain') return <span className="text-sm text-muted-foreground">平台托管</span>;
    if (test.isPending && test.variables?.id === s.id)
      return (
        <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
          <I.LoaderCircle className="size-3.5 shrink-0 animate-spin" /> 测试中…
        </span>
      );
    const last = tested.get(s.id) ?? null;
    const res = last?.result ?? null;
    const at = last?.at ?? s.lastTestedAt ?? null;
    if (!at) return <span className="text-sm text-muted-foreground">未测试</span>;
    const ok = res ? res.ok : s.lastTestOk === true;
    const env = res ? (res.runtimeEnvironment ?? null) : (s.lastTestRuntimeEnvironment ?? null);
    const Icon = ok ? I.CircleCheck : I.CircleAlert;
    return (
      <span className="inline-flex max-w-full flex-col gap-0.5">
        <span className={cn('inline-flex items-center gap-1.5 text-sm', ok ? 'text-success' : 'text-danger')}>
          <Icon className="size-3.5 shrink-0" /> {ok ? '试连成功' : '未能连接'}
        </span>
        <span className="font-mono text-xs tabular-nums text-muted-foreground" title={formatDateTime(at)}>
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
      </span>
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
            <Button variant="ghost" size="none" aria-label={`查看使用该连接器的 ${names.length} 个专家`}>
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

  const renderName = (s: S.Server, cardMode = false) => {
    const label = displayName(s);
    return (
      <div className="flex min-w-0 flex-col gap-0.5">
        {s.kind === 'data_domain' ? (
          <span className={cn('font-medium text-fg', cardMode ? 'truncate' : 'text-base break-words')} title={label}>
            {label}
          </span>
        ) : (
          <Button
            variant="ghost"
            size="none"
            aria-label={`查看连接器 ${label}`}
            className={cn('w-full min-w-0 justify-start text-left', !cardMode && 'whitespace-normal')}
            onClick={(e) => {
              e.stopPropagation();
              trigger.track(e);
              setModal({ k: 'form', server: s });
            }}
          >
            <span className={cardMode ? 'block min-w-0 truncate' : 'break-words text-base'} title={label}>
              {label}
            </span>
          </Button>
        )}
        {label !== s.name && (
          <code
            className={cn('font-mono text-xs text-muted-foreground', cardMode ? 'truncate' : 'break-all')}
            title={s.name}
          >
            {s.name}
          </code>
        )}
      </div>
    );
  };

  const columns = [
    col<S.Server>('name', '名称', (s) => renderName(s), { width: 'minmax(160px,1.4fr)', locked: true }),
    col<S.Server>(
      'kind',
      '来源',
      (s) => <span className="text-sm text-muted-foreground">{KIND_META[s.kind].label}</span>,
      { width: '140px' },
    ),
    col<S.Server>(
      'address',
      '地址',
      (s) => (
        <code
          className="block overflow-hidden text-ellipsis whitespace-nowrap font-mono text-sm text-muted-foreground"
          title={detailOf(s)}
        >
          {detailOf(s) || '—'}
        </code>
      ),
      { width: 'minmax(180px,1.8fr)' },
    ),
    col<S.Server>('status', '连通状态', renderStatus, { width: '150px' }),
    col<S.Server>('tools', '工具', (s) => toolCountOf(s, tested.get(s.id) ?? null) ?? '—', {
      width: '72px',
      numeric: true,
    }),
    col<S.Server>('agents', '专家', renderAgents, { width: '72px', numeric: true }),
    col<S.Server>(
      'actions',
      '操作',
      (s) =>
        s.kind === 'data_domain' ? (
          allow('data_domains.read') && s.config.dataDomainId ? (
            <Link
              to="/data-domains/$dataDomainId"
              params={{ dataDomainId: s.config.dataDomainId }}
              search={{ backTo: location.href }}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              前往数据域
            </Link>
          ) : null
        ) : (
          <RowActionTrigger menu={rowMenu} row={s} label={`操作 ${displayName(s)}`} onTrigger={trigger.capture} />
        ),
      { width: '112px', align: 'end' },
    ),
  ];

  const createBtn = (ref?: typeof createBtnRef) => (
    <Button
      ref={ref}
      onClick={(e) => {
        trigger.track(e);
        setModal({ k: 'form', server: null });
      }}
    >
      <I.Plus data-icon="inline-start" /> 新建连接器
    </Button>
  );
  const closeModal = () => setModal(null);
  const dlg = { finalFocus: focusBack, onClose: closeModal };

  return (
    <CrudCollection
      section="servers"
      search={query}
      onSearchChange={(q) => setFilter({ q: q || undefined }, true)}
      sort={sort}
      onSortChange={(next) => setFilter({ sort: next === 'newest' ? undefined : next })}
      view={view}
      onViewChange={filtered.length > 0 ? (v) => setFilter({ view: v === 'cards' ? undefined : v }) : undefined}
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
      filterChips={[
        ...mkChip('q', '关键词', query.trim(), () => setFilter({ q: undefined }, true)),
        ...mkChip('kind', '来源', kind !== 'all' ? KIND_META[kind].label : undefined, () =>
          setFilter({ kind: undefined }),
        ),
      ]}
      onClearFilters={() => setFilter({ q: undefined, kind: undefined })}
      rows={filtered}
      rowKey={(s) => s.id}
      rowLabel={displayName}
      tableLabel="连接器列表"
      columns={columns}
      rowInteractive={(s) => s.kind !== 'data_domain'}
      onRowClick={inspector.open}
      cardGridClassName="grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))]"
      card={{ title: (s) => renderName(s, true) }}
      status={servers.status}
      error={servers.error}
      onRetry={() => void servers.refetch()}
      count={fullyLoaded ? filtered.length : undefined}
      beforeContent={
        agents.isError ? <ST.ErrorState error={agents.error} onRetry={() => void agents.refetch()} /> : undefined
      }
      headerActions={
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
                {canCreate && (
                  <DM.DropdownMenuItem
                    onSelect={() => {
                      trigger.capture(moreRef.current);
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
                      trigger.capture(moreRef.current);
                      importCtrl.open();
                    }}
                  >
                    <I.Upload /> {importMcp.isPending ? '导入中…' : '导入 .mcp.json'}
                  </DM.DropdownMenuItem>
                )}
              </DM.DropdownMenuContent>
            </DM.DropdownMenu>
          )}
        </>
      }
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
              trigger.track(e);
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
                <Button variant="outline" size="sm" onClick={() => setFilter({ q: undefined, kind: undefined })}>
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
        rows: (s) =>
          columns.slice(1, -1).map((c) => ({ label: c.header, value: c.cell?.(s) ?? '—', mono: Boolean(c.numeric) })),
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
      extra={
        <>
          <RowActionsMenu
            menu={rowMenu}
            items={(s) => [
              canTest && {
                label: test.isPending && test.variables?.id === s.id ? '测试中…' : '测试连接',
                icon: I.Plug,
                disabled: test.isPending,
                onSelect: () => startTest(s, trigger.ref.current),
              },
              { label: '工具与测试', icon: I.Wrench, onSelect: () => setModal({ k: 'toolCatalog', server: s }) },
              s.kind === 'generated' &&
                allow('servers.tools.manage') && {
                  label: '工具定义',
                  icon: I.Wrench,
                  onSelect: () => setModal({ k: 'tools', server: s }),
                },
              s.kind === 'generated' &&
                allow('servers.tokens.read') && {
                  label: '连接信息',
                  icon: I.KeyRound,
                  onSelect: () => setModal({ k: 'conn', server: s }),
                },
              allow('servers.delete') && {
                label: '删除',
                icon: I.Trash2,
                danger: true,
                separatorBefore: true,
                onSelect: () => setModal({ k: 'del', server: s }),
              },
            ]}
          />
          {modal?.k === 'catalog' && (
            <ConnectorCatalogDialog {...dlg} onPick={(item) => setModal({ k: 'form', server: null, initial: item })} />
          )}
          {modal?.k === 'form' && (
            <ServerFormDialog
              {...dlg}
              key={modal.server?.id ?? (modal.initial ? `catalog-${modal.initial.slug}` : 'new')}
              server={modal.server}
              initial={modal.initial ?? null}
              readOnly={modal.server !== null && !canUpdate}
              onSaved={(saved, created) => {
                clearTested(saved.id);
                setModal(created && saved.kind === 'generated' ? { k: 'tools', server: saved } : null);
              }}
            />
          )}
          {modal?.k === 'toolCatalog' && (
            <ToolCatalogDialog
              {...dlg}
              server={modal.server}
              lastTest={tested.get(modal.server.id) ?? null}
              pending={test.isPending}
              testing={test.isPending && test.variables?.id === modal.server.id}
              canTest={canTest}
              onRetest={(el) => startTest(modal.server, el)}
            />
          )}
          {modal?.k === 'tools' && (
            <ToolEditorDialog
              server={modal.server}
              finalFocus={focusBack}
              onClose={() => {
                clearTested(modal.server.id);
                closeModal();
              }}
            />
          )}
          {modal?.k === 'testEnv' && (
            <TestEnvironmentDialog
              {...dlg}
              server={modal.server}
              lastTest={tested.get(modal.server.id) ?? null}
              environments={envs.data ?? []}
              loading={envs.isFetching && envs.data === undefined}
              error={envs.isError ? envs.error : null}
              onRetry={() => void envs.refetch()}
              onConfirm={(envId) => {
                const srv = modal.server;
                closeModal();
                runTest(srv, envId === 'default' ? null : envId);
              }}
            />
          )}
          {modal?.k === 'conn' && <ConnectionDialog {...dlg} server={modal.server} />}
          {modal?.k === 'del' && <DeleteServerDialog {...dlg} server={modal.server} />}
        </>
      }
    />
  );
}
