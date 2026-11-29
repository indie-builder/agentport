import type { Server } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import {
  CircleAlert,
  CircleCheck,
  EllipsisVertical,
  KeyRound,
  LibraryBig,
  LoaderCircle,
  Plug,
  Plus,
  Trash2,
  Upload,
  Wrench,
} from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import type { DataColumn } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { EntityCard, DataView as ListDataView } from '../../components/list-scaffold.js';
import { RecordRows } from '../../components/record-rows.js';
import { ResourcePage } from '../../components/resource-page.js';
import { ErrorState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput } from '../../components/ui/file-input.js';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { cn } from '../../lib/cn.js';
import { formatDateTime, formatRelative, shortId } from '../../lib/format.js';
import {
  connectorCatalogQuery,
  meQuery,
  useAgents,
  useImportMcpFile,
  useServers,
} from '../../lib/queries.js';
import { buildFilterChips, patchSearch, type SearchPatch } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { ServerDialogs, useServerController } from './server-dialogs.js';
import { kindMeta } from './server-form-dialog.js';
import type { LastTest } from './tool-dialogs.js';

type ListedKind = Exclude<Server['kind'], 'knowledge'>;

const kindOptions = [
  { value: 'all', label: '全部来源' },
  ...(['stdio', 'http', 'generated', 'data_domain'] as const).map((k) => ({
    value: k,
    label: kindMeta[k].label,
  })),
];

function detailOf(server: Server): string {
  switch (server.kind) {
    case 'stdio':
      return [server.command, ...server.args].join(' ');
    case 'http':
      return server.url;
    case 'generated':
      return server.baseUrl;
    case 'knowledge':
      return server.config.knowledgeBaseId;
    case 'data_domain':
      return server.config.dataDomainId;
  }
}

const toolCountOf = (server: Server, lastTest: LastTest | null) =>
  lastTest?.result
    ? lastTest.result.ok
      ? lastTest.result.tools.length
      : null
    : (server.lastToolCount ?? null);

