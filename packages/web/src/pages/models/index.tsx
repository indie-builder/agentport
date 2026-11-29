import type { ModelProvider } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import {
  Activity,
  CircleAlert,
  CirclePause,
  CirclePlay,
  EllipsisVertical,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { CopyButton } from '../../components/copy-button.js';
import type { DataColumn } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import {
  ActionConfirm,
  DetailSheet,
  EntityCard,
  DataView as ListDataView,
  MappedStatusBadge,
  type StatusMapEntry,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import {
  Page,
  PageBody,
  PageHeader,
  PageSection,
  PageToolbar,
  PageTopbar,
} from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { SearchInput } from '../../components/search-input.js';
import { ActiveFilterChips } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import {
  formatCost,
  formatDateTime,
  formatDuration,
  formatPercent,
  formatRelative,
  formatTokens,
} from '../../lib/format.js';
import {
  meQuery,
  useDeleteModelProvider,
  useModelProviders,
  useTestModelProvider,
  useUpdateModelProvider,
} from '../../lib/queries.js';
import { buildFilterChips, patchSearch } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { ProviderDialog } from './provider-dialog.js';

const statusOptions = [
  { value: 'all', label: '全部状态' },
  { value: 'enabled', label: '已启用' },
  { value: 'disabled', label: '已停用' },
];
const HEALTH_MAP: Record<ModelProvider['health']['state'], StatusMapEntry & { rank: number }> = {
  healthy: { label: '正常', tone: 'success', rank: 0 },
  unknown: { label: '未检测', tone: 'default', rank: 1 },
  unhealthy: { label: '异常', tone: 'danger', rank: 2 },
};
const ENABLED_MAP: Record<'enabled' | 'disabled', StatusMapEntry> = {
  enabled: { label: '已启用', tone: 'success' },
  disabled: { label: '已停用', tone: 'default' },
};
const enabledBadge = (enabled: boolean, className?: string) => (
  <MappedStatusBadge
    value={enabled ? 'enabled' : 'disabled'}
    map={ENABLED_MAP}
    {...(className ? { className } : {})}
  />
);
const baseHost = (value: string) => (URL.canParse(value) ? new URL(value).host : value);
const capabilityLabel = (models: readonly string[]) => {
  const hasEmbed = models.some((m) => /embed/i.test(m));
  const hasChat = models.some((m) => !/embed/i.test(m));
  return hasChat && hasEmbed ? '对话 · 向量' : hasEmbed ? '向量' : '对话';
};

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
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const inspectorRef = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);

  const deleteConfirm = useActionConfirm<ModelProvider>(async (target) => {
    await remove.mutateAsync(target.id);
    if (inspectedId === target.id) setInspectedId(null);
    toastSuccess('供应商已删除');
  });

  const rows = providers.data ?? [];
  const trimmedQ = (search.q ?? '').trim();
  const q = trimmedQ.toLowerCase();
  const status = search.status ?? 'all';
  const view: ListView = search.view ?? 'cards';
  const setSearch = (patch: Parameters<typeof patchSearch<typeof search>>[1], replace = true) =>
    void navigate({ to: '/models', search: patchSearch(search, patch), replace });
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
  const activeFilters = buildFilterChips([
    Boolean(trimmedQ) && {
      key: 'q',
      label: '关键词',
      value: trimmedQ,
      onRemove: () => setSearch({ q: undefined }),
    },
    status !== 'all' && {
      key: 'status',
      label: '状态',
      value: status === 'enabled' ? '已启用' : '已停用',
      onRemove: () => setSearch({ status: undefined }),
    },
  ]);

  const openInspector = (p: ModelProvider, el: HTMLElement) => {
    inspectorRef.current = el;
    setInspectedId(p.id);
  };
  const totalCost = rows.reduce((sum, p) => sum + p.usage.costUsd, 0);
  const budgets = rows.flatMap((p) => (p.monthlyBudgetUsd === null ? [] : [p.monthlyBudgetUsd]));
  const totalBudget = budgets.reduce((sum, v) => sum + v, 0);
  const testingId = test.isPending ? test.variables : undefined;
  const togglingId = update.isPending ? update.variables?.id : undefined;

  const runTest = (p: ModelProvider) =>
    test.mutate(p.id, {
      onSuccess: (res) =>
        res.ok
          ? toastSuccess(`连接正常${res.latencyMs === null ? '' : ` · ${res.latencyMs} ms`}`)
          : toastError(new Error(res.message)),
      onError: toastError,
    });
  const toggleEnabled = (p: ModelProvider) =>
    update.mutate(
      { id: p.id, input: { enabled: !p.enabled } },
      {
        onSuccess: () => toastSuccess(p.enabled ? `已停用 ${p.name}` : `已启用 ${p.name}`),
        onError: toastError,
      },
    );

  const moreBtn = (p: ModelProvider) => (
    <DropdownMenuTrigger
      controller={rowMenu}
      payload={p}
      render={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`更多操作 ${p.name}`}
          onFocus={(e) => {
            menuRef.current = e.currentTarget;
          }}
          onPointerDown={(e) => {
            menuRef.current = e.currentTarget;
          }}
          onClick={(e) => {
            menuRef.current = e.currentTarget;
          }}
        >
          <EllipsisVertical aria-hidden="true" />
        </Button>
      }
    />
  );

  const columns: DataColumn<ModelProvider>[] = [
    {
      id: 'name',
      header: '名称',
      locked: true,
      width: 'minmax(180px,1.5fr)',
      sortValue: (p) => p.name,
      cell: (p) => (
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate font-medium text-fg" title={p.name}>
            {p.name}
          </span>
          {enabledBadge(p.enabled, 'shrink-0')}
        </div>
      ),
    },
    col.text(
      'capability',
      '能力/类型',
      (p) => `${capabilityLabel(p.models)} · ${p.models.length} 个模型`,
      { width: 'minmax(140px,1fr)', sortValue: (p) => p.models.length },
    ),
    col.text('priority', '优先级', (p) => String(p.priority), {
      numeric: true,
      width: '84px',
      sortValue: (p) => p.priority,
    }),
    col.text(
      'monthlyBudget',
      '月预算',
      (p) => (p.monthlyBudgetUsd === null ? null : formatCost(p.monthlyBudgetUsd)),
      { fallback: '未设预算', numeric: true, width: '108px', sortValue: (p) => p.monthlyBudgetUsd },
    ),
    col.text('usage', '本月用量', (p) => formatCost(p.usage.costUsd), {
      numeric: true,
      width: '116px',
      sortValue: (p) => p.usage.costUsd,
    }),
    col.mono('baseUrl', '端点地址', (p) => baseHost(p.baseUrl), {
      hiddenByDefault: true,
      width: 'minmax(160px,1fr)',
    }),
    col.mono('models', '支持模型', (p) => (p.models.length > 0 ? p.models.join(', ') : null), {
      hiddenByDefault: true,
      width: 'minmax(180px,1.2fr)',
    }),
    col.status('health', '健康状态', (p) => p.health.state, HEALTH_MAP, {
      hiddenByDefault: true,
      width: '104px',
    }),
    col.text('lastError', '最近错误', (p) => p.lastError, {
      hiddenByDefault: true,
      muted: true,
      width: 'minmax(160px,1fr)',
    }),
    col.text('credential', '凭证状态', (p) => (p.hasCredential ? '已配置' : '未配置'), {
      hiddenByDefault: true,
      muted: true,
      width: '92px',
      sortValue: (p) => (p.hasCredential ? 1 : 0),
    }),
    col.text('requests', '本月请求', (p) => String(p.usage.requests), {
      hiddenByDefault: true,
      numeric: true,
      width: '92px',
      sortValue: (p) => p.usage.requests,
    }),
    col.date('updatedAt', '更新时间', (p) => p.updatedAt, {
      mode: 'relative',
      hiddenByDefault: true,
      width: '108px',
    }),
    col.actions(
      (p) => (
        <>
          <Button
            variant="ghost"
            size="sm"
            aria-label={`查看供应商 ${p.name} 详情`}
            onClick={(e) => openInspector(p, e.currentTarget)}
          >
            详情
          </Button>
          {canManage ? moreBtn(p) : null}
        </>
      ),
      { width: canManage ? '116px' : '84px' },
    ),
  ];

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
              <Button
                onClick={(e) => {
                  dialogRef.current = e.currentTarget;
                  setCreating(true);
                }}
              >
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
          <ListDataView
            view={view}
            items={filtered}
            itemKey={(p) => p.id}
            label={view === 'cards' ? '模型供应商列表' : '模型供应商'}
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
                <Button
                  onClick={(e) => {
                    dialogRef.current = e.currentTarget;
                    setCreating(true);
                  }}
                >
                  <Plus data-icon="inline-start" aria-hidden="true" /> 新建供应商
                </Button>
              ) : undefined,
              footer: canManage ? undefined : '当前账户没有管理模型供应商的权限。',
            }}
            columns={columns}
            rowLabel={(p) => p.name}
            storageKey="pace.models.columns"
            onRowClick={openInspector}
            hideRowCount
            gridClassName="grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))]"
            renderCard={(p) => (
              <EntityCard
                title={p.name}
                badge={enabledBadge(p.enabled)}
                footer={
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`查看供应商 ${p.name} 详情`}
                      onClick={(e) => openInspector(p, e.currentTarget)}
                    >
                      详情
                    </Button>
                    {canManage ? (
                      <>
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`测试供应商 ${p.name} 连通性`}
                          disabled={testingId === p.id}
                          onClick={() => runTest(p)}
                        >
                          测试连通
                        </Button>
                        {moreBtn(p)}
                      </>
                    ) : null}
                  </>
                }
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {p.models.length > 0 ? (
                    <>
                      {p.models.slice(0, 3).map((m) => (
                        <StatusBadge key={m} tone="mono" title={m} className="max-w-full">
                          <span className="truncate">{m}</span>
                        </StatusBadge>
                      ))}
                      {p.models.length > 3 ? (
                        <StatusBadge tone="outline">+{p.models.length - 3}</StatusBadge>
                      ) : null}
                    </>
                  ) : (
                    <span className="text-xs text-muted-foreground">未配置模型</span>
                  )}
                </div>
                <RecordRows
                  rows={[
                    {
                      label: '健康 · 优先级',
                      value: (
                        <span className="inline-flex items-center gap-2">
                          <MappedStatusBadge value={p.health.state} map={HEALTH_MAP} />
                          <span className="font-mono text-xs tabular-nums text-muted-foreground">
                            #{p.priority}
                          </span>
                        </span>
                      ),
                    },
                    {
                      label: '本月用量 / 预算',
                      value: (
                        <span className="tabular-nums">
                          {formatCost(p.usage.costUsd)}
                          <span className="text-muted-foreground">
                            {' '}
                            /{' '}
                            {p.monthlyBudgetUsd === null
                              ? '未设预算'
                              : formatCost(p.monthlyBudgetUsd)}
                          </span>
                        </span>
                      ),
                    },
                  ]}
                />
              </EntityCard>
            )}
          />
        </PageSection>
      </PageBody>

      <DetailSheet
        item={inspectedId ? (rows.find((p) => p.id === inspectedId) ?? null) : null}
        onClose={() => setInspectedId(null)}
        size="md"
        title={(p) => p.name}
        badge={(p) => enabledBadge(p.enabled)}
        description={(p) => `${baseHost(p.baseUrl)} · 优先级 ${p.priority}`}
        finalFocus={() => (inspectorRef.current?.isConnected ? inspectorRef.current : null)}
        footer={(p) =>
          canManage ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                variant="destructive"
                size="sm"
                onClick={() => {
                  setInspectedId(null);
                  deleteConfirm.ask(p);
                }}
              >
                <Trash2 data-icon="inline-start" aria-hidden="true" /> 删除
              </Button>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={togglingId === p.id}
                  onClick={() => toggleEnabled(p)}
                >
                  {p.enabled ? '停用' : '启用'}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={testingId === p.id}
                  onClick={() => runTest(p)}
                >
                  测试连通
                </Button>
                <Button
                  size="sm"
                  onClick={() => {
                    dialogRef.current = inspectorRef.current;
                    setInspectedId(null);
                    setEditing(p);
                  }}
                >
                  编辑
                </Button>
              </div>
            </div>
          ) : null
        }
        sections={(p) => {
          const ratio =
            p.monthlyBudgetUsd && p.monthlyBudgetUsd > 0
              ? p.usage.costUsd / p.monthlyBudgetUsd
              : null;
          return [
            {
              title: '基本配置',
              rows: [
                { label: '状态', value: enabledBadge(p.enabled) },
                { label: '优先级', value: p.priority, mono: true },
                { label: '能力/类型', value: capabilityLabel(p.models) },
                { label: '协议', value: p.protocol, mono: true },
                {
                  label: '端点地址',
                  value: (
                    <span className="inline-flex min-w-0 items-center justify-end gap-1.5">
                      <span className="min-w-0 [overflow-wrap:anywhere] font-mono text-fg">
                        {p.baseUrl}
                      </span>
                      <CopyButton
                        value={p.baseUrl}
                        label="复制端点地址"
                        className="-my-1 -mr-1.5 shrink-0"
                      />
                    </span>
                  ),
                },
                { label: '凭证', value: p.hasCredential ? '已配置' : '未配置' },
                {
                  label: '更新时间',
                  value: `${formatDateTime(p.updatedAt)} · ${formatRelative(p.updatedAt)}`,
                },
              ],
            },
            {
              title: '月预算与本月用量',
              rows: [
                { label: '本月费用', value: formatCost(p.usage.costUsd), mono: true },
                {
                  label: '月预算',
                  value:
                    p.monthlyBudgetUsd === null ? (
                      <span className="font-sans text-muted-foreground">未设预算</span>
                    ) : (
                      formatCost(p.monthlyBudgetUsd)
                    ),
                  mono: true,
                },
                ...(ratio !== null
                  ? [{ label: '预算使用率', value: formatPercent(ratio), mono: true }]
                  : []),
                { label: '告警阈值', value: formatPercent(p.alertRatio), mono: true },
                { label: '本月请求', value: p.usage.requests, mono: true },
                {
                  label: '本月 Token',
                  value: `${formatTokens(p.usage.inputTokens)} 输入 / ${formatTokens(p.usage.outputTokens)} 输出`,
                  mono: true,
                },
              ],
            },
            {
              title: '连通与诊断',
              rows: [
                {
                  label: '健康状态',
                  value: <MappedStatusBadge value={p.health.state} map={HEALTH_MAP} />,
                },
                { label: '最近检测', value: formatDateTime(p.health.checkedAt), mono: true },
                { label: '检测延迟', value: formatDuration(p.health.latencyMs), mono: true },
                { label: '检测信息', value: p.health.message ?? '—' },
                { label: '最近成功', value: formatDateTime(p.lastSuccessAt), mono: true },
                { label: '最近错误时间', value: formatDateTime(p.lastErrorAt), mono: true },
              ],
            },
          ];
        }}
      >
        {(p) => (
          <>
            <section className="flex min-w-0 flex-col gap-2 border-t border-line pt-4">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-xs font-medium text-muted-foreground">支持模型</h3>
                <span className="font-mono text-xs tabular-nums text-muted-foreground">
                  共 {p.models.length} 个
                </span>
              </div>
              {p.models.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {p.models.map((m) => (
                    <StatusBadge key={m} tone="mono">
                      {m}
                    </StatusBadge>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">未配置模型。</p>
              )}
            </section>
            {p.lastError ? (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-item border border-line bg-danger-soft p-3"
              >
                <CircleAlert className="mt-0.5 shrink-0 text-danger" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-fg">最近错误</div>
                  <pre className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-xs leading-5 text-muted-foreground">
                    {p.lastError}
                  </pre>
                </div>
                <CopyButton value={p.lastError} label="复制错误信息" />
              </div>
            ) : null}
          </>
        )}
      </DetailSheet>

      <DropdownMenu controller={rowMenu}>
        <DropdownMenuContent align="end" sideOffset={4} className="w-36">
          {(state) => {
            const p = state.payload as ModelProvider | undefined;
            if (!p || !canManage) return null;
            return (
              <>
                <DropdownMenuGroup>
                  <DropdownMenuItem disabled={testingId === p.id} onSelect={() => runTest(p)}>
                    <Activity aria-hidden="true" /> 测试连通
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => {
                      dialogRef.current = menuRef.current;
                      setEditing(p);
                    }}
                  >
                    <Pencil aria-hidden="true" /> 编辑
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={togglingId === p.id}
                    onSelect={() => toggleEnabled(p)}
                  >
                    {p.enabled ? (
                      <CirclePause aria-hidden="true" />
                    ) : (
                      <CirclePlay aria-hidden="true" />
                    )}
                    {p.enabled ? '停用' : '启用'}
                  </DropdownMenuItem>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={() => deleteConfirm.ask(p)}>
                  <Trash2 aria-hidden="true" /> 删除
                </DropdownMenuItem>
              </>
            );
          }}
        </DropdownMenuContent>
      </DropdownMenu>

      {creating || editing ? (
        <ProviderDialog
          {...(editing ? { provider: editing } : {})}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
          finalFocus={() => (dialogRef.current?.isConnected ? dialogRef.current : null)}
        />
      ) : null}
      <ActionConfirm
        state={deleteConfirm}
        title="删除模型供应商"
        description={(p) =>
          `只有未产生请求日志、也未被运行或审批引用的供应商才能删除。如果「${p.name}」已有历史记录，请停用。`
        }
      />
    </Page>
  );
}
