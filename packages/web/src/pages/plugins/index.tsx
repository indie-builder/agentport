import * as S from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import * as I from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { CrudCollection } from '../../components/crud-collection.js';
import type { DataColumn } from '../../components/data-table.js';
import { useInspector } from '../../components/detail-inspector.js';
import { DialogShell } from '../../components/dialog-shell.js';
import { FormDialog, FormField } from '../../components/form-dialog.js';
import * as ST from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Dialog } from '../../components/ui/dialog.js';
import * as DM from '../../components/ui/dropdown-menu.js';
import { FieldGroup } from '../../components/ui/field.js';
import * as FI from '../../components/ui/file-input.js';
import * as T from '../../components/ui/tabs.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { formatDate } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { matchesQuery } from '../../lib/search.js';
import { compareBySort } from '../../lib/sort.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

type Plugin = S.PluginWithAgentCount;
type Modal = null | { k: 'edit' | 'del'; p: Plugin } | { k: 'install' };

const srcOf = (p: Plugin) =>
  p.sourceId ? p.sourceId.slice(p.sourceId.indexOf('@') + 1) : '本地 ZIP';
const capsOf = ({ capabilities: c }: Plugin) =>
  [
    c.skills.length && `${c.skills.length} 技能`,
    c.agents.length && `${c.agents.length} 子智能体`,
    c.mcpServers.length && `${c.mcpServers.length} MCP`,
    c.hasHooks && 'hooks',
  ]
    .filter(Boolean)
    .join(' · ') || '—';

const pluginRows = (p: Plugin, full = false) => [
  ...(full
    ? [
        { label: '标识', value: p.slug, mono: true },
        { label: '运行时名', value: p.runtimeName, mono: true },
      ]
    : []),
  { label: '来源', value: srcOf(p) },
  ...(!full ? [{ label: '版本', value: p.version || '—', mono: true }] : []),
  { label: '能力', value: capsOf(p) },
  { label: full ? '关联专家' : '专家', value: `${p.agentCount} 个专家` },
  ...(full ? [{ label: '更新于', value: formatDate(p.updatedAt) }] : []),
];

const editSchema = S.pluginInputSchema.pick({ slug: true, name: true, description: true });
const installSchema = S.nativePluginInstallInputSchema.extend({
  slug: S.slugSchema.or(z.literal('')),
});
const INSTALL_FIELDS = [
  ['marketplace', '市场来源', 'owner/repo 或 https://…', true],
  ['plugin', '插件名', 'plugin-name', true],
  ['slug', '标识', '可选，默认用插件清单里的名字', false],
] as const;
const LINK_CLS =
  'block min-w-0 truncate rounded-sm font-medium text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const col = (
  id: string,
  header: string,
  width: string,
  cell: NonNullable<DataColumn<Plugin>['cell']>,
  extra?: Pick<DataColumn<Plugin>, 'locked' | 'numeric' | 'align'>,
): DataColumn<Plugin> => ({ id, header, width, cell, ...extra });

