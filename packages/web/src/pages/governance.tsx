import * as S from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Activity, ArrowRight, ArrowRightLeft, Coins, Cpu, Layers, Plus } from 'lucide-react';
import { useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import type { z } from 'zod';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { DataTable } from '../components/data-table.js';
import { FilterSelect } from '../components/filter-select.js';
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
import { useFormBlocker } from '../lib/form.js';
import * as F from '../lib/format.js';
import * as Q from '../lib/queries.js';
import { toastSuccess } from '../lib/toast.js';
import { useOptimisticValue } from '../lib/use-optimistic-value.js';
import { useZodForm } from '../lib/use-zod-form.js';
import { governanceTabSchema } from '../routes/-search.js';
import { AccountCombobox, BudgetsSection, mkCols, NumberControl } from './governance/budgets.js';
import { DepartmentsSection } from './governance/depts.js';
import { GrantsSection } from './governance/grants.js';

const TABS: readonly { value: z.infer<typeof governanceTabSchema>; label: string }[] = [
  { value: 'cost', label: '成本' },
  { value: 'budgets', label: '预算' },
  { value: 'departments', label: '部门' },
  { value: 'grants', label: '授权' },
  { value: 'handover', label: '交接' },
  { value: 'alerts', label: '告警' },
];
const COST_GROUPS: readonly { value: S.CostGroupBy; label: string }[] = [
  { value: 'user', label: '按人' },
  { value: 'department', label: '按部门' },
  { value: 'model', label: '按模型' },
];
const WINDOW_OPTS = ([7, 30, 90] as const).map((v) => ({ value: String(v), label: `${v} 天` }));
const HANDOVER_GROUPS: readonly {
  key: keyof S.HandoverChecklist['items'] & keyof S.HandoverChecklist['counts'];
  label: string;
}[] = [
  { key: 'agents', label: '专家' },
  { key: 'knowledgeBases', label: '知识库' },
  { key: 'dataDomains', label: '数据域' },
  { key: 'skills', label: '技能' },
  { key: 'servers', label: '连接器' },
  { key: 'plugins', label: '插件' },
  { key: 'runtimeEnvironments', label: '运行环境' },
  { key: 'schedules', label: '定时任务' },
];

type CostRow = S.CostSummary['groups'][number];

function CostSection({ days, groupBy }: { days: 7 | 30 | 90; groupBy: S.CostGroupBy }) {
  const summary = Q.useCostSummary(days, groupBy);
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
  const hdr = groupBy === 'user' ? '用户' : groupBy === 'department' ? '部门' : '模型';
  const columns = mkCols<CostRow>([
    [
      'label',
      hdr,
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
    [
      'costUsd',
      '成本',
      (g) => <span className="text-fg">{F.formatCost(g.costUsd)}</span>,
      '112',
      'N',
      'costUsd',
    ],
    ['inputTokens', '输入 token', (g) => F.formatTokens(g.inputTokens), '112', 'N', 'inputTokens'],
    [
      'outputTokens',
      '输出 token',
      (g) => F.formatTokens(g.outputTokens),
      '112',
      'N',
      'outputTokens',
    ],
  ]);

  if (summary.isPending) return <St.LoadingState rows={4} />;
  if (summary.isError)
    return <St.ErrorState error={summary.error} onRetry={() => void summary.refetch()} />;
  return (
    <div className="flex min-w-0 flex-col gap-5">
      {summary.data && (
        <MetricGrid columns={4}>
          <MetricCard
            label="总成本"
            value={F.formatCost(t.costUsd)}
            hint={`${F.formatDate(summary.data.since)} 起`}
            icon={Coins}
          />
          <MetricCard
            label="运行次数"
            value={F.formatTokenCount(t.runs)}
            hint={`近 ${days} 天`}
            icon={Activity}
          />
          <MetricCard
            label="Token 总量"
            value={F.formatTokens(t.inTok + t.outTok)}
            hint={`输入 ${F.formatTokens(t.inTok)} · 输出 ${F.formatTokens(t.outTok)}`}
            icon={Cpu}
          />
          <MetricCard
            label="统计对象数"
            value={F.formatTokenCount(groups.length)}
            hint={
              groupBy === 'user'
                ? '按人统计'
                : groupBy === 'department'
                  ? '按部门统计'
                  : '按模型统计'
            }
            icon={Layers}
          />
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
  const [receiver, setReceiver] = useState('');
  const [receiverName, setReceiverName] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [result, setResult] = useState<S.HandoverTransferResult | null>(null);
  const data = checklist.data ?? null;
  const total = data ? Object.values(data.counts).reduce((s, v) => s + v, 0) : 0;
  const nonEmpty = data ? HANDOVER_GROUPS.filter((g) => data.items[g.key].length > 0) : [];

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
            {...defined({
              valueLabel: data?.name ? `${data.name}（${data.businessId}）` : undefined,
            })}
            onChange={(next) => {
              setReceiver('');
              setReceiverName('');
              setResult(null);
              setTransferError(null);
              commitId(next, () =>
                navigate({
                  to: '/governance',
                  search: { ...search, businessId: next || undefined },
                  replace: true,
                }),
              );
            }}
          />
        </Field>
        <div className="hidden h-8 items-center justify-center text-muted-foreground lg:flex">
          <ArrowRight aria-hidden="true" />
        </div>
        <Field className="min-w-0" data-disabled={!canManage || !data || total === 0}>
          <FieldLabel htmlFor="handover-target">2. 选择接收人</FieldLabel>
          <AccountCombobox
            id="handover-target"
            label="接收人"
            placeholder={
              !data ? '先选择离职账户' : total === 0 ? '没有可转交资产' : '搜索接收人姓名或业务 ID…'
            }
            value={receiver}
            activeOnly
            excludeBusinessIds={data ? [data.businessId] : []}
            disabled={!canManage || !data || total === 0}
            onChange={(next, account) => {
              setReceiver(next);
              setReceiverName(account?.name ?? '');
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
          <Button
            disabled={!canManage || !data || total === 0 || !receiver}
            onClick={() => setConfirming(true)}
          >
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
                <StatusBadge
                  tone={
                    data.status === 'active'
                      ? 'success'
                      : data.status === 'deleted'
                        ? 'danger'
                        : 'default'
                  }
                >
                  {data.status === 'active'
                    ? '启用'
                    : data.status === 'deleted'
                      ? '已删除'
                      : '停用'}
                </StatusBadge>
              </div>
              <span className="text-sm tabular-nums text-muted-foreground">
                可转交资产 <strong className="font-medium text-fg">{total}</strong> 项
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-line pt-2.5 text-xs">
              {HANDOVER_GROUPS.map((g) => (
                <span
                  key={g.key}
                  className={data.counts[g.key] > 0 ? 'text-fg' : 'text-muted-foreground'}
                >
                  {g.label}{' '}
                  <span className="font-mono font-medium tabular-nums">{data.counts[g.key]}</span>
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
                {nonEmpty.map((g) => (
                  <Acc.AccordionItem key={g.key} value={g.key}>
                    <Acc.AccordionTrigger
                      gap="sm"
                      padding="md"
                      underline={false}
                      className="items-center"
                    >
                      <span className="text-sm font-medium text-fg">{g.label}</span>
                      <StatusBadge tone="mono">{data.items[g.key].length}</StatusBadge>
                    </Acc.AccordionTrigger>
                    <Acc.AccordionContent>
                      <ul className="divide-y divide-line border-t border-line">
                        {data.items[g.key].map((item) => (
                          <li
                            key={item.id}
                            className="flex min-w-0 items-baseline justify-between gap-3 py-2 text-sm"
                          >
                            <span className="min-w-0 truncate text-fg" title={item.name}>
                              {item.name}
                            </span>
                            {'agentName' in item && (
                              <span className="shrink-0 text-xs text-muted-foreground">
                                {item.agentName}
                              </span>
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
            description={`把「${data.name}」名下的 ${total} 项资源转交给${receiverName ? `「${receiverName}」` : '接收人'}；接收人必须对各类资源拥有管理权限，校验失败时不会部分转交。`}
            confirmLabel="确认转交"
            tone="default"
            confirmDisabled={transfer.isPending}
            onClose={() => {
              setConfirming(false);
              setTransferError(null);
            }}
            onConfirm={async () => {
              const out = await transfer.mutateAsync({
                businessId: data.businessId,
                toBusinessId: receiver,
              });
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

const alertsSchema = S.alertSettingsSchema.omit({ updatedAt: true });
const ALERT_ROWS = [
  {
    key: 'runFailures',
    title: '运行失败',
    desc: '窗口内失败运行数',
    sw: '启用运行失败告警',
    id: 'alerts-run-threshold',
    lbl: '运行失败阈值（次）',
    unit: '次',
    win: true,
  },
  {
    key: 'queueFailed',
    title: '队列失败',
    desc: '失败队列任务数',
    sw: '启用队列失败告警',
    id: 'alerts-queue-failed-threshold',
    lbl: '队列失败阈值（个）',
    unit: '个',
    win: false,
  },
  {
    key: 'queueWaiting',
    title: '队列积压',
    desc: '等待中的队列任务数',
    sw: '启用队列积压告警',
    id: 'alerts-queue-waiting-threshold',
    lbl: '队列积压阈值（个）',
    unit: '个',
    win: false,
  },
] as const;

function AlertsForm({ settings, canManage }: { settings: S.AlertSettings; canManage: boolean }) {
  const update = Q.useUpdateAlertSettings();
  const { control, handleSubmit, reset, formState } = useZodForm(alertsSchema, {
    defaultValues: {
      runFailures: settings.runFailures,
      queueFailed: settings.queueFailed,
      queueWaiting: settings.queueWaiting,
    },
  });
  const [error, setError] = useState<string | null>(null);
  const pending = update.isPending;
  const blocker = useFormBlocker(formState.isDirty, pending);
  const disabled = !canManage || pending;
  const submit = handleSubmit(async (values) => {
    if (pending) return;
    setError(null);
    try {
      const saved = await update.mutateAsync({ ...values, updatedAt: settings.updatedAt });
      reset({
        runFailures: saved.runFailures,
        queueFailed: saved.queueFailed,
        queueWaiting: saved.queueWaiting,
      });
      toastSuccess('告警设置已保存');
    } catch (e) {
      setError(errorMessage(e));
    }
  });
  const numCell = (
    name:
      | 'runFailures.threshold'
      | 'runFailures.windowMinutes'
      | 'queueFailed.threshold'
      | 'queueWaiting.threshold',
    id: string,
    unit: string,
    ariaLabel: string,
    err?: string,
  ) => (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1">
        <NumberControl
          control={control}
          name={name}
          id={id}
          ariaLabel={ariaLabel}
          disabled={disabled}
          invalid={Boolean(err)}
          describedBy={err ? `${id}-error` : undefined}
          className="w-24"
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
          {ALERT_ROWS.map((r) => (
            <div
              key={r.key}
              className="grid grid-cols-[minmax(0,1fr)_72px_140px_140px] items-start gap-4 border-b py-4"
            >
              <div className="min-w-0">
                <p className="text-sm text-fg">{r.title}</p>
                <p className="text-xs text-muted-foreground">{r.desc}</p>
              </div>
              <Controller
                control={control}
                name={`${r.key}.enabled`}
                render={({ field }) => (
                  <Switch
                    checked={field.value}
                    disabled={disabled}
                    aria-label={r.sw}
                    onCheckedChange={field.onChange}
                  />
                )}
              />
              {numCell(
                `${r.key}.threshold`,
                r.id,
                r.unit,
                r.lbl,
                formState.errors[r.key]?.threshold?.message,
              )}
              {r.win ? (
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
  if (alerts.isError)
    return <St.ErrorState error={alerts.error} onRetry={() => void alerts.refetch()} />;
  return alerts.data ? <AlertsForm settings={alerts.data} canManage={canManage} /> : null;
}

export function GovernancePage() {
  const search = useSearch({ from: '/_shell/governance' });
  const navigate = useNavigate({ from: '/governance' });
  const me = useQuery(Q.meQuery);
  const canManage = can(me.data, 'governance.manage');
  const tab = search.tab ?? 'cost';
  const days = search.days ?? 30;
  const groupBy = search.groupBy ?? 'user';
  const [creatingBudget, setCreatingBudget] = useState(false);
  const [creatingDepartment, setCreatingDepartment] = useState(false);
  const createBudgetRef = useRef<HTMLButtonElement | null>(null);
  const actions =
    tab === 'budgets' && canManage ? (
      <Button ref={createBudgetRef} onClick={() => setCreatingBudget(true)}>
        <Plus data-icon="inline-start" aria-hidden="true" /> 新建预算
      </Button>
    ) : tab === 'departments' && canManage ? (
      <Button onClick={() => setCreatingDepartment(true)}>
        <Plus data-icon="inline-start" aria-hidden="true" /> 新建部门
      </Button>
    ) : undefined;

  return (
    <Page>
      <Tabs
        value={tab}
        onValueChange={(next, details) => {
          details.cancel();
          const parsed = governanceTabSchema.safeParse(next);
          if (parsed.success && parsed.data !== tab)
            void navigate({
              to: '/governance',
              search: { ...search, tab: parsed.data },
              replace: true,
            });
        }}
        className="min-h-0 flex-1"
      >
        <PageTopbar>
          <PageHeader title="治理" {...defined({ actions })} />
          <PageToolbar>
            <TabsList variant="line" aria-label="治理分区">
              {TABS.map((t) => (
                <TabsTrigger key={t.value} value={t.value}>
                  {t.label}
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
                  onValueChange={(next) =>
                    void navigate({
                      to: '/governance',
                      search: { ...search, days: Number(next) as 7 | 30 | 90 },
                      replace: true,
                    })
                  }
                />
                <SegmentedToggle
                  label="成本分组"
                  value={groupBy}
                  options={COST_GROUPS}
                  onChange={(next) =>
                    void navigate({
                      to: '/governance',
                      search: { ...search, groupBy: next },
                      replace: true,
                    })
                  }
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
                createButtonRef={createBudgetRef}
              />
            )}
            {tab === 'departments' && (
              <DepartmentsSection
                canManage={canManage}
                creating={creatingDepartment}
                onCreatingChange={setCreatingDepartment}
              />
            )}
            {tab === 'grants' && <GrantsSection canManage={canManage} />}
            {tab === 'handover' && <HandoverSection canManage={canManage} />}
            {tab === 'alerts' && <AlertsSection canManage={canManage} />}
          </TabsContent>
        </PageBody>
      </Tabs>
    </Page>
  );
}
