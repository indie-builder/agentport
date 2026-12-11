import { type ApiToken, type WebhookEndpoint } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { BookOpen, CirclePause, CirclePlay, ExternalLink, KeyRound, Plus, Send, ShieldOff, Trash2 } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';

import { CopyButton } from '../components/copy-button.js';
import {
  col,
  CrudCollection,
  type CrudCollectionProps,
  mkChip,
  RowActionsMenu,
  RowActionTrigger,
  toOpts,
  useRowActionsMenu,
} from '../components/crud-collection.js';
import { useInspector } from '../components/detail-inspector.js';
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
  EVENT_LABEL,
  fmtExpiry,
  hookEvents,
  inPath,
  inUrl,
  isGraceActive,
  rowsOf,
  SCOPE_LABEL,
  tokenState,
  trunc,
} from '../components/integrations/shared.js';
import { SignatureDocSheet } from '../components/integrations/signature-doc-sheet.js';
import { WebhookDeliveriesSection } from '../components/integrations/webhook-deliveries-section.js';
import { StatusBadge } from '../components/status-badge.js';
import { Button, buttonVariants } from '../components/ui/button.js';
import * as Tabs from '../components/ui/tabs.js';
import type { ListView } from '../components/view-toggle.js';
import { can } from '../lib/access.js';
import { formatDateTime } from '../lib/format.js';
import * as q from '../lib/queries.js';
import { toastError, toastSuccess } from '../lib/toast.js';
import { useOptimisticValue } from '../lib/use-optimistic-value.js';

const TABS = [
  { value: 'tokens', label: 'API 令牌' },
  { value: 'webhooks', label: 'Webhook 端点' },
] as const;

const TOKEN_STATUS_OPTS = toOpts({ active: '有效', revoked: '已撤销' }, '全部状态');
const HOOK_STATUS_OPTS = toOpts({ enabled: '已启用', disabled: '已停用' }, '全部状态');
const HOOK_DIR_OPTS = toOpts(DIR_LABEL, '全部方向');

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

const hookBadge = (e: WebhookEndpoint) => (
  <StatusBadge tone={e.enabled ? 'success' : e.disabledReason ? 'danger' : 'default'}>
    {e.enabled ? '已启用' : '已停用'}
  </StatusBadge>
);
const span = (cls: string, text: string) => <span className={cls}>{text}</span>;
const tokenBadge = (t: ApiToken) => {
  const s = tokenState(t);
  return <StatusBadge tone={s.tone}>{s.label}</StatusBadge>;
};
const monoList = (items: Array<[string, string]>) => (
  <ul className="flex flex-col gap-2">
    {items.map(([label, code]) => (
      <li key={code} className="flex items-center justify-between gap-2 text-xs">
        <span className="min-w-0 truncate text-fg">{label}</span>
        <StatusBadge tone="mono">{code}</StatusBadge>
      </li>
    ))}
  </ul>
);

type CursorQuery = NonNullable<CrudCollectionProps<unknown>['cursorFooter']>['query'] & {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
};

