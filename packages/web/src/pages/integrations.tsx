import { type ApiToken, type WebhookEndpoint } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import {
  BookOpen,
  CirclePause,
  CirclePlay,
  EllipsisVertical,
  ExternalLink,
  KeyRound,
  Plus,
  Send,
  ShieldOff,
  Trash2,
} from 'lucide-react';
import { type ComponentProps, type ReactNode, useMemo, useState } from 'react';

import { ConfirmDialog } from '../components/confirm-dialog.js';
import { CopyButton } from '../components/copy-button.js';
import { CursorListFooter } from '../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../components/data-table.js';
import { DetailInspector, type InspectorSectionSpec, useInspector } from '../components/detail-inspector.js';
import { FilterSelect } from '../components/filter-select.js';
import {
  ApiTokenDialog,
  RotateSecretDialog,
  type RotateTarget,
  WebhookDialog,
} from '../components/integrations/dialogs.js';
import {
  copyInline,
  DIR_LABEL,
  DIR_OPTS,
  EVENT_LABEL,
  fmtExpiry,
  hookEvents,
  inPath,
  inUrl,
  isGraceActive,
  mkChip,
  rowsOf,
  SCOPE_LABEL,
  tokenState,
  trunc,
} from '../components/integrations/shared.js';
import { SignatureDocSheet } from '../components/integrations/signature-doc-sheet.js';
import { WebhookDeliveriesSection } from '../components/integrations/webhook-deliveries-section.js';
import { Page, PageBody, PageHeader, PageSection, PageToolbar, PageTopbar } from '../components/page.js';
import { RecordRows } from '../components/record-rows.js';
import { SearchInput } from '../components/search-input.js';
import { ActiveFilterChips, type EmptyFilterChip, EmptyState, ErrorState, LoadingState } from '../components/states.js';
import { StatusBadge } from '../components/status-badge.js';
import { Button, buttonVariants } from '../components/ui/button.js';
import * as C from '../components/ui/card.js';
import * as DM from '../components/ui/dropdown-menu.js';
import * as Tabs from '../components/ui/tabs.js';
import { type ListView, ViewToggle } from '../components/view-toggle.js';
import { can } from '../lib/access.js';
import { formatDateTime } from '../lib/format.js';
import * as q from '../lib/queries.js';
import { toastError, toastSuccess } from '../lib/toast.js';
import { useOptimisticValue } from '../lib/use-optimistic-value.js';

const TABS = [
  { value: 'tokens', label: 'API 令牌' },
  { value: 'webhooks', label: 'Webhook 端点' },
] as const;

const TOKEN_STATUS_OPTS = [
  { value: 'all', label: '全部状态' },
  { value: 'active', label: '有效' },
  { value: 'revoked', label: '已撤销' },
] as const;

const HOOK_STATUS_OPTS = [
  { value: 'all', label: '全部状态' },
  { value: 'enabled', label: '已启用' },
  { value: 'disabled', label: '已停用' },
] as const;

const HOOK_DIR_OPTS = [{ value: 'all', label: '全部方向' }, ...DIR_OPTS] as const;

type TokenStatusFilter = 'all' | 'active' | 'revoked';
type HookStatusFilter = 'all' | 'enabled' | 'disabled';
type HookDirFilter = 'all' | 'outbound' | 'inbound';
type SearchPatch = {
  q?: string | undefined;
  tokenStatus?: TokenStatusFilter | undefined;
  webhookStatus?: HookStatusFilter | undefined;
  direction?: HookDirFilter | undefined;
  view?: ListView | undefined;
};

