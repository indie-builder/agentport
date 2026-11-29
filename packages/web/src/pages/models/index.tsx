import type { ModelProvider } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import { Plus } from 'lucide-react';
import { useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { ListStateBoundary, useEntitySnapshot } from '../../components/list-scaffold.js';
import {
  Page,
  PageBody,
  PageHeader,
  PageSection,
  PageToolbar,
  PageTopbar,
} from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import { ActiveFilterChips, type EmptyFilterChip } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { formatCost } from '../../lib/format.js';
import {
  meQuery,
  useDeleteModelProvider,
  useModelProviders,
  useTestModelProvider,
  useUpdateModelProvider,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { ProviderDialog } from './provider-dialog.js';
import { ProviderInspectorSheet } from './provider-inspector-sheet.js';
import { buildProviderColumns, ProviderCardsGrid, ProviderRowDropdown } from './provider-views.js';

const statusOptions = [
  { value: 'all', label: '全部状态' },
  { value: 'enabled', label: '已启用' },
  { value: 'disabled', label: '已停用' },
];

export function ModelsPage() {
  const search = useSearch({ from: '/_shell/models' });
  const navigate = useNavigate({ from: '/models' });
  const me = useQuery(meQuery);
  const canManage = can(me.data, 'models.manage');
  const providers = useModelProviders();
  const remove = useDeleteModelProvider();
  const test = useTestModelProvider();
  const update = useUpdateModelProvider();
  const [rowMenu] = useState(() => createMenuController<ModelProvider>());
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<ModelProvider | null>(null);
  const [deleting, setDeleting] = useState<ModelProvider | null>(null);
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const inspectorTriggerRef = useRef<HTMLElement | null>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const providerDialogTriggerRef = useRef<HTMLElement | null>(null);
  const deleteTriggerRef = useRef<HTMLElement | null>(null);

  const rows = providers.data ?? [];
  const trimmedQ = (search.q ?? '').trim();
  const q = trimmedQ.toLowerCase();
  const status = search.status ?? 'all';
  const view: ListView = search.view ?? 'cards';
  const setSearch = (patch: Partial<typeof search>, replace = true) =>
    void navigate({ to: '/models', search: { ...search, ...patch }, replace });
  const clearFilters = () =>
    void navigate({
      to: '/models',
      search: search.view ? { view: search.view } : {},
      replace: true,
    });

  const filtered = rows.filter((p) => {
    if ((status === 'enabled' && !p.enabled) || (status === 'disabled' && p.enabled)) return false;
    if (!q) return true;
    return (
      p.name.toLowerCase().includes(q) ||
      p.baseUrl.toLowerCase().includes(q) ||
      p.models.some((m) => m.toLowerCase().includes(q))
    );
  });
  const activeFilters: EmptyFilterChip[] = [
    ...(trimmedQ
      ? [
          {
            key: 'q',
            label: '关键词',
            value: trimmedQ,
            onRemove: () => setSearch({ q: undefined }),
          },
        ]
      : []),
    ...(status !== 'all'
      ? [
          {
            key: 'status',
            label: '状态',
            value: status === 'enabled' ? '已启用' : '已停用',
            onRemove: () => setSearch({ status: undefined }),
          },
        ]
      : []),
  ];

  const inspectedProvider = inspectedId ? (rows.find((p) => p.id === inspectedId) ?? null) : null;
  const displayedProvider = useEntitySnapshot(inspectedProvider);
  const inspector = useDialogClose(() => setInspectedId(null), inspectedProvider !== null);

  const openInspector = (p: ModelProvider, trigger: HTMLElement) => {
    inspectorTriggerRef.current = trigger;
    setInspectedId(p.id);
  };
  const openCreate = (trigger: HTMLElement) => {
    providerDialogTriggerRef.current = trigger;
    setCreating(true);
  };

  const totalCost = rows.reduce((sum, p) => sum + p.usage.costUsd, 0);
  const budgets = rows.flatMap((p) => (p.monthlyBudgetUsd === null ? [] : [p.monthlyBudgetUsd]));
  const totalBudget = budgets.reduce((sum, v) => sum + v, 0);

  const runTest = (p: ModelProvider) => {
    test.mutate(p.id, {
      onSuccess: (res) =>
        res.ok
          ? toastSuccess(`连接正常${res.latencyMs === null ? '' : ` · ${res.latencyMs} ms`}`)
          : toastError(new Error(res.message)),
      onError: toastError,
    });
  };
  const toggleEnabled = (p: ModelProvider) => {
    update.mutate(
      { id: p.id, input: { enabled: !p.enabled } },
      {
        onSuccess: () => toastSuccess(p.enabled ? `已停用 ${p.name}` : `已启用 ${p.name}`),
        onError: toastError,
      },
    );
  };

  const columns = buildProviderColumns({
    canManage,
    rowMenu,
    onInspect: openInspector,
    onMenuTrigger: (el) => {
      menuTriggerRef.current = el;
    },
  });

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title="模型供应商"
          {...(rows.length > 0
            ? {
                description: `本月成本 ${formatCost(totalCost)}${budgets.length > 0 ? ` / 预算 ${formatCost(totalBudget)}` : ''}`,
              }
            : {})}
          actions={
            canManage ? (
              <Button onClick={(e) => openCreate(e.currentTarget)}>
                <Plus data-icon="inline-start" aria-hidden="true" /> 新建供应商
              </Button>
            ) : undefined
          }
        />
        <PageToolbar>
          <SearchInput
            label="搜索模型供应商"
            placeholder="名称、地址或模型…"
            value={search.q ?? ''}
            onChange={(value) => setSearch({ q: value || undefined })}
            className="w-full sm:w-56"
          />
          <FilterSelect
            value={status}
            onValueChange={(next) =>
              setSearch({ status: next === 'all' ? undefined : (next as 'enabled' | 'disabled') })
            }
            options={statusOptions}
            label="按启用状态筛选"
            className="w-32"
          />
          <div className="ml-auto flex min-w-0 flex-wrap items-center gap-3">
            {filtered.length > 0 ? (
              <>
                <span role="status" className="text-xs text-muted-foreground">
                  共 {filtered.length} 个供应商
                </span>
                <ViewToggle
                  value={view}
                  onChange={(next) =>
                    setSearch({ view: next === 'cards' ? undefined : next }, false)
                  }
                />
              </>
            ) : null}
          </div>
        </PageToolbar>
        {!(rows.length > 0 && filtered.length === 0) && activeFilters.length > 0 ? (
          <ActiveFilterChips filters={activeFilters} onClearAll={clearFilters} />
        ) : null}
      </PageTopbar>

      <PageBody>
        <PageSection divided={false} className="min-w-0">
          <ListStateBoundary
            isLoading={providers.isPending}
            error={providers.error}
            errorTitle="模型供应商没有加载出来"
            onRetry={() => void providers.refetch()}
            loadingRows={4}
            isEmpty={Boolean(providers.data) && filtered.length === 0}
            isFiltered={rows.length > 0}
            activeFilters={activeFilters}
            onClearFilters={clearFilters}
            filteredEmpty={{ title: '没有匹配的模型供应商' }}
            empty={{
              scale: 'page',
              specimen: 'models',
              title: '配置模型供应商',
              description: '接入 LLM 与向量模型端点后，专家运行与知识库检索即可生效。',
              action: canManage ? (
                <Button onClick={(e) => openCreate(e.currentTarget)}>
                  <Plus data-icon="inline-start" aria-hidden="true" /> 新建供应商
                </Button>
              ) : undefined,
              footer: canManage ? undefined : '当前账户没有管理模型供应商的权限。',
            }}
          >
            {view !== 'cards' ? (
              <DataTable
                rows={filtered}
                columns={columns}
                rowKey={(p) => p.id}
                rowLabel={(p) => p.name}
                label="模型供应商"
                storageKey="pace.models.columns"
                onRowClick={openInspector}
                hideRowCount
              />
            ) : (
              <ProviderCardsGrid
                providers={filtered}
                canManage={canManage}
                testingId={test.isPending ? test.variables : undefined}
                rowMenu={rowMenu}
                onInspect={openInspector}
                onTest={runTest}
                onMenuTrigger={(el) => {
                  menuTriggerRef.current = el;
                }}
              />
            )}
          </ListStateBoundary>
        </PageSection>
      </PageBody>

      <ProviderInspectorSheet
        provider={displayedProvider}
        open={inspector.open}
        onOpenChange={(next) => {
          if (!next) inspector.close();
        }}
        onOpenChangeComplete={inspector.onOpenChangeComplete}
        canManage={canManage}
        testing={Boolean(
          displayedProvider && test.isPending && test.variables === displayedProvider.id,
        )}
        toggling={Boolean(
          displayedProvider && update.isPending && update.variables?.id === displayedProvider.id,
        )}
        finalFocus={() =>
          inspectorTriggerRef.current?.isConnected ? inspectorTriggerRef.current : null
        }
        onToggleEnabled={toggleEnabled}
        onTest={runTest}
        onEdit={(p) => {
          providerDialogTriggerRef.current = inspectorTriggerRef.current;
          inspector.finish(() => {
            setInspectedId(null);
            setEditing(p);
          });
        }}
        onDelete={(p) => {
          deleteTriggerRef.current = inspectorTriggerRef.current;
          inspector.finish(() => {
            setInspectedId(null);
            setDeleting(p);
          });
        }}
      />

      <ProviderRowDropdown
        controller={rowMenu}
        canManage={canManage}
        testingId={test.isPending ? test.variables : undefined}
        togglingId={update.isPending ? update.variables?.id : undefined}
        onTest={runTest}
        onEdit={(p) => {
          providerDialogTriggerRef.current = menuTriggerRef.current;
          setEditing(p);
        }}
        onToggleEnabled={toggleEnabled}
        onDelete={(p) => {
          deleteTriggerRef.current = menuTriggerRef.current;
          setDeleting(p);
        }}
      />

      {creating || editing ? (
        <ProviderDialog
          {...(editing ? { provider: editing } : {})}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
          finalFocus={() =>
            providerDialogTriggerRef.current?.isConnected ? providerDialogTriggerRef.current : null
          }
        />
      ) : null}
      {deleting ? (
        <ConfirmDialog
          open
          finalFocus={() =>
            deleteTriggerRef.current?.isConnected ? deleteTriggerRef.current : null
          }
          title="删除模型供应商"
          description={`只有未产生请求日志、也未被运行或审批引用的供应商才能删除。如果「${deleting.name}」已有历史记录，请停用。`}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            const targetId = deleting.id;
            await remove.mutateAsync(targetId);
            if (inspectedId === targetId) setInspectedId(null);
            toastSuccess('供应商已删除');
          }}
        />
      ) : null}
    </Page>
  );
}
