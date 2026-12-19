import type { ModelProvider } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { type ComponentProps, type ReactNode, useState } from 'react';

import { ConfirmDialog } from '../components/confirm-dialog.js';
import { CopyButton } from '../components/copy-button.js';
import * as CC from '../components/crud-collection.js';
import { DataTable } from '../components/data-table.js';
import { DetailInspector, type InspectorSectionSpec, useInspector } from '../components/detail-inspector.js';
import { FilterSelect } from '../components/filter-select.js';
import { KnowledgeProfilesManager } from '../components/knowledge/knowledge-profiles.js';
import { FailoverStatusCard } from '../components/models/failover-status-card.js';
import { ModelDebugDrawer } from '../components/models/model-debug-drawer.js';
import { ProviderDialog } from '../components/models/provider-dialog.js';
import { Page, PageBody, PageHeader, PageToolbar, PageTopbar } from '../components/page.js';
import { type RecordRow, RecordRows } from '../components/record-rows.js';
import { SearchInput } from '../components/search-input.js';
import { ActiveFilterChips, EmptyState, ErrorState, LoadingState } from '../components/states.js';
import { StatusBadge } from '../components/status-badge.js';
import { Button } from '../components/ui/button.js';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '../components/ui/card.js';
import { defined } from '../components/ui/part-class.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs.js';
import { type ListView, ViewToggle } from '../components/view-toggle.js';
import { can } from '../lib/access.js';
import { useTriggerFocus } from '../lib/dialog-guard.js';
import * as fmt from '../lib/format.js';
import * as Q from '../lib/queries.js';
import { toastError, toastSuccess } from '../lib/toast.js';
import { mkCols } from './_shared-columns.js';

type MP = ModelProvider;
type ModelsTab = 'providers' | 'knowledge';

const {
  formatCost: cost,
  formatDateTime: dt,
  formatDuration: dur,
  formatPercent: pct,
  formatRelative: rel,
  formatTokens: tok,
} = fmt;
const HLTH = { unknown: ['未检测', 'default'], healthy: ['正常', 'success'], unhealthy: ['异常', 'danger'] } as const;
const STATUS_OPTS = CC.toOpts({ enabled: '已启用', disabled: '已停用' }, '全部状态');
const INTERACTIVE_SEL = 'button,a,input,select,textarea,[role="menuitem"]';
const cap = (ms: readonly string[]) => {
  const e = ms.some((m) => /embed/i.test(m));
  return ms.some((m) => !/embed/i.test(m)) && e ? '对话 · 向量' : e ? '向量' : '对话';
};
const host = (v: string) => (URL.canParse(v) ? new URL(v).host : v);
const rec = (xs: ([string, ReactNode, boolean?] | false)[]): RecordRow[] =>
  xs
    .filter((x): x is [string, ReactNode, boolean?] => Boolean(x))
    .map(([label, value, mono]) => ({ label, value, ...(mono ? { mono } : {}) }));
const trunc = (v: string, mono?: boolean) => (
  <span
    className={`block min-w-0 truncate text-xs text-muted-foreground${mono ? ' font-mono' : ''}`}
    title={v === '—' ? undefined : v}
  >
    {v}
  </span>
);
const On = ({ on }: { on: boolean }) => (
  <StatusBadge tone={on ? 'success' : 'default'} className="shrink-0">
    {on ? '已启用' : '已停用'}
  </StatusBadge>
);
const Hlth = ({ s }: { s: MP['health']['state'] }) => <StatusBadge tone={HLTH[s][1]}>{HLTH[s][0]}</StatusBadge>;
const SmBtn = ({ label, ...p }: { label?: string } & ComponentProps<typeof Button>) => (
  <Button size="sm" {...defined({ 'aria-label': label })} {...p} />
);

