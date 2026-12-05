import {
  type ApiToken,
  type ApiTokenCreateResult,
  apiTokenCreateInputSchema,
  type IntegrationScope,
  type WebhookDirection,
  type WebhookEndpoint,
  type WebhookEndpointCreateResult,
  type WebhookEventType,
  webhookEndpointCreateInputSchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { BookOpen, Plus, Trash2 } from 'lucide-react';
import { type ComponentProps, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { type Control, Controller, type FieldPath, type FieldValues } from 'react-hook-form';
import { z } from 'zod';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { CopyButton } from '../components/copy-button.js';
import { CursorListFooter } from '../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../components/data-table.js';
import {
  DetailInspector,
  type InspectorSectionSpec,
  useInspector,
} from '../components/detail-inspector.js';
import { DialogShell } from '../components/dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../components/draft-guard.js';
import { FilterSelect } from '../components/filter-select.js';
import { FormField, SelectField } from '../components/form-dialog.js';
import {
  Page,
  PageBody,
  PageHeader,
  PageSection,
  PageToolbar,
  PageTopbar,
} from '../components/page.js';
import { type RecordRow, RecordRows } from '../components/record-rows.js';
import { RequiredMark } from '../components/required-mark.js';
import { SearchInput } from '../components/search-input.js';
import {
  ActiveFilterChips,
  type EmptyFilterChip,
  EmptyState,
  ErrorState,
  LoadingState,
} from '../components/states.js';
import { StatusBadge } from '../components/status-badge.js';
import { Button } from '../components/ui/button.js';
import * as C from '../components/ui/card.js';
import { Checkbox } from '../components/ui/checkbox.js';
import { createDateInputController, DateInput } from '../components/ui/date-input.js';
import { Dialog } from '../components/ui/dialog.js';
import * as F from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import * as Tabs from '../components/ui/tabs.js';
import { type ListView, ViewToggle } from '../components/view-toggle.js';
import { can } from '../lib/access.js';
import { errorMessage } from '../lib/api.js';
import { guardedOpenChange, useDialogClose } from '../lib/dialog-guard.js';
import { formatDateTime } from '../lib/format.js';
import * as q from '../lib/queries.js';
import { toastSuccess } from '../lib/toast.js';
import { useOptimisticValue } from '../lib/use-optimistic-value.js';
import { useZodForm } from '../lib/use-zod-form.js';

const SCOPE_OPTS: readonly { value: IntegrationScope; label: string }[] = [
  { value: 'runs.create', label: '触发运行' },
  { value: 'runs.read', label: '读取运行' },
];
const DIR_OPTS: readonly { value: WebhookDirection; label: string }[] = [
  { value: 'inbound', label: '入站' },
  { value: 'outbound', label: '出站' },
];
const EVENT_OPTS: readonly { value: WebhookEventType; label: string }[] = [
  { value: 'run.completed', label: '运行完成' },
  { value: 'run.failed', label: '运行失败' },
  { value: 'approval.requested', label: '请求审批' },
  { value: 'budget.alert', label: '预算告警' },
];
const SCOPE_LABEL = Object.fromEntries(SCOPE_OPTS.map((o) => [o.value, o.label])) as Record<
  IntegrationScope,
  string
>;
const EVENT_LABEL = Object.fromEntries(EVENT_OPTS.map((o) => [o.value, o.label])) as Record<
  WebhookEventType,
  string
>;
const DIR_LABEL = Object.fromEntries(DIR_OPTS.map((o) => [o.value, o.label])) as Record<
  WebhookDirection,
  string
>;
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
const PAYLOAD_EX = `{
  "eventId": "evt_20261128_001",
  "message": "请汇总今日巡检异常",
  "conversationId": "conv_optional"
}`;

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

const tokenState = (
  t: ApiToken,
): { label: string; tone: 'success' | 'warn' | 'danger'; rank: number } =>
  t.revokedAt
    ? { label: '已撤销', tone: 'danger', rank: 2 }
    : t.expiresAt && Date.parse(t.expiresAt) <= Date.now()
      ? { label: '已过期', tone: 'warn', rank: 1 }
      : { label: '有效', tone: 'success', rank: 0 };

const fmtExpiry = (v: string | null) => (v ? formatDateTime(v) : '永不过期');
const inPath = (id: string) => `/api/webhooks/inbound/${id}`;
const inUrl = (id: string) =>
  typeof window === 'undefined' ? inPath(id) : `${window.location.origin}${inPath(id)}`;
const hookEvents = (e: WebhookEndpoint) =>
  e.direction === 'inbound' ? '触发运行' : e.events.map((ev) => EVENT_LABEL[ev]).join('、') || '—';

const copyInline = (v: string, label: string) => (
  <span className="inline-flex max-w-full items-start justify-end gap-1.5">
    <span className="min-w-0 [overflow-wrap:anywhere]">{v}</span>
    <CopyButton value={v} label={label} className="-my-1 -mr-1.5 shrink-0" />
  </span>
);

const rowsOf = (xs: Array<[string, ReactNode, boolean?]>): RecordRow[] =>
  xs.map(([label, value, mono]) => ({ label, value, ...(mono ? { mono } : {}) }));

const trunc = (text: string, cls = '') => (
  <span className={`block truncate ${cls}`} title={text}>
    {text}
  </span>
);

export function IntegrationsPage() {
  const me = useQuery(q.meQuery);
  const canManage = can(me.data, 'integrations.manage');
  const s = useSearch({ from: '/_shell/integrations' });
  const navigate = useNavigate({ from: '/integrations' });
  const tab = s.tab ?? 'tokens';
  const [optTab, commitTab] = useOptimisticValue(tab);
  const view = s.view ?? 'cards';
  const [creating, setCreating] = useState<'token' | 'webhook' | null>(null);
  const doc = useInspector<true>();
  const patch = (next: SearchPatch) =>
    void navigate({ to: '/integrations', search: { ...s, ...next }, replace: true });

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
                canManage ? (
                  <Button onClick={() => setCreating('token')}>
                    <Plus data-icon="inline-start" aria-hidden="true" /> 新建令牌
                  </Button>
                ) : null
              ) : (
                <>
                  <Button variant="outline" onClick={(e) => doc.open(true, e.currentTarget)}>
                    <BookOpen data-icon="inline-start" aria-hidden="true" /> 入站签名说明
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

        <Tabs.TabsContent
          value="tokens"
          className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 data-hidden:hidden"
        >
          {optTab === 'tokens' && (
            <TokensTab
              canManage={canManage}
              view={view}
              query={tab === 'tokens' ? (s.q ?? '') : ''}
              status={s.tokenStatus ?? 'all'}
              patch={patch}
              onCreate={() => setCreating('token')}
            />
          )}
        </Tabs.TabsContent>

        <Tabs.TabsContent
          value="webhooks"
          className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 data-hidden:hidden"
        >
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
            />
          )}
        </Tabs.TabsContent>
      </Tabs.Tabs>

      <DetailInspector
        item={doc.item}
        onClose={doc.close}
        triggerRef={doc.triggerRef}
        title="入站签名协议"
        description="外部系统向入站 Webhook 端点发起触发请求时须遵循以下签名与幂等约定。"
        sections={() => [
          {
            title: '请求端点',
            content: (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-code-line bg-code px-3 py-2">
                <code className="min-w-0 [overflow-wrap:anywhere] font-mono text-xs text-fg">
                  POST {inUrl('<endpointId>')}
                </code>
                <CopyButton
                  value={inUrl('<endpointId>')}
                  label="复制入站端点模板"
                  className="shrink-0"
                />
              </div>
            ),
          },
          {
            title: '请求体 (JSON)',
            badge: <CopyButton value={PAYLOAD_EX} label="复制请求体示例" showLabel />,
            content: (
              <pre className="overflow-x-auto rounded-lg border border-code-line bg-code p-3 font-mono text-xs leading-relaxed text-fg">
                <code>{PAYLOAD_EX}</code>
              </pre>
            ),
          },
          {
            title: '签名头与幂等键',
            rows: rowsOf([
              ['X-Agentport-Timestamp', '请求时间戳（秒或毫秒），超出 5 分钟时间窗口将被拒绝。'],
              [
                'X-Agentport-Signature',
                'sha256=<hex>，签名为 HMAC-SHA256(secret, timestamp.rawBody)。',
                true,
              ],
              ['eventId', '请求体内的必填幂等键，重复事件不会重复触发运行。'],
              ['X-Idempotency-Key', '可选请求头；若携带，必须与请求体中的 eventId 相同。'],
            ]),
          },
          {
            title: '校验注意事项',
            content: (
              <ul className="flex list-disc flex-col gap-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
                <li>使用原始请求体字节串（rawBody）参与签名，避免重新序列化 JSON 导致验签失败。</li>
                <li>签名密钥仅在创建端点时展示一次；需要轮换密钥时请新建端点并删除旧端点。</li>
              </ul>
            ),
          },
        ]}
      />

      {creating === 'token' && <ApiTokenDialog onClose={() => setCreating(null)} />}
      {creating === 'webhook' && <WebhookDialog onClose={() => setCreating(null)} />}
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
}) {
  const isFiltered = p.chips.length > 0;
  const isFilteredEmpty =
    isFiltered && !p.query.isPending && p.allRows.length > 0 && p.rows.length === 0;
  const full = p.query.data !== undefined && !p.query.hasNextPage;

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
        {!isFilteredEmpty && p.chips.length > 0 && (
          <ActiveFilterChips filters={p.chips} onClearAll={p.onClear} />
        )}
      </div>

      <PageBody>
        <PageSection divided={false}>
          {p.query.isPending && (
            <LoadingState rows={4} layout={p.view === 'cards' ? 'cards' : 'rows'} />
          )}
          {p.query.isError && (
            <ErrorState error={p.query.error} onRetry={() => void p.query.refetch()} />
          )}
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
                      <C.CardAction className="col-start-2 row-start-1 self-center">
                        {p.cardBadge(r)}
                      </C.CardAction>
                    </C.CardHeader>
                    <C.CardContent className="flex-1">
                      <RecordRows
                        rows={p.columns
                          .filter(
                            (c, i) =>
                              i > 0 &&
                              c.id !== 'status' &&
                              c.id !== 'actions' &&
                              !c.hiddenByDefault &&
                              c.cell,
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
            errorVariant="note"
            errorTitle={p.cursorErrorTitle}
          />
        </PageSection>
      </PageBody>

      <DetailInspector
        item={p.inspector.state.item}
        onClose={p.inspector.state.close}
        triggerRef={p.inspector.state.triggerRef}
        title={(r) => r.name}
        eyebrow={p.inspector.eyebrow}
        description={p.inspector.description}
        footer={p.inspector.footer}
        sections={p.inspector.sections}
      />
      {p.confirm && <ConfirmDialog {...p.confirm} />}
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
}) {
  const tokens = q.useApiTokens();
  const revoke = q.useRevokeApiToken();
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const inspector = useInspector<ApiToken>();
  const allRows = tokens.data ?? [];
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
          t.scopes.some(
            (s) => s.toLowerCase().includes(term) || SCOPE_LABEL[s].toLowerCase().includes(term),
          )
        );
      }),
    [allRows, p.status, term],
  );

  const chips: EmptyFilterChip[] = [
    ...(p.query.trim()
      ? [
          {
            key: 'q',
            label: '关键词',
            value: p.query.trim(),
            onRemove: () => p.patch({ q: undefined }),
          },
        ]
      : []),
    ...(p.status !== 'all'
      ? [
          {
            key: 'tokenStatus',
            label: '状态',
            value: p.status === 'active' ? '有效' : '已撤销',
            onRemove: () => p.patch({ tokenStatus: undefined }),
          },
        ]
      : []),
  ];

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
      width: 'minmax(140px,1fr)',
      sortValue: (t) => t.scopes.map((s) => SCOPE_LABEL[s]).join('、'),
      cell: (t) => trunc(t.scopes.map((s) => SCOPE_LABEL[s]).join('、')),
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
      cell: (t) =>
        trunc(formatDateTime(t.lastUsedAt), 'text-xs tabular-nums text-muted-foreground'),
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
            width: '84px',
            cell: (t: ApiToken) =>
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
      cardAction={(t) =>
        p.canManage && !t.revokedAt ? (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`撤销令牌 ${t.name}`}
            onClick={() => setRevoking(t)}
          >
            撤销
          </Button>
        ) : null
      }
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
          return <StatusBadge tone={s.tone}>{s.label}</StatusBadge>;
        },
        description: (t) => `创建于 ${formatDateTime(t.createdAt)}`,
        footer: (t) =>
          p.canManage && !t.revokedAt ? (
            <div className="flex justify-end">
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
                完整令牌仅在创建完成时展示一次，系统不保存明文。如密钥遗失或怀疑泄漏，请立即撤销当前令牌并重新创建。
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
}) {
  const endpoints = q.useWebhookEndpoints();
  const remove = q.useRemoveWebhookEndpoint();
  const [deleting, setDeleting] = useState<WebhookEndpoint | null>(null);
  const inspector = useInspector<WebhookEndpoint>();
  const allRows = endpoints.data ?? [];
  const term = p.query.trim().toLowerCase();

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
          e.events.some(
            (ev) => ev.toLowerCase().includes(term) || EVENT_LABEL[ev].toLowerCase().includes(term),
          )
        );
      }),
    [allRows, p.direction, p.status, term],
  );

  const chips: EmptyFilterChip[] = [
    ...(p.query.trim()
      ? [
          {
            key: 'q',
            label: '关键词',
            value: p.query.trim(),
            onRemove: () => p.patch({ q: undefined }),
          },
        ]
      : []),
    ...(p.direction !== 'all'
      ? [
          {
            key: 'direction',
            label: '方向',
            value: DIR_LABEL[p.direction],
            onRemove: () => p.patch({ direction: undefined }),
          },
        ]
      : []),
    ...(p.status !== 'all'
      ? [
          {
            key: 'webhookStatus',
            label: '状态',
            value: p.status === 'enabled' ? '已启用' : '已停用',
            onRemove: () => p.patch({ webhookStatus: undefined }),
          },
        ]
      : []),
  ];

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
      sortValue: (e) =>
        e.direction === 'inbound' ? (e.agentName ?? e.agentId ?? e.id) : (e.url ?? ''),
      cell: (e) =>
        e.direction === 'inbound' ? (
          <div className="flex min-w-0 items-center gap-1.5">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              {trunc(e.agentName ?? e.agentId ?? '—', 'text-fg')}
              <code
                className="block truncate font-mono text-xs text-muted-foreground"
                title={inUrl(e.id)}
              >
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
            {e.url && (
              <CopyButton value={e.url} label={`复制目标 URL ${e.name}`} className="shrink-0" />
            )}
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
        <StatusBadge tone={e.enabled ? 'success' : 'default'}>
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
            cell: (e: WebhookEndpoint) => (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`删除端点 ${e.name}`}
                onClick={() => setDeleting(e)}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            ),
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
        <StatusBadge tone={e.enabled ? 'success' : 'default'}>
          {e.enabled ? '已启用' : '已停用'}
        </StatusBadge>
      )}
      cardAction={(e) =>
        p.canManage ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`删除端点 ${e.name}`}
            onClick={() => setDeleting(e)}
          >
            <Trash2 aria-hidden="true" />
          </Button>
        ) : null
      }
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
            <StatusBadge tone={e.enabled ? 'success' : 'default'}>
              {e.enabled ? '已启用' : '已停用'}
            </StatusBadge>
            <StatusBadge tone="outline">{DIR_LABEL[e.direction]}</StatusBadge>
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
                  查看入站签名协议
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
                : ([['目标 URL', e.url ? copyInline(e.url, '复制目标 URL') : '—', true]] as Array<
                    [string, ReactNode, boolean?]
                  >)),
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
              { label: 'X-Agentport-Timestamp', value: '秒或毫秒时间戳（超出 5 分钟窗口拒绝）' },
              {
                label: 'X-Agentport-Signature',
                value: 'sha256=HMAC-SHA256(secret, timestamp.rawBody)',
                mono: true,
              },
              ...(e.direction === 'inbound'
                ? [{ label: 'X-Idempotency-Key', value: '可选，如提供须与 body.eventId 一致' }]
                : []),
            ],
          },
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
    />
  );
}

