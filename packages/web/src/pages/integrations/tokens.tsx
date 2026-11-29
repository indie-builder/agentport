import type { ApiToken } from '@agentport/shared';
import { Plus } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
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
import { PageBody, PageSection } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import type { ListView } from '../../components/view-toggle.js';
import { formatDateTime } from '../../lib/format.js';
import { useApiTokens, useRevokeApiToken } from '../../lib/queries.js';
import { buildFilterChips } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import { CopyableValue, SCOPE_LABEL, SectionToolbar } from './dialogs.js';

export type TokenStatusFilter = 'all' | 'active' | 'revoked';
type TokenState = 'active' | 'expired' | 'revoked';

const TOKEN_STATUS_MAP: Record<TokenState, StatusMapEntry & { rank: number }> = {
  active: { label: '有效', tone: 'success', rank: 0 },
  expired: { label: '已过期', tone: 'warn', rank: 1 },
  revoked: { label: '已撤销', tone: 'danger', rank: 2 },
};
const TOKEN_FILTER_OPTIONS = [
  { value: 'all', label: '全部状态' },
  { value: 'active', label: '有效' },
  { value: 'revoked', label: '已撤销' },
] as const;

const getTokenState = (t: ApiToken): TokenState =>
  t.revokedAt
    ? 'revoked'
    : t.expiresAt && Date.parse(t.expiresAt) <= Date.now()
      ? 'expired'
      : 'active';
const formatTokenExpiry = (expiresAt: string | null) =>
  expiresAt ? formatDateTime(expiresAt) : '永不过期';

