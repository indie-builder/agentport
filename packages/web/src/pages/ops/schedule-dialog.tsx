import type { AgentSummary, CursorPage, Schedule, ScheduleInput } from '@agentport/shared';
import { DEFAULT_TIMEZONE, scheduleInputSchema, scheduleMissedPolicySchema } from '@agentport/shared';
import { type InfiniteData, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { type UseFormReturn, Watch } from 'react-hook-form';
import { z } from 'zod';

import { AgentPicker } from '../../components/agent/agent-picker.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { toOpts } from '../../components/crud-collection.js';
import * as FD from '../../components/form-dialog.js';
import * as S from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import * as F from '../../components/ui/field.js';
import { createTimeInputController, TimeInput } from '../../components/ui/time-input.js';
import { ToggleGroup, ToggleGroupItem } from '../../components/ui/toggle-group.js';
import { ApiError, errorMessage } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatCronRunTime, getNextCronRuns } from '../../lib/cron-preview.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

type Freq = 'daily' | 'weekly' | 'custom';
const FREQ_OPTS = toOpts<Freq>({ daily: '每天', weekly: '每周', custom: '自定义 cron' });
const MISSED_OPTS = toOpts({ skip: '跳过', run_once: '补跑一次' });
const WEEKDAYS = ['1一', '2二', '3三', '4四', '5五', '6六', '0日'].map(
  (s) => [s[0] ?? '', s[1] ?? '', `周${s[1] ?? ''}`] as const,
);
const DEFAULT_DAYS = ['1', '2', '3', '4', '5'];
const TZ_OPTS = [...Intl.supportedValuesOf('timeZone')].sort().map((v) => ({ value: v, label: v }));
const KNOWN_TZ = new Set(TZ_OPTS.map((o) => o.value));
const OUT_SM = { variant: 'outline', size: 'sm' } as const;
const DEL_MSG = '该定时任务已被删除，当前草稿已保留；可另存为新建。';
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
  return !list.length || list.some((d) => d < 0 || d > 6) ? null : `${t.m} ${t.h} * * ${list.join(',')}`;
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

const sh = scheduleInputSchema.shape;
const scheduleSchema = z
  .object({
    agentId: sh.agentId,
    name: sh.name,
    prompt: sh.prompt,
    cron: z.string(),
    timezone: sh.timezone.unwrap(),
    missedPolicy: scheduleMissedPolicySchema,
    enabled: z.boolean(),
    frequency: z.enum(['daily', 'weekly', 'custom']),
    time: z.string(),
    weekdays: z.array(z.string()),
  })
  .superRefine((v, ctx) => {
    if (v.frequency === 'custom') {
      const r = sh.cron.safeParse(v.cron);
      if (!r.success)
        for (const i of r.error.issues) ctx.addIssue({ code: 'custom', path: ['cron'], message: i.message });
    } else if (!parseTime(v.time)) ctx.addIssue({ code: 'custom', path: ['time'], message: '请选择时间' });
    else if (v.frequency === 'weekly' && !v.weekdays.length)
      ctx.addIssue({ code: 'custom', path: ['weekdays'], message: '至少选择一天' });
  });

type FormValues = z.infer<typeof scheduleSchema>;
const EMPTY_FORM: FormValues = {
  agentId: '',
  name: '',
  cron: '',
  timezone: DEFAULT_TIMEZONE,
  missedPolicy: 'skip',
  prompt: '',
  enabled: true,
  frequency: 'daily',
  time: '09:00',
  weekdays: [],
};
const draftFrom = (s: Schedule): FormValues => {
  const d = decodeCron(s.cron);
  return {
    agentId: s.agentId,
    name: s.name,
    timezone: s.timezone,
    missedPolicy: s.missedPolicy,
    prompt: s.prompt,
    enabled: s.enabled,
    cron: d ? '' : s.cron,
    frequency: d?.frequency ?? 'custom',
    time: d?.time ?? '09:00',
    weekdays: d?.weekdays ?? [],
  };
};
const toInput = ({ frequency, time, weekdays, cron, ...rest }: FormValues): ScheduleInput => ({
  ...rest,
  cron: frequency === 'custom' ? cron : (serializeCron(frequency, time, weekdays) ?? cron),
});
const a11y = (m: { id: string; invalid: boolean; describedBy: string | undefined }) => ({
  id: m.id,
  'aria-invalid': m.invalid,
  'aria-describedby': m.describedBy,
});