function CheckboxGroupField<T extends FieldValues, V extends string>(p: {
  control: Control<T>;
  name: FieldPath<T>;
  label: string;
  options: readonly { value: V; label: string }[];
  disabled: boolean;
  error?: string | undefined;
  prefix: string;
}) {
  return (
    <F.FieldSet className="gap-2" disabled={p.disabled}>
      <F.FieldLegend variant="label" inline tone={p.error ? 'danger' : 'default'} className="mb-2">
        {p.label} <RequiredMark />
      </F.FieldLegend>
      <Controller
        control={p.control}
        name={p.name}
        render={({ field }) => {
          const sel: V[] = field.value ?? [];
          return (
            <div className="flex flex-col gap-2">
              {p.options.map((o, i) => (
                <label
                  key={o.value}
                  htmlFor={`${p.prefix}-${o.value}`}
                  className="flex items-center gap-2 text-sm text-fg"
                >
                  <Checkbox
                    id={`${p.prefix}-${o.value}`}
                    ref={i === 0 ? field.ref : undefined}
                    checked={sel.includes(o.value)}
                    disabled={p.disabled}
                    onBlur={field.onBlur}
                    aria-invalid={Boolean(p.error)}
                    onCheckedChange={(c) =>
                      field.onChange(c ? [...sel, o.value] : sel.filter((v) => v !== o.value))
                    }
                  />
                  {o.label}
                  <span className="font-mono text-xs text-muted-foreground">{o.value}</span>
                </label>
              ))}
            </div>
          );
        }}
      />
      <F.FieldError>{p.error}</F.FieldError>
    </F.FieldSet>
  );
}

