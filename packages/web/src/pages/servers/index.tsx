import type { Server } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { EllipsisVertical, LibraryBig, Plus, Upload } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { ResourcePage } from '../../components/resource-page.js';
import { type EmptyFilterChip, ErrorState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput } from '../../components/ui/file-input.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import {
  connectorCatalogQuery,
  meQuery,
  useAgents,
  useImportMcpFile,
  useServers,
} from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import {
  createServerColumns,
  detailOf,
  ServerCardList,
  type ServerViewHandlers,
} from './server-columns.js';
import { ServerDialogs, useServerController } from './server-dialogs.js';
import { kindMeta } from './shared.js';

type ListedKind = Exclude<Server['kind'], 'knowledge'>;

const kindOptions = [
  { value: 'all', label: '全部来源' },
  { value: 'stdio', label: kindMeta.stdio.label },
  { value: 'http', label: kindMeta.http.label },
  { value: 'generated', label: kindMeta.generated.label },
  { value: 'data_domain', label: kindMeta.data_domain.label },
];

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
    patch: {
      q?: string | undefined;
      kind?: ListedKind | undefined;
      sort?: 'newest' | 'name' | undefined;
      view?: ListView | undefined;
    },
    replace = false,
  ): void => {
    void navigate({ to: '/servers', search: (previous) => ({ ...previous, ...patch }), replace });
  };

  const createButtonRef = useRef<HTMLButtonElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const [importController] = useState(createFileInputController);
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
      .filter((server) => {
        if (kind !== 'all' && server.kind !== kind) return false;
        return [server.name, catalogNames.get(server.name), server.description, detailOf(server)]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(needle);
      })
      .sort((left, right) =>
        sort === 'name'
          ? (catalogNames.get(left.name) ?? left.name).localeCompare(
              catalogNames.get(right.name) ?? right.name,
              'zh-CN',
            )
          : Date.parse(right.createdAt) - Date.parse(left.createdAt),
      );
  }, [all, catalogNames, kind, query, sort]);

  const { agentCounts, agentNames } = useMemo(() => {
    const counts = new Map<string, number>();
    const names = new Map<string, string[]>();
    for (const agent of agents.data ?? []) {
      for (const serverId of agent.serverIds ?? []) {
        counts.set(serverId, (counts.get(serverId) ?? 0) + 1);
        const list = names.get(serverId);
        if (list) list.push(agent.name);
        else names.set(serverId, [agent.name]);
      }
    }
    return { agentCounts: counts, agentNames: names };
  }, [agents.data]);

  const importFile = async (file: File): Promise<void> => {
    if (file.size > 1_048_576) {
      toastError(new Error('导入文件不能超过 1 MB，请精简后重试。'));
      return;
    }
    try {
      const result = await importMcp.mutateAsync(await file.text());
      toastSuccess(`已导入 ${result.servers.length} 个连接器`);
      for (const warning of result.warnings) toast.info(warning);
    } catch (error) {
      toastError(error);
    }
  };

  const viewHandlers: ServerViewHandlers = {
    catalogNames,
    tested: ctrl.tested,
    testingId: ctrl.testingId,
    testPending: ctrl.testPending,
    agentsPending: agents.isPending,
    agentsError: agents.isError,
    agentCounts,
    agentNames,
    canTest,
    canTools,
    canTokens,
    canDelete,
    onEdit: (server, trigger) => ctrl.openModal({ kind: 'form', server, initial: null }, trigger),
    onTest: ctrl.startTest,
    onCatalog: (server, trigger) => ctrl.openModal({ kind: 'tools-catalog', server }, trigger),
    onTools: (server, trigger) => ctrl.openModal({ kind: 'tools-editor', server }, trigger),
    onConnection: (server, trigger) => ctrl.openModal({ kind: 'connection', server }, trigger),
    onDelete: (server, trigger) => ctrl.openModal({ kind: 'delete', server }, trigger),
  };

  const activeFilters: EmptyFilterChip[] = [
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
            value: kindMeta[kind].label,
            onRemove: () => setFilter({ kind: undefined }),
          },
        ]
      : []),
  ];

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
              const file = files[0];
              if (file) void importFile(file);
            }}
          />
          {canCreate && !(servers.data && all.length === 0) ? (
            <Button
              ref={createButtonRef}
              onClick={(event) =>
                ctrl.openModal({ kind: 'form', server: null, initial: null }, event.currentTarget)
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

      <ListStateBoundary
        isLoading={servers.isPending}
        error={servers.isError && servers.data === undefined ? servers.error : undefined}
        refreshError={servers.isError && servers.data !== undefined ? servers.error : undefined}
        onRetry={() => void servers.refetch()}
        loadingRows={4}
        loadingLayout={view === 'cards' ? 'cards' : 'rows'}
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
              onClick={(event) =>
                ctrl.openModal({ kind: 'form', server: null, initial: null }, event.currentTarget)
              }
            >
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建连接器
            </Button>
          ) : undefined,
          secondaryAction: canCreate ? (
            <Button
              variant="outline"
              onClick={(event) => ctrl.openModal({ kind: 'catalog' }, event.currentTarget)}
            >
              从目录浏览
            </Button>
          ) : undefined,
          footer: canCreate ? undefined : '当前账户没有创建连接器的权限。',
        }}
      >
        {view === 'cards' ? (
          <ServerCardList servers={filtered} h={viewHandlers} />
        ) : (
          <DataTable
            rows={filtered}
            columns={createServerColumns(viewHandlers)}
            rowKey={(server) => server.id}
            rowLabel={(server) => catalogNames.get(server.name) ?? server.name}
            label="连接器列表"
            loading={servers.isPending}
            hideRowCount
            rowInteractive={(server) => server.kind !== 'data_domain'}
            onRowClick={(server, trigger) =>
              ctrl.openModal({ kind: 'tools-catalog', server }, trigger)
            }
          />
        )}
      </ListStateBoundary>

      <CursorListFooter query={servers} errorTitle="列表没有加载完" />
      <ServerDialogs ctrl={ctrl} canUpdate={canUpdate} canTest={canTest} />
    </ResourcePage>
  );
}
