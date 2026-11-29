import type { ApiToken } from '@agentport/shared';
import { Plus } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import {
  ListStateBoundary,
  MappedStatusBadge,
  useEntitySnapshot,
} from '../../components/list-scaffold.js';
import { PageBody, PageSection, PageToolbar } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { SearchInput } from '../../components/search-input.js';
import { ActiveFilterChips, type EmptyFilterChip } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import {
  Card,
  CardAction,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../../components/ui/card.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { formatDateTime } from '../../lib/format.js';
import { useApiTokens, useRevokeApiToken } from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import { SCOPE_LABEL } from './shared.js';
import {
  formatTokenExpiry,
  getTokenState,
  TOKEN_STATUS_MAP,
  TokenInspectorSheet,
} from './token-dialog.js';

export type TokenStatusFilter = 'all' | 'active' | 'revoked';

const TOKEN_FILTER_OPTIONS = [
  { value: 'all', label: '全部状态' },
  { value: 'active', label: '有效' },
  { value: 'revoked', label: '已撤销' },
] as const;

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
  onUpdateSearch: (patch: {
    q?: string | undefined;
    tokenStatus?: TokenStatusFilter | undefined;
  }) => void;
  onChangeView: (next: ListView) => void;
  onCreate: () => void;
}) {
  const tokens = useApiTokens();
  const revoke = useRevokeApiToken();
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  const rows = tokens.data ?? [];
  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const filteredRows = useMemo(
    () =>
      rows.filter((t) => {
        if (statusFilter === 'active' && getTokenState(t) !== 'active') return false;
        if (statusFilter === 'revoked' && !t.revokedAt) return false;
        if (!normalizedQuery) return true;
        return (
          t.name.toLowerCase().includes(normalizedQuery) ||
          t.tokenPrefix.toLowerCase().includes(normalizedQuery) ||
          t.id.toLowerCase().includes(normalizedQuery) ||
          t.scopes.some(
            (s) =>
              s.toLowerCase().includes(normalizedQuery) ||
              SCOPE_LABEL[s].toLowerCase().includes(normalizedQuery),
          )
        );
      }),
    [rows, statusFilter, normalizedQuery],
  );

  const clearFilters = () => onUpdateSearch({ q: undefined, tokenStatus: undefined });
  const activeFilters: EmptyFilterChip[] = [
    ...(trimmedQuery
      ? [
          {
            key: 'q',
            label: '关键词',
            value: trimmedQuery,
            onRemove: () => onUpdateSearch({ q: undefined }),
          },
        ]
      : []),
    ...(statusFilter !== 'all'
      ? [
          {
            key: 'tokenStatus',
            label: '状态',
            value: TOKEN_STATUS_MAP[statusFilter].label,
            onRemove: () => onUpdateSearch({ tokenStatus: undefined }),
          },
        ]
      : []),
  ];

  const isFiltered = activeFilters.length > 0;
  const isFilteredEmpty =
    isFiltered && !tokens.isPending && rows.length > 0 && filteredRows.length === 0;
  const fullyLoaded = tokens.data !== undefined && !tokens.hasNextPage;

  const selectedToken = selectedId ? (rows.find((item) => item.id === selectedId) ?? null) : null;
  const displayedToken = useEntitySnapshot(selectedToken);
  const sheet = useDialogClose(() => setSelectedId(null), selectedId !== null);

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
    {
      id: 'expiresAt',
      header: '过期时间',
      width: '132px',
      sortValue: (t) => t.expiresAt,
      cell: (t) => (
        <span
          className="block truncate text-xs tabular-nums text-muted-foreground"
          title={formatTokenExpiry(t.expiresAt)}
        >
          {formatTokenExpiry(t.expiresAt)}
        </span>
      ),
    },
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
                  onClick={() => setRevoking(t)}
                >
                  撤销
                </Button>
              ),
            { width: '84px', locked: false },
          ),
        ]
      : []),
  ];

  const openDetail = (t: ApiToken, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setSelectedId(t.id);
  };

  return (
    <>
      <div className="flex min-w-0 shrink-0 flex-col gap-3">
        <PageToolbar>
          <SearchInput
            label="搜索令牌"
            placeholder="搜索名称、前缀或权限…"
            value={query}
            onChange={(next) => onUpdateSearch({ q: next || undefined })}
            className="w-56 min-w-0"
          />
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
          <div className="ml-auto flex min-w-0 flex-wrap items-center gap-3">
            <span role="status" className="text-xs text-muted-foreground">
              {tokens.isPending
                ? '加载中…'
                : tokens.isError
                  ? '数量不可用'
                  : isFiltered
                    ? `显示 ${filteredRows.length} / ${rows.length}${fullyLoaded ? '' : '+'} 个令牌`
                    : `${fullyLoaded ? '共' : '已加载'} ${rows.length} 个令牌`}
            </span>
            <ViewToggle value={view} onChange={onChangeView} />
          </div>
        </PageToolbar>
        {!isFilteredEmpty && activeFilters.length > 0 ? (
          <ActiveFilterChips filters={activeFilters} onClearAll={clearFilters} />
        ) : null}
      </div>

      <PageBody>
        <PageSection divided={false}>
          <ListStateBoundary
            isLoading={tokens.isPending}
            error={tokens.error}
            onRetry={() => void tokens.refetch()}
            loadingRows={4}
            loadingLayout={view === 'cards' ? 'cards' : 'rows'}
            isEmpty={Boolean(tokens.data) && filteredRows.length === 0}
            isFiltered={rows.length > 0 && isFiltered}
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
          >
            {view === 'table' ? (
              <DataTable
                rows={filteredRows}
                columns={columns}
                rowKey={(t) => t.id}
                rowLabel={(t) => t.name}
                label="API 令牌"
                storageKey="pace.integrations.tokens-columns"
                hideRowCount
                onRowClick={openDetail}
              />
            ) : (
              <ul
                aria-label="API 令牌"
                className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] gap-4 pb-2 pt-2"
              >
                {filteredRows.map((t) => (
                  <li key={t.id} className="min-w-0">
                    <Card size="sm" className="h-full">
                      <CardHeader className="grid-cols-[minmax(0,1fr)_auto]! items-center">
                        <CardTitle className="min-w-0 truncate" title={t.name}>
                          {t.name}
                        </CardTitle>
                        <CardAction className="col-start-2 row-start-1 self-center">
                          <MappedStatusBadge value={getTokenState(t)} map={TOKEN_STATUS_MAP} />
                        </CardAction>
                      </CardHeader>
                      <CardContent className="flex-1">
                        <RecordRows
                          rows={[
                            { label: '前缀', value: `${t.tokenPrefix}…`, mono: true },
                            {
                              label: '权限范围',
                              value: t.scopes.map((s) => SCOPE_LABEL[s]).join('、'),
                            },
                            { label: '过期时间', value: formatTokenExpiry(t.expiresAt) },
                            { label: '最近使用', value: formatDateTime(t.lastUsedAt) },
                          ]}
                        />
                      </CardContent>
                      <CardFooter className="justify-between gap-2">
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
                            onClick={() => setRevoking(t)}
                          >
                            撤销
                          </Button>
                        ) : null}
                      </CardFooter>
                    </Card>
                  </li>
                ))}
              </ul>
            )}
            <CursorListFooter
              className="pt-2"
              query={tokens}
              errorVariant="note"
              errorTitle="更多令牌没有加载出来"
            />
          </ListStateBoundary>
        </PageSection>
      </PageBody>

      <TokenInspectorSheet
        token={displayedToken}
        open={sheet.open}
        onOpenChange={(next) => {
          if (!next) sheet.close();
        }}
        onOpenChangeComplete={sheet.onOpenChangeComplete}
        canManage={canManage}
        finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
        onRevoke={setRevoking}
      />

      {revoking ? (
        <ConfirmDialog
          open
          title="撤销令牌"
          description={`撤销后「${revoking.name}」立即失效，外部系统将无法继续调用。`}
          confirmLabel="撤销令牌"
          confirmDisabled={revoke.isPending}
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            await revoke.mutateAsync(revoking.id);
            toastSuccess('令牌已撤销');
          }}
        />
      ) : null}
    </>
  );
}