const nameCell = (p: MP) => (
  <div className="flex min-w-0 items-center gap-2">
    <span className="min-w-0 truncate font-medium text-fg" title={p.name}>
      {p.name}
    </span>
    <On on={p.enabled} />
  </div>
);
const capCell = (p: MP) => (
  <span className="inline-flex min-w-0 items-center gap-1.5 text-xs">
    <span className="truncate text-fg">{cap(p.models)}</span>
    <span className="shrink-0 font-mono text-muted-foreground">{p.models.length} 个模型</span>
  </span>
);
const usageCell = (p: MP) => (
  <span
    className="block truncate tabular-nums text-fg"
    title={`${p.usage.requests} 次请求 · ${tok(p.usage.inputTokens)} 输入 / ${tok(p.usage.outputTokens)} 输出`}
  >
    {cost(p.usage.costUsd)}
  </span>
);

const STATIC_COLS = mkCols<MP>([
  ['name', '名称', nameCell, '180/1.5', 'L', (p) => p.name],
  ['capability', '能力/类型', capCell, '140/1', '', (p) => p.models.length],
  ['priority', '优先级', (p) => p.priority, '84', 'N', (p) => p.priority],
  [
    'monthlyBudget',
    '月预算',
    (p) =>
      p.monthlyBudgetUsd === null ? <span className="text-muted-foreground">未设预算</span> : cost(p.monthlyBudgetUsd),
    '108',
    'N',
    (p) => p.monthlyBudgetUsd,
  ],
  ['usage', '本月用量', usageCell, '116', 'N', (p) => p.usage.costUsd],
  ['baseUrl', '端点地址', (p) => trunc(host(p.baseUrl), true), '160/1', 'H', (p) => host(p.baseUrl)],
  ['models', '支持模型', (p) => trunc(p.models.join(', ') || '—', true), '180/1.2', 'H'],
  ['health', '健康状态', (p) => <Hlth s={p.health.state} />, '104', 'H', (p) => p.health.state],
  ['lastError', '最近错误', (p) => trunc(p.lastError ?? '—'), '160/1', 'H'],
  [
    'credential',
    '凭证状态',
    (p) => trunc(p.hasCredential ? '已配置' : '未配置'),
    '92',
    'H',
    (p) => (p.hasCredential ? '已配置' : '未配置'),
  ],
  ['requests', '本月请求', (p) => p.usage.requests, '92', 'HN', (p) => p.usage.requests],
  ['updatedAt', '更新时间', (p) => trunc(rel(p.updatedAt)), '108', 'H', (p) => p.updatedAt],
]);

function providerSections(p: MP): InspectorSectionSpec[] {
  const b = p.monthlyBudgetUsd;
  const ratio = b && b > 0 ? p.usage.costUsd / b : null;
  const endpoint = (
    <span className="inline-flex min-w-0 items-start justify-end gap-1.5">
      <span className="min-w-0 break-all font-mono text-xs">{p.baseUrl}</span>
      <CopyButton value={p.baseUrl} label="复制端点地址" className="-my-1 -mr-1.5 shrink-0" />
    </span>
  );
  return [
    {
      title: '基本配置',
      rows: rec([
        ['状态', <On key="on" on={p.enabled} />],
        ['优先级', p.priority, true],
        ['能力/类型', cap(p.models)],
        ['协议', p.protocol, true],
        ['端点地址', endpoint],
        ['凭证', p.hasCredential ? '已配置' : '未配置'],
        ['更新时间', `${dt(p.updatedAt)} · ${rel(p.updatedAt)}`],
      ]),
    },
    {
      title: '支持模型',
      badge: <span className="font-mono text-xs text-muted-foreground">共 {p.models.length} 个</span>,
      content: p.models.length ? (
        <div className="flex flex-wrap items-center gap-1">
          {p.models.map((m) => (
            <StatusBadge key={m} tone="mono" title={m} className="max-w-full">
              <span className="truncate">{m}</span>
            </StatusBadge>
          ))}
        </div>
      ) : (
        <span className="text-xs text-muted-foreground">未配置模型</span>
      ),
    },
    {
      title: '月预算与本月用量',
      rows: rec([
        ['本月费用', cost(p.usage.costUsd), true],
        ['月预算', b === null ? '未设预算' : cost(b), b !== null],
        ratio !== null && ['预算使用率', pct(ratio), true],
        ['告警阈值', pct(p.alertRatio), true],
        ['本月请求', p.usage.requests, true],
        ['本月 Token', `${tok(p.usage.inputTokens)} 输入 / ${tok(p.usage.outputTokens)} 输出`, true],
      ]),
    },
    {
      title: '连通与诊断',
      badge: <Hlth s={p.health.state} />,
      rows: rec([
        ['最近检测', dt(p.health.checkedAt), true],
        ['检测延迟', dur(p.health.latencyMs), true],
        ['检测信息', p.health.message ?? '—'],
        ['最近成功', dt(p.lastSuccessAt), true],
        ['最近错误时间', dt(p.lastErrorAt), true],
      ]),
      content: p.lastError ? (
        <div role="alert" className="flex items-start gap-2.5 rounded-item border border-line bg-danger-soft p-3">
          <I.CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium text-fg">最近错误</div>
            <pre className="mt-1 whitespace-pre-wrap break-all font-mono text-xs text-muted-foreground">
              {p.lastError}
            </pre>
          </div>
          <CopyButton value={p.lastError} label="复制错误信息" />
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">暂无最近错误记录。</p>
      ),
    },
  ];
}