const SecretField = (p: {
  id: string;
  label: string;
  value: string;
  copyLabel: string;
  secret?: boolean;
  desc?: string;
}) => (
  <F.Field>
    <F.FieldLabel htmlFor={p.id}>{p.label}</F.FieldLabel>
    <div className="flex items-center gap-2">
      <Input
        id={p.id}
        readOnly
        autoComplete="off"
        {...(p.secret ? { 'data-agent-secret': '' } : {})}
        className="font-mono"
        value={p.value}
        onFocus={(e) => e.currentTarget.select()}
      />
      <CopyButton value={p.value} label={p.copyLabel} showLabel />
    </div>
    {p.desc && <F.FieldDescription>{p.desc}</F.FieldDescription>}
  </F.Field>
);

function SecretCreateShell(p: {
  onClose: () => void;
  title: string;
  description: string;
  doneTitle: string;
  doneDescription: string;
  submitLabel: string;
  done: boolean;
  dirty: boolean;
  pending: boolean;
  error: string | null;
  onSubmit: () => void;
  doneBody: ReactNode;
  children: ReactNode;
}) {
  const dialog = useDialogClose(p.onClose);
  const guard = useDraftGuard(!p.done && p.dirty, p.pending, dialog.close);
  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(p.pending, guard.close)}
    >
      <DialogShell
        title={p.done ? p.doneTitle : p.title}
        description={p.done ? p.doneDescription : p.description}
        className="max-w-lg sm:max-w-lg"
        closeDisabled={p.pending}
      >
        {p.done ? (
          <F.FieldGroup className="gap-4">
            {p.doneBody}
            <div className="flex justify-end">
              <Button onClick={guard.finish}>完成</Button>
            </div>
          </F.FieldGroup>
        ) : (
          <>
            <form
              aria-label={p.title}
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                p.onSubmit();
              }}
            >
              <F.FieldGroup className="gap-4">
                {p.children}
                <F.FieldError>{p.error ?? undefined}</F.FieldError>
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={p.pending}
                    onClick={guard.close}
                  >
                    取消
                  </Button>
                  <Button type="submit" disabled={p.pending} aria-busy={p.pending}>
                    {p.pending ? '正在创建…' : p.submitLabel}
                  </Button>
                </div>
              </F.FieldGroup>
            </form>
            <DraftGuardDialogs guard={guard} draft="填写的内容会丢失。" pending={p.pending} />
          </>
        )}
      </DialogShell>
    </Dialog>
  );
}

