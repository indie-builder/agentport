import type { KnowledgeBase } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  Activity,
  BookOpen,
  CirclePause,
  CirclePlay,
  Copy,
  Download,
  EllipsisVertical,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Star,
  Trash2,
  Upload,
} from 'lucide-react';
import { useRef, useState } from 'react';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { col, mkChip, RowActionsMenu, RowActionTrigger, useRowActionsMenu } from '../../components/crud-collection.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { DataTable } from '../../components/data-table.js';
import { FilterPopover } from '../../components/filter-popover.js';
import { FilterSelect } from '../../components/filter-select.js';
import { BaseStatsInline, CardGroupSection, kbCapabilities, KBCard } from '../../components/knowledge/kb-list-card.js';
import { toastMut } from '../../components/knowledge/knowledge-common.js';
import { CreateBaseDialog, KnowledgeProfilesDialog } from '../../components/knowledge/knowledge-profiles.js';
import { DuplicateBaseDialog, KnowledgeSettingsDialog } from '../../components/knowledge/knowledge-settings.js';
import { MultiBaseSearchDrawer } from '../../components/knowledge/multi-base-search-drawer.js';
import { Page, PageBody, PageHeader, PageNote, PageToolbar, PageTopbar } from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import { ActiveFilterChips, EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput } from '../../components/ui/file-input.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can, canAny, RESOURCE_MENU, RESOURCE_SECTIONS } from '../../lib/access.js';
import { errorMessage } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import { cn } from '../../lib/cn.js';
import { useTriggerFocus } from '../../lib/dialog-guard.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import {
  meQuery,
  useAgents,
  useDeleteKnowledgeBase,
  useDrainPages,
  useExportKnowledgeBase,
  useImportKnowledgeBase,
  useKnowledgeBasePins,
  useKnowledgeBases,
  useSetKnowledgeBasePin,
  useUpdateKnowledgeBase,
} from '../../lib/queries.js';
import { matchesQuery } from '../../lib/search.js';
import { compareBySort } from '../../lib/sort.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

type Modal = { kind: 'create' | 'profiles' } | { kind: 'duplicate' | 'settings' | 'delete'; base: KnowledgeBase };
type SearchPatch = {
  q?: string | undefined;
  sort?: 'newest' | 'name' | undefined;
  status?: 'active' | 'disabled' | undefined;
  view?: ListView | undefined;
};

const SORT_OPTS = [
  { value: 'newest', label: '最新创建' },
  { value: 'name', label: '名称排序' },
];
const GRID_CLS = 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,288px),1fr))] gap-4 pt-2';

const BaseStatus = ({ status }: { status: KnowledgeBase['status'] }) => (
  <StatusBadge tone={status === 'active' ? 'success' : 'outline'}>{status === 'active' ? '启用' : '停用'}</StatusBadge>
);

