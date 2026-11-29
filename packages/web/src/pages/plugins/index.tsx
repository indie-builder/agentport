import {
  PLUGIN_ZIP_MAX_BYTES as maxPluginBytes,
  type PluginWithAgentCount,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import { Download, EllipsisVertical, PackagePlus, Pencil, Trash2, Upload } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { ResourcePage } from '../../components/resource-page.js';
import type { EmptyFilterChip } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import {
  createFileInputController,
  FileInput,
  FileInputTrigger,
} from '../../components/ui/file-input.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { meQuery, useImportPlugin, usePlugins } from '../../lib/queries.js';
import { matchesQuery } from '../../lib/search.js';
import { compareBySort } from '../../lib/sort.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { InstallPluginDialog } from './install-plugin-dialog.js';
import { DeletePluginDialog, PluginDialog } from './plugin-dialog.js';
import { PluginListViews } from './plugin-list-views.js';

export function PluginsPage() {
  const me = useQuery(meQuery);
  const canImport = can(me.data, 'plugins.import');
  const canInstall = can(me.data, 'plugins.install');
  const canUpdate = can(me.data, 'plugins.update');
  const canDelete = can(me.data, 'plugins.delete');
  const canExport = can(me.data, 'plugins.export');
  const plugins = usePlugins();
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/plugins/' });
  const query = search.q ?? '';
  const sort = search.sort ?? 'newest';
  const view: ListView = search.view ?? 'cards';
  const [editing, setEditing] = useState<PluginWithAgentCount | null>(null);
  const [deleting, setDeleting] = useState<PluginWithAgentCount | null>(null);
  const [installing, setInstalling] = useState(false);
  const installButtonRef = useRef<HTMLButtonElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const [importController] = useState(createFileInputController);
  const importPlugin = useImportPlugin();
  const actionTriggerRef = useRef<HTMLElement | null>(null);
  const [rowMenu] = useState(() => createMenuController<PluginWithAgentCount>());
  const panelFocus = (): HTMLElement | null =>
    actionTriggerRef.current?.isConnected
      ? actionTriggerRef.current
      : (installButtonRef.current ?? moreTriggerRef.current);

  const visiblePlugins = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return (plugins.data ?? [])
      .filter((plugin) =>
        matchesQuery([plugin.name, plugin.slug, plugin.runtimeName, plugin.description], term),
      )
      .sort((a, b) => compareBySort(a, b, sort));
  }, [plugins.data, query, sort]);

  const importZip = async (file: File): Promise<void> => {
    if (file.size > maxPluginBytes) {
      toastError(new Error('插件包不能超过 4 MB，请精简后重试。'));
      return;
    }
    const slug = file.name
      .replace(/\.zip$/i, '')
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
    if (slug.length === 0) {
      toastError(new Error('无法从文件名得到插件标识，请把 ZIP 重命名为合法的插件名。'));
      return;
    }
    try {
      const result = await importPlugin.mutateAsync({ file, slug });
      toastSuccess(`已导入「${result.plugin.name}」`);
      for (const warning of result.warnings) toast.warning(warning);
      await navigate({ to: '/plugins/$pluginId', params: { pluginId: result.plugin.id } });
    } catch (error) {
      toastError(error);
    }
  };

  const activeFilters: EmptyFilterChip[] | undefined = query.trim()
    ? [
        {
          key: 'q',
          label: '关键词',
          value: query.trim(),
          onRemove: () =>
            void navigate({ to: '/plugins', search: { ...search, q: undefined }, replace: true }),
        },
      ]
    : undefined;

  return (
    <ResourcePage
      section="plugins"
      query={query}
      onQueryChange={(next) =>
        void navigate({
          to: '/plugins',
          search: { ...search, q: next || undefined },
          replace: true,
        })
      }
      sort={sort}
      onSortChange={(next) =>
        void navigate({
          to: '/plugins',
          search: { ...search, sort: next === 'newest' ? undefined : next },
        })
      }
      count={visiblePlugins.length}
      countPartial={plugins.hasNextPage}
      status={plugins.status}
      actions={
        <>
          <FileInput
            controller={importController}
            aria-label="导入插件 ZIP"
            accept=".zip,application/zip"
            disabled={importPlugin.isPending}
            className="contents"
            onValueChange={(files, details) => {
              details.cancel();
              const file = files[0];
              if (file) void importZip(file);
            }}
          />
          {canInstall ? (
            <Button
              ref={installButtonRef}
              aria-haspopup="dialog"
              onClick={(event) => {
                actionTriggerRef.current = event.currentTarget;
                setInstalling(true);
              }}
            >
              <PackagePlus data-icon="inline-start" aria-hidden="true" /> 安装插件
            </Button>
          ) : null}
          {canImport ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    ref={moreTriggerRef}
                    variant="ghost"
                    size="icon"
                    aria-label="更多操作"
                    disabled={importPlugin.isPending}
                    aria-busy={importPlugin.isPending}
                  >
                    <EllipsisVertical aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" sideOffset={4} className="w-44">
                <DropdownMenuGroup>
                  <DropdownMenuItem
                    disabled={importPlugin.isPending}
                    aria-busy={importPlugin.isPending}
                    onSelect={() => importController.open()}
                  >
                    <Upload aria-hidden="true" />
                    {importPlugin.isPending ? '导入中…' : '导入插件 ZIP'}
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </>
      }
      {...(visiblePlugins.length > 0
        ? {
            toolbarActions: (
              <ViewToggle
                value={view}
                onChange={(next) =>
                  void navigate({
                    to: '/plugins',
                    search: { ...search, view: next === 'cards' ? undefined : next },
                  })
                }
              />
            ),
          }
        : {})}
    >
      <ListStateBoundary
        isLoading={plugins.isPending}
        error={plugins.error}
        onRetry={() => void plugins.refetch()}
        loadingRows={4}
        isEmpty={visiblePlugins.length === 0}
        isFiltered={(plugins.data?.length ?? 0) > 0}
        activeFilters={activeFilters}
        onClearFilters={() =>
          void navigate({ to: '/plugins', search: { ...search, q: undefined } })
        }
        filteredEmpty={{ title: '没有匹配的插件' }}
        empty={{
          scale: 'page',
          specimen: 'plugins',
          title: '导入或安装扩展插件',
          description: '插件可一次性打包技能、子智能体、钩子与 MCP 配置。',
          action: canInstall ? (
            <Button
              aria-haspopup="dialog"
              onClick={(event) => {
                actionTriggerRef.current = event.currentTarget;
                setInstalling(true);
              }}
            >
              <PackagePlus data-icon="inline-start" aria-hidden="true" /> 安装插件
            </Button>
          ) : canImport ? (
            <FileInputTrigger controller={importController}>
              <Upload data-icon="inline-start" aria-hidden="true" /> 导入 ZIP
            </FileInputTrigger>
          ) : undefined,
          secondaryAction:
            canInstall && canImport ? (
              <FileInputTrigger controller={importController} variant="outline">
                <Upload data-icon="inline-start" aria-hidden="true" /> 导入 ZIP
              </FileInputTrigger>
            ) : undefined,
          footer: canImport || canInstall ? undefined : '当前账号没有导入或安装插件的权限。',
        }}
      >
        <PluginListViews
          plugins={visiblePlugins}
          view={view}
          rowMenu={rowMenu}
          actionTriggerRef={actionTriggerRef}
        />
      </ListStateBoundary>

      {plugins.hasNextPage ? (
        <div className="flex justify-center pt-2">
          <Button
            variant="outline"
            size="sm"
            disabled={plugins.isFetchingNextPage}
            aria-busy={plugins.isFetchingNextPage}
            onClick={() => void plugins.fetchNextPage()}
          >
            {plugins.isFetchingNextPage ? '加载中…' : '加载更多'}
          </Button>
        </div>
      ) : null}

      <PluginDialog plugin={editing} finalFocus={panelFocus} onClose={() => setEditing(null)} />
      <InstallPluginDialog
        open={installing}
        canImport={canImport}
        finalFocus={panelFocus}
        onClose={() => setInstalling(false)}
      />
      <DeletePluginDialog
        plugin={deleting}
        finalFocus={panelFocus}
        onClose={() => setDeleting(null)}
      />
      <DropdownMenu controller={rowMenu}>
        <DropdownMenuContent align="end" sideOffset={4} className="w-44">
          {(state) => {
            const plugin = state.payload as PluginWithAgentCount | undefined;
            if (!plugin) return null;
            return (
              <DropdownMenuGroup>
                {canUpdate ? (
                  <DropdownMenuItem onSelect={() => setEditing(plugin)}>
                    <Pencil /> 编辑
                  </DropdownMenuItem>
                ) : null}
                {canExport ? (
                  <DropdownMenuItem render={<a href={`/api/plugins/${plugin.id}/export`} />}>
                    <Download /> 导出 ZIP
                  </DropdownMenuItem>
                ) : null}
                {canDelete ? (
                  <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(plugin)}>
                    <Trash2 /> 删除
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuGroup>
            );
          }}
        </DropdownMenuContent>
      </DropdownMenu>
    </ResourcePage>
  );
}