function ServerStatus(p: {
  server: Server;
  lastTest: LastTest | null;
  testing: boolean;
  alignEnd?: boolean;
}) {
  if (p.server.kind === 'data_domain')
    return <span className="text-sm text-muted-foreground">平台托管</span>;
  if (p.testing) {
    return (
      <span
        className={cn(
          'inline-flex items-center gap-1.5 text-sm text-muted-foreground',
          p.alignEnd && 'justify-end',
        )}
      >
        <LoaderCircle className="size-3.5 shrink-0 animate-spin" aria-hidden="true" /> 测试中…
      </span>
    );
  }
  const result = p.lastTest?.result ?? null;
  const testedAt = p.lastTest?.at ?? p.server.lastTestedAt ?? null;
  if (!testedAt) return <span className="text-sm text-muted-foreground">未测试</span>;
  const ok = result ? result.ok : p.server.lastTestOk === true;
  const env = result
    ? (result.runtimeEnvironment ?? null)
    : (p.server.lastTestRuntimeEnvironment ?? null);
  return (
    <div className={cn('flex min-w-0 flex-col gap-0.5', p.alignEnd && 'items-end')}>
      <span
        className={cn(
          'inline-flex items-center gap-1.5 text-sm',
          ok ? 'text-success' : 'text-danger',
        )}
      >
        {ok ? (
          <CircleCheck className="size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        {ok ? '试连成功' : '未能连接'}
      </span>
      <span
        className="font-mono text-xs tabular-nums text-muted-foreground"
        title={formatDateTime(testedAt)}
      >
        {formatRelative(testedAt)}
      </span>
      {env ? (
        <span
          className="max-w-full truncate font-mono text-xs text-muted-foreground"
          title={`${env.environmentName} · ${env.versionId} · ${env.imageId}`}
        >
          环境 {env.environmentName} · {shortId(env.versionId)}
        </span>
      ) : null}
    </div>
  );
}

export function ServersPage() {
  const me = useQuery(meQuery);
  const canCreate = can(me.data, 'servers.create');
  const canImport = can(me.data, 'servers.import');
  const canUpdate = can(me.data, 'servers.update');
  const canDelete = can(me.data, 'servers.delete');
  const canTest = can(me.data, 'servers.test');
  const canTools = can(me.data, 'servers.tools.manage');
  const canTokens = can(me.data, 'servers.tokens.read');
  const servers = useServers();
  const catalog = useQuery(connectorCatalogQuery);
  const agents = useAgents();
  const importMcp = useImportMcpFile();
  const search = useSearch({ from: '/_shell/servers' });
  const navigate = useNavigate({ from: '/servers' });
  const query = search.q ?? '';
  const kind = search.kind ?? 'all';
  const sort = search.sort ?? 'newest';
  const view: ListView = search.view ?? 'cards';
  const setFilter = (
    patch: SearchPatch<{
      q?: string;
      kind?: ListedKind;
      sort?: 'newest' | 'name';
      view?: ListView;
    }>,
    replace = false,
  ) => void navigate({ to: '/servers', search: (prev) => patchSearch(prev, patch), replace });

  const createButtonRef = useRef<HTMLButtonElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const actionTriggerRef = useRef<HTMLElement | null>(null);
  const [importController] = useState(createFileInputController);
  const [rowMenu] = useState(() => createMenuController<Server>());
  const ctrl = useServerController(() => createButtonRef.current ?? moreTriggerRef.current);

  const all = servers.data ?? [];
  const fullyLoaded = servers.data !== undefined && !servers.hasNextPage;
  const catalogNames = useMemo(
    () => new Map((catalog.data ?? []).map((item) => [item.slug, item.name])),
    [catalog.data],
  );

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

  const { agentCounts, agentNames } = useMemo(() => {
    const counts = new Map<string, number>();
    const names = new Map<string, string[]>();
    for (const agent of agents.data ?? []) {
      for (const id of agent.serverIds ?? []) {
        counts.set(id, (counts.get(id) ?? 0) + 1);
        const list = names.get(id);
        if (list) list.push(agent.name);
        else names.set(id, [agent.name]);
      }
    }
    return { agentCounts: counts, agentNames: names };
  }, [agents.data]);

  const importFile = async (file: File) => {
    if (file.size > 1_048_576)
      return toastError(new Error('导入文件不能超过 1 MB，请精简后重试。'));
    try {
      const result = await importMcp.mutateAsync(await file.text());
      toastSuccess(`已导入 ${result.servers.length} 个连接器`);
      for (const warning of result.warnings) toast.info(warning);
    } catch (error) {
      toastError(error);
    }
  };

  const renderAgentsCell = (server: Server) => {
    if (agents.isError) return '未知';
    if (agents.isPending) return '加载中…';
    const count = agentCounts.get(server.id) ?? 0;
    if (count === 0) return 0;
    return (
      <Popover>
        <PopoverTrigger
          onClick={(e) => e.stopPropagation()}
          render={
            <Button variant="ghost" size="none" aria-label={`查看使用该连接器的 ${count} 个专家`}>
              <span className="px-1.5 font-normal tabular-nums">{count}</span>
            </Button>
          }
        />
        <PopoverContent align="end" className="w-64" onClick={(e) => e.stopPropagation()}>
          <p className="text-xs text-muted-foreground">使用该连接器的专家</p>
          <ul className="flex flex-col gap-1">
            {(agentNames.get(server.id) ?? []).map((name) => (
              <li key={name} className="break-words text-sm text-fg">
                {name}
              </li>
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    );
  };

  const renderTitle = (server: Server) => {
    const displayName = catalogNames.get(server.name) ?? server.name;
    return (
      <div className="flex min-w-0 flex-col gap-0.5">
        {server.kind === 'data_domain' ? (
          <span className="truncate font-medium text-fg" title={displayName}>
            {displayName}
          </span>
        ) : (
          <Button
            variant="ghost"
            size="none"
            aria-label={`查看连接器 ${displayName}`}
            className="w-full min-w-0 justify-start text-left whitespace-normal"
            onClick={(e) =>
              ctrl.openModal({ kind: 'form', server, initial: null }, e.currentTarget)
            }
          >
            <span className="block min-w-0 truncate text-base" title={displayName}>
              {displayName}
            </span>
          </Button>
        )}
        {displayName === server.name ? null : (
          <code className="truncate font-mono text-xs text-muted-foreground" title={server.name}>
            {server.name}
          </code>
        )}
      </div>
    );
  };

  const renderMenu = (server: Server) => {
    if (server.kind === 'data_domain') return null;
    const displayName = catalogNames.get(server.name) ?? server.name;
    const capture = (e: { currentTarget: HTMLElement }) => {
      actionTriggerRef.current = e.currentTarget;
    };
    return (
      <DropdownMenuTrigger
        controller={rowMenu}
        payload={server}
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`操作 ${displayName}`}
            onFocus={capture}
            onPointerDown={capture}
            onClick={capture}
          >
            <EllipsisVertical />
          </Button>
        }
      />
    );
  };

  const columns: DataColumn<Server>[] = [
    { id: 'name', header: '名称', locked: true, width: 'minmax(160px,1.4fr)', cell: renderTitle },
    col.text('kind', '来源', (s) => kindMeta[s.kind].label, {
      muted: true,
      sortable: false,
      width: '140px',
    }),
    col.mono('address', '地址', detailOf, { sortable: false, width: 'minmax(180px,1.8fr)' }),
    {
      id: 'status',
      header: '连通状态',
      width: '150px',
      cell: (s) => (
        <ServerStatus
          server={s}
          lastTest={ctrl.tested.get(s.id) ?? null}
          testing={ctrl.testingId === s.id}
        />
      ),
    },
    {
      id: 'tools',
      header: '工具',
      numeric: true,
      width: '72px',
      cell: (s) => toolCountOf(s, ctrl.tested.get(s.id) ?? null) ?? '—',
    },
    { id: 'agents', header: '专家', numeric: true, width: '72px', cell: renderAgentsCell },
    col.actions(renderMenu, { width: '32px', locked: false }),
  ];

  const activeFilters = buildFilterChips([
    query.trim()
      ? {
          key: 'q',
          label: '关键词',
          value: query.trim(),
          onRemove: () => setFilter({ q: undefined }, true),
        }
      : null,
    kind !== 'all'
      ? {
          key: 'kind',
          label: '来源',
          value: kindMeta[kind].label,
          onRemove: () => setFilter({ kind: undefined }),
        }
      : null,
  ]);

  return (
    <ResourcePage
      section="servers"
      query={query}
      onQueryChange={(q) => setFilter({ q: q || undefined }, true)}
      sort={sort}
      onSortChange={(next) => setFilter({ sort: next === 'newest' ? undefined : next })}
      count={fullyLoaded ? filtered.length : undefined}
      status={servers.status}
      menuFilters={
        <FilterSelect
          value={kind}
          onValueChange={(next) =>
            setFilter({ kind: next === 'all' ? undefined : (next as ListedKind) })
          }
          options={kindOptions}
          label="按来源筛选"
          className="w-full"
        />
      }
      activeFilterCount={kind === 'all' ? 0 : 1}
      actions={
        <>
          <FileInput
            controller={importController}
            aria-label="导入连接器配置"
            accept="application/json,.json"
            disabled={importMcp.isPending}
            className="contents"
            onValueChange={(files, details) => {
              details.cancel();
              if (files[0]) void importFile(files[0]);
            }}
          />
          {canCreate && !(servers.data && all.length === 0) ? (
            <Button
              ref={createButtonRef}
              onClick={(e) =>
                ctrl.openModal({ kind: 'form', server: null, initial: null }, e.currentTarget)
              }
            >
              <Plus data-icon="inline-start" /> 新建连接器
            </Button>
          ) : null}
          {canCreate || canImport ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button ref={moreTriggerRef} variant="ghost" size="icon" aria-label="更多操作">
                    <EllipsisVertical aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" sideOffset={4} className="w-44">
                <DropdownMenuGroup>
                  {canCreate ? (
                    <DropdownMenuItem
                      onSelect={() => ctrl.openModal({ kind: 'catalog' }, moreTriggerRef.current)}
                    >
                      <LibraryBig aria-hidden="true" /> 浏览目录
                    </DropdownMenuItem>
                  ) : null}
                  {canImport ? (
                    <DropdownMenuItem
                      disabled={importMcp.isPending}
                      aria-busy={importMcp.isPending}
                      onSelect={() => {
                        ctrl.openModal(null, moreTriggerRef.current);
                        importController.open();
                      }}
                    >
                      <Upload aria-hidden="true" />
                      {importMcp.isPending ? '导入中…' : '导入 .mcp.json'}
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </>
      }
      {...(filtered.length > 0
        ? {
            toolbarActions: (
              <ViewToggle
                value={view}
                onChange={(next) => setFilter({ view: next === 'cards' ? undefined : next })}
              />
            ),
          }
        : {})}
    >
      {agents.isError ? (
        <ErrorState error={agents.error} onRetry={() => void agents.refetch()} />
      ) : null}

      <ListDataView
        view={view}
        items={filtered}
        itemKey={(s) => s.id}
        rowLabel={(s) => catalogNames.get(s.name) ?? s.name}
        label="连接器列表"
        hideRowCount
        isLoading={servers.isPending}
        error={servers.isError && servers.data === undefined ? servers.error : undefined}
        refreshError={servers.isError && servers.data !== undefined ? servers.error : undefined}
        onRetry={() => void servers.refetch()}
        loadingRows={4}
        isEmpty={fullyLoaded && filtered.length === 0}
        isFiltered={all.length > 0}
        activeFilters={activeFilters}
        onClearFilters={() => setFilter({ q: undefined, kind: undefined })}
        filteredEmpty={{ title: '没有匹配的连接器' }}
        empty={{
          scale: 'page',
          specimen: 'connectors',
          title: '还没有连接器',
          description: '连接 MCP 服务或外部 HTTP API，让专家调用真实工具。',
          action: canCreate ? (
            <Button
              onClick={(e) =>
                ctrl.openModal({ kind: 'form', server: null, initial: null }, e.currentTarget)
              }
            >
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建连接器
            </Button>
          ) : undefined,
          secondaryAction: canCreate ? (
            <Button
              variant="outline"
              onClick={(e) => ctrl.openModal({ kind: 'catalog' }, e.currentTarget)}
            >
              从目录浏览
            </Button>
          ) : undefined,
          footer: canCreate ? undefined : '当前账户没有创建连接器的权限。',
        }}
        columns={columns}
        rowInteractive={(s) => s.kind !== 'data_domain'}
        onRowClick={(server, trigger) => ctrl.openModal({ kind: 'tools-catalog', server }, trigger)}
        pagination={{ query: servers, errorTitle: '列表没有加载完' }}
        renderCard={(s) => {
          const detail = detailOf(s);
          return (
            <EntityCard
              titleAttr={catalogNames.get(s.name) ?? s.name}
              title={renderTitle(s)}
              action={renderMenu(s)}
            >
              <RecordRows
                rows={[
                  { label: '来源', value: kindMeta[s.kind].label },
                  {
                    label: '地址',
                    value: <span className="block truncate">{detail || '—'}</span>,
                    mono: true,
                    title: detail,
                  },
                  {
                    label: '连通状态',
                    value: (
                      <ServerStatus
                        server={s}
                        lastTest={ctrl.tested.get(s.id) ?? null}
                        testing={ctrl.testingId === s.id}
                        alignEnd
                      />
                    ),
                  },
                  { label: '工具', value: toolCountOf(s, ctrl.tested.get(s.id) ?? null) ?? '—' },
                  { label: '专家', value: renderAgentsCell(s) },
                ]}
              />
            </EntityCard>
          );
        }}
      />

      <DropdownMenu controller={rowMenu}>
        <DropdownMenuContent
          align="end"
          sideOffset={4}
          className="w-40"
          onClick={(e) => e.stopPropagation()}
        >
          {(state) => {
            const server = state.payload as Server | undefined;
            if (!server) return null;
            const trigger = actionTriggerRef.current;
            const testing = ctrl.testingId === server.id;
            const generated = server.kind === 'generated';
            return (
              <>
                <DropdownMenuGroup>
                  {canTest ? (
                    <DropdownMenuItem
                      disabled={ctrl.testPending}
                      onSelect={() => trigger && ctrl.startTest(server, trigger)}
                    >
                      <Plug /> {testing ? '测试中…' : '测试连接'}
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuItem
                    onSelect={() => ctrl.openModal({ kind: 'tools-catalog', server }, trigger)}
                  >
                    <Wrench /> 工具与测试
                  </DropdownMenuItem>
                  {generated && canTools ? (
                    <DropdownMenuItem
                      onSelect={() => ctrl.openModal({ kind: 'tools-editor', server }, trigger)}
                    >
                      <Wrench /> 工具定义
                    </DropdownMenuItem>
                  ) : null}
                  {generated && canTokens ? (
                    <DropdownMenuItem
                      onSelect={() => ctrl.openModal({ kind: 'connection', server }, trigger)}
                    >
                      <KeyRound /> 连接信息
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuGroup>
                {canDelete ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuGroup>
                      <DropdownMenuItem
                        variant="destructive"
                        onSelect={() => ctrl.openModal({ kind: 'delete', server }, trigger)}
                      >
                        <Trash2 /> 删除
                      </DropdownMenuItem>
                    </DropdownMenuGroup>
                  </>
                ) : null}
              </>
            );
          }}
        </DropdownMenuContent>
      </DropdownMenu>

      <ServerDialogs ctrl={ctrl} canUpdate={canUpdate} canTest={canTest} />
    </ResourcePage>
  );
}
