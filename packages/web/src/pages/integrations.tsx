import { type ApiToken, type WebhookEndpoint } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';

import { CopyButton } from '../components/copy-button.js';
import * as CC from '../components/crud-collection.js';
import type { DataColumn } from '../components/data-table.js';
import { type DetailInspectorProps, useInspector } from '../components/detail-inspector.js';
import { FilterSelect } from '../components/filter-select.js';
import {
  ApiTokenDialog,
  RotateSecretDialog,
  type RotateTarget,
  WebhookDialog,
} from '../components/integrations/dialogs.js';
import * as S from '../components/integrations/shared.js';
import { SignatureDocSheet } from '../components/integrations/signature-doc-sheet.js';
import { WebhookDeliveriesSection } from '../components/integrations/webhook-deliveries-section.js';
import type { RowActionItem } from '../components/row-actions-menu.js';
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
  ['tokens', 'API 令牌'],
  ['webhooks', 'Webhook 端点'],
] as const;
const TOKEN_STATUS_OPTS = CC.toOpts({ active: '有效', revoked: '已撤销' }, '全部状态');
const HOOK_STATUS_OPTS = CC.toOpts({ enabled: '已启用', disabled: '已停用' }, '全部状态');
const HOOK_DIR_OPTS = CC.toOpts(S.DIR_LABEL, '全部方向');

type TokenStatus = 'all' | 'active' | 'revoked';
type HookStatus = 'all' | 'enabled' | 'disabled';
type HookDir = 'all' | 'outbound' | 'inbound';
type SearchPatch = {
  q?: string | undefined;
  tokenStatus?: TokenStatus | undefined;
  webhookStatus?: HookStatus | undefined;
  direction?: HookDir | undefined;
  view?: ListView | undefined;
};
type FilterSpec = [keyof SearchPatch, string, string, string, { value: string; label: string }[], string];
type ColSpec<T> = [
  string,
  string,
  (r: T) => ReactNode,
  string,
  string?,
  (keyof T | ((r: T) => string | number | null))?,
];
type CursorQuery = NonNullable<CC.CrudCollectionProps<unknown>['cursorFooter']>['query'] & {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
};

const mkCols = <T,>(xs: ColSpec<T>[]): DataColumn<T>[] =>
  xs.map(([id, header, cell, w, f = '', sort]) => ({
    id,
    header,
    cell,
    width: w.includes('/') ? `minmax(${w.split('/')[0]}px,${w.split('/')[1]}fr)` : `${w}px`,
    ...(f.includes('L') && { locked: true }),
    ...(f.includes('H') && { hiddenByDefault: true }),
    ...(f.includes('E') && { align: 'end' as const }),
    ...(sort && { sortValue: typeof sort === 'function' ? sort : (r: T) => r[sort] as string | number | null }),
  }));

const span = (cls: string, text: string) => <span className={cls}>{text}</span>;
const dtCell = (v: string | null) => S.trunc(formatDateTime(v), 'text-xs tabular-nums text-muted-foreground');
const hookBadge = (e: WebhookEndpoint) => (
  <StatusBadge tone={e.enabled ? 'success' : e.disabledReason ? 'danger' : 'default'}>
    {e.enabled ? '已启用' : '已停用'}
  </StatusBadge>
);
const tokenBadge = (t: ApiToken) => {
  const st = S.tokenState(t);
  return <StatusBadge tone={st.tone}>{st.label}</StatusBadge>;
};
const monoList = (items: [string, string][]) => (
  <ul className="flex flex-col gap-2">
    {items.map(([label, code]) => (
      <li key={code} className="flex items-center justify-between gap-2 text-xs">
        <span className="min-w-0 truncate text-fg">{label}</span>
        <StatusBadge tone="mono">{code}</StatusBadge>
      </li>
    ))}
  </ul>
);
const runAction = async (fn: () => Promise<unknown>, msg: string) => {
  try {
    await fn();
    toastSuccess(msg);
  } catch (err) {
    toastError(err);
  }
};

