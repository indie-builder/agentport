import {
  type AlertSettings,
  alertSettingsSchema,
  type CostGroupBy,
  type CostSummary,
  type HandoverChecklist,
  type HandoverTransferResult,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Activity, ArrowRight, ArrowRightLeft, Coins, Cpu, Layers, Plus } from 'lucide-react';
import { useState } from 'react';
import { Controller } from 'react-hook-form';

import { ConfirmDialog } from '../components/confirm-dialog.js';
import { DataTable } from '../components/data-table.js';
import { FilterSelect } from '../components/filter-select.js';
import { SystemSettingsSection } from '../components/governance/system-settings-section.js';
import { MetricCard, MetricGrid } from '../components/metric-card.js';
import { Page, PageBody, PageHeader, PageToolbar, PageTopbar } from '../components/page.js';
import * as St from '../components/states.js';
import { StatusBadge } from '../components/status-badge.js';
import * as Acc from '../components/ui/accordion.js';
import { Button } from '../components/ui/button.js';
import { Field, FieldError, FieldLabel } from '../components/ui/field.js';
import { defined } from '../components/ui/part-class.js';
import { Switch } from '../components/ui/switch.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs.js';
import { SegmentedToggle } from '../components/view-toggle.js';
import { can } from '../lib/access.js';
import { errorMessage } from '../lib/api.js';
import { useTriggerFocus } from '../lib/dialog-guard.js';
import { useFormBlocker } from '../lib/form.js';
import * as F from '../lib/format.js';
import * as Q from '../lib/queries.js';
import { toastSuccess } from '../lib/toast.js';
import { useOptimisticValue } from '../lib/use-optimistic-value.js';
import { useZodForm } from '../lib/use-zod-form.js';
import { type GovernanceTab, parseGovernanceTab } from '../routes/-search.js';
import { mkCols } from './_shared-columns.js';
import { AccountCombobox, BudgetsSection, NumInput } from './governance/budgets.js';
import { DepartmentsSection } from './governance/depts.js';
import { GrantsSection } from './governance/grants.js';

type ActiveGovernanceTab = GovernanceTab | 'system';

const TABS: readonly [ActiveGovernanceTab, string][] = [
  ['cost', '成本'],
  ['budgets', '预算'],
  ['departments', '部门'],
  ['grants', '授权'],
  ['handover', '交接'],
  ['alerts', '告警'],
  ['system', '系统设置'],
];
const COST_GROUPS: readonly { value: CostGroupBy; label: string }[] = [
  { value: 'user', label: '按人' },
  { value: 'department', label: '按部门' },
  { value: 'model', label: '按模型' },
];
const WINDOW_OPTS = ([7, 30, 90] as const).map((v) => ({ value: String(v), label: `${v} 天` }));
const GROUP_LABEL: Record<CostGroupBy, string> = { user: '用户', department: '部门', model: '模型' };
const HANDOVER_GROUPS: readonly [keyof HandoverChecklist['items'], string][] = [
  ['agents', '专家'],
  ['knowledgeBases', '知识库'],
  ['dataDomains', '数据域'],
  ['skills', '技能'],
  ['servers', '连接器'],
  ['plugins', '插件'],
  ['runtimeEnvironments', '运行环境'],
  ['schedules', '定时任务'],
];
const ACCT_STATUS = {
  active: ['启用', 'success'],
  deleted: ['已删除', 'danger'],
  disabled: ['停用', 'default'],
} as const;

type CostRow = CostSummary['groups'][number];

