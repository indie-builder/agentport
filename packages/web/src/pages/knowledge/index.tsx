import type { KnowledgeBase } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController, type MenuController } from '@ui-sdk/react/menu';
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
import { CrudCollection } from '../../components/crud-collection.js';
import type { DataColumn } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import {
  CreateBaseDialog,
  KnowledgeProfilesDialog,
} from '../../components/knowledge/knowledge-profiles.js';
import {
  BaseInfoDialog,
  DuplicateBaseDialog,
  KnowledgeSettingsDialog,
} from '../../components/knowledge/knowledge-settings.js';
import { focusOf, MenuItems, toastMut } from '../../components/knowledge/knowledge-shared.js';
import { PageNote } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import type { EmptyFilterChip } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '../../components/ui/card.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput } from '../../components/ui/file-input.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { errorMessage } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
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
  | { kind: 'create' }
  | { kind: 'profiles' }
  | { kind: 'edit' | 'duplicate' | 'settings' | 'delete'; base: KnowledgeBase };

const BaseStatus = ({ status }: { status: KnowledgeBase['status'] }) => (
  <StatusBadge tone={status === 'active' ? 'success' : 'outline'}>
    {status === 'active' ? '启用' : '停用'}
  </StatusBadge>
);

const PinMark = () => (
  <span className="flex shrink-0 items-center" title="已置顶">
    <Pin className="size-3.5 text-muted-foreground" aria-hidden="true" />
  </span>
);

const RowMenuBtn = ({
  base,
  controller,
  onTrigger,
}: {
  base: KnowledgeBase;
  controller: MenuController<KnowledgeBase>;
  onTrigger: (el: HTMLElement) => void;
}) => (
  <DropdownMenuTrigger
    controller={controller}
    payload={base}
    render={
      <Button
        variant="ghost"
        size="icon"
        aria-label={`操作 ${base.name}`}
        onFocus={(e) => onTrigger(e.currentTarget)}
        onPointerDown={(e) => onTrigger(e.currentTarget)}
        onClick={(e) => onTrigger(e.currentTarget)}
      >
        <EllipsisVertical />
      </Button>
    }
  />
);