type SharedTabProps = {
  canManage: boolean;
  view: ListView;
  query: string;
  patch: (s: SearchPatch) => void;
  headerActions: ReactNode;
  tabsList: ReactNode;
  onCreate: () => void;
};

function IntegrationTab<T extends { id: string; name: string }>(
  p: SharedTabProps & {
    queryRes: CursorQuery;
    allRows: T[];
    rows: T[];
    cols: ColSpec<T>[];
    badge: (r: T) => ReactNode;
    meta: [string, string, string, string, string, string, string, string, string];
    filterSpecs: FilterSpec[];
    canAct?: (r: T) => boolean;
    menuItems: (r: T) => (RowActionItem | false | null | undefined)[];
    inspector: Omit<DetailInspectorProps<T>, 'item' | 'onClose' | 'triggerRef'>;
    confirm: CC.CrudCollectionProps<T>['confirm'];
    inspectorRef?: ReturnType<typeof useInspector<T>>;
  },
) {
  const rowMenu = CC.useRowActionsMenu<T>();
  const ownInsp = useInspector<T>();
  const insp = p.inspectorRef ?? ownInsp;
  const [tableLabel, storageKey, searchPlaceholder, countLabel, eTitle, eDesc, eBtn, fTitle, errTitle] = p.meta;
  const chips = [
    ...CC.mkChip('q', '关键词', p.query.trim() || false, () => p.patch({ q: undefined })),
    ...p.filterSpecs.flatMap(([k, val, , chip, o]) =>
      CC.mkChip(k, chip, val !== 'all' && (o.find((x) => x.value === val)?.label ?? val), () =>
        p.patch({ [k]: undefined }),
      ),
    ),
  ];
  const hasFilters = chips.length > 0;
  const clearFilters = () =>
    p.patch({ q: undefined, ...Object.fromEntries(p.filterSpecs.map(([k]) => [k, undefined])) });
  q.useDrainPages({ ...p.queryRes, hasNextPage: hasFilters && p.queryRes.hasNextPage });
  const draining = hasFilters && p.queryRes.hasNextPage && !p.queryRes.isFetchNextPageError;
  const inspected = insp.item ? (p.allRows.find((r) => r.id === insp.item?.id) ?? insp.item) : null;
  const actCol: ColSpec<T>[] = p.canManage
    ? [
        [
          'actions',
          '操作',
          (r) =>
            p.canAct && !p.canAct(r) ? null : (
              <CC.RowActionTrigger menu={rowMenu} row={r} label={`更多操作 ${r.name}`} />
            ),
          '72',
          'E',
        ],
      ]
    : [];

  return (
    <CC.CrudCollection
      title="集成"
      headerActions={p.headerActions}
      leadingFilters={p.tabsList}
      rowKey={(r) => r.id}
      rowLabel={(r) => r.name}
      rows={p.rows}
      columns={mkCols<T>([...p.cols, ...actCol])}
      tableLabel={tableLabel}
      storageKey={storageKey}
      view={p.view}
      onViewChange={(view) => p.patch({ view })}
      search={p.query}
      onSearchChange={(v) => p.patch({ q: v || undefined })}
      searchPlaceholder={searchPlaceholder}
      filters={p.filterSpecs.map(([k, val, lbl, , o, cls]) => (
        <FilterSelect
          key={k}
          value={val}
          onValueChange={(v) => p.patch({ [k]: v === 'all' ? undefined : v })}
          options={o}
          label={lbl}
          className={cls}
        />
      ))}
      filterChips={chips}
      onClearFilters={clearFilters}
      count={p.rows.length}
      countLabel={countLabel}
      countPartial={Boolean(p.queryRes.hasNextPage)}
      status={
        p.queryRes.isPending || (draining && !p.rows.length) ? 'pending' : p.queryRes.isError ? 'error' : 'success'
      }
      error={p.queryRes.error}
      onRetry={() => void p.queryRes.refetch()}
      onRowClick={insp.open}
      card={{ badge: p.badge }}
      empty={{
        variant: 'stage',
        scale: 'section',
        specimen: 'integrations',
        title: eTitle,
        description: eDesc,
        action: p.canManage ? (
          <Button onClick={p.onCreate}>
            <I.Plus data-icon="inline-start" aria-hidden="true" /> {eBtn}
          </Button>
        ) : undefined,
        footer: p.canManage ? undefined : '当前账户没有管理集成的权限。',
      }}
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: fTitle,
        action: (
          <Button variant="outline" size="sm" onClick={clearFilters}>
            清除全部筛选
          </Button>
        ),
      }}
      cursorFooter={{
        className: 'pt-2',
        query: p.queryRes,
        autoDrain: hasFilters,
        errorVariant: 'note',
        errorTitle: errTitle,
      }}
      inspector={{ ...p.inspector, item: inspected, onClose: insp.close, triggerRef: insp.triggerRef }}
      confirm={p.confirm}
      extra={<CC.RowActionsMenu menu={rowMenu} items={p.menuItems} />}
    />
  );
}