function syncFreq(form: UseFormReturn<FormValues>, cur: Freq, next: Freq, firstWeekly: { current: boolean }) {
  const set = { shouldDirty: true } as const;
  if (next === 'custom') {
    form.setValue(
      'cron',
      (cur === 'custom'
        ? form.getValues('cron')
        : serializeCron(cur, form.getValues('time'), form.getValues('weekdays'))) ?? '',
      set,
    );
    return form.clearErrors(['time', 'weekdays']);
  }
  form.clearErrors('cron');
  if (cur === 'custom') {
    const dec = decodeCron(form.getValues('cron'));
    form.setValue('time', dec?.time ?? '09:00', set);
    const fromD = next === 'weekly' && dec?.frequency === 'daily' && firstWeekly.current;
    form.setValue('weekdays', fromD ? [...DEFAULT_DAYS] : (dec?.weekdays ?? [...DEFAULT_DAYS]), set);
    if (fromD) firstWeekly.current = false;
  } else if (next === 'weekly' && firstWeekly.current && !form.getValues('weekdays').length) {
    form.setValue('weekdays', [...DEFAULT_DAYS], set);
    firstWeekly.current = false;
  }
  if (next === 'daily') form.clearErrors('weekdays');
  form.setValue('cron', '', set);
}

function FreqWatcher(p: {
  form: UseFormReturn<FormValues>;
  prevFreq: { current: Freq };
  firstWeekly: { current: boolean };
}) {
  useEffect(
    () =>
      p.form.watch((v, info) => {
        if (info.name === 'frequency' && v.frequency && v.frequency !== p.prevFreq.current) {
          const cur = p.prevFreq.current;
          p.prevFreq.current = v.frequency;
          syncFreq(p.form, cur, v.frequency, p.firstWeekly);
        }
      }).unsubscribe,
    [p.form, p.prevFreq, p.firstWeekly],
  );
  return null;
}