export function PluginsPage() {
  const me = useQuery(Q.meQuery);
  const allow = (p: Parameters<typeof can>[1]) => can(me.data, p);
  const canImport = allow('plugins.import');
  const canInstall = allow('plugins.install');
  const plugins = Q.usePlugins();
  const update = Q.useUpdatePlugin();
  const remove = Q.useDeletePlugin();
  const importPlugin = Q.useImportPlugin();
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/plugins/' });
  const query = search.q ?? '';
  const sort = search.sort ?? 'newest';
  const view: ListView = search.view ?? 'cards';
  const setSearch = (patch: Partial<typeof search>, replace = false) =>
    void navigate({ to: '/plugins', search: { ...search, ...patch }, replace });

  const inspector = useInspector<Plugin>();
  const [modal, setModal] = useState<Modal>(null);
  const installBtnRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const [importCtrl] = useState(FI.createFileInputController);
  const [rowMenu] = useState(() => createMenuController<Plugin>());
  const mark = (e: { currentTarget: HTMLElement }) => {
    triggerRef.current = e.currentTarget;
  };
  const focusBack = () =>
    triggerRef.current?.isConnected
      ? triggerRef.current
      : (installBtnRef.current ?? moreRef.current);

  const all = plugins.data ?? [];
  const visible = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return all
      .filter((p) => matchesQuery([p.name, p.slug, p.runtimeName, p.description], term))
      .sort((a, b) => compareBySort(a, b, sort));
  }, [all, query, sort]);

  const importZip = async (file: File) => {
    if (file.size > S.PLUGIN_ZIP_MAX_BYTES)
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
      const res = await importPlugin.mutateAsync({ file, slug });
      toastSuccess(`已导入「${res.plugin.name}」`);
      for (const w of res.warnings) toast.warning(w);
      await navigate({ to: '/plugins/$pluginId', params: { pluginId: res.plugin.id } });
    } catch (err) {
      toastError(err);
    }
  };

  const openInstall = (e: { currentTarget: HTMLElement }) => {
    mark(e);
    setModal({ k: 'install' });
  };
  const nameLink = (p: Plugin, cls: string) => (
    <Link to="/plugins/$pluginId" params={{ pluginId: p.id }} title={p.name} className={cls}>
      {p.name}
    </Link>
  );
  const rowTrigger = (p: Plugin) => (
    <DM.DropdownMenuTrigger
      controller={rowMenu}
      payload={p}
      render={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`操作 ${p.name}`}
          onFocus={mark}
          onPointerDown={mark}
          onClick={mark}
        >
          <I.EllipsisVertical />
        </Button>
      }
    />
  );

  const columns = [
    col(
      'name',
      '名称',
      'minmax(180px,1.6fr)',
      (p) => (
        <div className="flex min-w-0 flex-col">
          {nameLink(p, `${LINK_CLS} text-base`)}
          {p.description && (
            <p className="truncate text-sm text-muted-foreground">{p.description}</p>
          )}
        </div>
      ),
      { locked: true },
    ),
    col('source', '来源', '128px', srcOf),
    col('version', '版本', '80px', (p) => <span className="font-mono">{p.version || '—'}</span>),
    col('caps', '能力', '176px', capsOf),
    col('agents', '专家', '96px', (p) => `${p.agentCount} 个专家`, { numeric: true }),
    col('actions', '操作', '36px', rowTrigger, { align: 'end' }),
  ];

  const installBtn = (ref?: typeof installBtnRef) => (
    <Button ref={ref} aria-haspopup="dialog" onClick={openInstall}>
      <I.PackagePlus data-icon="inline-start" /> 安装插件
    </Button>
  );
  const zipBtn = (variant?: 'outline') => (
    <FI.FileInputTrigger controller={importCtrl} {...(variant ? { variant } : {})}>
      <I.Upload data-icon="inline-start" /> 导入 ZIP
    </FI.FileInputTrigger>
  );
  const headerActions = (
    <>
      <FI.FileInput
        controller={importCtrl}
        aria-label="导入插件 ZIP"
        accept=".zip,application/zip"
        disabled={importPlugin.isPending}
        className="contents"
        onValueChange={(fs, d) => {
          d.cancel();
          if (fs[0]) void importZip(fs[0]);
        }}
      />
      {canInstall && installBtn(installBtnRef)}
      {canImport && (
        <DM.DropdownMenu>
          <DM.DropdownMenuTrigger
            render={
              <Button
                ref={moreRef}
                variant="ghost"
                size="icon"
                aria-label="更多操作"
                disabled={importPlugin.isPending}
                aria-busy={importPlugin.isPending}
              >
                <I.EllipsisVertical />
              </Button>
            }
          />
          <DM.DropdownMenuContent align="end" sideOffset={4} className="w-44">
            <DM.DropdownMenuGroup>
              <DM.DropdownMenuItem
                disabled={importPlugin.isPending}
                aria-busy={importPlugin.isPending}
                onSelect={() => importCtrl.open()}
              >
                <I.Upload /> {importPlugin.isPending ? '导入中…' : '导入插件 ZIP'}
              </DM.DropdownMenuItem>
            </DM.DropdownMenuGroup>
          </DM.DropdownMenuContent>
        </DM.DropdownMenu>
      )}
    </>
  );

  const delTarget = modal?.k === 'del' ? modal.p : null;
  const extra = (
    <>
      {modal?.k === 'edit' && (
        <FormDialog
          key={modal.p.id}
          title="编辑插件"
          schema={editSchema}
          finalFocus={focusBack}
          draft="插件名称与描述的修改会丢失。"
          defaultValues={{
            slug: modal.p.slug,
            name: modal.p.name,
            description: modal.p.description,
          }}
          onClose={() => setModal(null)}
          onSubmit={async (v) => {
            await update.mutateAsync({
              id: modal.p.id,
              input: { name: v.name, description: v.description },
              expectedUpdatedAt: modal.p.updatedAt,
            });
            toastSuccess('插件已保存');
          }}
        >
          {(f, { pending }) => (
            <>
              <FormField control={f.control} name="slug" label="标识" mono disabled />
              <FormField control={f.control} name="name" label="名称" disabled={pending} />
              <FormField control={f.control} name="description" label="描述" disabled={pending} />
            </>
          )}
        </FormDialog>
      )}
      {modal?.k === 'install' && (
        <InstallPluginDialog
          canImport={canImport}
          finalFocus={focusBack}
          onClose={() => setModal(null)}
        />
      )}
      <DM.DropdownMenu controller={rowMenu}>
        <DM.DropdownMenuContent align="end" sideOffset={4} className="w-44">
          {(s) => {
            const p = s.payload as Plugin | undefined;
            if (!p) return null;
            return (
              <DM.DropdownMenuGroup>
                {allow('plugins.update') && (
                  <DM.DropdownMenuItem onSelect={() => setModal({ k: 'edit', p })}>
                    <I.Pencil /> 编辑
                  </DM.DropdownMenuItem>
                )}
                {allow('plugins.export') && (
                  <DM.DropdownMenuItem render={<a href={`/api/plugins/${p.id}/export`} />}>
                    <I.Download /> 导出 ZIP
                  </DM.DropdownMenuItem>
                )}
                {allow('plugins.delete') && (
                  <DM.DropdownMenuItem
                    variant="destructive"
                    onSelect={() => setModal({ k: 'del', p })}
                  >
                    <I.Trash2 /> 删除
                  </DM.DropdownMenuItem>
                )}
              </DM.DropdownMenuGroup>
            );
          }}
        </DM.DropdownMenuContent>
      </DM.DropdownMenu>
    </>
  );

  return (
    <CrudCollection
      section="plugins"
      search={query}
      onSearchChange={(q) => setSearch({ q: q || undefined }, true)}
      sort={sort}
      onSortChange={(s) => setSearch({ sort: s === 'newest' ? undefined : s })}
      view={view}
      onViewChange={
        visible.length > 0 ? (v) => setSearch({ view: v === 'cards' ? undefined : v }) : undefined
      }
      rows={visible}
      rowKey={(p) => p.id}
      rowLabel={(p) => p.name}
      tableLabel="插件列表"
      columns={columns}
      onRowClick={inspector.open}
      card={{
        title: (p) => nameLink(p, `${LINK_CLS} text-sm`),
        subtitle: (p) => p.description || undefined,
        actions: rowTrigger,
        rows: pluginRows,
      }}
      status={plugins.status}
      error={plugins.error}
      onRetry={() => void plugins.refetch()}
      count={visible.length}
      countPartial={plugins.hasNextPage}
      filterChips={
        query.trim()
          ? [
              {
                key: 'q',
                label: '关键词',
                value: query.trim(),
                onRemove: () => setSearch({ q: undefined }, true),
              },
            ]
          : []
      }
      onClearFilters={() => setSearch({ q: undefined })}
      headerActions={headerActions}
      empty={{
        variant: 'stage',
        scale: 'page',
        specimen: 'plugins',
        title: '导入或安装扩展插件',
        description: '插件可一次性打包技能、子智能体、钩子与 MCP 配置。',
        action: canInstall ? installBtn() : canImport ? zipBtn() : undefined,
        secondaryAction: canInstall && canImport ? zipBtn('outline') : undefined,
        footer: canImport || canInstall ? undefined : '当前账号没有导入或安装插件的权限。',
      }}
      filteredEmpty={
        all.length > 0
          ? {
              variant: 'filter',
              scale: 'section',
              title: '没有匹配的插件',
              action: (
                <Button variant="outline" size="sm" onClick={() => setSearch({ q: undefined })}>
                  清除全部筛选
                </Button>
              ),
            }
          : undefined
      }
      cursorFooter={plugins.hasNextPage ? { query: plugins } : undefined}
      inspector={{
        item: inspector.item,
        onClose: inspector.close,
        triggerRef: inspector.triggerRef,
        title: (p) => p.name,
        description: (p) => p.description || p.slug,
        eyebrow: (p) => (p.version ? <Badge variant="outline">{p.version}</Badge> : null),
        actions: (p) => (
          <Button size="sm" render={<Link to="/plugins/$pluginId" params={{ pluginId: p.id }} />}>
            打开详情
          </Button>
        ),
        rows: (p) => pluginRows(p, true),
      }}
      confirm={
        delTarget
          ? {
              open: true,
              title: '删除插件',
              confirmLabel: '删除',
              triggerRef,
              description: `「${delTarget.name}」及其所有文件将被删除，绑定的 ${delTarget.agentCount} 个专家会失去它。`,
              onClose: () => setModal(null),
              onConfirm: () =>
                remove.mutateAsync(delTarget.id).then(() => toastSuccess('插件已删除')),
            }
          : null
      }
      extra={extra}
    />
  );
}

