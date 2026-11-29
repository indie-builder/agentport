import type { KnowledgeBase } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import { Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { FilterSelect } from '../../components/filter-select.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { ResourcePage } from '../../components/resource-page.js';
import type { EmptyFilterChip } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { createFileInputController } from '../../components/ui/file-input.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { errorMessage } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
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
import { KnowledgeImportNotes, KnowledgePageDialogs } from './knowledge-dialogs.js';
import { KnowledgeHeaderActions, KnowledgeRow, KnowledgeRowMenu } from './knowledge-row.js';

const statusFilterOptions = [
  { value: 'all', label: '全部状态' },
  { value: 'active', label: '启用' },
  { value: 'disabled', label: '停用' },
];

export function KnowledgePage() {
  const me = useQuery(meQuery);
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
  const setView = (next: ListView) =>
    void navigate({
      to: '/knowledge',
      search: { ...search, view: next === 'cards' ? undefined : next },
    });
  const bases = useKnowledgeBases();
  const baseItems = bases.data ?? [];
  const pins = useKnowledgeBasePins();
  const pinnedIds = new Set(pins.data?.baseIds ?? []);
  const setPin = useSetKnowledgeBasePin();
  const { hasNextPage, isFetchNextPageError } = bases;
  useDrainPages(bases);
  const agents = useAgents();
  const update = useUpdateKnowledgeBase();
  const remove = useDeleteKnowledgeBase();
  const exporter = useExportKnowledgeBase();
  const importer = useImportKnowledgeBase();
  const [importController] = useState(createFileInputController);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<KnowledgeBase | null>(null);
  const [duplicating, setDuplicating] = useState<KnowledgeBase | null>(null);
  const [configuring, setConfiguring] = useState<KnowledgeBase | null>(null);
  const [profilesOpen, setProfilesOpen] = useState(false);
  const [deleting, setDeleting] = useState<KnowledgeBase | null>(null);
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

  useEffect(() => {
    if (creating || createdBaseId === null) return;
    setCreatedBaseId(null);
    void navigate({ to: '/knowledge/$baseId', params: { baseId: createdBaseId } });
  }, [creating, createdBaseId, navigate]);

  useEffect(() => {
    if (duplicating || duplicatedBaseId === null) return;
    setDuplicatedBaseId(null);
    void navigate({ to: '/knowledge/$baseId', params: { baseId: duplicatedBaseId } });
  }, [duplicating, duplicatedBaseId, navigate]);

  const boundAgents = deleting
    ? (agents.data?.filter((a) => (a.serverIds ?? []).includes(deleting.serverId)) ?? [])
    : [];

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
      onSuccess: (result) => {
        setImported({
          baseId: result.baseId,
          documents: result.counts.documents,
          wikiPages: result.counts.wikiPages,
        });
        toastSuccess(
          `知识库已导入：${result.counts.documents} 个文档、${result.counts.wikiPages} 个 Wiki 页面`,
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
      const pinnedA = pinnedIds.has(a.id);
      if (pinnedA !== pinnedIds.has(b.id)) return pinnedA ? -1 : 1;
      return compareBySort(a, b, sort);
    });

  const setSearch = (
    patch: {
      q?: string | undefined;
      sort?: 'newest' | 'name' | undefined;
      status?: 'active' | 'disabled' | undefined;
    },
    replace = false,
  ) => {
    const next = { ...search, ...patch };
    void navigate({
      to: '/knowledge',
      search: {
        ...(next.q ? { q: next.q } : {}),
        ...(next.sort === undefined || next.sort === 'newest' ? {} : { sort: next.sort }),
        ...(next.status === undefined ? {} : { status: next.status }),
        ...(search.view === undefined || search.view === 'cards' ? {} : { view: search.view }),
      },
      replace,
    });
  };

  const emptyNoFilter = !bases.isPending && !bases.isError && baseItems.length === 0;
  const filtering = query.trim() !== '' || status !== undefined;
  const activeFilters: EmptyFilterChip[] = [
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

  return (
    <ResourcePage
      section="knowledge"
      hideToolbar={emptyNoFilter}
      query={query}
      onQueryChange={(next) => setSearch({ q: next }, true)}
      sort={sort}
      onSortChange={(next) => setSearch({ sort: next })}
      count={visible.length}
      status={
        bases.isPending
          ? 'pending'
          : bases.isError || isFetchNextPageError
            ? 'error'
            : hasNextPage
              ? 'pending'
              : 'success'
      }
      menuFilters={
        <FilterSelect
          value={status ?? 'all'}
          onValueChange={(next) =>
            setSearch({ status: next === 'active' || next === 'disabled' ? next : undefined })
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
        <KnowledgeHeaderActions
          canCreate={canCreate}
          canImport={canImport}
          canManageModels={canManageModels}
          showCreate={bases.isPending || bases.isError || baseItems.length > 0}
          importPending={importer.isPending}
          importController={importController}
          createButtonRef={createButtonRef}
          moreTriggerRef={moreTriggerRef}
          onCreate={() => setCreating(true)}
          onImportFile={onImportFile}
          onOpenProfiles={() => {
            setActionFocus(moreTriggerRef.current);
            setProfilesOpen(true);
          }}
        />
      }
      {...(visible.length > 0
        ? { toolbarActions: <ViewToggle value={view} onChange={setView} /> }
        : {})}
    >
      <KnowledgeImportNotes
        failedImport={failedImport}
        imported={imported}
        importPending={importer.isPending}
        onRetryImport={onImportFile}
        onDismissImported={() => setImported(null)}
      />
      <ListStateBoundary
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
        isFiltered={filtering && baseItems.length > 0}
        activeFilters={activeFilters}
        onClearFilters={() => setSearch({ q: undefined, status: undefined })}
        filteredEmpty={{ title: '没有匹配的知识库' }}
        empty={{
          scale: 'page',
          specimen: 'knowledge',
          title: '构建你的专属知识库',
          description: '上传文档、同步外部数据源或沉淀 FAQ，让专家回答有据可依。',
          action: canCreate ? (
            <Button ref={createButtonRef} onClick={() => setCreating(true)}>
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建知识库
            </Button>
          ) : undefined,
          footer: canCreate ? undefined : '当前账户没有创建知识库的权限。',
        }}
      >
        <ul
          aria-label={view === 'cards' ? '知识库列表' : undefined}
          className={
            view === 'cards'
              ? 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,288px),1fr))] gap-4 pt-2'
              : 'divide-y divide-line border-y'
          }
        >
          {visible.map((base) => (
            <KnowledgeRow
              key={base.id}
              base={base}
              layout={view === 'cards' ? 'card' : 'row'}
              pinned={pinnedIds.has(base.id)}
              menuController={rowMenu}
              onMenuTrigger={(trigger) => {
                rowTriggerRef.current = trigger;
              }}
            />
          ))}
        </ul>
      </ListStateBoundary>
      <CursorListFooter
        query={bases}
        autoDrain
        drainingLabel={`还有更多知识库未加载（已加载 ${baseItems.length} 个）`}
        retryLabel="重试"
        className="justify-start"
      />
      <KnowledgePageDialogs
        canManageModels={canManageModels}
        creating={creating}
        editing={editing}
        duplicating={duplicating}
        configuring={configuring}
        profilesOpen={profilesOpen}
        deleting={deleting}
        boundAgents={boundAgents}
        deletePending={remove.isPending}
        createFinalFocus={() =>
          createButtonRef.current?.isConnected ? createButtonRef.current : null
        }
        actionFinalFocus={() => (actionFocus?.isConnected ? actionFocus : null)}
        onCloseCreating={() => setCreating(false)}
        onCreated={(base) => {
          setImported(null);
          setCreatedBaseId(base.id);
        }}
        onCloseEditing={() => setEditing(null)}
        onCloseDuplicating={() => setDuplicating(null)}
        onDuplicated={(baseId) => setDuplicatedBaseId(baseId)}
        onCloseConfiguring={() => setConfiguring(null)}
        onCloseProfiles={() => setProfilesOpen(false)}
        onCloseDeleting={() => setDeleting(null)}
        onConfirmDelete={async () => {
          if (!deleting) return;
          await remove.mutateAsync(deleting.id);
          toastSuccess('知识库已删除');
        }}
      />
      <KnowledgeRowMenu
        controller={rowMenu}
        pinnedIds={pinnedIds}
        pinPendingId={setPin.isPending ? setPin.variables?.baseId : undefined}
        canUpdate={canUpdate}
        canCreate={canCreate}
        canExport={canExport}
        canDelete={canDelete}
        onTogglePin={(base, pinned) =>
          setPin.mutate({ baseId: base.id, pinned: !pinned }, { onError: toastError })
        }
        onEdit={withFocus(setEditing)}
        onDuplicate={withFocus(setDuplicating)}
        onConfigure={withFocus(setConfiguring)}
        onDelete={withFocus(setDeleting)}
        onToggleStatus={withFocus((base) =>
          update.mutate(
            {
              baseId: base.id,
              patch: { status: base.status === 'active' ? 'disabled' : 'active' },
            },
            {
              onSuccess: () =>
                toastSuccess(base.status === 'active' ? '知识库已停用' : '知识库已启用'),
              onError: toastError,
            },
          ),
        )}
        onExport={withFocus((base) =>
          exporter.mutate(base.id, {
            onSuccess: (blob) => {
              downloadBlob(blob, `${base.slug}.zip`);
              toastSuccess(`已导出「${base.name}」`);
            },
            onError: toastError,
          }),
        )}
      />
    </ResourcePage>
  );
}