const tokenSchema = z.object({
  name: apiTokenCreateInputSchema.shape.name,
  scopes: apiTokenCreateInputSchema.shape.scopes,
  expiresAt: z
    .string()
    .optional()
    .refine((v) => !v || !Number.isNaN(Date.parse(v)), '请输入合法的日期时间'),
});

function ApiTokenDialog({ onClose }: { onClose: () => void }) {
  const create = q.useCreateApiToken();
  const form = useZodForm(tokenSchema, { defaultValues: { name: '', scopes: [], expiresAt: '' } });
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ApiTokenCreateResult | null>(null);
  const [dateCtrl] = useState(createDateInputController);
  const pending = create.isPending && !created;

  const submit = form.handleSubmit(
    async (v) => {
      if (pending) return;
      setError(null);
      try {
        setCreated(
          await create.mutateAsync({
            name: v.name,
            scopes: v.scopes,
            ...(v.expiresAt ? { expiresAt: new Date(v.expiresAt).toISOString() } : {}),
          }),
        );
        create.reset();
        toastSuccess('令牌已创建');
      } catch (e) {
        setError(errorMessage(e));
      }
    },
    () => setError(null),
  );

  return (
    <SecretCreateShell
      onClose={onClose}
      title="新建令牌"
      description="令牌用于外部系统调用开放 API。"
      doneTitle="复制令牌"
      doneDescription="令牌只显示一次，关闭后无法再次查看。"
      submitLabel="新建令牌"
      done={created !== null}
      dirty={form.formState.isDirty}
      pending={pending}
      error={error}
      onSubmit={() => void submit()}
      doneBody={
        created && (
          <SecretField
            id="api-token-value"
            label="令牌"
            value={created.token}
            copyLabel="复制令牌"
            secret
          />
        )
      }
    >
      <FormField control={form.control} name="name" label="名称" required disabled={pending} />
      <CheckboxGroupField
        control={form.control}
        name="scopes"
        label="权限范围"
        options={SCOPE_OPTS}
        disabled={pending}
        error={form.formState.errors.scopes?.message}
        prefix="api-token-scope"
      />
      <FormField
        control={form.control}
        name="expiresAt"
        label="过期时间"
        description="留空表示永不过期。"
        disabled={pending}
      >
        {(field, { id, invalid, describedBy }) => (
          <DateInput
            controller={dateCtrl}
            ref={(n) => field.ref(n ? { focus: () => dateCtrl.focus() } : null)}
            id={id}
            granularity="minute"
            hourCycle={24}
            value={field.value || null}
            onValueChange={(next) => field.onChange(next ?? '')}
            onBlur={(e) => {
              if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)))
                field.onBlur();
            }}
            disabled={pending}
            aria-invalid={invalid}
            aria-describedby={describedBy}
          />
        )}
      </FormField>
    </SecretCreateShell>
  );
}

