import type { KnowledgeBase } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  Activity,
  CirclePause,
  CirclePlay,
  Copy,
  Download,
  EllipsisVertical,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Trash2,
  Upload,
} from 'lucide-react';
import { useRef, useState } from 'react';

import {
  col,
  CrudCollection,
  mkChip,
  RowActionsMenu,
  RowActionTrigger,
  useRowActionsMenu,
} from '../../components/crud-collection.js';
import { FilterSelect } from '../../components/filter-select.js';
import { toastMut } from '../../components/knowledge/knowledge-common.js';
import { CreateBaseDialog, KnowledgeProfilesDialog } from '../../components/knowledge/knowledge-profiles.js';
import {
  BaseInfoDialog,
  DuplicateBaseDialog,
  KnowledgeSettingsDialog,
} from '../../components/knowledge/knowledge-settings.js';
import { MultiBaseSearchDrawer } from '../../components/knowledge/multi-base-search-drawer.js';
import { PageNote } from '../../components/page.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput } from '../../components/ui/file-input.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { errorMessage } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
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

type Modal =
  { kind: 'create' | 'profiles' } | { kind: 'edit' | 'duplicate' | 'settings' | 'delete'; base: KnowledgeBase };
type SearchPatch = {
  q?: string | undefined;
  sort?: 'newest' | 'name' | undefined;
  status?: 'active' | 'disabled' | undefined;
  view?: ListView | undefined;
};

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

  const nameLink = (b: KnowledgeBase) => (
    <span className="flex min-w-0 items-center gap-2">
      {pinnedIds.has(b.id) && (
        <span className="flex shrink-0 items-center" title="已置顶">
          <Pin className="size-3.5 text-muted-foreground" aria-hidden="true" />
        </span>
      )}
      <Link
        to="/knowledge/$baseId"
        params={{ baseId: b.id }}
        className="min-w-0 truncate font-medium text-fg hover:underline"
        title={b.name}
      >
        {b.name}
      </Link>
    </span>
  );

  const columns = [
    col<KnowledgeBase>(
      'name',
      '知识库',
      (b) => (
        <div className="flex min-w-0 flex-col">
          {nameLink(b)}
          {b.description && <p className="truncate text-xs text-muted-foreground">{b.description}</p>}
        </div>
      ),
      { locked: true },
    ),
    col<KnowledgeBase>('status', '状态', (b) => <BaseStatus status={b.status} />, { width: 'w-24' }),
    col<KnowledgeBase>(
      'updatedAt',
      '更新时间',
      (b) => <span title={formatDateTime(b.updatedAt)}>{formatRelative(b.updatedAt)}</span>,
      { width: 'w-32', numeric: true },
    ),
    col<KnowledgeBase>(
      'actions',
      '操作',
      (b) => <RowActionTrigger menu={rowMenu} row={b} label={`操作 ${b.name}`} onTrigger={actionFocus.capture} />,
      { width: 'w-12', align: 'end' },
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

  return (
    <CrudCollection
      section="knowledge"
      rows={visible}
      rowKey={(b) => b.id}
      rowLabel={(b) => b.name}
      columns={columns}
      tableLabel="知识库列表"
      view={view}
      onViewChange={(v) => setSearch({ view: v })}
      sort={sort}
      onSortChange={(s) => setSearch({ sort: s })}
      search={query}
      onSearchChange={(q) => setSearch({ q }, true)}
      status={
        bases.isPending && !baseItems.length ? 'pending' : bases.isError && !baseItems.length ? 'error' : 'success'
      }
      error={bases.error}
      onRetry={() => void bases.refetch()}
      count={visible.length}
      countPartial={bases.hasNextPage}
      activeFilterCount={status ? 1 : 0}
      filterChips={[
        ...mkChip('q', '关键词', query.trim() || undefined, () => setSearch({ q: undefined }, true)),
        ...mkChip('status', '状态', status ? (status === 'active' ? '启用' : '停用') : undefined, () =>
          setSearch({ status: undefined }),
        ),
      ]}
      onClearFilters={() => setSearch({ q: undefined, status: undefined })}
      leadingFilters={
        query.trim() && bases.hasNextPage ? (
          <span className="text-xs text-muted-foreground">仅搜索已加载的 {baseItems.length} 个</span>
        ) : null
      }
      menuFilters={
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
      }
      card={{
        title: nameLink,
        subtitle: (b) => b.description || undefined,
        onClick: (b) => void navigate({ to: '/knowledge/$baseId', params: { baseId: b.id } }),
      }}
      headerActions={
        <>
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
        </>
      }
      beforeContent={
        <>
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
        </>
      }
      empty={{
        variant: 'stage',
        scale: 'page',
        specimen: 'knowledge',
        title: '构建你的专属知识库',
        description: '上传文档、同步外部数据源或沉淀 FAQ，让专家回答有据可依。',
        action: allow('knowledge.create') ? (
          <Button
            ref={createBtnRef}
            onClick={(e) => {
              actionFocus.track(e);
              setModal({ kind: 'create' });
            }}
          >
            <Plus data-icon="inline-start" aria-hidden="true" /> 新建知识库
          </Button>
        ) : undefined,
        footer: allow('knowledge.create') ? undefined : '当前账户没有创建知识库的权限。',
      }}
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: '没有匹配的知识库',
        action: (
          <Button variant="outline" size="sm" onClick={() => setSearch({ q: undefined, status: undefined })}>
            清除全部筛选
          </Button>
        ),
      }}
      cursorFooter={{
        query: bases,
        autoDrain: true,
        drainingLabel: `还有更多知识库未加载（已加载 ${baseItems.length} 个）`,
        retryLabel: '重试',
        className: 'justify-start',
      }}
      confirm={
        deleting
          ? {
              open: true,
              title: '删除知识库',
              description: bound.length
                ? `将删除「${deleting.name}」的全部文档、Wiki 与索引，并解除与 ${bound.map((a) => a.name).join('、')} 的绑定。此操作不可撤销。`
                : `将删除「${deleting.name}」的全部文档、Wiki 与索引。此操作不可撤销。`,
              confirmLabel: '删除',
              triggerRef: actionFocus.ref,
              onClose: closeModal,
              onConfirm: async () => {
                await remove.mutateAsync(deleting.id);
                toastSuccess('知识库已删除');
              },
            }
          : null
      }
      extra={
        <>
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
          {modal?.kind === 'edit' && (
            <BaseInfoDialog base={modal.base} finalFocus={actionFocus.finalFocus} onClose={closeModal} />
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
                  onSelect: () => setPin.mutate({ baseId: base.id, pinned: !pinned }, { onError: toastError }),
                },
                allow('knowledge.update') && {
                  label: '编辑信息',
                  icon: Pencil,
                  onSelect: () => setModal({ kind: 'edit', base }),
                },
                allow('knowledge.create') && {
                  label: '复制知识库',
                  icon: Copy,
                  onSelect: () => setModal({ kind: 'duplicate', base }),
                },
                allow('knowledge.update') && {
                  label: '设置',
                  icon: Settings,
                  onSelect: () => setModal({ kind: 'settings', base }),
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
        </>
      }
    />
  );
}