export function KnowledgePage() {
  const me = useQuery(meQuery);
  const perms = {
    create: can(me.data, 'knowledge.create'),
    update: can(me.data, 'knowledge.update'),
    delete: can(me.data, 'knowledge.delete'),
    import: can(me.data, 'knowledge.import'),
    export: can(me.data, 'knowledge.export'),
    models: can(me.data, 'knowledge.models.manage'),
  };
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/knowledge/' });
  const query = search.q ?? '';
  const sort = search.sort ?? 'newest';
  const status = search.status;
  const view: ListView = search.view ?? 'cards';

  const bases = useKnowledgeBases();
  const baseItems = bases.data ?? [];
  const pins = useKnowledgeBasePins();
  const pinnedIds = new Set(pins.data?.baseIds ?? []);
  const setPin = useSetKnowledgeBasePin();
  useDrainPages(bases);
  const agents = useAgents();
  const update = useUpdateKnowledgeBase();
  const remove = useDeleteKnowledgeBase();
  const exporter = useExportKnowledgeBase();
  const importer = useImportKnowledgeBase();
  const [importCtrl] = useState(createFileInputController);
  const [rowMenu] = useState(() => createMenuController<KnowledgeBase>());

  const [modal, setModal] = useState<Modal | null>(null);
  const [actionFocus, setActionFocus] = useState<HTMLElement | null>(null);
  const [failedImport, setFailedImport] = useState<{ file: File; message: string } | null>(null);
  const [imported, setImported] = useState<{
    baseId: string;
    documents: number;
    wikiPages: number;
  } | null>(null);
  const [pendingNavId, setPendingNavId] = useState<string | null>(null);
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const rowTriggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (modal?.kind === 'create' || modal?.kind === 'duplicate' || !pendingNavId) return;
    setPendingNavId(null);
    void navigate({ to: '/knowledge/$baseId', params: { baseId: pendingNavId } });
  }, [modal, pendingNavId, navigate]);

  const setSearch = (
    patch: {
      q?: string | undefined;
      sort?: 'newest' | 'name' | undefined;
      status?: 'active' | 'disabled' | undefined;
      view?: ListView | undefined;
    },
    replace = false,
  ) => {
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
        setImported({
          baseId: r.baseId,
          documents: r.counts.documents,
          wikiPages: r.counts.wikiPages,
        });
        toastSuccess(
          `知识库已导入：${r.counts.documents} 个文档、${r.counts.wikiPages} 个 Wiki 页面`,
        );
      },
      onError: (e) => setFailedImport({ file, message: errorMessage(e) }),
    });
  };

  const visible = baseItems
    .filter((b) => status === undefined || b.status === status)
    .filter(
      (b) =>
        !query.trim() ||
        matchesQuery([b.name, b.slug, b.description], query.trim().toLocaleLowerCase()),
    )
    .sort((a, b) =>
      pinnedIds.has(a.id) !== pinnedIds.has(b.id)
        ? pinnedIds.has(a.id)
          ? -1
          : 1
        : compareBySort(a, b, sort),
    );

  const filterChips: EmptyFilterChip[] = [
    ...(query.trim()
      ? [
          {
            key: 'q',
            label: '关键词',
            value: query.trim(),
            onRemove: () => setSearch({ q: undefined }, true),
          },
        ]
      : []),
    ...(status
      ? [
          {
            key: 'status',
            label: '状态',
            value: status === 'active' ? '启用' : '停用',
            onRemove: () => setSearch({ status: undefined }),
          },
        ]
      : []),
  ];

  const setRowTrig = (el: HTMLElement) => {
    rowTriggerRef.current = el;
  };
  const columns: DataColumn<KnowledgeBase>[] = [
    {
      id: 'name',
      header: '知识库',
      locked: true,
      cell: (b) => (
        <div className="flex min-w-0 flex-col">
          <div className="flex min-w-0 items-center gap-2">
            {pinnedIds.has(b.id) && <PinMark />}
            <Link
              to="/knowledge/$baseId"
              params={{ baseId: b.id }}
              className="min-w-0 truncate font-medium text-fg hover:underline"
              title={b.name}
            >
              {b.name}
            </Link>
          </div>
          {b.description && (
            <p className="truncate text-xs text-muted-foreground">{b.description}</p>
          )}
        </div>
      ),
    },
    { id: 'status', header: '状态', width: 'w-24', cell: (b) => <BaseStatus status={b.status} /> },
    {
      id: 'updatedAt',
      header: '更新时间',
      width: 'w-32',
      numeric: true,
      cell: (b) => <span title={formatDateTime(b.updatedAt)}>{formatRelative(b.updatedAt)}</span>,
    },
    {
      id: 'actions',
      header: '操作',
      width: 'w-12',
      align: 'end',
      cell: (b) => <RowMenuBtn base={b} controller={rowMenu} onTrigger={setRowTrig} />,
    },
  ];

  const deleting = modal?.kind === 'delete' ? modal.base : null;
  const bound = deleting
    ? (agents.data?.filter((a) => (a.serverIds ?? []).includes(deleting.serverId)) ?? [])
    : [];
  const refreshError = (bases.isError || bases.isFetchNextPageError) && baseItems.length > 0;
  const focusReturn = focusOf(actionFocus);
  const closeModal = () => setModal(null);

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
        bases.isPending && !baseItems.length
          ? 'pending'
          : bases.isError && !baseItems.length
            ? 'error'
            : 'success'
      }
      error={bases.error}
      onRetry={() => void bases.refetch()}
      count={visible.length}
      countPartial={bases.hasNextPage}
      activeFilterCount={status ? 1 : 0}
      filterChips={filterChips}
      onClearFilters={() => setSearch({ q: undefined, status: undefined })}
      leadingFilters={
        query.trim() && bases.hasNextPage ? (
          <span className="text-xs text-muted-foreground">
            仅搜索已加载的 {baseItems.length} 个
          </span>
        ) : null
      }
      menuFilters={
        <FilterSelect
          value={status ?? 'all'}
          onValueChange={(n) =>
            setSearch({ status: n === 'active' || n === 'disabled' ? n : undefined })
          }
          options={[
            { value: 'all', label: '全部状态' },
            { value: 'active', label: '启用' },
            { value: 'disabled', label: '停用' },
          ]}
          label="按启用状态筛选"
          className="w-full"
        />
      }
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
          {perms.create && (bases.isPending || bases.isError || baseItems.length > 0) && (
            <Button ref={createBtnRef} onClick={() => setModal({ kind: 'create' })}>
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建知识库
            </Button>
          )}
          {(perms.import || perms.models) && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button ref={moreRef} variant="ghost" size="icon" aria-label="更多操作">
                    <EllipsisVertical aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" sideOffset={4} className="w-44">
                <MenuItems
                  items={[
                    {
                      label: importer.isPending ? '导入中…' : '导入知识包',
                      icon: Upload,
                      show: perms.import,
                      disabled: importer.isPending,
                      busy: importer.isPending,
                      onSelect: () => importCtrl.open(),
                    },
                    {
                      label: '模型配置',
                      icon: Settings,
                      show: perms.models,
                      onSelect: () => {
                        setActionFocus(moreRef.current);
                        setModal({ kind: 'profiles' });
                      },
                    },
                  ]}
                />
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </>
      }
      renderCard={(base) => (
        <Card size="sm" hover="lift" className="relative h-full">
          <Link
            to="/knowledge/$baseId"
            params={{ baseId: base.id }}
            aria-label={`查看知识库 ${base.name}`}
            className="absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          />
          <CardHeader>
            <CardTitle className="min-w-0">
              <span className="flex min-w-0 items-center gap-2">
                {pinnedIds.has(base.id) && <PinMark />}
                <h2 className="min-w-0 truncate text-sm font-medium text-fg" title={base.name}>
                  {base.name}
                </h2>
              </span>
            </CardTitle>
            <CardAction className="relative z-10 flex items-center gap-1">
              <BaseStatus status={base.status} />
              <RowMenuBtn base={base} controller={rowMenu} onTrigger={setRowTrig} />
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {base.description && (
              <p className="line-clamp-2 break-words text-sm text-muted-foreground">
                {base.description}
              </p>
            )}
            <RecordRows
              rows={[
                {
                  label: '更新时间',
                  value: formatRelative(base.updatedAt),
                  title: formatDateTime(base.updatedAt),
                },
              ]}
            />
          </CardContent>
        </Card>
      )}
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
          {refreshError && (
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
        action: perms.create ? (
          <Button ref={createBtnRef} onClick={() => setModal({ kind: 'create' })}>
            <Plus data-icon="inline-start" aria-hidden="true" /> 新建知识库
          </Button>
        ) : undefined,
        footer: perms.create ? undefined : '当前账户没有创建知识库的权限。',
      }}
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: '没有匹配的知识库',
        action: (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setSearch({ q: undefined, status: undefined })}
          >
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
              canManageModels={perms.models}
              finalFocus={focusOf(createBtnRef.current)}
              onClose={closeModal}
              onCreated={(b) => {
                setImported(null);
                setPendingNavId(b.id);
              }}
            />
          )}
          {modal?.kind === 'edit' && (
            <BaseInfoDialog base={modal.base} finalFocus={focusReturn} onClose={closeModal} />
          )}
          {modal?.kind === 'duplicate' && (
            <DuplicateBaseDialog
              base={modal.base}
              finalFocus={focusReturn}
              onClose={closeModal}
              onDuplicated={setPendingNavId}
            />
          )}
          {modal?.kind === 'settings' && (
            <KnowledgeSettingsDialog
              base={modal.base}
              finalFocus={focusReturn}
              onClose={closeModal}
            />
          )}
          {modal?.kind === 'profiles' && (
            <KnowledgeProfilesDialog
              finalFocus={() =>
                actionFocus?.isConnected
                  ? actionFocus
                  : createBtnRef.current?.isConnected
                    ? createBtnRef.current
                    : null
              }
              onClose={closeModal}
            />
          )}
          <DropdownMenu controller={rowMenu}>
            <DropdownMenuContent align="end" sideOffset={4} className="w-40">
              {(state) => {
                const base = state.payload as KnowledgeBase | undefined;
                if (!base) return null;
                const pinned = pinnedIds.has(base.id);
                const active = base.status === 'active';
                const wf = (fn: () => void) => () => {
                  setActionFocus(rowTriggerRef.current);
                  fn();
                };
                return (
                  <MenuItems
                    items={[
                      {
                        label: pinned ? '取消置顶' : '置顶',
                        icon: pinned ? PinOff : Pin,
                        disabled: setPin.isPending && setPin.variables?.baseId === base.id,
                        onSelect: () =>
                          setPin.mutate(
                            { baseId: base.id, pinned: !pinned },
                            { onError: toastError },
                          ),
                      },
                      {
                        label: '编辑信息',
                        icon: Pencil,
                        show: perms.update,
                        onSelect: wf(() => setModal({ kind: 'edit', base })),
                      },
                      {
                        label: '复制知识库',
                        icon: Copy,
                        show: perms.create,
                        onSelect: wf(() => setModal({ kind: 'duplicate', base })),
                      },
                      {
                        label: '设置',
                        icon: Settings,
                        show: perms.update,
                        onSelect: wf(() => setModal({ kind: 'settings', base })),
                      },
                      {
                        label: active ? '停用' : '启用',
                        icon: active ? CirclePause : CirclePlay,
                        show: perms.update,
                        onSelect: wf(() =>
                          update.mutate(
                            { baseId: base.id, patch: { status: active ? 'disabled' : 'active' } },
                            toastMut(active ? '知识库已停用' : '知识库已启用'),
                          ),
                        ),
                      },
                      {
                        label: '导出知识包',
                        icon: Download,
                        show: perms.export,
                        onSelect: wf(() =>
                          exporter.mutate(base.id, {
                            onSuccess: (blob) => {
                              downloadBlob(blob, `${base.slug}.zip`);
                              toastSuccess(`已导出「${base.name}」`);
                            },
                            onError: toastError,
                          }),
                        ),
                      },
                      {
                        label: '删除',
                        icon: Trash2,
                        variant: 'destructive',
                        show: perms.delete,
                        onSelect: wf(() => setModal({ kind: 'delete', base })),
                      },
                    ]}
                  />
                );
              }}
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      }
    />
  );
}