export function ApiTokensSection({
  canManage,
  view,
  query,
  statusFilter,
  onUpdateSearch,
  onChangeView,
  onCreate,
}: {
  canManage: boolean;
  view: ListView;
  query: string;
  statusFilter: TokenStatusFilter;
  onUpdateSearch: (p: {
    q?: string | undefined;
    tokenStatus?: TokenStatusFilter | undefined;
  }) => void;
  onChangeView: (next: ListView) => void;
  onCreate: () => void;
}) {
  const tokens = useApiTokens();
  const revoke = useRevokeApiToken();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const revokeConfirm = useActionConfirm<ApiToken>(async (target) => {
    await revoke.mutateAsync(target.id);
    if (selectedId === target.id) setSelectedId(null);
    toastSuccess('令牌已撤销');
  });

  const rows = tokens.data ?? [];
  const trimmed = query.trim();
  const q = trimmed.toLowerCase();
  const filteredRows = useMemo(
    () =>
      rows.filter((t) => {
        if (statusFilter === 'active' && getTokenState(t) !== 'active') return false;
        if (statusFilter === 'revoked' && !t.revokedAt) return false;
        if (!q) return true;
        return (
          t.name.toLowerCase().includes(q) ||
          t.tokenPrefix.toLowerCase().includes(q) ||
          t.id.toLowerCase().includes(q) ||
          t.scopes.some(
            (s) => s.toLowerCase().includes(q) || SCOPE_LABEL[s].toLowerCase().includes(q),
          )
        );
      }),
    [rows, statusFilter, q],
  );
  const clearFilters = () => onUpdateSearch({ q: undefined, tokenStatus: undefined });
  const activeFilters = buildFilterChips([
    Boolean(trimmed) && {
      key: 'q',
      label: '关键词',
      value: trimmed,
      onRemove: () => onUpdateSearch({ q: undefined }),
    },
    statusFilter !== 'all' && {
      key: 'tokenStatus',
      label: '状态',
      value: TOKEN_STATUS_MAP[statusFilter].label,
      onRemove: () => onUpdateSearch({ tokenStatus: undefined }),
    },
  ]);
  const openDetail = (t: ApiToken, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setSelectedId(t.id);
  };

  const columns: DataColumn<ApiToken>[] = [
    col.text('name', '名称', (t) => t.name, {
      locked: true,
      strong: true,
      width: 'minmax(160px,1.2fr)',
    }),
    col.mono('prefix', '前缀', (t) => t.tokenPrefix, { width: '124px', format: (v) => `${v}…` }),
    col.text('scopes', '权限范围', (t) => t.scopes.map((s) => SCOPE_LABEL[s]).join('、'), {
      width: 'minmax(140px,1fr)',
    }),
    col.text('expiresAt', '过期时间', (t) => formatTokenExpiry(t.expiresAt), {
      width: '132px',
      muted: true,
      sortValue: (t) => t.expiresAt,
    }),
    col.date('lastUsedAt', '最近使用', (t) => t.lastUsedAt, { width: '132px' }),
    col.status('status', '状态', getTokenState, TOKEN_STATUS_MAP, { width: '92px' }),
    ...(canManage
      ? [
          col.actions<ApiToken>(
            (t) =>
              t.revokedAt ? null : (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`撤销令牌 ${t.name}`}
                  onClick={() => revokeConfirm.ask(t)}
                >
                  撤销
                </Button>
              ),
            { width: '84px', locked: false },
          ),
        ]
      : []),
  ];

  return (
    <>
      <SectionToolbar
        searchLabel="搜索令牌"
        searchPlaceholder="搜索名称、前缀或权限…"
        query={query}
        onQueryChange={(next) => onUpdateSearch({ q: next || undefined })}
        filters={
          <FilterSelect
            value={statusFilter}
            onValueChange={(next) =>
              onUpdateSearch({
                tokenStatus:
                  next === 'all' ? undefined : (next as Exclude<TokenStatusFilter, 'all'>),
              })
            }
            options={TOKEN_FILTER_OPTIONS}
            label="按令牌状态筛选"
            className="w-32"
          />
        }
        isPending={tokens.isPending}
        isError={tokens.isError}
        isFiltered={activeFilters.length > 0}
        isFilteredEmpty={
          activeFilters.length > 0 &&
          !tokens.isPending &&
          rows.length > 0 &&
          filteredRows.length === 0
        }
        filteredCount={filteredRows.length}
        totalCount={rows.length}
        fullyLoaded={tokens.data !== undefined && !tokens.hasNextPage}
        unit="个令牌"
        view={view}
        onChangeView={onChangeView}
        activeFilters={activeFilters}
        onClearFilters={clearFilters}
      />
      <PageBody>
        <PageSection divided={false}>
          <ListDataView
            view={view}
            items={filteredRows}
            itemKey={(t) => t.id}
            label="API 令牌"
            isLoading={tokens.isPending}
            error={tokens.error}
            onRetry={() => void tokens.refetch()}
            loadingRows={4}
            isEmpty={Boolean(tokens.data) && filteredRows.length === 0}
            isFiltered={rows.length > 0 && activeFilters.length > 0}
            activeFilters={activeFilters}
            onClearFilters={clearFilters}
            filteredEmpty={{ title: '没有符合条件的 API 令牌' }}
            empty={{
              specimen: 'integrations',
              title: '新建开放 API 令牌',
              description: '通过 Authorization: Bearer 从外部系统安全调用 PACE。',
              action: canManage ? (
                <Button onClick={onCreate}>
                  <Plus data-icon="inline-start" aria-hidden="true" /> 新建令牌
                </Button>
              ) : undefined,
              footer: canManage ? undefined : '当前账户没有管理集成的权限。',
            }}
            columns={columns}
            rowLabel={(t) => t.name}
            storageKey="pace.integrations.tokens-columns"
            hideRowCount
            onRowClick={openDetail}
            gridClassName="grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] pb-2"
            pagination={{
              className: 'pt-2',
              query: tokens,
              errorVariant: 'note',
              errorTitle: '更多令牌没有加载出来',
            }}
            renderCard={(t) => (
              <EntityCard
                hover="shadow"
                title={t.name}
                badge={<MappedStatusBadge value={getTokenState(t)} map={TOKEN_STATUS_MAP} />}
                footer={
                  <div className="flex w-full items-center justify-between gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`查看令牌 ${t.name}`}
                      onClick={(e) => openDetail(t, e.currentTarget)}
                    >
                      详情
                    </Button>
                    {canManage && !t.revokedAt ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`撤销令牌 ${t.name}`}
                        onClick={() => revokeConfirm.ask(t)}
                      >
                        撤销
                      </Button>
                    ) : null}
                  </div>
                }
              >
                <RecordRows
                  rows={[
                    { label: '前缀', value: `${t.tokenPrefix}…`, mono: true },
                    { label: '权限范围', value: t.scopes.map((s) => SCOPE_LABEL[s]).join('、') },
                    { label: '过期时间', value: formatTokenExpiry(t.expiresAt) },
                    { label: '最近使用', value: formatDateTime(t.lastUsedAt) },
                  ]}
                />
              </EntityCard>
            )}
          />
        </PageSection>
      </PageBody>
      <DetailSheet
        item={selectedId ? (rows.find((item) => item.id === selectedId) ?? null) : null}
        onClose={() => setSelectedId(null)}
        size="md"
        title={(t) => t.name}
        badge={(t) => <MappedStatusBadge value={getTokenState(t)} map={TOKEN_STATUS_MAP} />}
        description={(t) => `创建于 ${formatDateTime(t.createdAt)}`}
        finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
        footer={(t) =>
          canManage && !t.revokedAt ? (
            <div className="flex items-center justify-end gap-2">
              <Button variant="destructive" size="sm" onClick={() => revokeConfirm.ask(t)}>
                撤销令牌
              </Button>
            </div>
          ) : undefined
        }
        sections={(t) => [
          {
            title: '基本信息',
            rows: [
              { label: '令牌 ID', value: <CopyableValue value={t.id} copyLabel="复制令牌 ID" /> },
              { label: '前缀', value: `${t.tokenPrefix}…`, mono: true },
              { label: '请求头', value: 'Authorization: Bearer <token>', mono: true },
              { label: '过期时间', value: formatTokenExpiry(t.expiresAt) },
              { label: '最近使用', value: formatDateTime(t.lastUsedAt) },
              { label: '创建时间', value: formatDateTime(t.createdAt) },
              ...(t.revokedAt
                ? [
                    {
                      label: '撤销时间',
                      value: (
                        <span className="tabular-nums text-danger">
                          {formatDateTime(t.revokedAt)}
                        </span>
                      ),
                    },
                  ]
                : []),
            ],
          },
        ]}
      >
        {(t) => (
          <>
            <section className="flex flex-col gap-2 border-t border-line pt-4">
              <h3 className="text-xs font-medium text-muted-foreground">权限范围</h3>
              <ul className="flex flex-col gap-2">
                {t.scopes.map((s) => (
                  <li key={s} className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-fg">{SCOPE_LABEL[s]}</span>
                    <StatusBadge tone="mono">{s}</StatusBadge>
                  </li>
                ))}
              </ul>
            </section>
            <section className="flex flex-col gap-2 border-t border-line pt-4">
              <h3 className="text-xs font-medium text-muted-foreground">密钥策略</h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                完整令牌仅在创建完成时展示一次，系统不保存明文。如密钥遗失或怀疑泄漏，请立即撤销当前令牌并重新创建。
              </p>
            </section>
          </>
        )}
      </DetailSheet>
      <ActionConfirm
        state={revokeConfirm}
        title="撤销令牌"
        description={(t) => `撤销后「${t.name}」立即失效，外部系统将无法继续调用。`}
        confirmLabel="撤销令牌"
      />
    </>
  );
}