export function KnowledgePage() {
  const me = useQuery(meQuery);
  const allow = (p: Parameters<typeof can>[1]) => can(me.data, p);
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/knowledge/' });
  const query = search.q ?? '';
  const sort = search.sort ?? 'newest';
  const status = search.status;
  const view: ListView = search.view ?? 'cards';

  const bases = useKnowledgeBases();
  const baseItems = bases.data ?? [];
  const pinnedIds = new Set(useKnowledgeBasePins().data?.baseIds ?? []);
  const setPin = useSetKnowledgeBasePin();
  useDrainPages(bases);
  const agents = useAgents();
  const update = useUpdateKnowledgeBase();
  const remove = useDeleteKnowledgeBase();
  const exporter = useExportKnowledgeBase();
  const importer = useImportKnowledgeBase();
  const [importCtrl] = useState(createFileInputController);
  const rowMenu = useRowActionsMenu<KnowledgeBase>();

  const [modal, setModal] = useState<Modal | null>(null);
  const [multiSearchOpen, setMultiSearchOpen] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(true);
  const [allOpen, setAllOpen] = useState(true);
  const [failedImport, setFailedImport] = useState<{ file: File; message: string } | null>(null);
  const [imported, setImported] = useState<{ baseId: string; documents: number; wikiPages: number } | null>(null);
  const pendingNavIdRef = useRef<string | null>(null);
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const actionFocus = useTriggerFocus(createBtnRef);

  const setSearch = (patch: SearchPatch, replace = false) => {
    const n = { ...search, ...patch };
    void navigate({
      to: '/knowledge',
      search: {
        ...(n.q ? { q: n.q } : {}),
        ...(n.sort && n.sort !== 'newest' ? { sort: n.sort } : {}),
        ...(n.status ? { status: n.status } : {}),
        ...(n.view && n.view !== 'cards' ? { view: n.view } : {}),
      },
      replace,
    });
  };

  const onImportFile = (file: File) => {
    setFailedImport(null);
    setImported(null);
    importer.mutate(file, {
      onSuccess: (r) => {
        setImported({ baseId: r.baseId, documents: r.counts.documents, wikiPages: r.counts.wikiPages });
        toastSuccess(`知识库已导入：${r.counts.documents} 个文档、${r.counts.wikiPages} 个 Wiki 页面`);
      },
      onError: (e) => setFailedImport({ file, message: errorMessage(e) }),
    });
  };

  const visible = baseItems
    .filter((b) => status === undefined || b.status === status)
    .filter((b) => !query.trim() || matchesQuery([b.name, b.slug, b.description], query.trim().toLocaleLowerCase()))
    .sort((a, b) =>
      pinnedIds.has(a.id) !== pinnedIds.has(b.id) ? (pinnedIds.has(a.id) ? -1 : 1) : compareBySort(a, b, sort),
    );
  const pinnedRows = visible.filter((b) => pinnedIds.has(b.id));
  const unpinnedRows = visible.filter((b) => !pinnedIds.has(b.id));

  const togglePin = (b: KnowledgeBase) => {
    const pinned = pinnedIds.has(b.id);
    setPin.mutate({ baseId: b.id, pinned: !pinned }, { onError: toastError });
  };

  const columns = [
    col<KnowledgeBase>(
      'name',
      '知识库',
      (b) => (
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-7 shrink-0 items-center justify-center rounded-icon border border-line bg-sunken text-muted-foreground">
            <BookOpen className="size-3.5" aria-hidden="true" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-1.5">
              {pinnedIds.has(b.id) && <Star className="size-3 shrink-0 fill-fg text-fg" aria-label="已置顶" />}
              <Link
                to="/knowledge/$baseId"
                params={{ baseId: b.id }}
                className="min-w-0 truncate font-medium text-fg hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring"
                title={b.name}
              >
                {b.name}
              </Link>
            </span>
            {b.description && <p className="truncate text-xs text-muted-foreground">{b.description}</p>}
          </div>
        </div>
      ),
      { locked: true, width: 'minmax(220px,1.8fr)' },
    ),
    col<KnowledgeBase>('stats', '内容统计', (b) => <BaseStatsInline base={b} />, { width: '190px' }),
    col<KnowledgeBase>(
      'capabilities',
      '能力',
      (b) => {
        const caps = kbCapabilities(b);
        return caps.length ? (
          <div className="flex flex-wrap items-center gap-1">
            {caps.map((cap) => (
              <span key={cap} className="rounded-tag bg-chip px-1.5 py-0.5 text-2xs text-muted-foreground">
                {cap}
              </span>
            ))}
          </div>
        ) : (
          <span className="text-xs text-subtle">—</span>
        );
      },
      { width: '170px' },
    ),
    col<KnowledgeBase>('status', '状态', (b) => <BaseStatus status={b.status} />, { width: '84px' }),
    col<KnowledgeBase>(
      'updatedAt',
      '更新时间',
      (b) => (
        <span className="text-xs text-muted-foreground" title={formatDateTime(b.updatedAt)}>
          {formatRelative(b.updatedAt)}
        </span>
      ),
      { width: '112px', numeric: true },
    ),
    col<KnowledgeBase>(
      'actions',
      '操作',
      (b) => <RowActionTrigger menu={rowMenu} row={b} label={`操作 ${b.name}`} onTrigger={actionFocus.capture} />,
      { width: '52px', align: 'end' },
    ),
  ];

  const deleting = modal?.kind === 'delete' ? modal.base : null;
  const bound = deleting ? (agents.data?.filter((a) => (a.serverIds ?? []).includes(deleting.serverId)) ?? []) : [];
  const closeModal = () => {
    setModal(null);
    const navId = pendingNavIdRef.current;
    if (navId) {
      pendingNavIdRef.current = null;
      void navigate({ to: '/knowledge/$baseId', params: { baseId: navId } });
    }
  };

  const pageStatus =
    bases.isPending && !baseItems.length ? 'pending' : bases.isError && !baseItems.length ? 'error' : 'success';
  const filterChips = [
    ...mkChip('q', '关键词', query.trim() || undefined, () => setSearch({ q: undefined }, true)),
    ...mkChip('status', '状态', status ? (status === 'active' ? '启用' : '停用') : undefined, () =>
      setSearch({ status: undefined }),
    ),
  ];
  const hasFilters = Boolean(query.trim() || filterChips.length);
  const currentSection = RESOURCE_SECTIONS.knowledge;
  const navItems = RESOURCE_MENU.filter((i) => canAny(me.data, i.permissionIds));
  const statusText =
    pageStatus === 'pending'
      ? '加载中…'
      : pageStatus === 'error'
        ? '数量不可用'
        : `${bases.hasNextPage ? '已加载' : '共'} ${visible.length} 个${currentSection.label}`;

  const renderCardGrid = (rows: readonly KnowledgeBase[]) => (
    <ul className={GRID_CLS}>
      {rows.map((b) => (
        <li key={b.id} className="min-w-0">
          <KBCard
            base={b}
            pinned={pinnedIds.has(b.id)}
            pinBusy={setPin.isPending && setPin.variables?.baseId === b.id}
            onTogglePin={() => togglePin(b)}
            onOpen={() => void navigate({ to: '/knowledge/$baseId', params: { baseId: b.id } })}
            actionTrigger={
              <RowActionTrigger menu={rowMenu} row={b} label={`操作 ${b.name}`} onTrigger={actionFocus.capture} />
            }
          />
        </li>
      ))}
    </ul>
  );

  return (
    <Page>
      <PageTopbar>
        <PageHeader title={currentSection.label} className="sr-only" />
        <div className="flex min-h-12 flex-wrap items-center gap-4">
          <nav aria-label="资源类型">
            <ul className="inline-flex min-h-8 w-fit max-w-full flex-wrap items-center justify-start gap-x-4 gap-y-2 text-muted-foreground">
              {navItems.map(({ to, label: title, icon: Icon }) => (
                <li key={to} className="flex-none">
                  <Link
                    to={to}
                    aria-current={to === currentSection.to ? 'page' : undefined}
                    className={cn(
                      "relative inline-flex h-8 flex-none items-center justify-center gap-1.5 rounded-md border border-transparent px-1.5 py-0.5 text-sm font-medium whitespace-nowrap text-muted-foreground transition-[color,background-color,border-color,box-shadow] duration-150 ease-out-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-primary after:opacity-0 after:transition-opacity",
                      to === currentSection.to ? 'text-primary after:opacity-100' : 'hover:text-foreground',
                    )}
                  >
                    <Icon data-icon="inline-start" />
                    {title}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
            <FileInput
              controller={importCtrl}
              aria-label="导入知识包"
              accept="application/zip,.zip"
              disabled={importer.isPending}
              className="contents"
              onValueChange={(f, d) => {
                d.cancel();
                if (f[0]) onImportFile(f[0]);
              }}
            />
            {allow('knowledge.execute') && baseItems.length > 0 && (
              <Button
                variant="outline"
                onClick={(e) => {
                  actionFocus.track(e);
                  setMultiSearchOpen(true);
                }}
              >
                <Search data-icon="inline-start" aria-hidden="true" /> 跨库检索
              </Button>
            )}
            {allow('knowledge.create') && (bases.isPending || bases.isError || baseItems.length > 0) && (
              <Button
                ref={createBtnRef}
                onClick={(e) => {
                  actionFocus.track(e);
                  setModal({ kind: 'create' });
                }}
              >
                <Plus data-icon="inline-start" aria-hidden="true" /> 新建知识库
              </Button>
            )}
            {(allow('knowledge.import') || allow('knowledge.models.manage') || allow('operations.read')) && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button ref={moreRef} variant="ghost" size="icon" aria-label="更多操作">
                      <EllipsisVertical aria-hidden="true" />
                    </Button>
                  }
                />
                <DropdownMenuContent align="end" sideOffset={4} className="w-48">
                  {allow('knowledge.import') && (
                    <DropdownMenuItem
                      disabled={importer.isPending}
                      aria-busy={importer.isPending}
                      onSelect={() => importCtrl.open()}
                    >
                      <Upload aria-hidden="true" /> {importer.isPending ? '导入中…' : '导入知识包'}
                    </DropdownMenuItem>
                  )}
                  {allow('knowledge.models.manage') && (
                    <DropdownMenuItem
                      onSelect={() => {
                        if (allow('models.read')) {
                          void navigate({ href: '/models?tab=knowledge#knowledge' });
                        } else {
                          actionFocus.capture(moreRef.current);
                          setModal({ kind: 'profiles' });
                        }
                      }}
                    >
                      <Settings aria-hidden="true" /> 知识库模型配置
                    </DropdownMenuItem>
                  )}
                  {allow('operations.read') && (
                    <DropdownMenuItem onSelect={() => void navigate({ to: '/operations', hash: 'global-kb-jobs' })}>
                      <Activity aria-hidden="true" /> 全局处理任务
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>

        <PageToolbar>
          {query.trim() && bases.hasNextPage && (
            <span className="text-xs text-muted-foreground">仅搜索已加载的 {baseItems.length} 个</span>
          )}
          <SearchInput
            label="搜索知识库"
            placeholder="搜索知识库…"
            value={query}
            onChange={(q) => setSearch({ q }, true)}
            className="w-56 min-w-0"
          />
          <FilterPopover activeCount={status ? 1 : 0}>
            <FilterSelect
              value={status ?? 'all'}
              onValueChange={(n) => setSearch({ status: n === 'active' || n === 'disabled' ? n : undefined })}
              options={[
                { value: 'all', label: '全部状态' },
                { value: 'active', label: '启用' },
                { value: 'disabled', label: '停用' },
              ]}
              label="按启用状态筛选"
              className="w-full"
            />
          </FilterPopover>
          <FilterSelect
            label="资源排序"
            value={sort}
            onValueChange={(v) => (v === 'newest' || v === 'name') && setSearch({ sort: v })}
            options={SORT_OPTS}
            className="w-32"
          />
          <div className="ml-auto flex min-w-0 flex-wrap items-center gap-3">
            <span role="status" className="text-xs text-muted-foreground">
              {statusText}
            </span>
            <ViewToggle value={view} onChange={(v) => setSearch({ view: v })} />
          </div>
        </PageToolbar>
      </PageTopbar>

      <PageBody>
        {failedImport && (
          <PageNote
            tone="danger"
            title="知识包没有导入"
            description={failedImport.message}
            action={
              <Button
                variant="outline"
                size="sm"
                disabled={importer.isPending}
                onClick={() => onImportFile(failedImport.file)}
              >
                重试
              </Button>
            }
          />
        )}
        {imported && (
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
        )}
        {(bases.isError || bases.isFetchNextPageError) && baseItems.length > 0 && (
          <PageNote
            tone="danger"
            title="列表没有刷新成功"
            description={errorMessage(bases.error ?? new Error('还有更多知识库没有加载出来'))}
            action={
              <Button variant="outline" size="sm" onClick={() => void bases.refetch()}>
                重试
              </Button>
            }
          />
        )}
        {filterChips.length > 0 && (
          <ActiveFilterChips filters={filterChips} onClearAll={() => setSearch({ q: undefined, status: undefined })} />
        )}

        {pageStatus === 'pending' ? (
          <LoadingState rows={4} layout={view === 'cards' ? 'cards' : 'rows'} />
        ) : pageStatus === 'error' ? (
          <ErrorState error={bases.error} onRetry={() => void bases.refetch()} />
        ) : visible.length === 0 ? (
          hasFilters ? (
            <EmptyState
              variant="filter"
              scale="section"
              title="没有匹配的知识库"
              activeFilters={filterChips}
              action={
                <Button variant="outline" size="sm" onClick={() => setSearch({ q: undefined, status: undefined })}>
                  清除全部筛选
                </Button>
              }
            />
          ) : (
            <EmptyState
              variant="stage"
              scale="page"
              specimen="knowledge"
              title="构建你的专属知识库"
              description="上传文档、同步外部数据源或沉淀 FAQ，让专家回答有据可依。"
              action={
                allow('knowledge.create') ? (
                  <Button
                    ref={createBtnRef}
                    onClick={(e) => {
                      actionFocus.track(e);
                      setModal({ kind: 'create' });
                    }}
                  >
                    <Plus data-icon="inline-start" aria-hidden="true" /> 新建知识库
                  </Button>
                ) : undefined
              }
              footer={allow('knowledge.create') ? undefined : '当前账户没有创建知识库的权限。'}
            />
          )
        ) : view === 'cards' ? (
          <div className="flex flex-col gap-5">
            {pinnedRows.length > 0 && (
              <CardGroupSection title="已置顶" count={pinnedRows.length} open={pinnedOpen} onOpenChange={setPinnedOpen}>
                {renderCardGrid(pinnedRows)}
              </CardGroupSection>
            )}
            {(pinnedRows.length === 0 || unpinnedRows.length > 0) && (
              <CardGroupSection
                title="全部知识库"
                count={pinnedRows.length > 0 ? unpinnedRows.length : visible.length}
                open={allOpen}
                onOpenChange={setAllOpen}
              >
                {renderCardGrid(pinnedRows.length > 0 ? unpinnedRows : visible)}
              </CardGroupSection>
            )}
          </div>
        ) : (
          <DataTable
            rows={visible}
            columns={columns}
            rowKey={(b) => b.id}
            rowLabel={(b) => b.name}
            label="知识库列表"
            onRowClick={(b) => void navigate({ to: '/knowledge/$baseId', params: { baseId: b.id } })}
          />
        )}

        <CursorListFooter
          query={bases}
          autoDrain
          drainingLabel={`还有更多知识库未加载（已加载 ${baseItems.length} 个）`}
          retryLabel="重试"
          className="justify-start"
        />

        {deleting && (
          <ConfirmDialog
            open
            title="删除知识库"
            description={
              bound.length
                ? `将删除「${deleting.name}」的全部文档、Wiki 与索引，并解除与 ${bound.map((a) => a.name).join('、')} 的绑定。此操作不可撤销。`
                : `将删除「${deleting.name}」的全部文档、Wiki 与索引。此操作不可撤销。`
            }
            confirmLabel="删除"
            finalFocus={actionFocus.finalFocus}
            onClose={closeModal}
            onConfirm={async () => {
              await remove.mutateAsync(deleting.id);
              toastSuccess('知识库已删除');
            }}
          />
        )}

        {modal?.kind === 'create' && (
          <CreateBaseDialog
            canManageModels={allow('knowledge.models.manage')}
            finalFocus={actionFocus.finalFocus}
            onClose={closeModal}
            onCreated={(b) => {
              setImported(null);
              pendingNavIdRef.current = b.id;
            }}
          />
        )}
        {modal?.kind === 'duplicate' && (
          <DuplicateBaseDialog
            base={modal.base}
            finalFocus={actionFocus.finalFocus}
            onClose={closeModal}
            onDuplicated={(id) => {
              pendingNavIdRef.current = id;
            }}
          />
        )}
        {modal?.kind === 'settings' && (
          <KnowledgeSettingsDialog base={modal.base} finalFocus={actionFocus.finalFocus} onClose={closeModal} />
        )}
        {modal?.kind === 'profiles' && (
          <KnowledgeProfilesDialog finalFocus={actionFocus.finalFocus} onClose={closeModal} />
        )}
        <MultiBaseSearchDrawer
          open={multiSearchOpen}
          onOpenChange={setMultiSearchOpen}
          bases={baseItems}
          finalFocus={actionFocus.finalFocus}
        />
        <RowActionsMenu
          menu={rowMenu}
          items={(base) => {
            const pinned = pinnedIds.has(base.id);
            const active = base.status === 'active';
            return [
              {
                label: pinned ? '取消置顶' : '置顶',
                icon: pinned ? PinOff : Pin,
                disabled: setPin.isPending && setPin.variables?.baseId === base.id,
                onSelect: () => togglePin(base),
              },
              allow('knowledge.update') && {
                label: '设置',
                icon: Settings,
                onSelect: () => setModal({ kind: 'settings', base }),
              },
              allow('knowledge.create') && {
                label: '复制知识库',
                icon: Copy,
                onSelect: () => setModal({ kind: 'duplicate', base }),
              },
              allow('knowledge.update') && {
                label: active ? '停用' : '启用',
                icon: active ? CirclePause : CirclePlay,
                onSelect: () =>
                  update.mutate(
                    { baseId: base.id, patch: { status: active ? 'disabled' : 'active' } },
                    toastMut(active ? '知识库已停用' : '知识库已启用'),
                  ),
              },
              allow('knowledge.export') && {
                label: '导出知识包',
                icon: Download,
                onSelect: () =>
                  exporter.mutate(base.id, {
                    onSuccess: (blob) => {
                      downloadBlob(blob, `${base.slug}.zip`);
                      toastSuccess(`已导出「${base.name}」`);
                    },
                    onError: toastError,
                  }),
              },
              allow('knowledge.delete') && {
                label: '删除',
                icon: Trash2,
                danger: true,
                onSelect: () => setModal({ kind: 'delete', base }),
              },
            ];
          }}
        />
      </PageBody>
    </Page>
  );
}
