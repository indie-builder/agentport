import type {
  AgentSummary,
  CursorPage,
  Schedule,
  ScheduleInput,
  ScheduleRun,
} from '@agentport/shared';
import * as SH from '@agentport/shared';
import { type InfiniteData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from 'react';
import type { UseFormReturn } from 'react-hook-form';
import { z } from 'zod';
import { AgentPicker } from '../components/agent/agent-picker.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { CrudCollection } from '../components/crud-collection.js';
import { type DataColumn, DataTable } from '../components/data-table.js';
import { useInspector } from '../components/detail-inspector.js';
import * as FD from '../components/form-dialog.js';
import { PageNote } from '../components/page.js';
import { RunStatusBadge } from '../components/run/run-status-badge.js';
import * as S from '../components/states.js';
import { Button } from '../components/ui/button.js';
import * as F from '../components/ui/field.js';
import { defined } from '../components/ui/part-class.js';
import { Switch } from '../components/ui/switch.js';
import { createTimeInputController, TimeInput } from '../components/ui/time-input.js';
import { ToggleGroup, ToggleGroupItem } from '../components/ui/toggle-group.js';
import { type ListView, ViewToggle } from '../components/view-toggle.js';
import { can } from '../lib/access.js';
import { ApiError, errorMessage } from '../lib/api.js';
import { cn } from '../lib/cn.js';
import { fieldErrors } from '../lib/form.js';
import * as fmt from '../lib/format.js';
import * as Q from '../lib/queries.js';
import { toastError, toastSuccess } from '../lib/toast.js';

type Freq = 'daily' | 'weekly' | 'custom';
const FREQ_OPTS: { value: Freq; label: string }[] = [
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'custom', label: '自定义 cron' },
];
const MISSED_OPTS = [
  { value: 'skip', label: '跳过' },
  { value: 'run_once', label: '补跑一次' },
] as const;
const WEEKDAYS = ['1一', '2二', '3三', '4四', '5五', '6六', '0日'].map(
  (s) => [s[0] ?? '', s[1] ?? '', `周${s[1] ?? ''}`] as const,
);
const DEFAULT_DAYS = ['1', '2', '3', '4', '5'];
const TZ_OPTS = [...Intl.supportedValuesOf('timeZone')].sort().map((v) => ({ value: v, label: v }));
const KNOWN_TZ = new Set(TZ_OPTS.map((o) => o.value));
const OUT_SM = { variant: 'outline', size: 'sm' } as const;
const isInside = (e: React.FocusEvent<HTMLElement>) =>
  e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget);