function InstallPluginDialog(p: {
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
  canImport: boolean;
}) {
  const dialog = useDialogClose(p.onClose);
  const install = Q.useInstallNativePlugin();
  const importNative = Q.useImportNativePlugin();
  const [tab, setTab] = useState<'market' | 'installed'>('market');
  const [results, setResults] = useState<Array<{ id: string; name: string }>>([]);
  const native = Q.useNativePlugins(tab === 'installed');
  const pending = install.isPending || importNative.isPending;
  const form = useZodForm(installSchema, {
    defaultValues: { marketplace: '', plugin: '', slug: '' },
  });
  const onDone = (
    res: { plugin: { id: string; name: string }; warnings: string[]; reused: boolean },
    msg: string,
  ) => {
    toastSuccess(res.reused ? '已在插件库' : msg);
    for (const w of res.warnings) toast.warning(w);
    setResults((prev) => (prev.some((i) => i.id === res.plugin.id) ? prev : [...prev, res.plugin]));
  };
  const submit = form.handleSubmit((v) => {
    if (!pending)
      install.mutate(
        { marketplace: v.marketplace, plugin: v.plugin, ...(v.slug ? { slug: v.slug } : {}) },
        { onSuccess: (r) => onDone(r, '已安装'), onError: toastError },
      );
  });
  const footer =
    tab === 'market' ? (
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={dialog.close} disabled={pending}>
          取消
        </Button>
        <Button type="submit" form="plugin-install-form" disabled={pending} aria-busy={pending}>
          {pending ? '安装中…' : '安装'}
        </Button>
      </div>
    ) : null;

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(pending, dialog.close)}
    >
      <DialogShell
        title="安装插件"
        closeDisabled={pending}
        finalFocus={p.finalFocus}
        footer={footer}
      >
        {results.length > 0 && (
          <div role="status" className="flex flex-col gap-1 border-y py-2 text-sm">
            <span className="text-xs text-muted-foreground">已加入插件库，可继续打开详情：</span>
            {results.map((i) => (
              <Link
                key={i.id}
                to="/plugins/$pluginId"
                params={{ pluginId: i.id }}
                className="w-fit rounded-sm text-fg underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                打开「{i.name}」
              </Link>
            ))}
          </div>
        )}
        <T.Tabs value={tab} onValueChange={(n) => setTab(n as 'market' | 'installed')}>
          <T.TabsList variant="line" aria-label="安装方式">
            <T.TabsTrigger value="market" disabled={pending}>
              从市场安装
            </T.TabsTrigger>
            <T.TabsTrigger value="installed" disabled={pending}>
              已安装
            </T.TabsTrigger>
          </T.TabsList>
          <T.TabsContent value="market">
            <form
              id="plugin-install-form"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              <FieldGroup className="gap-4">
                {INSTALL_FIELDS.map(([name, label, placeholder, req]) => (
                  <FormField
                    key={name}
                    control={form.control}
                    name={name}
                    label={label}
                    required={req}
                    disabled={pending}
                    placeholder={placeholder}
                  />
                ))}
              </FieldGroup>
            </form>
          </T.TabsContent>
          <T.TabsContent value="installed">
            <div className="flex flex-col gap-3">
              <div className="flex justify-end">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void native.refetch()}
                  disabled={native.isFetching || pending}
                >
                  <I.RefreshCw
                    data-icon="inline-start"
                    className={native.isFetching ? 'animate-spin' : undefined}
                  />
                  {native.isFetching ? '刷新中…' : '刷新'}
                </Button>
              </div>
              {native.isPending && <ST.LoadingState rows={2} />}
              {native.isError && (
                <ST.ErrorState error={native.error} onRetry={() => void native.refetch()} />
              )}
              {native.data?.installed.length === 0 && (
                <ST.EmptyState
                  variant="idle"
                  scale="inline"
                  icon={<I.Puzzle />}
                  title="还没有已安装的插件"
                  action={
                    <Button variant="outline" size="sm" onClick={() => setTab('market')}>
                      去市场浏览
                    </Button>
                  }
                />
              )}
              {native.data && native.data.installed.length > 0 && (
                <ul aria-label="已安装的插件" className="divide-y divide-line border-y">
                  {native.data.installed.map((item) => {
                    const busy =
                      importNative.isPending && importNative.variables?.pluginId === item.pluginId;
                    return (
                      <li
                        key={item.pluginId}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm"
                      >
                        <span className="min-w-0 truncate font-mono" title={item.pluginId}>
                          {item.pluginId}
                        </span>
                        {item.version && (
                          <span className="text-xs text-muted-foreground">{item.version}</span>
                        )}
                        <div className="ml-auto">
                          {item.imported ? (
                            <Badge variant="secondary">已加入</Badge>
                          ) : p.canImport ? (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={pending}
                              aria-busy={busy}
                              onClick={() =>
                                !pending &&
                                importNative.mutate(
                                  { pluginId: item.pluginId },
                                  {
                                    onSuccess: (r) => onDone(r, '已加入插件库'),
                                    onError: toastError,
                                  },
                                )
                              }
                            >
                              {busy ? '加入中…' : '加入插件库'}
                            </Button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </T.TabsContent>
        </T.Tabs>
      </DialogShell>
    </Dialog>
  );
}