export function IntegrationsPage() {
  const me = useQuery(q.meQuery);
  const canManage = can(me.data, 'integrations.manage');
  const s = useSearch({ from: '/_shell/integrations' });
  const navigate = useNavigate({ from: '/integrations' });
  const tab = s.tab ?? 'tokens';
  const [optTab, commitTab] = useOptimisticValue(tab);
  const view = s.view ?? 'cards';
  const [creating, setCreating] = useState<'token' | 'webhook' | null>(null);
  const [rotating, setRotating] = useState<RotateTarget | null>(null);
  const doc = useInspector<true>();
  const patch = (next: SearchPatch) => void navigate({ to: '/integrations', search: { ...s, ...next }, replace: true });

  return (
    <Page>
      <Tabs.Tabs
        value={optTab}
        onValueChange={(next, d) => {
          if (next === optTab || !TABS.some((t) => t.value === next)) return d.cancel();
          const nt = next as (typeof TABS)[number]['value'];
          commitTab(nt, () =>
            navigate({
              to: '/integrations',
              search: { tab: nt, ...(s.view === undefined ? {} : { view: s.view }) },
              replace: true,
            }),
          );
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <PageTopbar>
          <PageHeader
            title="集成"
            actions={
              optTab === 'tokens' ? (
                <>
                  <a
                    href="/api/v1/docs"
                    target="_blank"
                    rel="noreferrer"
                    className={buttonVariants({ variant: 'outline' })}
                  >
                    <ExternalLink data-icon="inline-start" aria-hidden="true" /> 开放 API 文档
                  </a>
                  {canManage && (
                    <Button onClick={() => setCreating('token')}>
                      <Plus data-icon="inline-start" aria-hidden="true" /> 新建令牌
                    </Button>
                  )}
                </>
              ) : (
                <>
                  <Button variant="outline" onClick={(e) => doc.open(true, e.currentTarget)}>
                    <BookOpen data-icon="inline-start" aria-hidden="true" /> 签名协议
                  </Button>
                  {canManage && (
                    <Button onClick={() => setCreating('webhook')}>
                      <Plus data-icon="inline-start" aria-hidden="true" /> 新建 Webhook
                    </Button>
                  )}
                </>
              )
            }
          />
          <Tabs.TabsList variant="line" aria-label="集成分区">
            {TABS.map((t) => (
              <Tabs.TabsTrigger key={t.value} value={t.value}>
                {t.label}
              </Tabs.TabsTrigger>
            ))}
          </Tabs.TabsList>
        </PageTopbar>

        <Tabs.TabsContent value="tokens" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 data-hidden:hidden">
          {optTab === 'tokens' && (
            <TokensTab
              canManage={canManage}
              view={view}
              query={tab === 'tokens' ? (s.q ?? '') : ''}
              status={s.tokenStatus ?? 'all'}
              patch={patch}
              onCreate={() => setCreating('token')}
              onRotate={(item) => setRotating({ kind: 'token', item })}
            />
          )}
        </Tabs.TabsContent>

        <Tabs.TabsContent value="webhooks" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 data-hidden:hidden">
          {optTab === 'webhooks' && (
            <WebhooksTab
              canManage={canManage}
              view={view}
              query={tab === 'webhooks' ? (s.q ?? '') : ''}
              direction={s.direction ?? 'all'}
              status={s.webhookStatus ?? 'all'}
              patch={patch}
              onCreate={() => setCreating('webhook')}
              onOpenDoc={(el) => doc.open(true, el)}
              onRotate={(item) => setRotating({ kind: 'webhook', item })}
            />
          )}
        </Tabs.TabsContent>
      </Tabs.Tabs>

      <SignatureDocSheet open={doc.item !== null} onClose={doc.close} triggerRef={doc.triggerRef} />

      {creating === 'token' && <ApiTokenDialog onClose={() => setCreating(null)} />}
      {creating === 'webhook' && <WebhookDialog onClose={() => setCreating(null)} />}
      {rotating && <RotateSecretDialog target={rotating} onClose={() => setRotating(null)} />}
    </Page>
  );
}

function TabList<T extends { id: string; name: string }>(p: {
  label: string;
  unit: string;
  storageKey: string;
  view: ListView;
  onView: (v: ListView) => void;
  search: string;
  onSearch: (v: string) => void;
  searchLabel: string;
  searchPlaceholder: string;
  filters: ReactNode;
  chips: EmptyFilterChip[];
  onClear: () => void;
  query: ComponentProps<typeof CursorListFooter>['query'] & {
    isPending: boolean;
    isError: boolean;
    error: unknown;
    data: unknown;
    refetch: () => Promise<unknown>;
  };
  allRows: T[];
  rows: T[];
  columns: DataColumn<T>[];
  cardBadge: (r: T) => ReactNode;
  cardAction: (r: T) => ReactNode;
  empty: ComponentProps<typeof EmptyState>;
  filteredEmptyTitle: string;
  cursorErrorTitle: string;
  inspector: {
    state: ReturnType<typeof useInspector<T>>;
    eyebrow: (r: T) => ReactNode;
    description: (r: T) => string;
    footer: (r: T) => ReactNode;
    sections: (r: T) => InspectorSectionSpec[];
  };
  confirm: ComponentProps<typeof ConfirmDialog> | null;
  extra?: ReactNode;
}) {
  const isFiltered = p.chips.length > 0;
  q.useDrainPages({ ...p.query, hasNextPage: isFiltered && p.query.hasNextPage });
  const draining = isFiltered && p.query.hasNextPage && !p.query.isFetchNextPageError;
  const isFilteredEmpty = isFiltered && !p.query.isPending && !draining && p.allRows.length > 0 && p.rows.length === 0;
  const full = p.query.data !== undefined && !p.query.hasNextPage;
  const inspected = p.inspector.state.item
    ? (p.allRows.find((r) => r.id === p.inspector.state.item?.id) ?? p.inspector.state.item)
    : null;

  return (
    <>
      <div className="flex min-w-0 shrink-0 flex-col gap-3">
        <PageToolbar>
          <SearchInput
            label={p.searchLabel}
            placeholder={p.searchPlaceholder}
            value={p.search}
            onChange={p.onSearch}
            className="w-56 min-w-0"
          />
          {p.filters}
          <div className="ml-auto flex min-w-0 flex-wrap items-center gap-3">
            <span role="status" className="text-xs text-muted-foreground">
              {p.query.isPending
                ? '加载中…'
                : p.query.isError
                  ? '数量不可用'
                  : isFiltered
                    ? `显示 ${p.rows.length} / ${p.allRows.length}${full ? '' : '+'} ${p.unit}`
                    : `${full ? '共' : '已加载'} ${p.allRows.length} ${p.unit}`}
            </span>
            <ViewToggle value={p.view} onChange={p.onView} />
          </div>
        </PageToolbar>
        {!isFilteredEmpty && p.chips.length > 0 && <ActiveFilterChips filters={p.chips} onClearAll={p.onClear} />}
      </div>

      <PageBody>
        <PageSection divided={false}>
          {(p.query.isPending || (draining && p.rows.length === 0)) && (
            <LoadingState rows={4} layout={p.view === 'cards' ? 'cards' : 'rows'} />
          )}
          {p.query.isError && <ErrorState error={p.query.error} onRetry={() => void p.query.refetch()} />}
          {Boolean(p.query.data) && p.allRows.length === 0 && <EmptyState {...p.empty} />}
          {isFilteredEmpty && (
            <EmptyState
              variant="filter"
              scale="section"
              title={p.filteredEmptyTitle}
              activeFilters={p.chips}
              action={
                <Button variant="outline" size="sm" onClick={p.onClear}>
                  清除全部筛选
                </Button>
              }
            />
          )}
          {p.rows.length > 0 && p.view === 'table' && (
            <DataTable
              rows={p.rows}
              columns={p.columns}
              rowKey={(r) => r.id}
              rowLabel={(r) => r.name}
              label={p.label}
              storageKey={p.storageKey}
              hideRowCount
              onRowClick={p.inspector.state.open}
            />
          )}
          {p.rows.length > 0 && p.view === 'cards' && (
            <ul
              aria-label={p.label}
              className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] gap-4 pb-2 pt-2"
            >
              {p.rows.map((r) => (
                <li key={r.id} className="min-w-0">
                  <C.Card size="sm" className="h-full">
                    <C.CardHeader className="grid-cols-[minmax(0,1fr)_auto]! items-center">
                      <C.CardTitle className="min-w-0 truncate" title={r.name}>
                        {r.name}
                      </C.CardTitle>
                      <C.CardAction className="col-start-2 row-start-1 self-center">{p.cardBadge(r)}</C.CardAction>
                    </C.CardHeader>
                    <C.CardContent className="flex-1">
                      <RecordRows
                        rows={p.columns
                          .filter(
                            (c, i) => i > 0 && c.id !== 'status' && c.id !== 'actions' && !c.hiddenByDefault && c.cell,
                          )
                          .map((c) => ({ label: c.header, value: c.cell?.(r) ?? '—' }))}
                      />
                    </C.CardContent>
                    <C.CardFooter className="justify-between gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`查看 ${r.name}`}
                        onClick={(e) => p.inspector.state.open(r, e.currentTarget)}
                      >
                        详情
                      </Button>
                      {p.cardAction(r)}
                    </C.CardFooter>
                  </C.Card>
                </li>
              ))}
            </ul>
          )}
          <CursorListFooter
            className="pt-2"
            query={p.query}
            autoDrain={isFiltered}
            errorVariant="note"
            errorTitle={p.cursorErrorTitle}
          />
        </PageSection>
      </PageBody>

      <DetailInspector
        item={inspected}
        onClose={p.inspector.state.close}
        triggerRef={p.inspector.state.triggerRef}
        title={(r) => r.name}
        eyebrow={p.inspector.eyebrow}
        description={p.inspector.description}
        footer={p.inspector.footer}
        sections={p.inspector.sections}
      />
      {p.confirm && <ConfirmDialog {...p.confirm} />}
      {p.extra}
    </>
  );
}

function TokensTab(p: {
  canManage: boolean;
  view: ListView;
  query: string;
  status: TokenStatusFilter;
  patch: (s: SearchPatch) => void;
  onCreate: () => void;
  onRotate: (t: ApiToken) => void;
}) {
  const tokens = q.useApiTokens();
  const agents = q.useAgents();
  const revoke = q.useRevokeApiToken();
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const [rowMenu] = useState(() => createMenuController<ApiToken>());
  const inspector = useInspector<ApiToken>();
  const allRows = useMemo(() => tokens.data ?? [], [tokens.data]);
  const agentNameById = useMemo(() => new Map((agents.data ?? []).map((a) => [a.id, a.name])), [agents.data]);
  const term = p.query.trim().toLowerCase();

  const rows = useMemo(
    () =>
      allRows.filter((t) => {
        const active = !t.revokedAt && !(t.expiresAt && Date.parse(t.expiresAt) <= Date.now());
        if (p.status === 'active' && !active) return false;
        if (p.status === 'revoked' && !t.revokedAt) return false;
        if (!term) return true;
        return (
          t.name.toLowerCase().includes(term) ||
          t.tokenPrefix.toLowerCase().includes(term) ||
          t.id.toLowerCase().includes(term) ||
          t.scopes.some((s) => s.toLowerCase().includes(term) || SCOPE_LABEL[s].toLowerCase().includes(term))
        );
      }),
    [allRows, p.status, term],
  );

  const chips: EmptyFilterChip[] = [
    ...mkChip('q', '关键词', p.query.trim() || false, () => p.patch({ q: undefined })),
    ...mkChip('tokenStatus', '状态', p.status !== 'all' && (p.status === 'active' ? '有效' : '已撤销'), () =>
      p.patch({ tokenStatus: undefined }),
    ),
  ];

  const menuTrigger = (t: ApiToken) =>
    p.canManage && !t.revokedAt ? (
      <DM.DropdownMenuTrigger
        controller={rowMenu}
        payload={t}
        render={
          <Button variant="ghost" size="icon-sm" aria-label={`更多操作 ${t.name}`}>
            <EllipsisVertical aria-hidden="true" />
          </Button>
        }
      />
    ) : null;

  const columns: DataColumn<ApiToken>[] = [
    {
      id: 'name',
      header: '名称',
      locked: true,
      width: 'minmax(160px,1.2fr)',
      sortValue: (t) => t.name,
      cell: (t) => trunc(t.name, 'font-medium text-fg'),
    },
    {
      id: 'prefix',
      header: '前缀',
      width: '124px',
      sortValue: (t) => t.tokenPrefix,
      cell: (t) => trunc(`${t.tokenPrefix}…`, 'font-mono text-xs text-muted-foreground'),
    },
    {
      id: 'scopes',
      header: '权限范围',
      width: 'minmax(160px,1.1fr)',
      sortValue: (t) => t.scopes.map((s) => SCOPE_LABEL[s]).join('、'),
      cell: (t) => trunc(t.scopes.map((s) => SCOPE_LABEL[s]).join('、')),
    },
    {
      id: 'concurrency',
      header: '并发上限',
      width: '96px',
      hiddenByDefault: true,
      sortValue: (t) => t.maxConcurrentRuns ?? 0,
      cell: (t) => trunc(t.maxConcurrentRuns === null ? '不限' : `${t.maxConcurrentRuns} 并发`, 'text-xs tabular-nums'),
    },
    {
      id: 'expiresAt',
      header: '过期时间',
      width: '132px',
      sortValue: (t) => t.expiresAt,
      cell: (t) => trunc(fmtExpiry(t.expiresAt), 'text-xs tabular-nums text-muted-foreground'),
    },
    {
      id: 'lastUsedAt',
      header: '最近使用',
      width: '132px',
      sortValue: (t) => t.lastUsedAt,
      cell: (t) => trunc(formatDateTime(t.lastUsedAt), 'text-xs tabular-nums text-muted-foreground'),
    },
    {
      id: 'status',
      header: '状态',
      width: '92px',
      sortValue: (t) => tokenState(t).rank,
      cell: (t) => {
        const s = tokenState(t);
        return <StatusBadge tone={s.tone}>{s.label}</StatusBadge>;
      },
    },
    ...(p.canManage
      ? [
          {
            id: 'actions',
            header: '操作',
            align: 'end' as const,
            width: '72px',
            cell: menuTrigger,
          },
        ]
      : []),
  ];

  return (
    <TabList
      label="API 令牌"
      unit="个令牌"
      storageKey="pace.integrations.tokens-columns"
      view={p.view}
      onView={(v) => p.patch({ view: v })}
      search={p.query}
      onSearch={(v) => p.patch({ q: v || undefined })}
      searchLabel="搜索令牌"
      searchPlaceholder="搜索名称、前缀或权限…"
      filters={
        <FilterSelect
          value={p.status}
          onValueChange={(v) =>
            p.patch({
              tokenStatus: v === 'all' ? undefined : (v as Exclude<TokenStatusFilter, 'all'>),
            })
          }
          options={TOKEN_STATUS_OPTS}
          label="按令牌状态筛选"
          className="w-32"
        />
      }
      chips={chips}
      onClear={() => p.patch({ q: undefined, tokenStatus: undefined })}
      query={tokens}
      allRows={allRows}
      rows={rows}
      columns={columns}
      cardBadge={(t) => {
        const s = tokenState(t);
        return <StatusBadge tone={s.tone}>{s.label}</StatusBadge>;
      }}
      cardAction={menuTrigger}
      empty={{
        variant: 'stage',
        scale: 'section',
        specimen: 'integrations',
        title: '新建开放 API 令牌',
        description: '通过 Authorization: Bearer 从外部系统安全调用 PACE。',
        action: p.canManage ? (
          <Button onClick={p.onCreate}>
            <Plus data-icon="inline-start" aria-hidden="true" /> 新建令牌
          </Button>
        ) : undefined,
        footer: p.canManage ? undefined : '当前账户没有管理集成的权限。',
      }}
      filteredEmptyTitle="没有符合条件的 API 令牌"
      cursorErrorTitle="更多令牌没有加载出来"
      inspector={{
        state: inspector,
        eyebrow: (t) => {
          const s = tokenState(t);
          return (
            <>
              <StatusBadge tone={s.tone}>{s.label}</StatusBadge>
              {isGraceActive(t.previousTokenExpiresAt) && <StatusBadge tone="warn">轮换宽限中</StatusBadge>}
            </>
          );
        },
        description: (t) => `创建于 ${formatDateTime(t.createdAt)}`,
        footer: (t) =>
          p.canManage && !t.revokedAt ? (
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => p.onRotate(t)}>
                <KeyRound data-icon="inline-start" aria-hidden="true" /> 轮换令牌
              </Button>
              <Button variant="destructive" size="sm" onClick={() => setRevoking(t)}>
                撤销令牌
              </Button>
            </div>
          ) : undefined,
        sections: (t) => [
          {
            title: '基本信息',
            rows: rowsOf([
              ['令牌 ID', copyInline(t.id, '复制令牌 ID'), true],
              ['前缀', `${t.tokenPrefix}…`, true],
              ['请求头', 'Authorization: Bearer <token>', true],
              ['并发运行上限', t.maxConcurrentRuns === null ? '不限' : `${t.maxConcurrentRuns} 个并发`],
              ...(isGraceActive(t.previousTokenExpiresAt)
                ? ([
                    [
                      '轮换宽限期',
                      <span key="grace" className="text-warning">
                        旧令牌有效至 {formatDateTime(t.previousTokenExpiresAt)}
                      </span>,
                    ],
                  ] as [string, ReactNode][])
                : []),
              ['过期时间', fmtExpiry(t.expiresAt)],
              ['最近使用', formatDateTime(t.lastUsedAt)],
              ['创建时间', formatDateTime(t.createdAt)],
              ...(t.revokedAt
                ? ([
                    [
                      '撤销时间',
                      <span key="revoked" className="text-danger">
                        {formatDateTime(t.revokedAt)}
                      </span>,
                    ],
                  ] as [string, ReactNode][])
                : []),
            ]),
          },
          {
            title: '受限专家范围',
            content:
              t.allowedAgentIds === null ? (
                <p className="text-xs text-muted-foreground">全部有权专家（未限定特定专家）。</p>
              ) : t.allowedAgentIds.length === 0 ? (
                <p className="text-xs text-muted-foreground">无授权专家（空列表，不可调用任何专家）。</p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {t.allowedAgentIds.map((id) => (
                    <li key={id} className="flex items-center justify-between gap-2 text-xs">
                      <span className="min-w-0 truncate text-fg">{agentNameById.get(id) ?? id}</span>
                      <StatusBadge tone="mono">{id}</StatusBadge>
                    </li>
                  ))}
                </ul>
              ),
          },
          {
            title: '权限范围',
            content: (
              <ul className="flex flex-col gap-2">
                {t.scopes.map((s) => (
                  <li key={s} className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-fg">{SCOPE_LABEL[s]}</span>
                    <StatusBadge tone="mono">{s}</StatusBadge>
                  </li>
                ))}
              </ul>
            ),
          },
          {
            title: '密钥策略',
            content: (
              <p className="text-xs leading-relaxed text-muted-foreground">
                完整令牌仅在创建或轮换完成时展示一次，系统不保存明文。常规换钥可使用「轮换令牌」配置宽限期平滑切换；若怀疑泄漏请立即撤销。
              </p>
            ),
          },
        ],
      }}
      confirm={
        revoking
          ? {
              open: true,
              title: '撤销令牌',
              description: `撤销后「${revoking.name}」立即失效，外部系统将无法继续调用。`,
              confirmLabel: '撤销令牌',
              confirmDisabled: revoke.isPending,
              onClose: () => setRevoking(null),
              onConfirm: async () => {
                await revoke.mutateAsync(revoking.id);
                toastSuccess('令牌已撤销');
              },
            }
          : null
      }
      extra={
        <DM.DropdownMenu controller={rowMenu}>
          <DM.DropdownMenuContent align="end" sideOffset={4} className="w-36">
            {({ payload }) => {
              const t = payload as ApiToken | undefined;
              if (!t || !p.canManage || t.revokedAt) return null;
              return (
                <>
                  <DM.DropdownMenuGroup>
                    <DM.DropdownMenuItem onSelect={() => p.onRotate(t)}>
                      <KeyRound aria-hidden="true" /> 轮换令牌
                    </DM.DropdownMenuItem>
                  </DM.DropdownMenuGroup>
                  <DM.DropdownMenuSeparator />
                  <DM.DropdownMenuItem variant="destructive" onSelect={() => setRevoking(t)}>
                    <ShieldOff aria-hidden="true" /> 撤销令牌
                  </DM.DropdownMenuItem>
                </>
              );
            }}
          </DM.DropdownMenuContent>
        </DM.DropdownMenu>
      }
    />
  );
}