function IntegrationTab<T extends { id: string; name: string }>(
  p: Omit<
    CrudCollectionProps<T>,
    | 'title'
    | 'rowKey'
    | 'rowLabel'
    | 'status'
    | 'error'
    | 'onRetry'
    | 'count'
    | 'countPartial'
    | 'filteredEmpty'
    | 'cursorFooter'
  > & {
    queryRes: CursorQuery;
    filteredEmptyTitle: string;
    cursorErrorTitle: string;
    onClearFilters: () => void;
    clearFiltersLabel?: string;
    hasFilters: boolean;
  },
) {
  q.useDrainPages({ ...p.queryRes, hasNextPage: p.hasFilters && p.queryRes.hasNextPage });
  const draining = p.hasFilters && p.queryRes.hasNextPage && !p.queryRes.isFetchNextPageError;
  const { queryRes, filteredEmptyTitle, cursorErrorTitle, hasFilters, ...rest } = p;
  return (
    <CrudCollection
      title="集成"
      rowKey={(r) => r.id}
      rowLabel={(r) => r.name}
      status={
        queryRes.isPending || (draining && p.rows.length === 0) ? 'pending' : queryRes.isError ? 'error' : 'success'
      }
      error={queryRes.error}
      onRetry={() => void queryRes.refetch()}
      count={p.rows.length}
      countPartial={Boolean(queryRes.hasNextPage)}
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: filteredEmptyTitle,
        action: (
          <Button variant="outline" size="sm" onClick={p.onClearFilters}>
            清除全部筛选
          </Button>
        ),
      }}
      cursorFooter={{
        className: 'pt-2',
        query: queryRes,
        autoDrain: hasFilters,
        errorVariant: 'note',
        errorTitle: cursorErrorTitle,
      }}
      {...rest}
    />
  );
}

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

  const tabsList = (
    <Tabs.TabsList variant="line" aria-label="集成分区">
      {TABS.map((t) => (
        <Tabs.TabsTrigger key={t.value} value={t.value}>
          {t.label}
        </Tabs.TabsTrigger>
      ))}
    </Tabs.TabsList>
  );

  const headerActions =
    optTab === 'tokens' ? (
      <>
        <a href="/api/v1/docs" target="_blank" rel="noreferrer" className={buttonVariants({ variant: 'outline' })}>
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
    );

  return (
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
      className="h-full min-h-0 flex-1"
    >
      {optTab === 'tokens' ? (
        <TokensTab
          canManage={canManage}
          view={view}
          query={tab === 'tokens' ? (s.q ?? '') : ''}
          status={s.tokenStatus ?? 'all'}
          patch={patch}
          headerActions={headerActions}
          tabsList={tabsList}
          onCreate={() => setCreating('token')}
          onRotate={(item) => setRotating({ kind: 'token', item })}
        />
      ) : (
        <WebhooksTab
          canManage={canManage}
          view={view}
          query={tab === 'webhooks' ? (s.q ?? '') : ''}
          direction={s.direction ?? 'all'}
          status={s.webhookStatus ?? 'all'}
          patch={patch}
          headerActions={headerActions}
          tabsList={tabsList}
          onCreate={() => setCreating('webhook')}
          onOpenDoc={(el) => doc.open(true, el)}
          onRotate={(item) => setRotating({ kind: 'webhook', item })}
        />
      )}
      <SignatureDocSheet open={doc.item !== null} onClose={doc.close} triggerRef={doc.triggerRef} />
      {creating === 'token' && <ApiTokenDialog onClose={() => setCreating(null)} />}
      {creating === 'webhook' && <WebhookDialog onClose={() => setCreating(null)} />}
      {rotating && <RotateSecretDialog target={rotating} onClose={() => setRotating(null)} />}
    </Tabs.Tabs>
  );
}

