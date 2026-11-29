import {
  type AlertSettings,
  alertSettingsSchema,
  type CostGroupBy,
  type CostSummary,
  type HandoverChecklist,
  type HandoverTransferResult,
} from '@agentport/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Activity, ArrowRight, ArrowRightLeft, Coins, Cpu, Layers } from 'lucide-react';
import { useMemo, useState } from 'react';
import { type Control, Controller, type FieldPath } from 'react-hook-form';
import type { z } from 'zod';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { NumberField } from '../../components/form-fields.js';
import {
  ActionConfirm,
  ListStateBoundary,
  MappedStatusBadge,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { MetricCard, MetricGrid } from '../../components/metric-card.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '../../components/ui/accordion.js';
import { Button } from '../../components/ui/button.js';
import { Field, FieldError, FieldLabel } from '../../components/ui/field.js';
import { Switch } from '../../components/ui/switch.js';
import { errorMessage } from '../../lib/api.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatCost, formatDate, formatTokenCount, formatTokens } from '../../lib/format.js';
import {
  useAlertSettings,
  useCostSummary,
  useHandover,
  useTransferHandover,
  useUpdateAlertSettings,
} from '../../lib/queries.js';
import { patchSearch } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { AccountCombobox } from './account-combobox.js';

export const COST_GROUPS: readonly { value: CostGroupBy; label: string }[] = [
  { value: 'user', label: '按人' },
  { value: 'department', label: '按部门' },
  { value: 'model', label: '按模型' },
];

export const COST_WINDOWS = [7, 30, 90] as const;

type CostGroupRow = CostSummary['groups'][number];

const costNumCol = (
  id: string,
  header: string,
  width: string,
  get: (row: CostGroupRow) => number,
  format: (v: number) => string,
  strong = false,
): DataColumn<CostGroupRow> => ({
  id,
  header,
  numeric: true,
  width,
  sortValue: get,
  cell: (g) => (strong ? <span className="text-fg">{format(get(g))}</span> : format(get(g))),
});

export function CostSection({ days, groupBy }: { days: 7 | 30 | 90; groupBy: CostGroupBy }) {
  const summary = useCostSummary(days, groupBy);
  const groups = summary.data?.groups ?? [];

  const totals = useMemo(() => {
    let costUsd = 0;
    let runs = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    for (const g of groups) {
      costUsd += g.costUsd;
      runs += g.runs;
      inputTokens += g.inputTokens;
      outputTokens += g.outputTokens;
    }
    return { costUsd, runs, inputTokens, outputTokens };
  }, [groups]);

  const groupHeader = groupBy === 'user' ? '用户' : groupBy === 'department' ? '部门' : '模型';

  const columns: DataColumn<CostGroupRow>[] = [
    col.text('label', groupHeader, (g) => g.label, {
      locked: true,
      width: 'minmax(180px,1.6fr)',
      strong: true,
      fallback: '未记录',
      sortValue: (g) => g.label || g.key,
    }),
    costNumCol('runs', '运行数', '100px', (g) => g.runs, formatTokenCount),
    costNumCol('costUsd', '成本', '112px', (g) => g.costUsd, formatCost, true),
    costNumCol('inputTokens', '输入 token', '112px', (g) => g.inputTokens, formatTokens),
    costNumCol('outputTokens', '输出 token', '112px', (g) => g.outputTokens, formatTokens),
  ];

  return (
    <ListStateBoundary
      isLoading={summary.isPending}
      loadingRows={4}
      error={summary.isError && !summary.data ? summary.error : undefined}
      refreshError={summary.isError && summary.data ? summary.error : undefined}
      onRetry={() => void summary.refetch()}
      isEmpty={false}
    >
      <div className="flex min-w-0 flex-col gap-5">
        {summary.data ? (
          <MetricGrid columns={4}>
            <MetricCard
              label="总成本"
              value={formatCost(totals.costUsd)}
              hint={`${formatDate(summary.data.since)} 起`}
              icon={Coins}
            />
            <MetricCard
              label="运行次数"
              value={formatTokenCount(totals.runs)}
              hint={`近 ${days} 天`}
              icon={Activity}
            />
            <MetricCard
              label="Token 总量"
              value={formatTokens(totals.inputTokens + totals.outputTokens)}
              hint={`输入 ${formatTokens(totals.inputTokens)} · 输出 ${formatTokens(totals.outputTokens)}`}
              icon={Cpu}
            />
            <MetricCard
              label="统计对象数"
              value={formatTokenCount(groups.length)}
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
        ) : null}

        <ListStateBoundary
          isLoading={false}
          isEmpty={Boolean(summary.data) && groups.length === 0}
          empty={{
            variant: 'idle',
            scale: 'section',
            icon: <Coins className="size-5" aria-hidden="true" />,
            title: '当前窗口内没有产生运行成本',
            description: '专家运行后将按所选维度自动汇总。',
          }}
        >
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
        </ListStateBoundary>
      </div>
    </ListStateBoundary>
  );
}

const alertsFormSchema = alertSettingsSchema.omit({ updatedAt: true });
type AlertsFormValues = z.infer<typeof alertsFormSchema>;

export function AlertsSection({ canManage }: { canManage: boolean }) {
  const alerts = useAlertSettings();
  if (alerts.isPending) return <LoadingState rows={3} />;
  if (alerts.isError) {
    return <ErrorState error={alerts.error} onRetry={() => void alerts.refetch()} />;
  }
  return alerts.data ? <AlertsForm settings={alerts.data} canManage={canManage} /> : null;
}

type AlertsThresholdPath =
  | 'runFailures.threshold'
  | 'runFailures.windowMinutes'
  | 'queueFailed.threshold'
  | 'queueWaiting.threshold';

function AlertThresholdField({
  control,
  name,
  id,
  unit,
  label,
  error,
  disabled,
}: {
  control: Control<AlertsFormValues>;
  name: Extract<FieldPath<AlertsFormValues>, AlertsThresholdPath>;
  id: string;
  unit: string;
  label: string;
  error: string | undefined;
  disabled: boolean;
}) {
  const errorId = `${id}-error`;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1">
        <Controller
          control={control}
          name={name}
          render={({ field }) => (
            <NumberField
              id={id}
              name={field.name}
              value={Number.isFinite(field.value) ? field.value : null}
              onValueChange={(next) => field.onChange(next ?? Number.NaN)}
              onBlur={field.onBlur}
              controlRef={field.ref}
              inputMode="numeric"
              disabled={disabled}
              aria-label={label}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? errorId : undefined}
              className="w-32"
            />
          )}
        />
        <span className="text-xs text-muted-foreground">{unit}</span>
      </div>
      <FieldError id={errorId}>{error}</FieldError>
    </div>
  );
}