export function IntegrationsPage() {
  const canManage = can(useQuery(q.meQuery).data, 'integrations.manage');
  const s = useSearch({ from: '/_shell/integrations' });
  const navigate = useNavigate({ from: '/integrations' });
  const tab = s.tab ?? 'tokens';
  const [optTab, commitTab] = useOptimisticValue(tab);
  const [creating, setCreating] = useState<'token' | 'webhook' | null>(null);
  const [rotating, setRotating] = useState<RotateTarget | null>(null);
  const doc = useInspector<true>();
  const patch = (next: SearchPatch) => navigate({ to: '/integrations', search: { ...s, ...next }, replace: true });
  const isTok = optTab === 'tokens';

  const tabsList = (
    <Tabs.TabsList variant="line" aria-label="集成分区">
      {TABS.map(([v, label]) => (
        <Tabs.TabsTrigger key={v} value={v}>
          {label}
        </Tabs.TabsTrigger>
      ))}
    </Tabs.TabsList>
  );
  const headerActions = (
    <>
      {isTok ? (
        <a href="/api/v1/docs" target="_blank" rel="noreferrer" className={buttonVariants({ variant: 'outline' })}>
          <I.ExternalLink data-icon="inline-start" aria-hidden="true" /> 开放 API 文档
        </a>
      ) : (
        <Button variant="outline" onClick={(e) => doc.open(true, e.currentTarget)}>
          <I.BookOpen data-icon="inline-start" aria-hidden="true" /> 签名协议
        </Button>
      )}
      {canManage && (
        <Button onClick={() => setCreating(isTok ? 'token' : 'webhook')}>
          <I.Plus data-icon="inline-start" aria-hidden="true" /> {isTok ? '新建令牌' : '新建 Webhook'}
        </Button>
      )}
    </>
  );
  const shared: SharedTabProps = {
    canManage,
    view: s.view ?? 'cards',
    query: tab === optTab ? (s.q ?? '') : '',
    patch,
    headerActions,
    tabsList,
    onCreate: () => setCreating(isTok ? 'token' : 'webhook'),
  };

  return (
    <Tabs.Tabs
      value={optTab}
      onValueChange={(next, d) => {
        if (next === optTab || !TABS.some(([v]) => v === next)) return d.cancel();
        const nt = next as (typeof TABS)[number][0];
        commitTab(nt, () =>
          navigate({ to: '/integrations', search: { tab: nt, ...(s.view ? { view: s.view } : {}) }, replace: true }),
        );
      }}
      className="h-full min-h-0 flex-1"
    >
      {isTok ? (
        <TokensTab
          {...shared}
          status={s.tokenStatus ?? 'all'}
          onRotate={(item) => setRotating({ kind: 'token', item })}
        />
      ) : (
        <WebhooksTab
          {...shared}
          direction={s.direction ?? 'all'}
          status={s.webhookStatus ?? 'all'}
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

function TokensTab(p: SharedTabProps & { status: TokenStatus; onRotate: (t: ApiToken) => void }) {
  const [tokens, agents, revoke] = [q.useApiTokens(), q.useAgents(), q.useRevokeApiToken()];
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const allRows = useMemo(() => tokens.data ?? [], [tokens.data]);
  const agentNameById = useMemo(() => new Map((agents.data ?? []).map((a) => [a.id, a.name])), [agents.data]);
  const term = p.query.trim().toLowerCase();

  const now = tokens.dataUpdatedAt;
  const rows = useMemo(
    () =>
      allRows.filter((t) => {
        const active = !t.revokedAt && !(t.expiresAt && now > 0 && Date.parse(t.expiresAt) <= now);
        if ((p.status === 'active' && !active) || (p.status === 'revoked' && !t.revokedAt)) return false;
        return (
          !term ||
          [t.name, t.tokenPrefix, t.id].some((v) => v.toLowerCase().includes(term)) ||
          t.scopes.some((sc) => sc.toLowerCase().includes(term) || S.SCOPE_LABEL[sc].toLowerCase().includes(term))
        );
      }),
    [allRows, now, p.status, term],
  );
  const scopesText = (t: ApiToken) => t.scopes.map((sc) => S.SCOPE_LABEL[sc]).join('、');

  return (
    <IntegrationTab
      {...p}
      queryRes={tokens}
      allRows={allRows}
      rows={rows}
      badge={tokenBadge}
      meta={[
        'API 令牌',
        'pace.integrations.tokens-columns',
        '搜索名称、前缀或权限…',
        '个令牌',
        '新建开放 API 令牌',
        '通过 Authorization: Bearer 从外部系统安全调用 PACE。',
        '新建令牌',
        '没有符合条件的 API 令牌',
        '更多令牌没有加载出来',
      ]}
      filterSpecs={[['tokenStatus', p.status, '按令牌状态筛选', '状态', TOKEN_STATUS_OPTS, 'w-32']]}
      canAct={(t) => !t.revokedAt}
      cols={[
        ['name', '名称', (t) => S.trunc(t.name, 'font-medium text-fg'), '160/1.2', 'L', 'name'],
        [
          'prefix',
          '前缀',
          (t) => S.trunc(`${t.tokenPrefix}…`, 'font-mono text-xs text-muted-foreground'),
          '124',
          '',
          'tokenPrefix',
        ],
        ['scopes', '权限范围', (t) => S.trunc(scopesText(t)), '160/1.1', '', scopesText],
        [
          'concurrency',
          '并发上限',
          (t) => S.trunc(t.maxConcurrentRuns === null ? '不限' : `${t.maxConcurrentRuns} 并发`, 'text-xs tabular-nums'),
          '96',
          'H',
          (t) => t.maxConcurrentRuns ?? 0,
        ],
        [
          'expiresAt',
          '过期时间',
          (t) => S.trunc(S.fmtExpiry(t.expiresAt), 'text-xs tabular-nums text-muted-foreground'),
          '132',
          '',
          'expiresAt',
        ],
        ['lastUsedAt', '最近使用', (t) => dtCell(t.lastUsedAt), '132', '', 'lastUsedAt'],
        ['status', '状态', tokenBadge, '92', '', (t) => S.tokenState(t).rank],
      ]}
      inspector={{
        title: (t) => t.name,
        eyebrow: (t) => (
          <>
            {tokenBadge(t)}
            {S.isGraceActive(t.previousTokenExpiresAt) && <StatusBadge tone="warn">轮换宽限中</StatusBadge>}
          </>
        ),
        description: (t) => `创建于 ${formatDateTime(t.createdAt)}`,
        footer: (t) =>
          p.canManage && !t.revokedAt ? (
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => p.onRotate(t)}>
                <I.KeyRound data-icon="inline-start" aria-hidden="true" /> 轮换令牌
              </Button>
              <Button variant="destructive" size="sm" onClick={() => setRevoking(t)}>
                撤销令牌
              </Button>
            </div>
          ) : undefined,
        sections: (t) => [
          {
            title: '基本信息',
            rows: S.rowsOf([
              ['令牌 ID', S.copyInline(t.id, '复制令牌 ID'), true],
              ['前缀', `${t.tokenPrefix}…`, true],
              ['请求头', 'Authorization: Bearer <token>', true],
              ['并发运行上限', t.maxConcurrentRuns === null ? '不限' : `${t.maxConcurrentRuns} 个并发`],
              S.isGraceActive(t.previousTokenExpiresAt) && [
                '轮换宽限期',
                span('text-warning', `旧令牌有效至 ${formatDateTime(t.previousTokenExpiresAt)}`),
              ],
              ['过期时间', S.fmtExpiry(t.expiresAt)],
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
              ) : !t.allowedAgentIds.length ? (
                <p className="text-xs text-muted-foreground">无授权专家（空列表，不可调用任何专家）。</p>
              ) : (
                monoList(t.allowedAgentIds.map((id) => [agentNameById.get(id) ?? id, id]))
              ),
          },
          { title: '权限范围', content: monoList(t.scopes.map((sc) => [S.SCOPE_LABEL[sc], sc])) },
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
        revoking && {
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
      }
      menuItems={(t) =>
        p.canManage && !t.revokedAt
          ? [
              { label: '轮换令牌', icon: I.KeyRound, onSelect: () => p.onRotate(t) },
              {
                label: '撤销令牌',
                icon: I.ShieldOff,
                danger: true,
                separatorBefore: true,
                onSelect: () => setRevoking(t),
              },
            ]
          : []
      }
    />
  );
}

function WebhooksTab(
  p: SharedTabProps & {
    direction: HookDir;
    status: HookStatus;
    onOpenDoc: (el?: HTMLElement | null) => void;
    onRotate: (e: WebhookEndpoint) => void;
  },
) {
  const [endpoints, remove, update, testEndpoint] = [
    q.useWebhookEndpoints(),
    q.useRemoveWebhookEndpoint(),
    q.useUpdateWebhookEndpoint(),
    q.useTestWebhookEndpoint(),
  ];
  const [deleting, setDeleting] = useState<WebhookEndpoint | null>(null);
  const insp = useInspector<WebhookEndpoint>();
  const allRows = useMemo(() => endpoints.data ?? [], [endpoints.data]);
  const term = p.query.trim().toLowerCase();
  const testing = (id: string) => testEndpoint.isPending && testEndpoint.variables === id;
  const toggling = (id: string) => update.isPending && update.variables?.id === id;

  const rows = useMemo(
    () =>
      allRows.filter((e) => {
        if (
          (p.direction !== 'all' && e.direction !== p.direction) ||
          (p.status === 'enabled' && !e.enabled) ||
          (p.status === 'disabled' && e.enabled)
        )
          return false;
        return (
          !term ||
          [e.name, e.id, e.url ?? '', e.agentName ?? '', e.agentId ?? '', S.inPath(e.id)].some((v) =>
            v.toLowerCase().includes(term),
          ) ||
          e.events.some((ev) => ev.toLowerCase().includes(term) || S.EVENT_LABEL[ev].toLowerCase().includes(term))
        );
      }),
    [allRows, p.direction, p.status, term],
  );
  const renderTarget = (e: WebhookEndpoint) => {
    const isIn = e.direction === 'inbound';
    const url = isIn ? S.inUrl(e.id) : e.url;
    return (
      <div className="flex min-w-0 items-center gap-1.5">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {isIn && S.trunc(e.agentName ?? e.agentId ?? '—', 'text-fg')}
          <code className="block truncate font-mono text-xs text-muted-foreground" title={url ?? undefined}>
            {isIn ? `POST ${S.inPath(e.id)}` : (e.url ?? '—')}
          </code>
        </div>
        {url && <CopyButton value={url} label={`复制${isIn ? '入站' : '目标'} URL ${e.name}`} className="shrink-0" />}
      </div>
    );
  };

  return (
    <IntegrationTab
      {...p}
      inspectorRef={insp}
      queryRes={endpoints}
      allRows={allRows}
      rows={rows}
      badge={hookBadge}
      meta={[
        'Webhook 端点',
        'pace.integrations.webhooks-columns',
        '搜索名称、URL 或专家…',
        '个端点',
        '配置 Webhook 端点',
        '接收外部签名触发，或将运行事件实时推送到你的服务。',
        '新建 Webhook',
        '没有符合条件的 Webhook 端点',
        '更多端点没有加载出来',
      ]}
      filterSpecs={[
        ['direction', p.direction, '按方向筛选', '方向', HOOK_DIR_OPTS, 'w-28'],
        ['webhookStatus', p.status, '按端点状态筛选', '状态', HOOK_STATUS_OPTS, 'w-28'],
      ]}
      cols={[
        ['name', '名称', (e) => S.trunc(e.name, 'font-medium text-fg'), '150/1', 'L', 'name'],
        ['direction', '方向', (e) => S.DIR_LABEL[e.direction], '76', '', (e) => S.DIR_LABEL[e.direction]],
        [
          'target',
          '目标',
          renderTarget,
          '220/1.6',
          '',
          (e) => (e.direction === 'inbound' ? (e.agentName ?? e.agentId ?? e.id) : (e.url ?? '')),
        ],
        ['events', '订阅事件', (e) => S.trunc(S.hookEvents(e)), '150/1.1', '', S.hookEvents],
        ['updatedAt', '更新时间', (e) => dtCell(e.updatedAt), '128', 'H', 'updatedAt'],
        ['status', '状态', hookBadge, '80', '', (e) => (e.enabled ? 0 : 1)],
      ]}
      inspector={{
        title: (e) => e.name,
        eyebrow: (e) => (
          <>
            {hookBadge(e)}
            <StatusBadge tone="outline">{S.DIR_LABEL[e.direction]}</StatusBadge>
            {S.isGraceActive(e.previousSecretExpiresAt) && <StatusBadge tone="warn">密钥轮换中</StatusBadge>}
          </>
        ),
        description: (e) => `更新于 ${formatDateTime(e.updatedAt)}`,
        footer: (e) => {
          const btns = [
            e.direction === 'inbound' && {
              label: '查看签名协议',
              onClick: () => {
                const el = insp.triggerRef.current;
                insp.close();
                p.onOpenDoc(el);
              },
            },
            p.canManage &&
              e.direction === 'outbound' && {
                label: '发送测试事件',
                Icon: I.Send,
                disabled: !e.enabled || testing(e.id),
                busy: testing(e.id),
                onClick: () => void runAction(() => testEndpoint.mutateAsync(e.id), '测试事件已入队投递'),
              },
            p.canManage &&
              !e.enabled && {
                label: '重新启用',
                Icon: I.CirclePlay,
                disabled: toggling(e.id),
                busy: toggling(e.id),
                onClick: () =>
                  void runAction(() => update.mutateAsync({ id: e.id, patch: { enabled: true } }), `已启用 ${e.name}`),
              },
            p.canManage && { label: '轮换密钥', Icon: I.KeyRound, onClick: () => p.onRotate(e) },
            p.canManage && { label: '删除端点', variant: 'destructive' as const, onClick: () => setDeleting(e) },
          ].filter((x): x is Exclude<typeof x, false> => Boolean(x));
          return btns.length ? (
            <div className="flex flex-wrap justify-end gap-2">
              {btns.map(({ label, Icon, variant, disabled, busy, onClick }) => (
                <Button
                  key={label}
                  variant={variant ?? 'outline'}
                  size="sm"
                  disabled={Boolean(disabled)}
                  aria-busy={busy}
                  onClick={onClick}
                >
                  {Icon && <Icon data-icon="inline-start" aria-hidden="true" />} {label}
                </Button>
              ))}
            </div>
          ) : undefined;
        },
        sections: (e) => {
          const isIn = e.direction === 'inbound';
          return [
            {
              title: '端点配置',
              rows: S.rowsOf([
                ['端点 ID', S.copyInline(e.id, '复制端点 ID'), true],
                ['方向', S.DIR_LABEL[e.direction]],
                isIn && ['目标专家', e.agentName ?? e.agentId ?? '—'],
                isIn && ['入站 URL', S.copyInline(S.inUrl(e.id), '复制入站 URL'), true],
                isIn && ['请求方法', 'POST', true],
                !isIn && ['目标 URL', e.url ? S.copyInline(e.url, '复制目标 URL') : '—', true],
                !isIn && [
                  '连续失败次数',
                  span(
                    e.consecutiveFailures > 0 ? 'text-danger tabular-nums' : 'tabular-nums',
                    `${e.consecutiveFailures} 次`,
                  ),
                ],
                e.disabledReason && ['自动停用原因', span('text-danger', e.disabledReason)],
                S.isGraceActive(e.previousSecretExpiresAt) && [
                  '密钥轮换宽限期',
                  span('text-warning', `旧密钥有效至 ${formatDateTime(e.previousSecretExpiresAt)}`),
                ],
                ['创建时间', formatDateTime(e.createdAt)],
                ['更新时间', formatDateTime(e.updatedAt)],
              ]),
            },
            {
              title: '订阅事件',
              content: isIn ? (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  入站端点收到合法签名请求后自动触发绑定专家运行。
                </p>
              ) : e.events.length ? (
                monoList(e.events.map((ev) => [S.EVENT_LABEL[ev], ev]))
              ) : (
                <p className="text-xs text-muted-foreground">未订阅事件</p>
              ),
            },
            {
              title: '签名与请求头',
              rows: S.rowsOf([
                ['Agentport-Signature', 't=<unix_sec>,v1=<hex>（HMAC-SHA256(secret, t.rawBody)）', true],
                isIn && ['Idempotency-Key', '可选，如提供须与 body.eventId 一致'],
                isIn && ['Idempotency-Replayed', '命中幂等重放时响应头返回 true'],
                isIn && ['metadata', '可选键值对象，透传至 Run 与出站事件'],
                !isIn && ['Event 信封', 'id / object("event") / type / apiVersion / createdAt / data', true],
                !isIn && ['X-Agentport-Delivery', '投递记录 ID（幂等去重参考）', true],
              ]),
            },
            ...(!isIn
              ? [{ title: '投递记录', content: <WebhookDeliveriesSection endpoint={e} canManage={p.canManage} /> }]
              : []),
          ];
        },
      }}
      confirm={
        deleting && {
          open: true,
          title: '删除端点',
          description: `删除「${deleting.name}」后，该端点上的调用与推送立即停止。`,
          onClose: () => setDeleting(null),
          onConfirm: async () => {
            const id = deleting.id;
            await remove.mutateAsync(id);
            toastSuccess('端点已删除');
            if (insp.item?.id === id) insp.close();
          },
        }
      }
      menuItems={(e) =>
        p.canManage
          ? [
              e.direction === 'outbound' && {
                label: '发送测试事件',
                icon: I.Send,
                disabled: !e.enabled || testing(e.id),
                onSelect: () => void runAction(() => testEndpoint.mutateAsync(e.id), '测试事件已入队投递'),
              },
              {
                label: e.enabled ? '停用端点' : '启用端点',
                icon: e.enabled ? I.CirclePause : I.CirclePlay,
                disabled: toggling(e.id),
                onSelect: () =>
                  void runAction(
                    () => update.mutateAsync({ id: e.id, patch: { enabled: !e.enabled } }),
                    e.enabled ? `已停用 ${e.name}` : `已启用 ${e.name}`,
                  ),
              },
              { label: '轮换密钥', icon: I.KeyRound, onSelect: () => p.onRotate(e) },
              {
                label: '删除端点',
                icon: I.Trash2,
                danger: true,
                separatorBefore: true,
                onSelect: () => setDeleting(e),
              },
            ]
          : []
      }
    />
  );
}