function WebhookDialog({ onClose }: { onClose: () => void }) {
  const create = q.useCreateWebhookEndpoint();
  const agents = q.useAgents();
  const form = useZodForm(webhookEndpointCreateInputSchema, {
    defaultValues: {
      name: '',
      direction: 'inbound',
      agentId: undefined,
      url: undefined,
      events: [],
    },
  });
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<WebhookEndpointCreateResult | null>(null);
  const pending = create.isPending && !created;
  const direction = form.watch('direction');
  const prevDir = useRef(direction);
  useEffect(() => {
    if (prevDir.current === direction) return;
    prevDir.current = direction;
    form.setValue('agentId', undefined, { shouldDirty: true });
    form.setValue('url', undefined, { shouldDirty: true });
    form.setValue('events', [], { shouldDirty: true });
  }, [direction, form]);
  const agentOpts = (agents.data ?? []).map((a) => ({ value: a.id, label: a.name }));

  const submit = form.handleSubmit(
    async (v) => {
      if (pending) return;
      setError(null);
      try {
        setCreated(
          await create.mutateAsync(
            v.direction === 'inbound'
              ? { name: v.name, direction: 'inbound', ...(v.agentId ? { agentId: v.agentId } : {}) }
              : {
                  name: v.name,
                  direction: 'outbound',
                  ...(v.url ? { url: v.url } : {}),
                  events: v.events ?? [],
                },
          ),
        );
        create.reset();
        toastSuccess('端点已创建');
      } catch (e) {
        setError(errorMessage(e));
      }
    },
    () => setError(null),
  );

  return (
    <SecretCreateShell
      onClose={onClose}
      title="新建 Webhook"
      description="入站端点接收外部触发，出站端点推送运行事件。"
      doneTitle="复制签名密钥"
      doneDescription="密钥只显示一次，关闭后无法再次查看。"
      submitLabel="新建 Webhook"
      done={created !== null}
      dirty={form.formState.isDirty}
      pending={pending}
      error={error}
      onSubmit={() => void submit()}
      doneBody={
        created && (
          <>
            {created.direction === 'inbound' && (
              <SecretField
                id="webhook-inbound-url"
                label="入站 URL"
                value={inUrl(created.id)}
                copyLabel="复制 URL"
              />
            )}
            <SecretField
              id="webhook-secret-value"
              label="签名密钥"
              value={created.secret}
              copyLabel="复制密钥"
              secret
              desc="入站验签与出站签名都使用这把密钥。"
            />
          </>
        )
      }
    >
      <FormField control={form.control} name="name" label="名称" required disabled={pending} />
      <SelectField
        control={form.control}
        name="direction"
        label="方向"
        options={DIR_OPTS}
        disabled={pending}
      />
      {direction === 'inbound' ? (
        <>
          <SelectField
            control={form.control}
            name="agentId"
            label="专家"
            required
            options={
              agentOpts.length > 0
                ? agentOpts
                : [{ value: '__empty', label: agents.isPending ? '加载中…' : '没有可选专家' }]
            }
            placeholder={agents.isPending ? '加载中…' : '选择专家'}
            disabled={pending || agents.isPending || agentOpts.length === 0}
          />
          {agents.isError && <F.FieldError>{errorMessage(agents.error)}</F.FieldError>}
        </>
      ) : (
        <>
          <FormField
            control={form.control}
            name="url"
            label="目标 URL"
            type="url"
            placeholder="https://example.com/hooks/runs"
            required
            disabled={pending}
          />
          <CheckboxGroupField
            control={form.control}
            name="events"
            label="订阅事件"
            options={EVENT_OPTS}
            disabled={pending}
            error={form.formState.errors.events?.message}
            prefix="webhook-event"
          />
        </>
      )}
    </SecretCreateShell>
  );
}
