import type { KnowledgeBase } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import {
  CirclePause,
  CirclePlay,
  Copy,
  Download,
  EllipsisVertical,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Settings,
  Trash2,
  Upload,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { DataColumn } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import {
  BaseInfoDialog,
  CreateBaseDialog,
  DuplicateBaseDialog,
} from '../../components/knowledge/knowledge-base-dialogs.js';
import { KnowledgeProfilesDialog } from '../../components/knowledge/knowledge-profiles-dialog.js';
import { KnowledgeSettingsDialog } from '../../components/knowledge/knowledge-settings.js';
import {
  baseStatusMap,
  ControlledMenu,
  connectedEl,
  focusProps,
} from '../../components/knowledge/knowledge-shared.js';
import {
  ActionConfirm,
  DataView as ListDataView,
  MappedStatusBadge,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { PageNote } from '../../components/page.js';
import { ResourcePage } from '../../components/resource-page.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '../../components/ui/card.js';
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
import { errorMessage } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { buildFilterChips, matchesQuery, patchSearch } from '../../lib/search.js';
import { compareBySort } from '../../lib/sort.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

const statusFilterOptions = [
  { value: 'all', label: '全部状态' },
  { value: 'active', label: '启用' },
  { value: 'disabled', label: '停用' },
];

export function KnowledgePage() {
  const me = useQuery(Q.meQuery);
  const canCreate = can(me.data, 'knowledge.create');
  const canUpdate = can(me.data, 'knowledge.update');
  const canDelete = can(me.data, 'knowledge.delete');
  const canImport = can(me.data, 'knowledge.import');
  const canExport = can(me.data, 'knowledge.export');
  const canManageModels = can(me.data, 'knowledge.models.manage');
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/knowledge/' });
  const query = search.q ?? '';
  const sort = search.sort ?? 'newest';
  const status = search.status;
  const view: ListView = search.view ?? 'cards';
  const bases = Q.useKnowledgeBases();
  const baseItems = bases.data ?? [];
  const pins = Q.useKnowledgeBasePins();
  const pinnedIds = new Set(pins.data?.baseIds ?? []);
  const setPin = Q.useSetKnowledgeBasePin();
  const { hasNextPage, isFetchNextPageError } = bases;
  Q.useDrainPages(bases);
  const agents = Q.useAgents();
  const update = Q.useUpdateKnowledgeBase();
  const remove = Q.useDeleteKnowledgeBase();
  const exporter = Q.useExportKnowledgeBase();
  const importer = Q.useImportKnowledgeBase();
  const [importController] = useState(createFileInputController);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<KnowledgeBase | null>(null);
  const [duplicating, setDuplicating] = useState<KnowledgeBase | null>(null);
  const [configuring, setConfiguring] = useState<KnowledgeBase | null>(null);
  const [profilesOpen, setProfilesOpen] = useState(false);
  const [actionFocus, setActionFocus] = useState<HTMLElement | null>(null);
  const [failedImport, setFailedImport] = useState<{ file: File; message: string } | null>(null);
  const [imported, setImported] = useState<{
    baseId: string;
    documents: number;
    wikiPages: number;
  } | null>(null);
  const [createdBaseId, setCreatedBaseId] = useState<string | null>(null);
  const [duplicatedBaseId, setDuplicatedBaseId] = useState<string | null>(null);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const rowTriggerRef = useRef<HTMLElement | null>(null);
  const [rowMenu] = useState(() => createMenuController<KnowledgeBase>());

  const deleteConfirm = useActionConfirm<KnowledgeBase>(async (target) => {
    await remove.mutateAsync(target.id);
    toastSuccess('知识库已删除');
  });

  useEffect(() => {
    const nextId =
      !creating && createdBaseId
        ? createdBaseId
        : !duplicating && duplicatedBaseId
          ? duplicatedBaseId
          : null;
    if (!nextId) return;
    setCreatedBaseId(null);
    setDuplicatedBaseId(null);
    void navigate({ to: '/knowledge/$baseId', params: { baseId: nextId } });
  }, [creating, createdBaseId, duplicating, duplicatedBaseId, navigate]);

  const withFocus =
    <T,>(fn: (arg: T) => void) =>
    (arg: T) => {
      setActionFocus(rowTriggerRef.current);
      fn(arg);
    };

  const onImportFile = (file: File) => {
    setFailedImport(null);
    setImported(null);
    importer.mutate(file, {
      onSuccess: (r) => {
        setImported({
          baseId: r.baseId,
          documents: r.counts.documents,
          wikiPages: r.counts.wikiPages,
        });
        toastSuccess(
          `知识库已导入：${r.counts.documents} 个文档、${r.counts.wikiPages} 个 Wiki 页面`,
        );
      },
      onError: (err) => setFailedImport({ file, message: errorMessage(err) }),
    });
  };

  const visible = baseItems
    .filter((b) => status === undefined || b.status === status)
    .filter((b) => {
      const term = query.trim().toLocaleLowerCase();
      return term === '' || matchesQuery([b.name, b.slug, b.description], term);
    })
    .sort((a, b) => {
      const pa = pinnedIds.has(a.id);
      return pa !== pinnedIds.has(b.id) ? (pa ? -1 : 1) : compareBySort(a, b, sort);
    });

  const setSearch = (
    patch: {
      q?: string | undefined;
      sort?: 'newest' | 'name' | undefined;
      status?: 'active' | 'disabled' | undefined;
      view?: ListView | undefined;
    },
    replace = false,
  ) =>
    void navigate({
      to: '/knowledge',
      search: patchSearch(search, {
        ...patch,
        ...(patch.sort === 'newest' ? { sort: undefined } : {}),
        ...(patch.view === 'cards' ? { view: undefined } : {}),
      }),
      replace,
    });

  const menuTrigger = (base: KnowledgeBase, size: 'icon' | 'icon-sm' = 'icon') => (
    <DropdownMenuTrigger
      controller={rowMenu}
      payload={base}
      render={
        <Button
          variant="ghost"
          size={size}
          aria-label={`操作 ${base.name}`}
          {...focusProps(rowTriggerRef)}
        >
          <EllipsisVertical />
        </Button>
      }
    />
  );

  const columns: DataColumn<KnowledgeBase>[] = [
    {
      id: 'name',
      header: '名称',
      width: 'minmax(240px,1fr)',
      sortValue: (b: KnowledgeBase) => b.name,
      cell: (b: KnowledgeBase) => (
        <div className="flex min-w-0 flex-col">
          <Link
            to="/knowledge/$baseId"
            params={{ baseId: b.id }}
            aria-label={`查看知识库 ${b.name}`}
            className="flex min-w-0 items-center gap-2 font-medium text-fg hover:underline"
          >
            {pinnedIds.has(b.id) ? (
              <Pin className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : null}
            <span className="truncate" title={b.name}>
              {b.name}
            </span>
          </Link>
          {b.description ? (
            <span className="truncate text-xs text-muted-foreground">{b.description}</span>
          ) : null}
        </div>
      ),
    },
    col.status('status', '状态', (b) => b.status, baseStatusMap, { width: '96px' }),
    col.date('updatedAt', '更新时间', (b) => b.updatedAt, { mode: 'relative', width: '128px' }),
    col.actions((b) => menuTrigger(b, 'icon-sm'), { width: '64px' }),
  ];

  const actionFinalFocus = () => connectedEl(actionFocus);
  const createFinalFocus = () => connectedEl(createButtonRef.current);
  const listStatus = bases.isPending
    ? 'pending'
    : bases.isError || isFetchNextPageError
      ? 'error'
      : hasNextPage
        ? 'pending'
        : 'success';
  const activeFilters = buildFilterChips([
    query.trim() !== '' && {
      key: 'q',
      label: '关键词',
      value: query.trim(),
      onRemove: () => setSearch({ q: undefined }, true),
    },
    status && {
      key: 'status',
      label: '状态',
      value: status === 'active' ? '启用' : '停用',
      onRemove: () => setSearch({ status: undefined }),
    },
  ]);
  const emptyCfg = {
    scale: 'page' as const,
    specimen: 'knowledge' as const,
    title: '构建你的专属知识库',
    description: '上传文档、同步外部数据源或沉淀 FAQ，让专家回答有据可依。',
    action: canCreate ? (
      <Button ref={createButtonRef} onClick={() => setCreating(true)}>
        <Plus data-icon="inline-start" aria-hidden="true" /> 新建知识库
      </Button>
    ) : undefined,
    footer: canCreate ? undefined : '当前账户没有创建知识库的权限。',
  };

  return (
    <ResourcePage
      section="knowledge"
      hideToolbar={!bases.isPending && !bases.isError && baseItems.length === 0}
      query={query}
      onQueryChange={(next) => setSearch({ q: next }, true)}
      sort={sort}
      onSortChange={(next) => setSearch({ sort: next })}
      count={visible.length}
      status={listStatus}
      menuFilters={
        <FilterSelect
          value={status ?? 'all'}
          onValueChange={(n) =>
            setSearch({ status: n === 'active' || n === 'disabled' ? n : undefined })
          }
          options={statusFilterOptions}
          label="按启用状态筛选"
          className="w-full"
        />
      }
      activeFilterCount={status === undefined ? 0 : 1}
      leadingFilters={
        query.trim() !== '' && hasNextPage ? (
          <span className="text-xs text-muted-foreground">
            仅搜索已加载的 {baseItems.length} 个
          </span>
        ) : null
      }
      actions={
        <>
          <FileInput
            controller={importController}
            aria-label="导入知识包"
            accept="application/zip,.zip"
            disabled={importer.isPending}
            className="contents"
            onValueChange={(files, details) => {
              details.cancel();
              if (files[0]) onImportFile(files[0]);
            }}
          />
          {canCreate && (bases.isPending || bases.isError || baseItems.length > 0) ? (
            <Button ref={createButtonRef} onClick={() => setCreating(true)}>
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建知识库
            </Button>
          ) : null}
          {canImport || canManageModels ? (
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
                  {canImport ? (
                    <DropdownMenuItem
                      disabled={importer.isPending}
                      aria-busy={importer.isPending}
                      onSelect={() => importController.open()}
                    >
                      <Upload aria-hidden="true" /> {importer.isPending ? '导入中…' : '导入知识包'}
                    </DropdownMenuItem>
                  ) : null}
                  {canManageModels ? (
                    <DropdownMenuItem
                      onSelect={() => {
                        setActionFocus(moreTriggerRef.current);
                        setProfilesOpen(true);
                      }}
                    >
                      <Settings aria-hidden="true" /> 模型配置
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </>
      }
      {...(visible.length > 0
        ? {
            toolbarActions: (
              <ViewToggle value={view} onChange={(next) => setSearch({ view: next })} />
            ),
          }
        : {})}
    >
      {failedImport ? (
        <PageNote
          tone="danger"
          title="知识包没有导入"
          description={failedImport.message}
          action={
            <Button
              variant="outline"
              size="sm"
              disabled={importer.isPending}
              aria-busy={importer.isPending}
              onClick={() => onImportFile(failedImport.file)}
            >
              重试
            </Button>
          }
        />
      ) : null}
      {imported ? (
        <PageNote
          title="知识包已导入"
          description={`${imported.documents} 个文档、${imported.wikiPages} 个 Wiki 页面`}
          action={
            <div className="flex gap-2">
              <Link
                to="/knowledge/$baseId"
                params={{ baseId: imported.baseId }}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                打开知识库
              </Link>
              <Button variant="ghost" size="sm" onClick={() => setImported(null)}>
                关闭
              </Button>
            </div>
          }
        />
      ) : null}
      <ListDataView
        view={view}
        items={visible}
        itemKey={(b) => b.id}
        label="知识库列表"
        isLoading={bases.isPending && baseItems.length === 0}
        error={bases.isError && baseItems.length === 0 ? bases.error : undefined}
        refreshError={
          (bases.isError || isFetchNextPageError) && baseItems.length > 0
            ? (bases.error ?? new Error('还有更多知识库没有加载出来'))
            : undefined
        }
        refreshErrorTitle="列表没有刷新成功"
        onRetry={() => void bases.refetch()}
        loadingRows={4}
        isEmpty={visible.length === 0}
        isFiltered={(query.trim() !== '' || status !== undefined) && baseItems.length > 0}
        activeFilters={activeFilters}
        onClearFilters={() => setSearch({ q: undefined, status: undefined })}
        filteredEmpty={{ title: '没有匹配的知识库' }}
        empty={emptyCfg}
        gridClassName="grid-cols-[repeat(auto-fill,minmax(min(100%,288px),1fr))]"
        columns={columns}
        hideRowCount
        pagination={{
          query: bases,
          autoDrain: true,
          drainingLabel: `还有更多知识库未加载（已加载 ${baseItems.length} 个）`,
          retryLabel: '重试',
          className: 'justify-start',
        }}
        renderCard={(base) => (
          <Card size="sm" className="relative h-full">
            <Link
              to="/knowledge/$baseId"
              params={{ baseId: base.id }}
              aria-label={`查看知识库 ${base.name}`}
              className="absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            />
            <CardHeader>
              <CardTitle className="min-w-0">
                <span className="flex min-w-0 items-center gap-2">
                  {pinnedIds.has(base.id) ? (
                    <span className="flex shrink-0 items-center" title="已置顶">
                      <Pin className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    </span>
                  ) : null}
                  <h2 className="min-w-0 truncate text-sm font-medium text-fg" title={base.name}>
                    {base.name}
                  </h2>
                </span>
              </CardTitle>
              <CardAction className="relative z-10 flex items-center gap-1">
                <MappedStatusBadge value={base.status} map={baseStatusMap} />
                {menuTrigger(base)}
              </CardAction>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {base.description ? (
                <p className="line-clamp-2 break-words text-sm text-muted-foreground">
                  {base.description}
                </p>
              ) : null}
              <div className="flex items-baseline justify-between gap-2 text-xs">
                <span className="text-muted-foreground">更新时间</span>
                <span className="tabular-nums text-fg" title={formatDateTime(base.updatedAt)}>
                  {formatRelative(base.updatedAt)}
                </span>
              </div>
            </CardContent>
          </Card>
        )}
      />
      {creating ? (
        <CreateBaseDialog
          canManageModels={canManageModels}
          finalFocus={createFinalFocus}
          onClose={() => setCreating(false)}
          onCreated={(base) => {
            setImported(null);
            setCreatedBaseId(base.id);
          }}
        />
      ) : null}
      {editing ? (
        <BaseInfoDialog
          base={editing}
          finalFocus={actionFinalFocus}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {duplicating ? (
        <DuplicateBaseDialog
          base={duplicating}
          finalFocus={actionFinalFocus}
          onClose={() => setDuplicating(null)}
          onDuplicated={setDuplicatedBaseId}
        />
      ) : null}
      {configuring ? (
        <KnowledgeSettingsDialog
          base={configuring}
          finalFocus={actionFinalFocus}
          onClose={() => setConfiguring(null)}
        />
      ) : null}
      {profilesOpen ? (
        <KnowledgeProfilesDialog
          finalFocus={() => actionFinalFocus() ?? createFinalFocus()}
          onClose={() => setProfilesOpen(false)}
        />
      ) : null}
      <ActionConfirm
        state={deleteConfirm}
        title="删除知识库"
        description={(target) => {
          const bound =
            agents.data?.filter((a) => (a.serverIds ?? []).includes(target.serverId)) ?? [];
          return bound.length > 0
            ? `将删除「${target.name}」的全部文档、Wiki 与索引，并解除与 ${bound.map((a) => a.name).join('、')} 的绑定。此操作不可撤销。`
            : `将删除「${target.name}」的全部文档、Wiki 与索引。此操作不可撤销。`;
        }}
      />
      <ControlledMenu
        controller={rowMenu}
        items={(b) => {
          const pinned = pinnedIds.has(b.id);
          return [
            {
              key: 'pin',
              icon: pinned ? <PinOff /> : <Pin />,
              label: pinned ? '取消置顶' : '置顶',
              disabled: setPin.isPending && setPin.variables?.baseId === b.id,
              onSelect: () =>
                setPin.mutate({ baseId: b.id, pinned: !pinned }, { onError: toastError }),
            },
            {
              key: 'edit',
              show: canUpdate,
              icon: <Pencil />,
              label: '编辑信息',
              onSelect: () => withFocus(setEditing)(b),
            },
            {
              key: 'dup',
              show: canCreate,
              icon: <Copy />,
              label: '复制知识库',
              onSelect: () => withFocus(setDuplicating)(b),
            },
            {
              key: 'cfg',
              show: canUpdate,
              icon: <Settings />,
              label: '设置',
              onSelect: () => withFocus(setConfiguring)(b),
            },
            {
              key: 'toggle',
              show: canUpdate,
              icon: b.status === 'active' ? <CirclePause /> : <CirclePlay />,
              label: b.status === 'active' ? '停用' : '启用',
              onSelect: () =>
                withFocus((t: KnowledgeBase) =>
                  update.mutate(
                    {
                      baseId: t.id,
                      patch: { status: t.status === 'active' ? 'disabled' : 'active' },
                    },
                    {
                      onSuccess: () =>
                        toastSuccess(t.status === 'active' ? '知识库已停用' : '知识库已启用'),
                      onError: toastError,
                    },
                  ),
                )(b),
            },
            {
              key: 'export',
              show: canExport,
              icon: <Download />,
              label: '导出知识包',
              onSelect: () =>
                withFocus((t: KnowledgeBase) =>
                  exporter.mutate(t.id, {
                    onSuccess: (blob) => {
                      downloadBlob(blob, `${t.slug}.zip`);
                      toastSuccess(`已导出「${t.name}」`);
                    },
                    onError: toastError,
                  }),
                )(b),
            },
            {
              key: 'del',
              show: canDelete,
              variant: 'destructive',
              icon: <Trash2 />,
              label: '删除',
              onSelect: () => withFocus(deleteConfirm.ask)(b),
            },
          ];
        }}
      />
    </ResourcePage>
  );
}