function readInitialTab(searchStr: string, hash: string): ModelsTab {
  if (hash.replace(/^#/, '') === 'knowledge') return 'knowledge';
  if (new URLSearchParams(searchStr).get('tab') === 'knowledge') return 'knowledge';
  return 'providers';
}

export function ModelsPage() {
  const location = useLocation();
  const search = useSearch({ from: '/_shell/models' });
  const navigate = useNavigate({ from: '/models' });
  const me = useQuery(Q.meQuery);
  const canManage = can(me.data, 'models.manage');
  const canManageKbModels = can(me.data, 'knowledge.models.manage');

  const [tab, setTab] = useState<ModelsTab>(() => readInitialTab(location.searchStr, location.hash));
  const [prevLocKey, setPrevLocKey] = useState(() => `${location.searchStr}#${location.hash}`);
  const locKey = `${location.searchStr}#${location.hash}`;
  if (locKey !== prevLocKey) {
    setPrevLocKey(locKey);
    const derived = readInitialTab(location.searchStr, location.hash);
    if (derived === 'knowledge' && tab !== 'knowledge') setTab('knowledge');
  }

  const [providers, remove, test, update] = [
    Q.useModelProviders(),
    Q.useDeleteModelProvider(),
    Q.useTestModelProvider(),
    Q.useUpdateModelProvider(),
  ];
  const [rowMenu, insp] = [CC.useRowActionsMenu<MP>(), useInspector<MP>()];
  const [dialog, setDialog] = useState<'create' | MP | null>(null);
  const [debugging, setDebugging] = useState<MP | null>(null);
  const [deleting, setDeleting] = useState<MP | null>(null);
  const [menuFocus, dialogFocus, debugFocus, delFocus] = [
    useTriggerFocus(),
    useTriggerFocus(),
    useTriggerFocus(),
    useTriggerFocus(),
  ];

  const rows = providers.data ?? [];
  const trimmedQ = (search.q ?? '').trim();
  const q = trimmedQ.toLowerCase();
  const status = search.status ?? 'all';
  const view: ListView = search.view ?? 'cards';
  const patch = (p: Partial<typeof search>, replace = true) =>
    void navigate({ to: '/models', search: { ...search, ...p }, replace });
  const clear = () => void navigate({ to: '/models', search: search.view ? { view: search.view } : {}, replace: true });
  const filtered = rows.filter(
    (p) =>
      (status === 'all' || (status === 'enabled' ? p.enabled : !p.enabled)) &&
      (!q ||
        p.name.toLowerCase().includes(q) ||
        p.baseUrl.toLowerCase().includes(q) ||
        p.models.some((m) => m.toLowerCase().includes(q))),
  );
  const chips = [
    ...CC.mkChip('q', '关键词', trimmedQ, () => patch({ q: undefined })),
    ...CC.mkChip('status', '状态', status !== 'all' && (status === 'enabled' ? '已启用' : '已停用'), () =>
      patch({ status: undefined }),
    ),
  ];
  const hasFilters = Boolean(trimmedQ || chips.length > 0);
  const inspected = insp.item ? (rows.find((p) => p.id === insp.item?.id) ?? null) : null;
  const totalCost = rows.reduce((s, p) => s + p.usage.costUsd, 0);
  const budgets = rows.flatMap((p) => (p.monthlyBudgetUsd === null ? [] : [p.monthlyBudgetUsd]));
  const totalBudget = budgets.reduce((s, v) => s + v, 0);
  const testing = (id: string) => test.isPending && test.variables === id;
  const toggling = (id: string) => update.isPending && update.variables?.id === id;

  const runTest = (p: MP) =>
    test.mutate(p.id, {
      onSuccess: (r) =>
        r.ok
          ? toastSuccess(`连接正常${r.latencyMs === null ? '' : ` · ${r.latencyMs} ms`}`)
          : toastError(new Error(r.message)),
      onError: toastError,
    });
  const toggleOn = (p: MP) =>
    update.mutate(
      { id: p.id, input: { enabled: !p.enabled } },
      { onSuccess: () => toastSuccess(`${p.enabled ? '已停用' : '已启用'} ${p.name}`), onError: toastError },
    );
  const openEdit = (p: MP, ref: HTMLElement | null, close?: boolean) => {
    dialogFocus.capture(ref);
    if (close) insp.close();
    setDialog(p);
  };
  const openDebug = (p: MP, ref: HTMLElement | null, close?: boolean) => {
    debugFocus.capture(ref);
    if (close) insp.close();
    setDebugging(p);
  };
  const openDel = (p: MP, ref: HTMLElement | null, close?: boolean) => {
    delFocus.capture(ref);
    if (close) insp.close();
    setDeleting(p);
  };
  const detailBtn = (p: MP) => (
    <SmBtn variant="ghost" label={`查看供应商 ${p.name} 详情`} onClick={(e) => insp.open(p, e.currentTarget)}>
      详情
    </SmBtn>
  );
  const menuBtn = (p: MP) => (
    <CC.RowActionTrigger menu={rowMenu} row={p} label={`更多操作 ${p.name}`} onTrigger={menuFocus.capture} />
  );
  const createBtn = canManage ? (
    <Button
      onClick={(e) => {
        dialogFocus.capture(e.currentTarget);
        setDialog('create');
      }}
    >
      <I.Plus data-icon="inline-start" aria-hidden="true" /> 新建供应商
    </Button>
  ) : undefined;
  const actCol = mkCols<MP>([
    [
      'actions',
      '操作',
      (p) => (
        <div className="flex items-center justify-end gap-1">
          {canManage && (
            <SmBtn variant="ghost" label={`调试供应商 ${p.name}`} onClick={(e) => openDebug(p, e.currentTarget)}>
              调试
            </SmBtn>
          )}
          {detailBtn(p)}
          {canManage && menuBtn(p)}
        </div>
      ),
      canManage ? '164' : '84',
      'LE',
    ],
  ]);

  const cardRows = (p: MP): RecordRow[] => [
    { label: '能力/类型', value: capCell(p) },
    { label: '优先级', value: p.priority, mono: true },
    {
      label: '月预算',
      value:
        p.monthlyBudgetUsd === null ? (
          <span className="text-muted-foreground">未设预算</span>
        ) : (
          cost(p.monthlyBudgetUsd)
        ),
      mono: p.monthlyBudgetUsd !== null,
    },
    { label: '本月用量', value: usageCell(p), mono: true },
  ];

  const handleTabChange = (next: string) => {
    if (next !== 'providers' && next !== 'knowledge') return;
    setTab(next);
    void navigate({
      to: '/models',
      search,
      hash: next === 'knowledge' ? 'knowledge' : '',
      replace: true,
    });
  };

  return (
    <Page>
      <Tabs value={tab} onValueChange={handleTabChange} className="min-h-0 flex-1 gap-4">
        <PageTopbar>
          <PageHeader
            title="模型管理"
            {...defined({
              description:
                tab === 'providers' && rows.length
                  ? `本月成本 ${cost(totalCost)}${budgets.length ? ` / 预算 ${cost(totalBudget)}` : ''}`
                  : undefined,
            })}
            actions={tab === 'providers' ? createBtn : undefined}
          />
          <TabsList variant="line" bordered aria-label="模型管理分区">
            <TabsTrigger value="providers">对话模型供应商</TabsTrigger>
            <TabsTrigger value="knowledge">知识库模型配置 (Embedding / Rerank / ASR)</TabsTrigger>
          </TabsList>
          {tab === 'providers' && (
            <PageToolbar>
              <SearchInput
                label="搜索模型供应商"
                placeholder="名称、地址或模型…"
                value={search.q ?? ''}
                onChange={(v) => patch({ q: v || undefined })}
                className="w-56 min-w-0"
              />
              <FilterSelect
                value={status}
                onValueChange={(v) => patch({ status: v === 'all' ? undefined : (v as 'enabled' | 'disabled') })}
                options={STATUS_OPTS}
                label="按启用状态筛选"
                className="w-32"
              />
              <div className="ml-auto flex min-w-0 flex-wrap items-center gap-3">
                {providers.status === 'success' && (
                  <span role="status" className="text-xs text-muted-foreground">
                    共 {filtered.length} 个供应商
                  </span>
                )}
                <ViewToggle value={view} onChange={(v) => patch({ view: v === 'cards' ? undefined : v }, false)} />
              </div>
            </PageToolbar>
          )}
        </PageTopbar>

        <PageBody>
          <TabsContent value="providers" className="flex min-w-0 flex-col gap-4">
            <FailoverStatusCard enabled={tab === 'providers'} />
            {chips.length > 0 && <ActiveFilterChips filters={chips} onClearAll={clear} />}
            {providers.status === 'pending' ? (
              <LoadingState rows={4} layout={view === 'cards' ? 'cards' : 'rows'} />
            ) : providers.status === 'error' && filtered.length === 0 ? (
              <ErrorState error={providers.error} onRetry={() => void providers.refetch()} />
            ) : filtered.length === 0 ? (
              hasFilters ? (
                <EmptyState
                  variant="filter"
                  scale="section"
                  title="没有匹配的模型供应商"
                  activeFilters={chips}
                  action={
                    <SmBtn variant="outline" onClick={clear}>
                      清除全部筛选
                    </SmBtn>
                  }
                />
              ) : (
                <EmptyState
                  variant="stage"
                  scale="page"
                  specimen="models"
                  title="配置模型供应商"
                  description="接入 LLM 与向量模型端点后，专家运行与知识库检索即可生效。"
                  action={createBtn}
                  footer={canManage ? undefined : '当前账户没有管理模型供应商的权限。'}
                />
              )
            ) : view === 'cards' ? (
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] gap-4 pt-2">
                {filtered.map((p) => (
                  <li key={p.id} className="min-w-0">
                    <Card
                      hover="shadow"
                      className="h-full"
                      onClick={(e) => {
                        if (!(e.target as HTMLElement).closest(INTERACTIVE_SEL)) insp.open(p, e.currentTarget);
                      }}
                    >
                      <CardHeader>
                        <CardTitle className="min-w-0 truncate">{nameCell(p)}</CardTitle>
                      </CardHeader>
                      <CardContent>
                        <RecordRows rows={cardRows(p)} />
                      </CardContent>
                      <CardFooter>
                        <div className="ml-auto flex items-center gap-1">
                          {detailBtn(p)}
                          {canManage && (
                            <>
                              <SmBtn
                                variant="ghost"
                                label={`调试供应商 ${p.name}`}
                                onClick={(e) => openDebug(p, e.currentTarget)}
                              >
                                调试
                              </SmBtn>
                              <SmBtn
                                variant="ghost"
                                label={`测试供应商 ${p.name} 连通性`}
                                disabled={testing(p.id)}
                                onClick={() => runTest(p)}
                              >
                                测试连通
                              </SmBtn>
                              {menuBtn(p)}
                            </>
                          )}
                        </div>
                      </CardFooter>
                    </Card>
                  </li>
                ))}
              </ul>
            ) : (
              <DataTable
                rows={filtered}
                columns={[...STATIC_COLS, ...actCol]}
                rowKey={(p) => p.id}
                rowLabel={(p) => p.name}
                label="模型供应商"
                storageKey="pace.models.columns"
                onRowClick={insp.open}
              />
            )}
          </TabsContent>

          <TabsContent value="knowledge" className="flex min-w-0 flex-col gap-4">
            {canManageKbModels ? (
              <KnowledgeProfilesManager />
            ) : (
              <EmptyState
                variant="permission"
                scale="section"
                title="没有知识库模型配置权限"
                description="管理 Embedding、重排与 ASR Profile 需要 knowledge.models.manage 权限。"
              />
            )}
          </TabsContent>
        </PageBody>
      </Tabs>

      <DetailInspector
        item={inspected}
        onClose={insp.close}
        triggerRef={insp.triggerRef}
        title={(p) => p.name}
        eyebrow={(p) => <On on={p.enabled} />}
        description={(p) => `${host(p.baseUrl)} · 优先级 ${p.priority}`}
        sections={providerSections}
        footer={
          canManage
            ? (p) => (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SmBtn variant="destructive" onClick={() => openDel(p, insp.triggerRef.current, true)}>
                    <I.Trash2 data-icon="inline-start" aria-hidden="true" /> 删除
                  </SmBtn>
                  <div className="flex flex-wrap items-center gap-2">
                    <SmBtn variant="outline" disabled={toggling(p.id)} onClick={() => toggleOn(p)}>
                      {p.enabled ? '停用' : '启用'}
                    </SmBtn>
                    <SmBtn variant="outline" onClick={() => openDebug(p, insp.triggerRef.current, true)}>
                      <I.Terminal data-icon="inline-start" aria-hidden="true" /> 调试
                    </SmBtn>
                    <SmBtn variant="outline" disabled={testing(p.id)} onClick={() => runTest(p)}>
                      测试连通
                    </SmBtn>
                    <SmBtn onClick={() => openEdit(p, insp.triggerRef.current, true)}>编辑</SmBtn>
                  </div>
                </div>
              )
            : undefined
        }
      />

      <ModelDebugDrawer provider={debugging} onClose={() => setDebugging(null)} finalFocus={debugFocus.finalFocus} />

      {deleting && (
        <ConfirmDialog
          open
          title="删除模型供应商"
          finalFocus={delFocus.finalFocus}
          onClose={() => setDeleting(null)}
          description={`只有未产生请求日志、也未被运行或审批引用的供应商才能删除。如果「${deleting.name}」已有历史记录，请停用。`}
          onConfirm={async () => {
            await remove.mutateAsync(deleting.id);
            if (insp.item?.id === deleting.id) insp.close();
            toastSuccess('供应商已删除');
          }}
        />
      )}

      <CC.RowActionsMenu
        menu={rowMenu}
        items={(p) =>
          canManage
            ? [
                { label: '调试模型', icon: I.Terminal, onSelect: () => openDebug(p, menuFocus.ref.current) },
                { label: '测试连通', icon: I.Activity, disabled: testing(p.id), onSelect: () => runTest(p) },
                { label: '编辑', icon: I.Pencil, onSelect: () => openEdit(p, menuFocus.ref.current) },
                {
                  label: p.enabled ? '停用' : '启用',
                  icon: p.enabled ? I.CirclePause : I.CirclePlay,
                  disabled: toggling(p.id),
                  onSelect: () => toggleOn(p),
                },
                {
                  label: '删除',
                  icon: I.Trash2,
                  danger: true,
                  separatorBefore: true,
                  onSelect: () => openDel(p, menuFocus.ref.current),
                },
              ]
            : []
        }
      />

      {dialog && (
        <ProviderDialog
          {...defined({ provider: dialog === 'create' ? undefined : dialog })}
          triggerRef={dialogFocus.ref}
          onClose={() => setDialog(null)}
        />
      )}
    </Page>
  );
}