function TokensTab(p: {
  canManage: boolean;
  view: ListView;
  query: string;
  status: TokenStatusFilter;
  patch: (s: SearchPatch) => void;
  headerActions: ReactNode;
  tabsList: ReactNode;
  onCreate: () => void;
  onRotate: (t: ApiToken) => void;
}) {
  const tokens = q.useApiTokens();
  const agents = q.useAgents();
  const revoke = q.useRevokeApiToken();
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const rowMenu = useRowActionsMenu<ApiToken>();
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
        return (
          !term ||
          [t.name, t.tokenPrefix, t.id].some((v) => v.toLowerCase().includes(term)) ||
          t.scopes.some((s) => s.toLowerCase().includes(term) || SCOPE_LABEL[s].toLowerCase().includes(term))
        );
      }),
    [allRows, p.status, term],
  );

  const chips = [
    ...mkChip('q', '关键词', p.query.trim() || false, () => p.patch({ q: undefined })),
    ...mkChip('tokenStatus', '状态', p.status !== 'all' && (p.status === 'active' ? '有效' : '已撤销'), () =>
      p.patch({ tokenStatus: undefined }),
    ),
  ];
  const inspected = inspector.item ? (allRows.find((r) => r.id === inspector.item?.id) ?? inspector.item) : null;

  return (
    <IntegrationTab
      queryRes={tokens}
      hasFilters={chips.length > 0}
      headerActions={p.headerActions}
      leadingFilters={p.tabsList}
      tableLabel="API 令牌"
      storageKey="pace.integrations.tokens-columns"
      view={p.view}
      onViewChange={(v) => p.patch({ view: v })}
      search={p.query}
      onSearchChange={(v) => p.patch({ q: v || undefined })}
      searchPlaceholder="搜索名称、前缀或权限…"
      filters={
        <FilterSelect
          value={p.status}
          onValueChange={(v) =>
            p.patch({ tokenStatus: v === 'all' ? undefined : (v as Exclude<TokenStatusFilter, 'all'>) })
          }
          options={TOKEN_STATUS_OPTS}
          label="按令牌状态筛选"
          className="w-32"
        />
      }
      filterChips={chips}
      onClearFilters={() => p.patch({ q: undefined, tokenStatus: undefined })}
      countLabel="个令牌"
      rows={rows}
      columns={[
        col<ApiToken>('name', '名称', (t) => trunc(t.name, 'font-medium text-fg'), {
          locked: true,
          width: 'minmax(160px,1.2fr)',
          sortValue: (t) => t.name,
        }),
        col<ApiToken>('prefix', '前缀', (t) => trunc(`${t.tokenPrefix}…`, 'font-mono text-xs text-muted-foreground'), {
          width: '124px',
          sortValue: (t) => t.tokenPrefix,
        }),
        col<ApiToken>('scopes', '权限范围', (t) => trunc(t.scopes.map((s) => SCOPE_LABEL[s]).join('、')), {
          width: 'minmax(160px,1.1fr)',
          sortValue: (t) => t.scopes.map((s) => SCOPE_LABEL[s]).join('、'),
        }),
        col<ApiToken>(
          'concurrency',
          '并发上限',
          (t) => trunc(t.maxConcurrentRuns === null ? '不限' : `${t.maxConcurrentRuns} 并发`, 'text-xs tabular-nums'),
          { width: '96px', hiddenByDefault: true, sortValue: (t) => t.maxConcurrentRuns ?? 0 },
        ),
        col<ApiToken>(
          'expiresAt',
          '过期时间',
          (t) => trunc(fmtExpiry(t.expiresAt), 'text-xs tabular-nums text-muted-foreground'),
          { width: '132px', sortValue: (t) => t.expiresAt },
        ),
        col<ApiToken>(
          'lastUsedAt',
          '最近使用',
          (t) => trunc(formatDateTime(t.lastUsedAt), 'text-xs tabular-nums text-muted-foreground'),
          { width: '132px', sortValue: (t) => t.lastUsedAt },
        ),
        col<ApiToken>('status', '状态', tokenBadge, { width: '92px', sortValue: (t) => tokenState(t).rank }),
        ...(p.canManage
          ? [
              col<ApiToken>(
                'actions',
                '操作',
                (t) => (t.revokedAt ? null : <RowActionTrigger menu={rowMenu} row={t} label={`更多操作 ${t.name}`} />),
                { align: 'end', width: '72px' },
              ),
            ]
          : []),
      ]}
      onRowClick={inspector.open}
      card={{ badge: tokenBadge }}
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
        item: inspected,
        onClose: inspector.close,
        triggerRef: inspector.triggerRef,
        title: (t) => t.name,
        eyebrow: (t) => (
          <>
            {tokenBadge(t)}
            {isGraceActive(t.previousTokenExpiresAt) && <StatusBadge tone="warn">轮换宽限中</StatusBadge>}
          </>
        ),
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
              isGraceActive(t.previousTokenExpiresAt) && [
                '轮换宽限期',
                span('text-warning', `旧令牌有效至 ${formatDateTime(t.previousTokenExpiresAt)}`),
              ],
              ['过期时间', fmtExpiry(t.expiresAt)],
              ['最近使用', formatDateTime(t.lastUsedAt)],
              ['创建时间', formatDateTime(t.createdAt)],
              t.revokedAt && ['撤销时间', span('text-danger', formatDateTime(t.revokedAt))],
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
                monoList(t.allowedAgentIds.map((id) => [agentNameById.get(id) ?? id, id]))
              ),
          },
          { title: '权限范围', content: monoList(t.scopes.map((sc) => [SCOPE_LABEL[sc], sc])) },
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
              onClose: () => setRevoking(null),
              onConfirm: async () => {
                await revoke.mutateAsync(revoking.id);
                toastSuccess('令牌已撤销');
              },
            }
          : null
      }
      extra={
        <RowActionsMenu
          menu={rowMenu}
          items={(t) =>
            p.canManage && !t.revokedAt
              ? [
                  { label: '轮换令牌', icon: KeyRound, onSelect: () => p.onRotate(t) },
                  {
                    label: '撤销令牌',
                    icon: ShieldOff,
                    danger: true,
                    separatorBefore: true,
                    onSelect: () => setRevoking(t),
                  },
                ]
              : []
          }
        />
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
  headerActions: ReactNode;
  tabsList: ReactNode;
  onCreate: () => void;
  onOpenDoc: (el?: HTMLElement | null) => void;
  onRotate: (e: WebhookEndpoint) => void;
}) {
  const endpoints = q.useWebhookEndpoints();
  const remove = q.useRemoveWebhookEndpoint();
  const update = q.useUpdateWebhookEndpoint();
  const testEndpoint = q.useTestWebhookEndpoint();
  const [deleting, setDeleting] = useState<WebhookEndpoint | null>(null);
  const rowMenu = useRowActionsMenu<WebhookEndpoint>();
  const inspector = useInspector<WebhookEndpoint>();
  const allRows = useMemo(() => endpoints.data ?? [], [endpoints.data]);
  const term = p.query.trim().toLowerCase();
  const testing = (id: string) => testEndpoint.isPending && testEndpoint.variables === id;
  const toggling = (id: string) => update.isPending && update.variables?.id === id;

  const runAction = async (fn: () => Promise<unknown>, msg: string) => {
    try {
      await fn();
      toastSuccess(msg);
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
        return (
          !term ||
          [e.name, e.id, e.url ?? '', e.agentName ?? '', e.agentId ?? '', inPath(e.id)].some((v) =>
            v.toLowerCase().includes(term),
          ) ||
          e.events.some((ev) => ev.toLowerCase().includes(term) || EVENT_LABEL[ev].toLowerCase().includes(term))
        );
      }),
    [allRows, p.direction, p.status, term],
  );

  const chips = [
    ...mkChip('q', '关键词', p.query.trim() || false, () => p.patch({ q: undefined })),
    ...mkChip('direction', '方向', p.direction !== 'all' && DIR_LABEL[p.direction], () =>
      p.patch({ direction: undefined }),
    ),
    ...mkChip('webhookStatus', '状态', p.status !== 'all' && (p.status === 'enabled' ? '已启用' : '已停用'), () =>
      p.patch({ webhookStatus: undefined }),
    ),
  ];
  const inspected = inspector.item ? (allRows.find((r) => r.id === inspector.item?.id) ?? inspector.item) : null;

  return (
    <IntegrationTab
      queryRes={endpoints}
      hasFilters={chips.length > 0}
      headerActions={p.headerActions}
      leadingFilters={p.tabsList}
      tableLabel="Webhook 端点"
      storageKey="pace.integrations.webhooks-columns"
      view={p.view}
      onViewChange={(v) => p.patch({ view: v })}
      search={p.query}
      onSearchChange={(v) => p.patch({ q: v || undefined })}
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
              p.patch({ webhookStatus: v === 'all' ? undefined : (v as Exclude<HookStatusFilter, 'all'>) })
            }
            options={HOOK_STATUS_OPTS}
            label="按端点状态筛选"
            className="w-28"
          />
        </>
      }
      filterChips={chips}
      onClearFilters={() => p.patch({ q: undefined, direction: undefined, webhookStatus: undefined })}
      countLabel="个端点"
      rows={rows}
      columns={[
        col<WebhookEndpoint>('name', '名称', (e) => trunc(e.name, 'font-medium text-fg'), {
          locked: true,
          width: 'minmax(150px,1fr)',
          sortValue: (e) => e.name,
        }),
        col<WebhookEndpoint>('direction', '方向', (e) => DIR_LABEL[e.direction], {
          width: '76px',
          sortValue: (e) => DIR_LABEL[e.direction],
        }),
        col<WebhookEndpoint>(
          'target',
          '目标',
          (e) =>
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
          {
            width: 'minmax(220px,1.6fr)',
            sortValue: (e) => (e.direction === 'inbound' ? (e.agentName ?? e.agentId ?? e.id) : (e.url ?? '')),
          },
        ),
        col<WebhookEndpoint>('events', '订阅事件', (e) => trunc(hookEvents(e)), {
          width: 'minmax(150px,1.1fr)',
          sortValue: hookEvents,
        }),
        col<WebhookEndpoint>(
          'updatedAt',
          '更新时间',
          (e) => trunc(formatDateTime(e.updatedAt), 'text-xs tabular-nums text-muted-foreground'),
          {
            width: '128px',
            hiddenByDefault: true,
            sortValue: (e) => e.updatedAt,
          },
        ),
        col<WebhookEndpoint>('status', '状态', hookBadge, { width: '80px', sortValue: (e) => (e.enabled ? 0 : 1) }),
        ...(p.canManage
          ? [
              col<WebhookEndpoint>(
                'actions',
                '操作',
                (e) => <RowActionTrigger menu={rowMenu} row={e} label={`更多操作 ${e.name}`} />,
                { align: 'end', width: '72px' },
              ),
            ]
          : []),
      ]}
      onRowClick={inspector.open}
      card={{ badge: hookBadge }}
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
        item: inspected,
        onClose: inspector.close,
        triggerRef: inspector.triggerRef,
        title: (e) => e.name,
        eyebrow: (e) => (
          <>
            {hookBadge(e)}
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
                  onClick={() => void runAction(() => testEndpoint.mutateAsync(e.id), '测试事件已入队投递')}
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
                  onClick={() =>
                    void runAction(() => update.mutateAsync({ id: e.id, patch: { enabled: true } }), `已启用 ${e.name}`)
                  }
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
              e.direction === 'inbound' && ['目标专家', e.agentName ?? e.agentId ?? '—'],
              e.direction === 'inbound' && ['入站 URL', copyInline(inUrl(e.id), '复制入站 URL'), true],
              e.direction === 'inbound' && ['请求方法', 'POST', true],
              e.direction === 'outbound' && ['目标 URL', e.url ? copyInline(e.url, '复制目标 URL') : '—', true],
              e.direction === 'outbound' && [
                '连续失败次数',
                span(
                  e.consecutiveFailures > 0 ? 'text-danger tabular-nums' : 'tabular-nums',
                  `${e.consecutiveFailures} 次`,
                ),
              ],
              e.disabledReason && ['自动停用原因', span('text-danger', e.disabledReason)],
              isGraceActive(e.previousSecretExpiresAt) && [
                '密钥轮换宽限期',
                span('text-warning', `旧密钥有效至 ${formatDateTime(e.previousSecretExpiresAt)}`),
              ],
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
                monoList(e.events.map((ev) => [EVENT_LABEL[ev], ev]))
              ) : (
                <p className="text-xs text-muted-foreground">未订阅事件</p>
              ),
          },
          {
            title: '签名与请求头',
            rows: rowsOf([
              ['Agentport-Signature', 't=<unix_sec>,v1=<hex>（HMAC-SHA256(secret, t.rawBody)）', true],
              e.direction === 'inbound' && ['Idempotency-Key', '可选，如提供须与 body.eventId 一致'],
              e.direction === 'inbound' && ['Idempotency-Replayed', '命中幂等重放时响应头返回 true'],
              e.direction === 'inbound' && ['metadata', '可选键值对象，透传至 Run 与出站事件'],
              e.direction === 'outbound' && [
                'Event 信封',
                'id / object("event") / type / apiVersion / createdAt / data',
                true,
              ],
              e.direction === 'outbound' && ['X-Agentport-Delivery', '投递记录 ID（幂等去重参考）', true],
            ]),
          },
          ...(e.direction === 'outbound'
            ? [{ title: '投递记录', content: <WebhookDeliveriesSection endpoint={e} canManage={p.canManage} /> }]
            : []),
        ],
      }}
      confirm={
        deleting
          ? {
              open: true,
              title: '删除端点',
              description: `删除「${deleting.name}」后，该端点上的调用与推送立即停止。`,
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
        <RowActionsMenu
          menu={rowMenu}
          items={(e) =>
            p.canManage
              ? [
                  e.direction === 'outbound' && {
                    label: '发送测试事件',
                    icon: Send,
                    disabled: !e.enabled || testing(e.id),
                    onSelect: () => void runAction(() => testEndpoint.mutateAsync(e.id), '测试事件已入队投递'),
                  },
                  {
                    label: e.enabled ? '停用端点' : '启用端点',
                    icon: e.enabled ? CirclePause : CirclePlay,
                    disabled: toggling(e.id),
                    onSelect: () =>
                      void runAction(
                        () => update.mutateAsync({ id: e.id, patch: { enabled: !e.enabled } }),
                        e.enabled ? `已停用 ${e.name}` : `已启用 ${e.name}`,
                      ),
                  },
                  { label: '轮换密钥', icon: KeyRound, onSelect: () => p.onRotate(e) },
                  {
                    label: '删除端点',
                    icon: Trash2,
                    danger: true,
                    separatorBefore: true,
                    onSelect: () => setDeleting(e),
                  },
                ]
              : []
          }
        />
      }
    />
  );
}
