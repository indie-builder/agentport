import {
  PLUGIN_ZIP_MAX_BYTES as maxPluginBytes,
  nativePluginInstallInputSchema,
  type PluginWithAgentCount,
  pluginInputSchema,
  slugSchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import {
  Download,
  EllipsisVertical,
  PackagePlus,
  Pencil,
  Puzzle,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import type { DataColumn } from '../../components/data-table.js';
import { FormDialog, FormField, RhfInput } from '../../components/form-fields.js';
import {
  ActionConfirm,
  EntityCard,
  DataView as ListDataView,
  ListStateBoundary,
  useActionConfirm,
  useEntitySnapshot,
} from '../../components/list-scaffold.js';
import { RecordRows } from '../../components/record-rows.js';
import { ResourcePage } from '../../components/resource-page.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { FieldGroup } from '../../components/ui/field.js';
import {
  createFileInputController,
  FileInput,
  FileInputTrigger,
} from '../../components/ui/file-input.js';
import { Input } from '../../components/ui/input.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import {
  meQuery,
  useDeletePlugin,
  useImportNativePlugin,
  useImportPlugin,
  useInstallNativePlugin,
  useNativePlugins,
  usePlugins,
  useUpdatePlugin,
} from '../../lib/queries.js';
import { buildFilterChips, matchesQuery, patchSearch, type SearchPatch } from '../../lib/search.js';
import { compareBySort } from '../../lib/sort.js';
import { col } from '../../lib/table-columns.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const pluginFormSchema = pluginInputSchema.pick({ slug: true, name: true, description: true });
const installFormSchema = nativePluginInstallInputSchema.extend({
  slug: slugSchema.or(z.literal('')),
});

const pluginSourceLabel = (p: PluginWithAgentCount) =>
  p.sourceId ? p.sourceId.slice(p.sourceId.indexOf('@') + 1) : '本地 ZIP';

const pluginCapabilitySummary = ({ capabilities: c }: PluginWithAgentCount) => {
  const parts = [
    c.skills.length > 0 && `${c.skills.length} 技能`,
    c.agents.length > 0 && `${c.agents.length} 子智能体`,
    c.mcpServers.length > 0 && `${c.mcpServers.length} MCP`,
    c.hasHooks && 'hooks',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : '—';
};

function PluginDialog({
  plugin,
  onClose,
  finalFocus,
}: {
  plugin: PluginWithAgentCount | null;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const snapshot = useEntitySnapshot(plugin);
  const update = useUpdatePlugin();
  const pending = update.isPending;
  const form = useZodForm(pluginFormSchema, {
    defaultValues: {
      slug: snapshot?.slug ?? '',
      name: snapshot?.name ?? '',
      description: snapshot?.description ?? '',
    },
  });

  useEffect(() => {
    if (plugin)
      form.reset({ slug: plugin.slug, name: plugin.name, description: plugin.description });
  }, [plugin, form]);

  if (!snapshot) return null;

  const submit = form.handleSubmit((values) => {
    if (pending || !plugin) return;
    update.mutate(
      {
        id: plugin.id,
        input: { name: values.name, description: values.description },
        expectedUpdatedAt: plugin.updatedAt,
      },
      {
        onSuccess: () => {
          toastSuccess('插件已保存');
          form.reset(values);
          onClose();
        },
        onError: toastError,
      },
    );
  });

  return (
    <FormDialog
      open={plugin !== null}
      onClose={onClose}
      title="编辑插件"
      formId="plugin-edit-form"
      finalFocus={finalFocus}
      isDirty={form.formState.isDirty}
      isSubmitting={pending}
      onSubmit={submit}
      confirmDiscard={{ draft: '插件名称与描述的修改会丢失。' }}
    >
      <FieldGroup>
        <FormField label="标识" htmlFor="plugin-slug" disabled={pending}>
          <Input id="plugin-slug" value={snapshot.slug} disabled className="font-mono" />
        </FormField>
        {(
          [
            ['name', 'plugin-name', '名称'],
            ['description', 'plugin-description', '描述'],
          ] as const
        ).map(([name, id, label]) => (
          <RhfInput
            key={name}
            control={form.control}
            name={name}
            id={id}
            label={label}
            disabled={pending}
          />
        ))}
      </FieldGroup>
    </FormDialog>
  );
}

function InstallPluginDialog({
  open,
  onClose,
  finalFocus,
  canImport,
}: {
  open: boolean;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
  canImport: boolean;
}) {
  const install = useInstallNativePlugin();
  const importNative = useImportNativePlugin();
  const [tab, setTab] = useState<'market' | 'installed'>('market');
  const [results, setResults] = useState<Array<{ id: string; name: string }>>([]);
  const native = useNativePlugins(open && tab === 'installed');
  const pending = install.isPending || importNative.isPending;
  const form = useZodForm(installFormSchema, {
    defaultValues: { marketplace: '', plugin: '', slug: '' },
  });

  const onInstalled = (
    fallbackMsg: string,
    {
      plugin,
      warnings,
      reused,
    }: { plugin: { id: string; name: string }; warnings: string[]; reused?: boolean },
  ) => {
    toastSuccess(reused ? '已在插件库' : fallbackMsg);
    for (const warning of warnings) toast.warning(warning);
    setResults((prev) => (prev.some((i) => i.id === plugin.id) ? prev : [...prev, plugin]));
  };

  const submit = form.handleSubmit((values) => {
    if (pending) return;
    install.mutate(
      {
        marketplace: values.marketplace,
        plugin: values.plugin,
        ...(values.slug === '' ? {} : { slug: values.slug }),
      },
      { onSuccess: (res) => onInstalled('已安装', res), onError: toastError },
    );
  });

  return (
    <FormDialog
      open={open}
      onClose={onClose}
      title="安装插件"
      formId="plugin-install-form"
      finalFocus={finalFocus}
      isSubmitting={pending}
      submitLabel="安装"
      submittingLabel="安装中…"
      {...(tab === 'market' ? { onSubmit: submit } : { footer: null })}
    >
      {results.length > 0 ? (
        <div role="status" className="flex flex-col gap-1 border-y py-2 text-sm">
          <span className="text-xs text-muted-foreground">已加入插件库，可继续打开详情：</span>
          {results.map((item) => (
            <Link
              key={item.id}
              to="/plugins/$pluginId"
              params={{ pluginId: item.id }}
              className="w-fit rounded-sm text-fg underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              打开「{item.name}」
            </Link>
          ))}
        </div>
      ) : null}
      <Tabs value={tab} onValueChange={(next) => setTab(next as 'market' | 'installed')}>
        <TabsList variant="line" aria-label="安装方式">
          <TabsTrigger value="market" disabled={pending}>
            从市场安装
          </TabsTrigger>
          <TabsTrigger value="installed" disabled={pending}>
            已安装
          </TabsTrigger>
        </TabsList>
        <TabsContent value="market">
          <FieldGroup>
            {(
              [
                ['marketplace', 'plugin-marketplace', '市场来源', true, 'owner/repo 或 https://…'],
                ['plugin', 'plugin-name-input', '插件名', true, 'plugin-name'],
                ['slug', 'plugin-slug-input', '标识', false, '可选，默认用插件清单里的名字'],
              ] as const
            ).map(([name, id, label, required, placeholder]) => (
              <RhfInput
                key={name}
                control={form.control}
                name={name}
                id={id}
                label={label}
                required={required}
                disabled={pending}
                placeholder={placeholder}
              />
            ))}
          </FieldGroup>
        </TabsContent>
        <TabsContent value="installed">
          <div className="flex flex-col gap-3">
            <div className="flex justify-end">
              <Button
                variant="outline"
                size="sm"
                onClick={() => void native.refetch()}
                disabled={native.isFetching || pending}
              >
                <RefreshCw
                  data-icon="inline-start"
                  className={native.isFetching ? 'animate-spin' : undefined}
                  aria-hidden="true"
                />
                {native.isFetching ? '刷新中…' : '刷新'}
              </Button>
            </div>
            <ListStateBoundary
              isLoading={native.isPending}
              error={native.error}
              onRetry={() => void native.refetch()}
              loadingRows={2}
              isEmpty={native.data?.installed.length === 0}
              empty={{
                scale: 'inline',
                icon: <Puzzle aria-hidden="true" />,
                title: '还没有已安装的插件',
                action: (
                  <Button variant="outline" size="sm" onClick={() => setTab('market')}>
                    去市场浏览
                  </Button>
                ),
              }}
            >
              <ul aria-label="已安装的插件" className="divide-y divide-line border-y">
                {(native.data?.installed ?? []).map((item) => {
                  const importing =
                    importNative.isPending && importNative.variables?.pluginId === item.pluginId;
                  return (
                    <li
                      key={item.pluginId}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm"
                    >
                      <span className="min-w-0 truncate font-mono" title={item.pluginId}>
                        {item.pluginId}
                      </span>
                      {item.version ? (
                        <span className="text-xs text-muted-foreground">{item.version}</span>
                      ) : null}
                      <div className="ml-auto">
                        {item.imported ? (
                          <Badge variant="secondary">已加入</Badge>
                        ) : canImport ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={pending}
                            aria-busy={importing}
                            onClick={() =>
                              !pending &&
                              importNative.mutate(
                                { pluginId: item.pluginId },
                                {
                                  onSuccess: (res) => onInstalled('已加入插件库', res),
                                  onError: toastError,
                                },
                              )
                            }
                          >
                            {importing ? '加入中…' : '加入插件库'}
                          </Button>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </ListStateBoundary>
          </div>
        </TabsContent>
      </Tabs>
    </FormDialog>
  );
}

export function PluginsPage() {
  const me = useQuery(meQuery);
  const canImport = can(me.data, 'plugins.import');
  const canInstall = can(me.data, 'plugins.install');
  const canUpdate = can(me.data, 'plugins.update');
  const canDelete = can(me.data, 'plugins.delete');
  const canExport = can(me.data, 'plugins.export');
  const plugins = usePlugins();
  const remove = useDeletePlugin();
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/plugins/' });
  const query = search.q ?? '';
  const sort = search.sort ?? 'newest';
  const view: ListView = search.view ?? 'cards';
  const [editing, setEditing] = useState<PluginWithAgentCount | null>(null);
  const [installing, setInstalling] = useState(false);
  const installButtonRef = useRef<HTMLButtonElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const [importController] = useState(createFileInputController);
  const importPlugin = useImportPlugin();
  const actionTriggerRef = useRef<HTMLElement | null>(null);
  const [rowMenu] = useState(() => createMenuController<PluginWithAgentCount>());
  const confirmDelete = useActionConfirm<PluginWithAgentCount>(async (plugin) => {
    await remove.mutateAsync(plugin.id);
    toastSuccess('插件已删除');
  });

  const panelFocus = () =>
    actionTriggerRef.current?.isConnected
      ? actionTriggerRef.current
      : (installButtonRef.current ?? moreTriggerRef.current);

  const setSearch = (
    patch: SearchPatch<{ q?: string; sort?: 'newest' | 'name'; view?: ListView }>,
    replace = false,
  ) => void navigate({ to: '/plugins', search: patchSearch(search, patch), replace });

  const visiblePlugins = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return (plugins.data ?? [])
      .filter((p) => matchesQuery([p.name, p.slug, p.runtimeName, p.description], term))
      .sort((a, b) => compareBySort(a, b, sort));
  }, [plugins.data, query, sort]);

  const importZip = async (file: File) => {
    if (file.size > maxPluginBytes)
      return toastError(new Error('插件包不能超过 4 MB，请精简后重试。'));
    const slug = file.name
      .replace(/\.zip$/i, '')
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
    if (!slug)
      return toastError(new Error('无法从文件名得到插件标识，请把 ZIP 重命名为合法的插件名。'));
    try {
      const result = await importPlugin.mutateAsync({ file, slug });
      toastSuccess(`已导入「${result.plugin.name}」`);
      for (const warning of result.warnings) toast.warning(warning);
      await navigate({ to: '/plugins/$pluginId', params: { pluginId: result.plugin.id } });
    } catch (error) {
      toastError(error);
    }
  };

  const renderMenuTrigger = (plugin: PluginWithAgentCount) => {
    const capture = (e: { currentTarget: HTMLElement }) => {
      actionTriggerRef.current = e.currentTarget;
    };
    return (
      <DropdownMenuTrigger
        controller={rowMenu}
        payload={plugin}
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`操作 ${plugin.name}`}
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

  const columns: DataColumn<PluginWithAgentCount>[] = [
    {
      id: 'name',
      header: '插件',
      locked: true,
      width: 'minmax(220px,2fr)',
      sortValue: (p) => p.name,
      cell: (p) => (
        <div className="flex min-w-0 flex-col">
          <Link
            to="/plugins/$pluginId"
            params={{ pluginId: p.id }}
            title={p.name}
            className="block min-w-0 truncate rounded-sm text-sm font-medium text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {p.name}
          </Link>
          {p.description ? (
            <p className="truncate text-xs text-muted-foreground">{p.description}</p>
          ) : null}
        </div>
      ),
    },
    col.text('source', '来源', pluginSourceLabel, { muted: true, width: '140px' }),
    col.mono('version', '版本', (p) => p.version, { width: '96px' }),
    col.text('capabilities', '能力', pluginCapabilitySummary, {
      muted: true,
      sortable: false,
      width: '180px',
    }),
    col.text('agents', '专家', (p) => `${p.agentCount} 个专家`, {
      muted: true,
      align: 'end',
      sortValue: (p) => p.agentCount,
      width: '100px',
    }),
    col.actions(renderMenuTrigger, { width: '56px' }),
  ];

  const activeFilters = buildFilterChips([
    query.trim()
      ? {
          key: 'q',
          label: '关键词',
          value: query.trim(),
          onRemove: () => setSearch({ q: undefined }, true),
        }
      : null,
  ]);

  return (
    <ResourcePage
      section="plugins"
      query={query}
      onQueryChange={(next) => setSearch({ q: next || undefined }, true)}
      sort={sort}
      onSortChange={(next) => setSearch({ sort: next === 'newest' ? undefined : next })}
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
              if (files[0]) void importZip(files[0]);
            }}
          />
          {canInstall ? (
            <Button
              ref={installButtonRef}
              aria-haspopup="dialog"
              onClick={(e) => {
                actionTriggerRef.current = e.currentTarget;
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
                onChange={(next) => setSearch({ view: next === 'cards' ? undefined : next })}
              />
            ),
          }
        : {})}
    >
      <ListDataView
        view={view}
        items={visiblePlugins}
        itemKey={(plugin) => plugin.id}
        label="插件列表"
        storageKey="plugins-table"
        hideRowCount
        gridClassName="grid-cols-[repeat(auto-fill,minmax(min(100%,304px),1fr))]"
        isLoading={plugins.isPending}
        loadingLayout="rows"
        error={plugins.error}
        onRetry={() => void plugins.refetch()}
        loadingRows={4}
        isFiltered={(plugins.data?.length ?? 0) > 0}
        activeFilters={activeFilters}
        onClearFilters={() => setSearch({ q: undefined })}
        filteredEmpty={{ title: '没有匹配的插件' }}
        empty={{
          scale: 'page',
          specimen: 'plugins',
          title: '导入或安装扩展插件',
          description: '插件可一次性打包技能、子智能体、钩子与 MCP 配置。',
          action: canInstall ? (
            <Button
              aria-haspopup="dialog"
              onClick={(e) => {
                actionTriggerRef.current = e.currentTarget;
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
        columns={columns}
        pagination={{ query: plugins }}
        renderCard={(plugin) => (
          <EntityCard
            titleAttr={plugin.name}
            title={
              <Link
                to="/plugins/$pluginId"
                params={{ pluginId: plugin.id }}
                className="block min-w-0 truncate rounded-sm text-sm font-medium text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {plugin.name}
              </Link>
            }
            action={renderMenuTrigger(plugin)}
          >
            {plugin.description ? (
              <p className="line-clamp-2 break-words text-sm text-muted-foreground">
                {plugin.description}
              </p>
            ) : null}
            <RecordRows
              rows={[
                { label: '来源', value: pluginSourceLabel(plugin) },
                { label: '版本', value: plugin.version || '—', mono: true },
                { label: '能力', value: pluginCapabilitySummary(plugin) },
                { label: '专家', value: `${plugin.agentCount} 个专家` },
              ]}
            />
          </EntityCard>
        )}
      />

      <PluginDialog plugin={editing} finalFocus={panelFocus} onClose={() => setEditing(null)} />
      <InstallPluginDialog
        open={installing}
        canImport={canImport}
        finalFocus={panelFocus}
        onClose={() => setInstalling(false)}
      />
      <ActionConfirm
        state={confirmDelete}
        title="删除插件"
        description={(p) =>
          `「${p.name}」及其所有文件将被删除，绑定的 ${p.agentCount} 个专家会失去它。`
        }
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
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => confirmDelete.ask(plugin)}
                  >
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