function AlertsForm({ settings, canManage }: { settings: AlertSettings; canManage: boolean }) {
  const update = useUpdateAlertSettings();
  const { control, handleSubmit, reset, formState } = useZodForm(alertsFormSchema, {
    defaultValues: {
      runFailures: settings.runFailures,
      queueFailed: settings.queueFailed,
      queueWaiting: settings.queueWaiting,
    },
  });
  const { errors } = formState;
  const [error, setError] = useState<string | null>(null);
  const pending = update.isPending;
  const blocker = useFormBlocker(formState.isDirty, pending);

  const submit = handleSubmit(async (values: AlertsFormValues) => {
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
    } catch (cause) {
      setError(errorMessage(cause));
    }
  });

  const rows = [
    {
      title: '运行失败',
      desc: '窗口内失败运行数',
      enabledPath: 'runFailures.enabled' as const,
      switchLabel: '启用运行失败告警',
      threshold: {
        name: 'runFailures.threshold' as const,
        id: 'alerts-run-threshold',
        unit: '次',
        label: '运行失败阈值（次）',
        error: errors.runFailures?.threshold?.message,
      },
      window: {
        name: 'runFailures.windowMinutes' as const,
        id: 'alerts-run-window',
        unit: '分钟',
        label: '运行失败统计窗口（分钟）',
        error: errors.runFailures?.windowMinutes?.message,
      },
    },
    {
      title: '队列失败',
      desc: '失败队列任务数',
      enabledPath: 'queueFailed.enabled' as const,
      switchLabel: '启用队列失败告警',
      threshold: {
        name: 'queueFailed.threshold' as const,
        id: 'alerts-queue-failed-threshold',
        unit: '个',
        label: '队列失败阈值（个）',
        error: errors.queueFailed?.threshold?.message,
      },
      window: null,
    },
    {
      title: '队列积压',
      desc: '等待中的队列任务数',
      enabledPath: 'queueWaiting.enabled' as const,
      switchLabel: '启用队列积压告警',
      threshold: {
        name: 'queueWaiting.threshold' as const,
        id: 'alerts-queue-waiting-threshold',
        unit: '个',
        label: '队列积压阈值（个）',
        error: errors.queueWaiting?.threshold?.message,
      },
      window: null,
    },
  ];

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
          <div className="grid grid-cols-[minmax(0,1fr)_72px_168px_168px] items-center gap-4 border-b pb-2 text-xs text-muted-foreground">
            <span>告警</span>
            <span>启用</span>
            <span>阈值</span>
            <span>窗口</span>
          </div>
          {rows.map((row) => (
            <div
              key={row.title}
              className="grid grid-cols-[minmax(0,1fr)_72px_168px_168px] items-start gap-4 border-b py-4"
            >
              <div className="min-w-0">
                <p className="text-sm text-fg">{row.title}</p>
                <p className="text-xs text-muted-foreground">{row.desc}</p>
              </div>
              <Controller
                control={control}
                name={row.enabledPath}
                render={({ field }) => (
                  <Switch
                    checked={field.value}
                    disabled={!canManage || pending}
                    aria-label={row.switchLabel}
                    onCheckedChange={field.onChange}
                  />
                )}
              />
              <AlertThresholdField
                control={control}
                {...row.threshold}
                disabled={!canManage || pending}
              />
              {row.window ? (
                <AlertThresholdField
                  control={control}
                  {...row.window}
                  disabled={!canManage || pending}
                />
              ) : (
                <span className="text-xs text-muted-foreground">—</span>
              )}
            </div>
          ))}
        </div>

        <FieldError>{error ?? undefined}</FieldError>
        <div className="flex items-center justify-end gap-2">
          <Button type="submit" disabled={!canManage || pending} aria-busy={pending}>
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