const parseTime = (v: string) => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v);
  return m ? { h: Number(m[1]), m: Number(m[2]) } : null;
};
const serializeCron = (freq: Exclude<Freq, 'custom'>, time: string, days: string[]) => {
  const t = parseTime(time);
  if (!t) return null;
  if (freq === 'daily') return `${t.m} ${t.h} * * *`;
  const list = [...new Set(days.map(Number))].sort((a, b) => a - b);
  return !list.length || list.some((d) => d < 0 || d > 6)
    ? null
    : `${t.m} ${t.h} * * ${list.join(',')}`;
};
const decodeCron = (cron: string) => {
  const m = /^(\d+) (\d+) \* \* (\*|[0-6](?:,[0-6])*)$/.exec(cron);
  if (!m) return null;
  const [min, hr] = [Number(m[1]), Number(m[2])];
  if (!Number.isInteger(min) || !Number.isInteger(hr) || hr > 23 || min > 59) return null;
  const time = `${String(hr).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  const frequency = m[3] === '*' ? ('daily' as const) : ('weekly' as const);
  const weekdays = frequency === 'daily' ? [] : (m[3] ?? '').split(',');
  return serializeCron(frequency, time, weekdays) === cron ? { frequency, time, weekdays } : null;
};

const sStr = z.string();
const scheduleSchema = z
  .object({
    agentId: sStr,
    name: sStr,
    cron: sStr,
    timezone: sStr,
    prompt: sStr,
    time: sStr,
    missedPolicy: SH.scheduleMissedPolicySchema,
    enabled: z.boolean(),
    frequency: z.enum(['daily', 'weekly', 'custom']),
    weekdays: z.array(sStr),
  })
  .superRefine((v, ctx) => {
    const cron =
      v.frequency === 'custom' ? v.cron : (serializeCron(v.frequency, v.time, v.weekdays) ?? '');
    const parsed = SH.scheduleInputSchema.safeParse({ ...v, cron });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? 'form');
        if (key === 'cron' && v.frequency !== 'custom') continue;
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: Object.values(fieldErrors([issue]))[0] ?? issue.message,
        });
      }
    }
    if (v.frequency !== 'custom') {
      if (!parseTime(v.time))
        ctx.addIssue({ code: 'custom', path: ['time'], message: '请选择时间' });
      else if (v.frequency === 'weekly' && !v.weekdays.length)
        ctx.addIssue({ code: 'custom', path: ['weekdays'], message: '至少选择一天' });
    }
  });

type FormValues = z.infer<typeof scheduleSchema>;
const EMPTY_FORM: FormValues = {
  agentId: '',
  name: '',
  cron: '',
  timezone: SH.DEFAULT_TIMEZONE,
  missedPolicy: 'skip',
  prompt: '',
  enabled: true,
  frequency: 'daily',
  time: '09:00',
  weekdays: [],
};
const draftFrom = (s: Schedule): FormValues => {
  const { agentId, name, timezone, missedPolicy, prompt, enabled } = s;
  const d = decodeCron(s.cron);
  return {
    agentId,
    name,
    timezone,
    missedPolicy,
    prompt,
    enabled,
    cron: d ? '' : s.cron,
    frequency: d?.frequency ?? 'custom',
    time: d?.time ?? '09:00',
    weekdays: d?.weekdays ?? [],
  };
};
const toInput = (v: FormValues): ScheduleInput => {
  const { agentId, name, timezone, missedPolicy, prompt, enabled } = v;
  const cron =
    v.frequency === 'custom' ? v.cron : (serializeCron(v.frequency, v.time, v.weekdays) ?? v.cron);
  return { agentId, name, timezone, missedPolicy, prompt, enabled, cron };
};
const nextDue = (s: Schedule) =>
  s.enabled || s.nextDueAt ? fmt.formatZonedDateTime(s.nextDueAt, s.timezone) : '未安排';
const muted = (v: ReactNode, tab?: boolean) => (
  <span className={`text-xs text-muted-foreground${tab ? ' tabular-nums' : ''}`}>{v}</span>
);
const col = <T,>(
  id: string,
  header: string,
  width: string,
  cell: (r: T) => ReactNode,
  f = '',
  sortValue?: (r: T) => string | number | null,
): DataColumn<T> => ({
  id,
  header,
  width,
  cell,
  ...defined({ sortValue }),
  ...(f.includes('l') ? { locked: true } : {}),
  ...(f.includes('n') ? { numeric: true } : {}),
  ...(f.includes('e') ? { align: 'end' as const } : {}),
});
const iconBtn = (
  label: string,
  Icon: typeof I.History,
  onClick: ComponentProps<typeof Button>['onClick'],
  disabled?: boolean,
) => (
  <Button variant="ghost" size="icon-sm" aria-label={label} {...defined({ disabled, onClick })}>
    <Icon />
  </Button>
);

function syncFreq(
  form: UseFormReturn<FormValues>,
  cur: Freq,
  next: Freq,
  firstWeekly: { current: boolean },
) {
  const set = { shouldDirty: true } as const;
  if (next === 'custom') {
    const g =
      cur === 'custom'
        ? form.getValues('cron')
        : serializeCron(cur, form.getValues('time'), form.getValues('weekdays'));
    form.setValue('cron', g ?? '', set);
    return form.clearErrors(['time', 'weekdays']);
  }
  form.clearErrors('cron');
  if (cur === 'custom') {
    const dec = decodeCron(form.getValues('cron'));
    form.setValue('time', dec?.time ?? '09:00', set);
    const fromD = next === 'weekly' && dec?.frequency === 'daily' && firstWeekly.current;
    form.setValue(
      'weekdays',
      fromD ? [...DEFAULT_DAYS] : (dec?.weekdays ?? [...DEFAULT_DAYS]),
      set,
    );
    if (fromD) firstWeekly.current = false;
  } else if (next === 'weekly' && firstWeekly.current && !form.getValues('weekdays').length) {
    form.setValue('weekdays', [...DEFAULT_DAYS], set);
    firstWeekly.current = false;
  }
  if (next === 'daily') form.clearErrors('weekdays');
  form.setValue('cron', '', set);
}

const nameCol = (s: Schedule) => (
  <div className="min-w-0">
    <span className="block truncate font-medium text-fg">{s.name}</span>
    <span className="block truncate text-xs text-muted-foreground">
      {s.agentName ?? '已删除的专家'}
    </span>
  </div>
);
const BASE_COLS: DataColumn<Schedule>[] = [
  col('name', '名称', 'minmax(180px,2fr)', nameCol, 'l', (s) => s.name),
  col('plan', '执行计划', 'minmax(140px,1.2fr)', (s) => muted(`${s.description}（${s.timezone}）`)),
  col('nextDue', '下次触发', '156px', (s) => muted(nextDue(s), true), 'n'),
  col('lastRun', '上次触发', '120px', (s) => muted(fmt.formatRelative(s.lastRunAt))),
];

export function SchedulesPage() {
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/schedules' });
  const view: ListView = search.view ?? 'cards';
  const [schedules, agents] = [Q.useSchedules(), Q.useExperts()];
  const canManage = can(useQuery(Q.meQuery).data, 'schedules.manage');
  const [dialog, setDialog] = useState<'create' | Schedule | null>(null);
  const [deleting, setDeleting] = useState<Schedule | null>(null);
  const runsInsp = useInspector<Schedule>();
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const [toggle, remove] = [Q.useToggleSchedule(), Q.useDeleteSchedule()];

  const items = schedules.data?.pages.flatMap((p) => p.items) ?? [];
  const rowBusy = toggle.isPending || remove.isPending || !canManage;
  const toggleOn = (id: string, enabled: boolean) =>
    !rowBusy &&
    toggle.mutate(
      { id, enabled },
      {
        onSuccess: (_, v) => toastSuccess(v.enabled ? '定时任务已启用' : '定时任务已暂停'),
        onError: toastError,
      },
    );
  const toggleSw = (s: Schedule) => (
    <Switch
      size="sm"
      checked={s.enabled}
      disabled={rowBusy}
      aria-label={`${s.enabled ? '暂停' : '启用'} ${s.name}`}
      onCheckedChange={(on) => toggleOn(s.id, on)}
    />
  );
  const actions = (s: Schedule, withSw: boolean) => (
    <div className="ml-auto flex items-center justify-end gap-1.5">
      {iconBtn(`执行历史 ${s.name}`, I.History, (e) => runsInsp.open(s, e.currentTarget))}
      {withSw && toggleSw(s)}
      {iconBtn(`编辑 ${s.name}`, I.Pencil, () => !rowBusy && setDialog(s), rowBusy)}
      {iconBtn(`删除 ${s.name}`, I.Trash2, () => !rowBusy && setDeleting(s), rowBusy)}
    </div>
  );
  const createBtn = canManage ? (
    <Button ref={createBtnRef} onClick={() => setDialog('create')}>
      <I.Plus data-icon="inline-start" aria-hidden="true" /> 新建定时任务
    </Button>
  ) : undefined;
  const setView = (v: ListView) =>
    void navigate({ to: '/schedules', search: { ...search, view: v }, replace: true });
  const retryBtn = (
    <Button {...OUT_SM} onClick={() => void schedules.refetch()}>
      重试
    </Button>
  );
  const lockFooter = (
    <span className="inline-flex items-center gap-1.5">
      <I.Lock className="size-3.5" aria-hidden="true" />
      当前账户没有管理定时任务的权限，请联系管理员配置。
    </span>
  );
  const delConfirm = deleting && {
    open: true,
    title: '删除定时任务',
    triggerRef: createBtnRef,
    onClose: () => setDeleting(null),
    description: `将删除「${deleting.name}」，之后不再按计划自动运行。`,
    onConfirm: async () => {
      await remove.mutateAsync(deleting.id);
      toastSuccess('定时任务已删除');
    },
  };

  return (
    <CrudCollection
      title="定时任务"
      description={
        items.length
          ? `${schedules.hasNextPage ? '已加载' : '共'} ${items.length} 个定时任务`
          : undefined
      }
      headerActions={
        <>
          {items.length > 0 && <ViewToggle value={view} onChange={setView} />}
          {createBtn}
        </>
      }
      rows={items}
      rowKey={(s) => s.id}
      rowLabel={(s) => s.name}
      columns={[
        ...BASE_COLS,
        col<Schedule>('actions', '操作', '152px', (s) => actions(s, true), 'le'),
      ]}
      tableLabel="定时任务列表"
      view={view}
      loadingRows={3}
      status={schedules.status}
      error={schedules.error}
      onRetry={() => void schedules.refetch()}
      beforeContent={
        schedules.isError && schedules.data ? (
          <PageNote
            tone="danger"
            title="刷新失败，已保留上次列表"
            description={errorMessage(schedules.error)}
            action={retryBtn}
          />
        ) : null
      }
      cardGridClassName="grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))]"
      card={{
        hover: 'shadow',
        title: (s) => s.name,
        subtitle: (s) => s.agentName ?? '已删除的专家',
        actions: toggleSw,
        rows: (s) =>
          BASE_COLS.slice(1).map((c) => ({ label: c.header, value: c.cell?.(s) ?? '—' })),
        footer: (s) => actions(s, false),
      }}
      empty={{
        variant: 'stage',
        scale: 'page',
        specimen: 'schedules',
        title: '还没有定时任务',
        description: '按计划自动触发专家运行，结果会沉淀到运行记录。',
        action: createBtn,
        footer: canManage ? undefined : lockFooter,
      }}
      cursorFooter={{
        className: 'pt-2',
        query: schedules,
        errorVariant: 'note',
        errorTitle: '更多定时任务没有加载出来',
      }}
      inspector={{
        item: runsInsp.item,
        onClose: runsInsp.close,
        triggerRef: runsInsp.triggerRef,
        size: 'lg',
        title: '执行历史',
        description: (s) => `${s.name} · ${s.description}（${s.timezone}）`,
        children: (s) => <ScheduleRunsBody schedule={s} canManage={canManage} />,
      }}
      confirm={delConfirm}
      extra={
        dialog && (
          <ScheduleDialog
            {...(dialog === 'create' ? {} : { schedule: dialog })}
            agents={agents.data ?? []}
            agentsError={agents.isError ? agents.error : null}
            onRetryAgents={() => void agents.refetch()}
            onClose={() => setDialog(null)}
          />
        )
      }
    />
  );
}

function ScheduleRunsBody({ schedule, canManage }: { schedule: Schedule; canManage: boolean }) {
  const location = useLocation();
  const [runs, retry] = [Q.useScheduleRuns(schedule.id), Q.useRetryScheduleRun(schedule.id)];
  if (runs.isPending) return <S.LoadingState rows={3} />;
  if (runs.isError) return <S.ErrorState error={runs.error} onRetry={() => void runs.refetch()} />;
  if (!runs.data?.length)
    return (
      <S.EmptyState
        variant="idle"
        scale="inline"
        icon={<I.Clock className="size-4" aria-hidden="true" />}
        title="还没有触发执行过"
        description="到达下一次计划时间后，运行记录会显示在这里。"
      />
    );
  const zdt = (v: string | null) => fmt.formatZonedDateTime(v, schedule.timezone);
  const retryRun = (id: string) =>
    retry.mutate(id, { onSuccess: () => toastSuccess('已重新排队执行'), onError: toastError });
  const cols: DataColumn<ScheduleRun>[] = [
    col('status', '状态', '84px', (r) => <RunStatusBadge status={r.status} />, 'l'),
    col('started', '开始时间', '148px', (r) =>
      muted(
        <>
          {zdt(r.startedAt ?? r.createdAt)}
          {!r.startedAt && <span className="ml-1 text-2xs">创建</span>}
        </>,
        true,
      ),
    ),
    col('ended', '结束时间', '148px', (r) => muted(zdt(r.endedAt), true)),
    col(
      'latency',
      '耗时',
      '88px',
      (r) =>
        muted(
          <>
            {fmt.formatDuration(r.latencyMs)}
            {r.costUsd !== null && (
              <span className="block text-2xs">{fmt.formatCost(r.costUsd)}</span>
            )}
          </>,
          true,
        ),
      'n',
    ),
    col('error', '失败原因', 'minmax(140px,1fr)', (r) => (
      <div className="min-w-0 text-xs text-muted-foreground">
        <span className="block truncate" title={r.error ?? undefined}>
          {r.error ?? '—'}
        </span>
        {r.errorKind && <span className="block text-2xs">{r.errorKind}</span>}
      </div>
    )),
    col(
      'actions',
      '操作',
      '108px',
      (r) => (
        <div className="flex items-center justify-end gap-2">
          {canManage && schedule.enabled && (r.status === 'failed' || r.status === 'timeout') && (
            <Button
              {...OUT_SM}
              disabled={retry.isPending}
              aria-label={`重试 ${r.id}`}
              onClick={() => retryRun(r.id)}
            >
              重试
            </Button>
          )}
          <Link
            to="/runs/$runId"
            params={{ runId: r.id }}
            search={{ backTo: location.href }}
            className="text-xs text-link underline underline-offset-2"
          >
            查看
          </Link>
        </div>
      ),
      'le',
    ),
  ];
  return (
    <DataTable
      rows={runs.data}
      columns={cols}
      rowKey={(r) => r.id}
      label={`${schedule.name} 的执行历史`}
      hideRowCount
    />
  );
}

function FreqWatcher({
  form,
  prevFreq,
  firstWeekly,
}: {
  form: UseFormReturn<FormValues>;
  prevFreq: { current: Freq };
  firstWeekly: { current: boolean };
}) {
  useEffect(
    () =>
      form.watch((v, info) => {
        if (info.name === 'frequency' && v.frequency && v.frequency !== prevFreq.current) {
          const cur = prevFreq.current;
          prevFreq.current = v.frequency;
          syncFreq(form, cur, v.frequency, firstWeekly);
        }
      }).unsubscribe,
    [form, prevFreq, firstWeekly],
  );
  return null;
}

type DialogProps = {
  schedule?: Schedule;
  agents: AgentSummary[];
  agentsError: unknown;
  onRetryAgents: () => void;
  onClose: () => void;
};

const DEL_MSG = '该定时任务已被删除，当前草稿已保留；可另存为新建。';
const a11y = (m: { id: string; invalid: boolean; describedBy: string | undefined }) => ({
  id: m.id,
  'aria-invalid': m.invalid,
  'aria-describedby': m.describedBy,
});

function ScheduleDialog({ schedule, agents, agentsError, onRetryAgents, onClose }: DialogProps) {
  const client = useQueryClient();
  const truncated = Q.useAgentsTruncated().data ?? false;
  const initial = schedule ? draftFrom(schedule) : EMPTY_FORM;
  const [reloadDlg, setReloadDlg] = useState<{ open: boolean; err: string | null }>({
    open: false,
    err: null,
  });
  const [conflict, setConflict] = useState<'stale' | 'deleted' | null>(null);
  const [reloading, setReloading] = useState(false);
  const [baseline, setBaseline] = useState(schedule?.updatedAt);
  const [timeCtrl] = useState(createTimeInputController);
  const [firstWeekly, prevFreq] = [useRef(true), useRef<Freq>(initial.frequency)];
  const [create, update] = [Q.useCreateSchedule(), Q.useUpdateSchedule()];

  const agentOptions = [
    ...(schedule && !agents.some((a) => a.id === schedule.agentId)
      ? [{ value: schedule.agentId, label: schedule.agentName ?? '已删除的专家' }]
      : []),
    ...agents.map((agent) => ({ value: agent.id, label: agent.name, agent })),
  ];

  const onSubmit = async (v: FormValues) => {
    const { agentId, ...rest } = toInput(v);
    if (!schedule) {
      await create.mutateAsync({ agentId, ...rest });
      return toastSuccess('定时任务已创建');
    }
    try {
      await update.mutateAsync({
        id: schedule.id,
        input: { ...rest, expectedUpdatedAt: baseline },
      });
      toastSuccess('定时任务已更新');
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'CONFLICT_STALE' || err.code === 'NOT_FOUND')) {
        const isDel = err.code === 'NOT_FOUND';
        setConflict(isDel ? 'deleted' : 'stale');
        throw new Error(
          isDel ? DEL_MSG : '定时任务已被修改；当前草稿已保留，请加载最新版本后重新编辑。',
        );
      }
      throw err;
    }
  };

  return (
    <FD.FormDialog
      onClose={onClose}
      title={schedule ? '编辑定时任务' : '新建定时任务'}
      className="max-w-256 sm:max-w-256"
      schema={scheduleSchema}
      defaultValues={initial}
      submitLabel={schedule ? '保存更改' : '创建任务'}
      pendingLabel={schedule ? '保存中…' : '创建中…'}
      draft="这次填写的定时任务内容会丢失。"
      pending={reloading}
      onSubmit={onSubmit}
    >
      {(form, { pending }) => {
        const w = form.watch();
        const fp = { control: form.control, disabled: pending };
        const sp = { ...fp, className: 'min-w-0' };
        const tzChoices =
          w.timezone && !KNOWN_TZ.has(w.timezone)
            ? [{ value: w.timezone, label: w.timezone }, ...TZ_OPTS]
            : TZ_OPTS;
        const reload = async () => {
          if (!schedule || pending) return;
          setReloading(true);
          try {
            await client.refetchQueries({ queryKey: Q.opsKeys.schedules }, { throwOnError: true });
            const latest = client
              .getQueryData<InfiniteData<CursorPage<Schedule>>>(Q.opsKeys.schedules)
              ?.pages.flatMap((p) => p.items)
              .find((i) => i.id === schedule.id);
            if (!latest) {
              setConflict('deleted');
              throw new Error(DEL_MSG);
            }
            const nextDraft = draftFrom(latest);
            prevFreq.current = nextDraft.frequency;
            firstWeekly.current = true;
            form.reset(nextDraft);
            setBaseline(latest.updatedAt);
            setConflict(null);
            setReloadDlg({ open: false, err: null });
          } finally {
            setReloading(false);
          }
        };
        const saveAsNew = form.handleSubmit(async (v) => {
          if (pending) return;
          await create.mutateAsync(toInput(v)).then(() => {
            toastSuccess('定时任务已创建');
            onClose();
          }, toastError);
        });
        const isDel = conflict === 'deleted';
        const lockAgent = pending || Boolean(schedule);
        const curAgent = agents.find((a) => a.id === w.agentId) ?? null;
        return (
          <>
            <FreqWatcher form={form} prevFreq={prevFreq} firstWeekly={firstWeekly} />
            {conflict && (
              <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
                <p>
                  {isDel
                    ? '定时任务已被删除，当前草稿已保留。'
                    : '定时任务已被修改，当前草稿已保留。加载最新版本会放弃此草稿。'}
                </p>
                <Button
                  {...OUT_SM}
                  type="button"
                  disabled={pending}
                  onClick={
                    isDel ? () => void saveAsNew() : () => setReloadDlg({ open: true, err: null })
                  }
                >
                  {isDel ? '另存为新建' : '重新加载'}
                </Button>
              </div>
            )}
            {Boolean(agentsError) && (
              <S.ErrorState
                error={agentsError}
                onRetry={onRetryAgents}
                title="专家列表没有加载出来"
              />
            )}
            <div className="@container grid grid-cols-1 gap-6 @min-[800px]:grid-cols-[minmax(0,1fr)_320px]">
              <F.FieldGroup className="gap-4">
                <FD.FormField {...fp} name="name" label="名称" required placeholder="任务名称" />
                <FD.TextareaField
                  {...fp}
                  name="prompt"
                  label="任务内容"
                  required
                  rows={8}
                  placeholder="希望专家定期完成什么？"
                />
                <FD.FormField
                  {...fp}
                  name="agentId"
                  label="执行专家"
                  required
                  disabled={lockAgent}
                  description={schedule ? '创建后不可更换' : undefined}
                >
                  {(f, m) => (
                    <AgentPicker
                      triggerVariant="field"
                      agent={curAgent}
                      agentId={f.value}
                      agentOptions={agentOptions}
                      truncated={truncated}
                      onSwitchAgent={f.onChange}
                      triggerRef={f.ref}
                      onBlur={f.onBlur}
                      placeholder="选择专家"
                      triggerId={m.id}
                      triggerAriaLabel="执行专家"
                      triggerClassName="max-w-60 min-w-0"
                      disabled={lockAgent}
                      ariaInvalid={m.invalid}
                      ariaDescribedby={m.describedBy}
                    />
                  )}
                </FD.FormField>
              </F.FieldGroup>
              <F.FieldSet variant="aside" className="w-full gap-5 @min-[800px]:self-start">
                <F.FieldLegend className="mb-0 flex h-8 items-center">执行计划</F.FieldLegend>
                <F.FieldGroup className="gap-5">
                  <div
                    className={cn(
                      'grid gap-3',
                      w.frequency === 'custom' ? 'grid-cols-1' : 'grid-cols-2',
                    )}
                  >
                    <FD.SelectField {...sp} name="frequency" label="频率" options={FREQ_OPTS} />
                    {w.frequency !== 'custom' && (
                      <FD.FormField {...sp} name="time" label="时间" required>
                        {(f, m) => (
                          <TimeInput
                            controller={timeCtrl}
                            ref={(n) => f.ref(n ? { focus: () => timeCtrl.focus() } : null)}
                            hourCycle={24}
                            value={f.value || null}
                            onValueChange={(n) => f.onChange(n ?? '')}
                            onBlur={(e) => {
                              if (!isInside(e)) f.onBlur();
                            }}
                            disabled={pending}
                            required
                            {...a11y(m)}
                          />
                        )}
                      </FD.FormField>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <FD.SelectField {...sp} name="timezone" label="时区" options={tzChoices} />
                    <FD.SelectField
                      {...sp}
                      name="missedPolicy"
                      label="错过触发"
                      options={MISSED_OPTS}
                    />
                  </div>
                  {w.frequency === 'weekly' && (
                    <FD.FormField {...fp} name="weekdays" label="星期" required>
                      {(f, m) => (
                        <ToggleGroup
                          ref={f.ref}
                          multiple
                          size="icon"
                          spacing={2}
                          tabIndex={-1}
                          value={f.value}
                          onValueChange={(n) => {
                            firstWeekly.current = false;
                            f.onChange(n);
                          }}
                          onBlur={f.onBlur}
                          disabled={pending}
                          aria-label="星期"
                          {...a11y(m)}
                          className="flex-wrap"
                        >
                          {WEEKDAYS.map(([val, label, name]) => (
                            <ToggleGroupItem key={val} value={val} aria-label={name}>
                              {label}
                            </ToggleGroupItem>
                          ))}
                        </ToggleGroup>
                      )}
                    </FD.FormField>
                  )}
                  {w.frequency === 'custom' && (
                    <FD.FormField
                      {...fp}
                      name="cron"
                      label="cron"
                      required
                      mono
                      placeholder="0 9 * * *"
                      description="五段：分 时 日 月 周，按任务时区解析；切换频率会替换此表达式。"
                    />
                  )}
                  <FD.SwitchField {...fp} name="enabled" label="启用" />
                </F.FieldGroup>
              </F.FieldSet>
            </div>
            <ConfirmDialog
              open={reloadDlg.open}
              onClose={() => !pending && setReloadDlg({ open: false, err: null })}
              title="放弃草稿并加载最新版本？"
              description="当前未保存的更改会丢失。加载失败时会保留当前草稿。"
              confirmLabel="放弃并加载"
              confirmDisabled={pending}
              onConfirm={reload}
              onError={(e) => setReloadDlg((s) => ({ ...s, err: errorMessage(e) }))}
            >
              {reloadDlg.err && <F.FieldError>{reloadDlg.err}</F.FieldError>}
            </ConfirmDialog>
          </>
        );
      }}
    </FD.FormDialog>
  );
}