function CostSection({ days, groupBy }: { days: 7 | 30 | 90; groupBy: CostGroupBy }) {
  const summary = Q.useCostSummary(days, groupBy);
  if (summary.isPending) return <St.LoadingState rows={4} />;
  if (summary.isError) return <St.ErrorState error={summary.error} onRetry={() => void summary.refetch()} />;
  const groups = summary.data?.groups ?? [];
  const t = groups.reduce(
    (a, g) => ({
      costUsd: a.costUsd + g.costUsd,
      runs: a.runs + g.runs,
      inTok: a.inTok + g.inputTokens,
      outTok: a.outTok + g.outputTokens,
    }),
    { costUsd: 0, runs: 0, inTok: 0, outTok: 0 },
  );
  const columns = mkCols<CostRow>([
    [
      'label',
      GROUP_LABEL[groupBy],
      (g) => (
        <span className="block truncate font-medium text-fg" title={g.label || g.key}>
          {g.label || '未记录'}
        </span>
      ),
      '180/1.6',
      'L',
      (g) => g.label || g.key,
    ],
    ['runs', '运行数', (g) => F.formatTokenCount(g.runs), '100', 'N', 'runs'],
    ['costUsd', '成本', (g) => <span className="text-fg">{F.formatCost(g.costUsd)}</span>, '112', 'N', 'costUsd'],
    ['inputTokens', '输入 token', (g) => F.formatTokens(g.inputTokens), '112', 'N', 'inputTokens'],
    ['outputTokens', '输出 token', (g) => F.formatTokens(g.outputTokens), '112', 'N', 'outputTokens'],
  ]);
  const cards = summary.data
    ? ([
        ['总成本', F.formatCost(t.costUsd), `${F.formatDate(summary.data.since)} 起`, Coins],
        ['运行次数', F.formatTokenCount(t.runs), `近 ${days} 天`, Activity],
        [
          'Token 总量',
          F.formatTokens(t.inTok + t.outTok),
          `输入 ${F.formatTokens(t.inTok)} · 输出 ${F.formatTokens(t.outTok)}`,
          Cpu,
        ],
        [
          '统计对象数',
          F.formatTokenCount(groups.length),
          `按${groupBy === 'user' ? '人' : GROUP_LABEL[groupBy]}统计`,
          Layers,
        ],
      ] as const)
    : [];

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {cards.length > 0 && (
        <MetricGrid columns={4}>
          {cards.map(([label, value, hint, icon]) => (
            <MetricCard key={label} label={label} value={value} hint={hint} icon={icon} />
          ))}
        </MetricGrid>
      )}
      {summary.data && groups.length === 0 && (
        <St.EmptyState
          variant="idle"
          scale="section"
          icon={<Coins className="size-5" aria-hidden="true" />}
          title="当前窗口内没有产生运行成本"
          description="专家运行后将按所选维度自动汇总。"
        />
      )}
      {groups.length > 0 && (
        <DataTable
          rows={groups}
          columns={columns}
          rowKey={(g) => g.key}
          rowLabel={(g) => g.label || g.key}
          label="成本汇总"
          storageKey="pace.governance.cost-columns"
          initialSorting={[{ id: 'costUsd', desc: true }]}
          hideRowCount
        />
      )}
    </div>
  );
}