export function ScheduleDialog({
  schedule,
  agents,
  agentsError,
  onRetryAgents,
  onClose,
}: {
  schedule?: Schedule;
  agents: AgentSummary[];
  agentsError: unknown;
  onRetryAgents: () => void;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const truncated = Q.useAgentsTruncated().data ?? false;
  const initial = schedule ? draftFrom(schedule) : EMPTY_FORM;
  const [reloadDlg, setReloadDlg] = useState<{ open: boolean; err: string | null }>({ open: false, err: null });
  const [conflict, setConflict] = useState<'stale' | 'deleted' | null>(null);
  const [reloading, setReloading] = useState(false);
  const [baseline, setBaseline] = useState(schedule?.updatedAt);
  const [timeCtrl] = useState(createTimeInputController);
  const firstWeekly = useRef(true);
  const prevFreq = useRef<Freq>(initial.frequency);
  const create = Q.useCreateSchedule();
  const update = Q.useUpdateSchedule();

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
      await update.mutateAsync({ id: schedule.id, input: { ...rest, expectedUpdatedAt: baseline } });
      toastSuccess('定时任务已更新');
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'CONFLICT_STALE' || err.code === 'NOT_FOUND')) {
        const isDel = err.code === 'NOT_FOUND';
        setConflict(isDel ? 'deleted' : 'stale');
        throw new Error(isDel ? DEL_MSG : '定时任务已被修改；当前草稿已保留，请加载最新版本后重新编辑。');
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
        const fp = { control: form.control, disabled: pending };
        const sp = { ...fp, className: 'min-w-0' };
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
          if (!pending)
            await create.mutateAsync(toInput(v)).then(() => {
              toastSuccess('定时任务已创建');
              onClose();
            }, toastError);
        });
        const isDel = conflict === 'deleted';
        const lockAgent = pending || Boolean(schedule);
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
                  onClick={isDel ? () => void saveAsNew() : () => setReloadDlg({ open: true, err: null })}
                >
                  {isDel ? '另存为新建' : '重新加载'}
                </Button>
              </div>
            )}
            {Boolean(agentsError) && (
              <S.ErrorState error={agentsError} onRetry={onRetryAgents} title="专家列表没有加载出来" />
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
                      agent={agents.find((a) => a.id === f.value) ?? null}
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
              <Watch
                control={form.control}
                name={['frequency', 'time', 'weekdays', 'cron', 'timezone']}
                render={([frequency, time, weekdays, cron, timezone]) => {
                  const tzChoices =
                    timezone && !KNOWN_TZ.has(timezone) ? [{ value: timezone, label: timezone }, ...TZ_OPTS] : TZ_OPTS;
                  const effectiveCron =
                    frequency === 'custom' ? cron : (serializeCron(frequency, time, weekdays) ?? '');
                  const previewRuns = effectiveCron.trim()
                    ? getNextCronRuns(effectiveCron, 3, timezone ? { timeZone: timezone } : undefined)
                    : null;
                  return (
                    <F.FieldSet variant="aside" className="w-full gap-5 @min-[800px]:self-start">
                      <F.FieldLegend className="mb-0 flex h-8 items-center">执行计划</F.FieldLegend>
                      <F.FieldGroup className="gap-5">
                        <div className={cn('grid gap-3', frequency === 'custom' ? 'grid-cols-1' : 'grid-cols-2')}>
                          <FD.SelectField {...sp} name="frequency" label="频率" options={FREQ_OPTS} />
                          {frequency !== 'custom' && (
                            <FD.FormField {...sp} name="time" label="时间" required>
                              {(f, m) => (
                                <TimeInput
                                  controller={timeCtrl}
                                  ref={(n) => f.ref(n ? { focus: () => timeCtrl.focus() } : null)}
                                  hourCycle={24}
                                  value={f.value || null}
                                  onValueChange={(n) => f.onChange(n ?? '')}
                                  onBlur={(e) => !isInside(e) && f.onBlur()}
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
                          <FD.SelectField {...sp} name="missedPolicy" label="错过触发" options={MISSED_OPTS} />
                        </div>
                        {frequency === 'weekly' && (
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
                        {frequency === 'custom' && (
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
                        <div className="flex flex-col gap-1.5 rounded-item border border-line bg-surface px-3 py-2.5">
                          <span className="text-xs font-medium text-muted-foreground">接下来 3 次执行时间</span>
                          {previewRuns && previewRuns.length > 0 ? (
                            <ol className="flex flex-col gap-1">
                              {previewRuns.map((dt, idx) => (
                                <li
                                  key={dt.getTime()}
                                  className="flex items-center gap-2 font-mono text-xs tabular-nums text-fg"
                                >
                                  <span className="text-muted-foreground">{idx + 1}.</span>
                                  <span>{formatCronRunTime(dt, timezone || undefined)}</span>
                                </li>
                              ))}
                            </ol>
                          ) : (
                            <p className="text-xs text-muted-foreground">
                              {effectiveCron.trim()
                                ? '表达式无法匹配未来执行时间，请检查格式'
                                : '选择时间或输入 cron 表达式以预览'}
                            </p>
                          )}
                        </div>
                        <FD.SwitchField {...fp} name="enabled" label="启用" />
                      </F.FieldGroup>
                    </F.FieldSet>
                  );
                }}
              />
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