function WebhooksTab(p: {
  canManage: boolean;
  view: ListView;
  query: string;
  direction: HookDirFilter;
  status: HookStatusFilter;
  patch: (s: SearchPatch) => void;
  onCreate: () => void;
  onOpenDoc: (el?: HTMLElement | null) => void;
  onRotate: (e: WebhookEndpoint) => void;
}) {
  const endpoints = q.useWebhookEndpoints();
  const remove = q.useRemoveWebhookEndpoint();
  const update = q.useUpdateWebhookEndpoint();
  const testEndpoint = q.useTestWebhookEndpoint();
  const [deleting, setDeleting] = useState<WebhookEndpoint | null>(null);
  const [rowMenu] = useState(() => createMenuController<WebhookEndpoint>());
  const inspector = useInspector<WebhookEndpoint>();
  const allRows = useMemo(() => endpoints.data ?? [], [endpoints.data]);
  const term = p.query.trim().toLowerCase();

  const testing = (id: string) => testEndpoint.isPending && testEndpoint.variables === id;
  const toggling = (id: string) => update.isPending && update.variables?.id === id;

  const runTest = async (e: WebhookEndpoint) => {
    try {
      await testEndpoint.mutateAsync(e.id);
      toastSuccess('测试事件已入队投递');
    } catch (err) {
      toastError(err);
    }
  };

  const toggleEnabled = async (e: WebhookEndpoint) => {
    try {
      await update.mutateAsync({ id: e.id, patch: { enabled: !e.enabled } });
      toastSuccess(e.enabled ? `已停用 ${e.name}` : `已启用 ${e.name}`);
    } catch (err) {
      toastError(err);
    }
  };

  const rows = useMemo(
    () =>
      allRows.filter((e) => {
        if (p.direction !== 'all' && e.direction !== p.direction) return false;
        if (p.status === 'enabled' && !e.enabled) return false;
        if (p.status === 'disabled' && e.enabled) return false;
        if (!term) return true;
        return (
          e.name.toLowerCase().includes(term) ||
          e.id.toLowerCase().includes(term) ||
          (e.url ?? '').toLowerCase().includes(term) ||
          (e.agentName ?? '').toLowerCase().includes(term) ||
          (e.agentId ?? '').toLowerCase().includes(term) ||
          inPath(e.id).toLowerCase().includes(term) ||
          e.events.some((ev) => ev.toLowerCase().includes(term) || EVENT_LABEL[ev].toLowerCase().includes(term))
        );
      }),
    [allRows, p.direction, p.status, term],
  );

  const chips: EmptyFilterChip[] = [
    ...mkChip('q', '关键词', p.query.trim() || false, () => p.patch({ q: undefined })),
    ...mkChip('direction', '方向', p.direction !== 'all' && DIR_LABEL[p.direction], () =>
      p.patch({ direction: undefined }),
    ),
    ...mkChip('webhookStatus', '状态', p.status !== 'all' && (p.status === 'enabled' ? '已启用' : '已停用'), () =>
      p.patch({ webhookStatus: undefined }),
    ),
  ];

  const menuTrigger = (e: WebhookEndpoint) =>
    p.canManage ? (
      <DM.DropdownMenuTrigger
        controller={rowMenu}
        payload={e}
        render={
          <Button variant="ghost" size="icon-sm" aria-label={`更多操作 ${e.name}`}>
            <EllipsisVertical aria-hidden="true" />
          </Button>
        }
      />
    ) : null;

  const columns: DataColumn<WebhookEndpoint>[] = [
    {
      id: 'name',
      header: '名称',
      locked: true,
      width: 'minmax(150px,1fr)',
      sortValue: (e) => e.name,
      cell: (e) => trunc(e.name, 'font-medium text-fg'),
    },
    {
      id: 'direction',
      header: '方向',
      width: '76px',
      sortValue: (e) => DIR_LABEL[e.direction],
      cell: (e) => DIR_LABEL[e.direction],
    },
    {
      id: 'target',
      header: '目标',
      width: 'minmax(220px,1.6fr)',
      sortValue: (e) => (e.direction === 'inbound' ? (e.agentName ?? e.agentId ?? e.id) : (e.url ?? '')),
      cell: (e) =>
        e.direction === 'inbound' ? (
          <div className="flex min-w-0 items-center gap-1.5">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              {trunc(e.agentName ?? e.agentId ?? '—', 'text-fg')}
              <code className="block truncate font-mono text-xs text-muted-foreground" title={inUrl(e.id)}>
                POST {inPath(e.id)}
              </code>
            </div>
            <CopyButton value={inUrl(e.id)} label={`复制入站 URL ${e.name}`} className="shrink-0" />
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-1.5">
            <code
              className="block min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground"
              title={e.url ?? undefined}
            >
              {e.url ?? '—'}
            </code>
            {e.url && <CopyButton value={e.url} label={`复制目标 URL ${e.name}`} className="shrink-0" />}
          </div>
        ),
    },
    {
      id: 'events',
      header: '订阅事件',
      width: 'minmax(150px,1.1fr)',
      sortValue: hookEvents,
      cell: (e) => trunc(hookEvents(e)),
    },
    {
      id: 'updatedAt',
      header: '更新时间',
      width: '128px',
      hiddenByDefault: true,
      sortValue: (e) => e.updatedAt,
      cell: (e) => trunc(formatDateTime(e.updatedAt), 'text-xs tabular-nums text-muted-foreground'),
    },
    {
      id: 'status',
      header: '状态',
      width: '80px',
      sortValue: (e) => (e.enabled ? 0 : 1),
      cell: (e) => (
        <StatusBadge tone={e.enabled ? 'success' : e.disabledReason ? 'danger' : 'default'}>
          {e.enabled ? '已启用' : '已停用'}
        </StatusBadge>
      ),
    },
    ...(p.canManage
      ? [
          {
            id: 'actions',
            header: '操作',
            align: 'end' as const,
            width: '72px',
            cell: menuTrigger,
          },
        ]
      : []),
  ];

  return (
    <TabList
      label="Webhook 端点"
      unit="个端点"
      storageKey="pace.integrations.webhooks-columns"
      view={p.view}
      onView={(v) => p.patch({ view: v })}
      search={p.query}
      onSearch={(v) => p.patch({ q: v || undefined })}
      searchLabel="搜索 Webhook"
      searchPlaceholder="搜索名称、URL 或专家…"
      filters={
        <>
          <FilterSelect
            value={p.direction}
            onValueChange={(v) =>
              p.patch({ direction: v === 'all' ? undefined : (v as Exclude<HookDirFilter, 'all'>) })
            }
            options={HOOK_DIR_OPTS}
            label="按方向筛选"
            className="w-28"
          />
          <FilterSelect
            value={p.status}
            onValueChange={(v) =>
              p.patch({
                webhookStatus: v === 'all' ? undefined : (v as Exclude<HookStatusFilter, 'all'>),
              })
            }
            options={HOOK_STATUS_OPTS}
            label="按端点状态筛选"
            className="w-28"
          />
        </>
      }
      chips={chips}
      onClear={() => p.patch({ q: undefined, direction: undefined, webhookStatus: undefined })}
      query={endpoints}
      allRows={allRows}
      rows={rows}
      columns={columns}
      cardBadge={(e) => (
        <StatusBadge tone={e.enabled ? 'success' : e.disabledReason ? 'danger' : 'default'}>
          {e.enabled ? '已启用' : '已停用'}
        </StatusBadge>
      )}
      cardAction={menuTrigger}
      empty={{
        variant: 'stage',
        scale: 'section',
        specimen: 'integrations',
        title: '配置 Webhook 端点',
        description: '接收外部签名触发，或将运行事件实时推送到你的服务。',
        action: p.canManage ? (
          <Button onClick={p.onCreate}>
            <Plus data-icon="inline-start" aria-hidden="true" /> 新建 Webhook
          </Button>
        ) : undefined,
        footer: p.canManage ? undefined : '当前账户没有管理集成的权限。',
      }}
      filteredEmptyTitle="没有符合条件的 Webhook 端点"
      cursorErrorTitle="更多端点没有加载出来"
      inspector={{
        state: inspector,
        eyebrow: (e) => (
          <>
            <StatusBadge tone={e.enabled ? 'success' : e.disabledReason ? 'danger' : 'default'}>
              {e.enabled ? '已启用' : '已停用'}
            </StatusBadge>
            <StatusBadge tone="outline">{DIR_LABEL[e.direction]}</StatusBadge>
            {isGraceActive(e.previousSecretExpiresAt) && <StatusBadge tone="warn">密钥轮换中</StatusBadge>}
          </>
        ),
        description: (e) => `更新于 ${formatDateTime(e.updatedAt)}`,
        footer: (e) =>
          e.direction === 'inbound' || p.canManage ? (
            <div className="flex flex-wrap justify-end gap-2">
              {e.direction === 'inbound' && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const el = inspector.triggerRef.current;
                    inspector.close();
                    p.onOpenDoc(el);
                  }}
                >
                  查看签名协议
                </Button>
              )}
              {p.canManage && e.direction === 'outbound' && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!e.enabled || testing(e.id)}
                  aria-busy={testing(e.id)}
                  onClick={() => void runTest(e)}
                >
                  <Send data-icon="inline-start" aria-hidden="true" /> 发送测试事件
                </Button>
              )}
              {p.canManage && !e.enabled && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={toggling(e.id)}
                  aria-busy={toggling(e.id)}
                  onClick={() => void toggleEnabled(e)}
                >
                  <CirclePlay data-icon="inline-start" aria-hidden="true" /> 重新启用
                </Button>
              )}
              {p.canManage && (
                <Button variant="outline" size="sm" onClick={() => p.onRotate(e)}>
                  <KeyRound data-icon="inline-start" aria-hidden="true" /> 轮换密钥
                </Button>
              )}
              {p.canManage && (
                <Button variant="destructive" size="sm" onClick={() => setDeleting(e)}>
                  删除端点
                </Button>
              )}
            </div>
          ) : undefined,
        sections: (e) => [
          {
            title: '端点配置',
            rows: rowsOf([
              ['端点 ID', copyInline(e.id, '复制端点 ID'), true],
              ['方向', DIR_LABEL[e.direction]],
              ...(e.direction === 'inbound'
                ? ([
                    ['目标专家', e.agentName ?? e.agentId ?? '—'],
                    ['入站 URL', copyInline(inUrl(e.id), '复制入站 URL'), true],
                    ['请求方法', 'POST', true],
                  ] as Array<[string, ReactNode, boolean?]>)
                : ([
                    ['目标 URL', e.url ? copyInline(e.url, '复制目标 URL') : '—', true],
                    [
                      '连续失败次数',
                      <span
                        key="failures"
                        className={e.consecutiveFailures > 0 ? 'text-danger tabular-nums' : 'tabular-nums'}
                      >
                        {e.consecutiveFailures} 次
                      </span>,
                    ],
                  ] as Array<[string, ReactNode, boolean?]>)),
              ...(e.disabledReason
                ? ([
                    [
                      '自动停用原因',
                      <span key="disabledReason" className="text-danger">
                        {e.disabledReason}
                      </span>,
                    ],
                  ] as Array<[string, ReactNode, boolean?]>)
                : []),
              ...(isGraceActive(e.previousSecretExpiresAt)
                ? ([
                    [
                      '密钥轮换宽限期',
                      <span key="secretGrace" className="text-warning">
                        旧密钥有效至 {formatDateTime(e.previousSecretExpiresAt)}
                      </span>,
                    ],
                  ] as Array<[string, ReactNode, boolean?]>)
                : []),
              ['创建时间', formatDateTime(e.createdAt)],
              ['更新时间', formatDateTime(e.updatedAt)],
            ]),
          },
          {
            title: '订阅事件',
            content:
              e.direction === 'inbound' ? (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  入站端点收到合法签名请求后自动触发绑定专家运行。
                </p>
              ) : e.events.length > 0 ? (
                <ul className="flex flex-col gap-2">
                  {e.events.map((ev) => (
                    <li key={ev} className="flex items-center justify-between gap-2 text-xs">
                      <span className="text-fg">{EVENT_LABEL[ev]}</span>
                      <StatusBadge tone="mono">{ev}</StatusBadge>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-muted-foreground">未订阅事件</p>
              ),
          },
          {
            title: '签名与请求头',
            rows: [
              {
                label: 'Agentport-Signature',
                value: 't=<unix_sec>,v1=<hex>（HMAC-SHA256(secret, t.rawBody)）',
                mono: true,
              },
              ...(e.direction === 'inbound'
                ? [
                    { label: 'Idempotency-Key', value: '可选，如提供须与 body.eventId 一致' },
                    { label: 'Idempotency-Replayed', value: '命中幂等重放时响应头返回 true' },
                    { label: 'metadata', value: '可选键值对象，透传至 Run 与出站事件' },
                  ]
                : [
                    {
                      label: 'Event 信封',
                      value: 'id / object("event") / type / apiVersion / createdAt / data',
                      mono: true,
                    },
                    { label: 'X-Agentport-Delivery', value: '投递记录 ID（幂等去重参考）', mono: true },
                  ]),
            ],
          },
          ...(e.direction === 'outbound'
            ? [
                {
                  title: '投递记录',
                  content: <WebhookDeliveriesSection endpoint={e} canManage={p.canManage} />,
                },
              ]
            : []),
        ],
      }}
      confirm={
        deleting
          ? {
              open: true,
              title: '删除端点',
              description: `删除「${deleting.name}」后，该端点上的调用与推送立即停止。`,
              confirmDisabled: remove.isPending,
              onClose: () => setDeleting(null),
              onConfirm: async () => {
                const id = deleting.id;
                await remove.mutateAsync(id);
                toastSuccess('端点已删除');
                if (inspector.item?.id === id) inspector.close();
              },
            }
          : null
      }
      extra={
        <DM.DropdownMenu controller={rowMenu}>
          <DM.DropdownMenuContent align="end" sideOffset={4} className="w-40">
            {({ payload }) => {
              const e = payload as WebhookEndpoint | undefined;
              if (!e || !p.canManage) return null;
              return (
                <>
                  <DM.DropdownMenuGroup>
                    {e.direction === 'outbound' && (
                      <DM.DropdownMenuItem disabled={!e.enabled || testing(e.id)} onSelect={() => void runTest(e)}>
                        <Send aria-hidden="true" /> 发送测试事件
                      </DM.DropdownMenuItem>
                    )}
                    <DM.DropdownMenuItem disabled={toggling(e.id)} onSelect={() => void toggleEnabled(e)}>
                      {e.enabled ? <CirclePause aria-hidden="true" /> : <CirclePlay aria-hidden="true" />}
                      {e.enabled ? '停用端点' : '启用端点'}
                    </DM.DropdownMenuItem>
                    <DM.DropdownMenuItem onSelect={() => p.onRotate(e)}>
                      <KeyRound aria-hidden="true" /> 轮换密钥
                    </DM.DropdownMenuItem>
                  </DM.DropdownMenuGroup>
                  <DM.DropdownMenuSeparator />
                  <DM.DropdownMenuItem variant="destructive" onSelect={() => setDeleting(e)}>
                    <Trash2 aria-hidden="true" /> 删除端点
                  </DM.DropdownMenuItem>
                </>
              );
            }}
          </DM.DropdownMenuContent>
        </DM.DropdownMenu>
      }
    />
  );
}