function HandoverSection({ canManage }: { canManage: boolean }) {
  const search = useSearch({ from: '/_shell/governance' });
  const navigate = useNavigate({ from: '/governance' });
  const businessId = search.businessId ?? '';
  const [optId, commitId] = useOptimisticValue(businessId);
  const checklist = Q.useHandover(businessId);
  const transfer = Q.useTransferHandover();
  const [receiver, setReceiver] = useState<{ id: string; name: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [result, setResult] = useState<HandoverTransferResult | null>(null);
  const data = checklist.data ?? null;
  const total = data ? Object.values(data.counts).reduce((s, v) => s + v, 0) : 0;
  const nonEmpty = data ? HANDOVER_GROUPS.filter(([key]) => data.items[key].length > 0) : [];
  const disabledTarget = !canManage || !data || total === 0;

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="grid min-w-0 grid-cols-1 items-end gap-4 rounded-card border border-line bg-surface p-4 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto]">
        <Field className="min-w-0">
          <FieldLabel htmlFor="handover-source">1. 选择离职账户</FieldLabel>
          <AccountCombobox
            id="handover-source"
            label="离职账户"
            placeholder="搜索离职账户姓名或业务 ID…"
            value={optId}
            {...defined({ valueLabel: data?.name ? `${data.name}（${data.businessId}）` : undefined })}
            onChange={(next) => {
              setReceiver(null);
              setResult(null);
              setTransferError(null);
              commitId(next, () =>
                navigate({ to: '/governance', search: { ...search, businessId: next || undefined }, replace: true }),
              );
            }}
          />
        </Field>
        <div className="hidden h-8 items-center justify-center text-muted-foreground lg:flex">
          <ArrowRight aria-hidden="true" />
        </div>
        <Field className="min-w-0" data-disabled={disabledTarget}>
          <FieldLabel htmlFor="handover-target">2. 选择接收人</FieldLabel>
          <AccountCombobox
            id="handover-target"
            label="接收人"
            placeholder={!data ? '先选择离职账户' : total === 0 ? '没有可转交资产' : '搜索接收人姓名或业务 ID…'}
            value={receiver?.id ?? ''}
            activeOnly
            excludeBusinessIds={data ? [data.businessId] : []}
            disabled={disabledTarget}
            onChange={(next, account) => {
              setReceiver(next ? { id: next, name: account?.name ?? '' } : null);
              setResult(null);
              setTransferError(null);
            }}
          />
        </Field>
        <div className="flex items-center justify-end gap-3">
          {result && (
            <span role="status" className="text-sm text-muted-foreground">
              已转交 {result.total} 项
            </span>
          )}
          <Button disabled={disabledTarget || !receiver} onClick={() => setConfirming(true)}>
            <ArrowRightLeft data-icon="inline-start" aria-hidden="true" /> 批量转交
          </Button>
        </div>
      </div>

      {!businessId && (
        <St.EmptyState
          variant="idle"
          scale="section"
          icon={<ArrowRightLeft className="size-5" aria-hidden="true" />}
          title="选择需要交接的账户"
          description="将汇总其名下的专家、资源与定时任务，核对明细后一键整体转交。"
        />
      )}
      {businessId && checklist.isPending && <St.LoadingState rows={4} />}
      {businessId && checklist.isError && (
        <St.ErrorState error={checklist.error} onRetry={() => void checklist.refetch()} />
      )}
      {data && (
        <div className="flex min-w-0 flex-col gap-4">
          <div className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-surface px-4 py-3">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-fg">{data.name}</span>
                <span className="font-mono text-xs text-muted-foreground">{data.businessId}</span>
                <StatusBadge tone={ACCT_STATUS[data.status][1]}>{ACCT_STATUS[data.status][0]}</StatusBadge>
              </div>
              <span className="text-sm tabular-nums text-muted-foreground">
                可转交资产 <strong className="font-medium text-fg">{total}</strong> 项
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-line pt-2.5 text-xs">
              {HANDOVER_GROUPS.map(([key, label]) => (
                <span key={key} className={data.counts[key] > 0 ? 'text-fg' : 'text-muted-foreground'}>
                  {label} <span className="font-mono font-medium tabular-nums">{data.counts[key]}</span>
                </span>
              ))}
            </div>
            {data.departments.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 border-t border-line pt-2.5 text-xs text-muted-foreground">
                <span>所属部门</span>
                {data.departments.map((d) => (
                  <StatusBadge key={d.id}>
                    {d.name}
                    {d.isManager ? ' · 负责人' : ''}
                  </StatusBadge>
                ))}
              </div>
            )}
          </div>
          {nonEmpty.length === 0 ? (
            <St.EmptyState variant="clear" scale="inline" title="该账户名下没有需要转交的资源" />
          ) : (
            <div className="rounded-card border border-line bg-surface px-4">
              <Acc.Accordion multiple aria-label="可转交资产明细">
                {nonEmpty.map(([key, label]) => (
                  <Acc.AccordionItem key={key} value={key}>
                    <Acc.AccordionTrigger gap="sm" padding="md" underline={false} className="items-center">
                      <span className="text-sm font-medium text-fg">{label}</span>
                      <StatusBadge tone="mono">{data.items[key].length}</StatusBadge>
                    </Acc.AccordionTrigger>
                    <Acc.AccordionContent>
                      <ul className="divide-y divide-line border-t border-line">
                        {data.items[key].map((item) => (
                          <li key={item.id} className="flex min-w-0 items-baseline justify-between gap-3 py-2 text-sm">
                            <span className="min-w-0 truncate text-fg" title={item.name}>
                              {item.name}
                            </span>
                            {'agentName' in item && (
                              <span className="shrink-0 text-xs text-muted-foreground">{item.agentName}</span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </Acc.AccordionContent>
                  </Acc.AccordionItem>
                ))}
              </Acc.Accordion>
            </div>
          )}
          <ConfirmDialog
            open={confirming}
            title="确认批量转交？"
            description={`把「${data.name}」名下的 ${total} 项资源转交给${receiver?.name ? `「${receiver.name}」` : '接收人'}；接收人必须对各类资源拥有管理权限，校验失败时不会部分转交。`}
            confirmLabel="确认转交"
            tone="default"
            confirmDisabled={transfer.isPending}
            onClose={() => {
              setConfirming(false);
              setTransferError(null);
            }}
            onConfirm={async () => {
              const out = await transfer.mutateAsync({ businessId: data.businessId, toBusinessId: receiver?.id ?? '' });
              setResult(out);
              toastSuccess(`已转交 ${out.total} 项资源`);
            }}
            onError={(e) => setTransferError(errorMessage(e))}
          >
            {transferError && <FieldError>{transferError}</FieldError>}
          </ConfirmDialog>
        </div>
      )}
    </div>
  );
}

const alertsSchema = alertSettingsSchema.omit({ updatedAt: true });
const ALERT_ROWS = [
  [
    'runFailures',
    '运行失败',
    '窗口内失败运行数',
    '启用运行失败告警',
    'alerts-run-threshold',
    '运行失败阈值（次）',
    '次',
    true,
  ],
  [
    'queueFailed',
    '队列失败',
    '失败队列任务数',
    '启用队列失败告警',
    'alerts-queue-failed-threshold',
    '队列失败阈值（个）',
    '个',
    false,
  ],
  [
    'queueWaiting',
    '队列积压',
    '等待中的队列任务数',
    '启用队列积压告警',
    'alerts-queue-waiting-threshold',
    '队列积压阈值（个）',
    '个',
    false,
  ],
] as const;

function AlertsForm({ settings, canManage }: { settings: AlertSettings; canManage: boolean }) {
  const update = Q.useUpdateAlertSettings();
  const { updatedAt: _, ...initial } = settings;
  const { control, handleSubmit, reset, formState } = useZodForm(alertsSchema, { defaultValues: initial });
  const [error, setError] = useState<string | null>(null);
  const pending = update.isPending;
  const blocker = useFormBlocker(formState.isDirty, pending);
  const disabled = !canManage || pending;
  const submit = handleSubmit(async (values) => {
    if (pending) return;
    setError(null);
    try {
      const { updatedAt: _u, ...saved } = await update.mutateAsync({ ...values, updatedAt: settings.updatedAt });
      reset(saved);
      toastSuccess('告警设置已保存');
    } catch (e) {
      setError(errorMessage(e));
    }
  });
  const numCell = (
    name: 'runFailures.threshold' | 'runFailures.windowMinutes' | 'queueFailed.threshold' | 'queueWaiting.threshold',
    id: string,
    unit: string,
    ariaLabel: string,
    err?: string,
  ) => (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1">
        <Controller
          control={control}
          name={name}
          render={({ field }) => (
            <NumInput
              field={field}
              id={id}
              ariaLabel={ariaLabel}
              disabled={disabled}
              invalid={Boolean(err)}
              describedBy={err ? `${id}-error` : undefined}
              className="w-24"
            />
          )}
        />
        <span className="text-xs text-muted-foreground">{unit}</span>
      </div>
      <FieldError id={`${id}-error`}>{err}</FieldError>
    </div>
  );

  return (
    <>
      <form
        aria-label="告警设置"
        noValidate
        className="flex min-w-0 flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="flex min-w-0 flex-col">
          <div className="grid grid-cols-[minmax(0,1fr)_72px_140px_140px] items-center gap-4 border-b pb-2 text-xs text-muted-foreground">
            <span>告警</span>
            <span>启用</span>
            <span>阈值</span>
            <span>窗口</span>
          </div>
          {ALERT_ROWS.map(([key, title, desc, sw, id, lbl, unit, win]) => (
            <div key={key} className="grid grid-cols-[minmax(0,1fr)_72px_140px_140px] items-start gap-4 border-b py-4">
              <div className="min-w-0">
                <p className="text-sm text-fg">{title}</p>
                <p className="text-xs text-muted-foreground">{desc}</p>
              </div>
              <Controller
                control={control}
                name={`${key}.enabled`}
                render={({ field }) => (
                  <Switch checked={field.value} disabled={disabled} aria-label={sw} onCheckedChange={field.onChange} />
                )}
              />
              {numCell(`${key}.threshold`, id, unit, lbl, formState.errors[key]?.threshold?.message)}
              {win ? (
                numCell(
                  'runFailures.windowMinutes',
                  'alerts-run-window',
                  '分钟',
                  '运行失败统计窗口（分钟）',
                  formState.errors.runFailures?.windowMinutes?.message,
                )
              ) : (
                <span className="text-xs text-muted-foreground">—</span>
              )}
            </div>
          ))}
        </div>
        <FieldError>{error ?? undefined}</FieldError>
        <div className="flex items-center justify-end gap-2">
          <Button type="submit" disabled={disabled} aria-busy={pending}>
            {pending ? '正在保存…' : '保存设置'}
          </Button>
        </div>
      </form>
      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="放弃未保存的告警设置？"
        description="离开后，本次修改不会保留。"
        confirmLabel="放弃并离开"
        confirmDisabled={pending}
        onConfirm={async () => blocker.proceed()}
      />
    </>
  );
}

function AlertsSection({ canManage }: { canManage: boolean }) {
  const alerts = Q.useAlertSettings();
  if (alerts.isPending) return <St.LoadingState rows={3} />;
  if (alerts.isError) return <St.ErrorState error={alerts.error} onRetry={() => void alerts.refetch()} />;
  return alerts.data ? <AlertsForm settings={alerts.data} canManage={canManage} /> : null;
}

export function GovernancePage() {
  const search = useSearch({ from: '/_shell/governance' });
  const location = useLocation();
  const navigate = useNavigate({ from: '/governance' });
  const me = useQuery(Q.meQuery);
  const canManage = can(me.data, 'governance.manage');
  const urlTab = search.tab ?? 'cost';
  const hashIsSystem = location.hash.replace(/^#/, '') === 'system';
  const [systemOpen, setSystemOpen] = useState(false);
  const tab: ActiveGovernanceTab = systemOpen || hashIsSystem ? 'system' : urlTab;
  const days = search.days ?? 30;
  const groupBy = search.groupBy ?? 'user';
  const [creatingBudget, setCreatingBudget] = useState(false);
  const [creatingDepartment, setCreatingDepartment] = useState(false);
  const { capture: captureCreateFocus, finalFocus: createFinalFocus } = useTriggerFocus();
  const go = (patch: Partial<typeof search>, hash = '') =>
    navigate({ to: '/governance', search: { ...search, ...patch }, hash, replace: true });

  const actions =
    canManage && (tab === 'budgets' || tab === 'departments') ? (
      <Button
        ref={captureCreateFocus}
        onClick={() => (tab === 'budgets' ? setCreatingBudget(true) : setCreatingDepartment(true))}
      >
        <Plus data-icon="inline-start" aria-hidden="true" /> {tab === 'budgets' ? '新建预算' : '新建部门'}
      </Button>
    ) : undefined;

  return (
    <Page>
      <Tabs
        value={tab}
        onValueChange={(next, details) => {
          details.cancel();
          if (next === 'system') {
            setSystemOpen(true);
            return;
          }
          setSystemOpen(false);
          const parsed = parseGovernanceTab(next);
          if (parsed !== undefined && (parsed !== urlTab || location.hash)) void go({ tab: parsed }, '');
        }}
        className="min-h-0 flex-1"
      >
        <PageTopbar>
          <PageHeader title="治理" {...defined({ actions })} />
          <PageToolbar>
            <TabsList variant="line" aria-label="治理分区">
              {TABS.map(([value, label]) => (
                <TabsTrigger key={value} value={value}>
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
            {tab === 'cost' && (
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <FilterSelect
                  value={String(days)}
                  options={WINDOW_OPTS}
                  label="统计窗口"
                  className="w-28"
                  onValueChange={(next) => go({ days: Number(next) as 7 | 30 | 90 })}
                />
                <SegmentedToggle
                  label="成本分组"
                  value={groupBy}
                  options={COST_GROUPS}
                  onChange={(next) => go({ groupBy: next })}
                />
              </div>
            )}
          </PageToolbar>
        </PageTopbar>
        <PageBody>
          <TabsContent value={tab} className="min-w-0">
            {tab === 'cost' && <CostSection days={days} groupBy={groupBy} />}
            {tab === 'budgets' && (
              <BudgetsSection
                canManage={canManage}
                creating={creatingBudget}
                onCreatingChange={setCreatingBudget}
                createFinalFocus={createFinalFocus}
              />
            )}
            {tab === 'departments' && (
              <DepartmentsSection
                canManage={canManage}
                creating={creatingDepartment}
                onCreatingChange={setCreatingDepartment}
                createFinalFocus={createFinalFocus}
              />
            )}
            {tab === 'grants' && <GrantsSection canManage={canManage} />}
            {tab === 'handover' && <HandoverSection canManage={canManage} />}
            {tab === 'alerts' && <AlertsSection canManage={canManage} />}
            {tab === 'system' && <SystemSettingsSection canManage={canManage} />}
          </TabsContent>
        </PageBody>
      </Tabs>
    </Page>
  );
}