const HANDOVER_GROUPS: readonly {
  key: keyof HandoverChecklist['items'] & keyof HandoverChecklist['counts'];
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

const ACCOUNT_STATUS_MAP = {
  active: { label: '启用', tone: 'success' },
  deleted: { label: '已删除', tone: 'danger' },
  inactive: { label: '停用', tone: 'default' },
} as const;

export function HandoverSection({ canManage }: { canManage: boolean }) {
  const search = useSearch({ from: '/_shell/governance' });
  const navigate = useNavigate({ from: '/governance' });
  const businessId = search.businessId ?? '';
  const [optimisticBusinessId, commitBusinessId] = useOptimisticValue(businessId);
  const checklist = useHandover(businessId);
  const transfer = useTransferHandover();
  const [receiver, setReceiver] = useState('');
  const [receiverName, setReceiverName] = useState('');
  const [result, setResult] = useState<HandoverTransferResult | null>(null);
  const data = checklist.data ?? null;
  const total = data ? Object.values(data.counts).reduce((sum, value) => sum + value, 0) : 0;
  const nonEmptyGroups = data
    ? HANDOVER_GROUPS.filter((group) => data.items[group.key].length > 0)
    : [];

  const confirmTransfer = useActionConfirm<HandoverChecklist>(async (source) => {
    const transferred = await transfer.mutateAsync({
      businessId: source.businessId,
      toBusinessId: receiver,
    });
    setResult(transferred);
    toastSuccess(`已转交 ${transferred.total} 项资源`);
  });

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="grid min-w-0 grid-cols-1 items-end gap-4 rounded-card border border-line bg-surface p-4 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto]">
        <Field className="min-w-0">
          <FieldLabel htmlFor="handover-source">1. 选择离职账户</FieldLabel>
          <AccountCombobox
            id="handover-source"
            label="离职账户"
            placeholder="搜索离职账户姓名或业务 ID…"
            value={optimisticBusinessId}
            {...(data?.name ? { valueLabel: `${data.name}（${data.businessId}）` } : {})}
            onChange={(next) => {
              setReceiver('');
              setReceiverName('');
              setResult(null);
              commitBusinessId(next, () =>
                navigate({
                  to: '/governance',
                  search: (prev) => patchSearch(prev, { businessId: next || undefined }),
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
            }}
          />
        </Field>

        <div className="flex items-center justify-end gap-3">
          {result ? (
            <span role="status" className="text-sm text-muted-foreground">
              已转交 {result.total} 项
            </span>
          ) : null}
          <Button
            disabled={!canManage || !data || total === 0 || receiver.length === 0}
            onClick={() => data && confirmTransfer.ask(data)}
          >
            <ArrowRightLeft data-icon="inline-start" aria-hidden="true" /> 批量转交
          </Button>
        </div>
      </div>

      {businessId.length === 0 ? (
        <EmptyState
          variant="idle"
          scale="section"
          icon={<ArrowRightLeft className="size-5" aria-hidden="true" />}
          title="选择需要交接的账户"
          description="将汇总其名下的专家、资源与定时任务，核对明细后一键整体转交。"
        />
      ) : null}
      {businessId.length > 0 && checklist.isPending ? <LoadingState rows={4} /> : null}
      {businessId.length > 0 && checklist.isError ? (
        <ErrorState error={checklist.error} onRetry={() => void checklist.refetch()} />
      ) : null}

      {data ? (
        <div className="flex min-w-0 flex-col gap-4">
          <div className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-surface px-4 py-3">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-fg">{data.name}</span>
                <span className="font-mono text-xs text-muted-foreground">{data.businessId}</span>
                <MappedStatusBadge
                  value={
                    data.status === 'active'
                      ? 'active'
                      : data.status === 'deleted'
                        ? 'deleted'
                        : 'inactive'
                  }
                  map={ACCOUNT_STATUS_MAP}
                />
              </div>
              <span className="text-sm tabular-nums text-muted-foreground">
                可转交资产 <strong className="font-medium text-fg">{total}</strong> 项
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-line pt-2.5 text-xs">
              {HANDOVER_GROUPS.map((group) => {
                const count = data.counts[group.key];
                return (
                  <span key={group.key} className={count > 0 ? 'text-fg' : 'text-muted-foreground'}>
                    {group.label}{' '}
                    <span className="font-mono font-medium tabular-nums">{count}</span>
                  </span>
                );
              })}
            </div>

            {data.departments.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2 border-t border-line pt-2.5 text-xs text-muted-foreground">
                <span>所属部门</span>
                {data.departments.map((department) => (
                  <StatusBadge key={department.id}>
                    {department.name}
                    {department.isManager ? ' · 负责人' : ''}
                  </StatusBadge>
                ))}
              </div>
            ) : null}
          </div>

          {nonEmptyGroups.length === 0 ? (
            <EmptyState variant="clear" scale="inline" title="该账户名下没有需要转交的资源" />
          ) : (
            <div className="rounded-card border border-line bg-surface px-4">
              <Accordion multiple aria-label="可转交资产明细">
                {nonEmptyGroups.map((group) => {
                  const groupItems = data.items[group.key];
                  return (
                    <AccordionItem key={group.key} value={group.key}>
                      <AccordionTrigger
                        gap="sm"
                        padding="md"
                        underline={false}
                        className="items-center"
                      >
                        <span className="text-sm font-medium text-fg">{group.label}</span>
                        <StatusBadge tone="mono">{groupItems.length}</StatusBadge>
                      </AccordionTrigger>
                      <AccordionContent>
                        <ul className="divide-y divide-line border-t border-line">
                          {groupItems.map((item) => (
                            <li
                              key={item.id}
                              className="flex min-w-0 items-baseline justify-between gap-3 py-2 text-sm"
                            >
                              <span
                                className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-fg"
                                title={item.name}
                              >
                                {item.name}
                              </span>
                              {'agentName' in item ? (
                                <span className="shrink-0 text-xs text-muted-foreground">
                                  {item.agentName}
                                </span>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      </AccordionContent>
                    </AccordionItem>
                  );
                })}
              </Accordion>
            </div>
          )}

          <ActionConfirm
            state={confirmTransfer}
            title="确认批量转交？"
            confirmLabel="确认转交"
            tone="default"
            description={(source) =>
              `把「${source.name}」名下的 ${total} 项资源转交给${receiverName ? `「${receiverName}」` : '接收人'}；接收人必须对各类资源拥有管理权限，校验失败时不会部分转交。`
            }
          />
        </div>
      ) : null}
    </div>
  );
}
