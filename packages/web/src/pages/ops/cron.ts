import {
  type AgentSummary,
  type CursorPage,
  DEFAULT_TIMEZONE,
  type Schedule,
  type ScheduleInput,
  scheduleInputSchema,
  scheduleMissedPolicySchema,
} from '@agentport/shared';
import { type InfiniteData, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { ApiError } from '../../lib/api.js';
import { fieldErrors } from '../../lib/form.js';
import { opsKeys, useCreateSchedule, useUpdateSchedule } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

export type ScheduleFrequency = 'daily' | 'weekly' | 'custom';

export const frequencyOptions: { value: ScheduleFrequency; label: string }[] = [
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'custom', label: '自定义 cron' },
];

export const weekdayOptions = [
  { value: '1', label: '一', name: '周一' },
  { value: '2', label: '二', name: '周二' },
  { value: '3', label: '三', name: '周三' },
  { value: '4', label: '四', name: '周四' },
  { value: '5', label: '五', name: '周五' },
  { value: '6', label: '六', name: '周六' },
  { value: '0', label: '日', name: '周日' },
] as const;

const defaultWeekdays = ['1', '2', '3', '4', '5'];
const timeZoneOptions = [...Intl.supportedValuesOf('timeZone')]
  .sort()
  .map((value) => ({ value, label: value }));
const knownTimeZones = new Set(timeZoneOptions.map((o) => o.value));

export const missedPolicyOptions = [
  { value: 'skip', label: '跳过' },
  { value: 'run_once', label: '补跑一次' },
] as const;

function parseTime(value: string) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return m ? { hours: Number(m[1]), minutes: Number(m[2]) } : null;
}

function timeFromCronParts(minStr: string, hourStr: string) {
  const m = Number(minStr);
  const h = Number(hourStr);
  return Number.isInteger(m) && Number.isInteger(h) && h <= 23 && m <= 59
    ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
    : null;
}

function serializeCron(
  frequency: Exclude<ScheduleFrequency, 'custom'>,
  time: string,
  weekdays: string[],
) {
  const p = parseTime(time);
  if (!p) return null;
  if (frequency === 'daily') return `${p.minutes} ${p.hours} * * *`;
  const days = [...new Set(weekdays.map(Number))].sort((a, b) => a - b);
  return days.length === 0 || days.some((d) => d < 0 || d > 6)
    ? null
    : `${p.minutes} ${p.hours} * * ${days.join(',')}`;
}

function decodeCron(
  cron: string,
): { frequency: 'daily' | 'weekly'; time: string; weekdays: string[] } | null {
  const daily = /^(\d+) (\d+) \* \* \*$/.exec(cron);
  if (daily) {
    const time = timeFromCronParts(daily[1] ?? '', daily[2] ?? '');
    return time && serializeCron('daily', time, []) === cron
      ? { frequency: 'daily', time, weekdays: [] }
      : null;
  }
  const weekly = /^(\d+) (\d+) \* \* ([0-9,]+)$/.exec(cron);
  if (!weekly) return null;
  const time = timeFromCronParts(weekly[1] ?? '', weekly[2] ?? '');
  if (!time) return null;
  const rawDays = (weekly[3] ?? '').split(',');
  if (rawDays.some((d) => !/^\d$/.test(d) || Number(d) < 0 || Number(d) > 6)) return null;
  return serializeCron('weekly', time, rawDays) === cron
    ? { frequency: 'weekly', time, weekdays: rawDays }
    : null;
}

const scheduleFormSchema = z
  .object({
    agentId: z.string(),
    name: z.string(),
    cron: z.string(),
    timezone: z.string(),
    missedPolicy: scheduleMissedPolicySchema,
    prompt: z.string(),
    enabled: z.boolean(),
    frequency: z.enum(['daily', 'weekly', 'custom']),
    time: z.string(),
    weekdays: z.array(z.string()),
  })
  .superRefine((values, ctx) => {
    const cron =
      values.frequency === 'custom'
        ? values.cron
        : (serializeCron(values.frequency, values.time, values.weekdays) ?? '');
    const parsed = scheduleInputSchema.safeParse({ ...values, cron });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? 'form');
        if (key === 'cron' && values.frequency !== 'custom') continue;
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: Object.values(fieldErrors([issue]))[0] ?? issue.message,
        });
      }
    }
    if (values.frequency !== 'custom') {
      if (!parseTime(values.time))
        ctx.addIssue({ code: 'custom', path: ['time'], message: '请选择时间' });
      else if (values.frequency === 'weekly' && values.weekdays.length === 0) {
        ctx.addIssue({ code: 'custom', path: ['weekdays'], message: '至少选择一天' });
      }
    }
  });

export type ScheduleFormValues = z.infer<typeof scheduleFormSchema>;

const emptyScheduleForm: ScheduleFormValues = {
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

function draftFromSchedule(schedule: Schedule): ScheduleFormValues {
  const decoded = decodeCron(schedule.cron);
  return {
    agentId: schedule.agentId,
    name: schedule.name,
    cron: decoded ? '' : schedule.cron,
    timezone: schedule.timezone,
    missedPolicy: schedule.missedPolicy,
    prompt: schedule.prompt,
    enabled: schedule.enabled,
    frequency: decoded?.frequency ?? 'custom',
    time: decoded?.time ?? '09:00',
    weekdays: decoded?.weekdays ?? [],
  };
}

function projectScheduleInput(values: ScheduleFormValues): ScheduleInput {
  const cron =
    values.frequency === 'custom'
      ? values.cron
      : (serializeCron(values.frequency, values.time, values.weekdays) ?? values.cron);
  return {
    agentId: values.agentId,
    name: values.name,
    cron,
    timezone: values.timezone,
    missedPolicy: values.missedPolicy,
    prompt: values.prompt,
    enabled: values.enabled,
  };
}

export function buildTimeZoneChoices(tz: string) {
  return tz && !knownTimeZones.has(tz)
    ? [{ value: tz, label: tz }, ...timeZoneOptions]
    : timeZoneOptions;
}

export function buildScheduleAgentOptions(agents: AgentSummary[], schedule?: Schedule) {
  return [
    ...(schedule && !agents.some((a) => a.id === schedule.agentId)
      ? [{ value: schedule.agentId, label: schedule.agentName ?? '已删除的专家' }]
      : []),
    ...agents.map((agent) => ({ value: agent.id, label: agent.name, agent })),
  ];
}

export function useScheduleEditor(schedule: Schedule | undefined, onFinish: () => void) {
  const client = useQueryClient();
  const firstWeekly = useRef(true);
  const [confirmReload, setConfirmReload] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [baseline, setBaseline] = useState(schedule?.updatedAt);
  const form = useZodForm(scheduleFormSchema, {
    defaultValues: schedule ? draftFromSchedule(schedule) : emptyScheduleForm,
  });
  const create = useCreateSchedule();
  const update = useUpdateSchedule();
  const pending = create.isPending || update.isPending || reloading;

  const reload = async () => {
    if (!schedule || pending) return;
    setReloading(true);
    try {
      await client.refetchQueries({ queryKey: opsKeys.schedules }, { throwOnError: true });
      const latest = client
        .getQueryData<InfiniteData<CursorPage<Schedule>>>(opsKeys.schedules)
        ?.pages.flatMap((page) => page.items)
        .find((item) => item.id === schedule.id);
      if (!latest) {
        setDeleted(true);
        throw new Error('该定时任务已被删除，当前草稿已保留；可另存为新建。');
      }
      form.reset(draftFromSchedule(latest));
      firstWeekly.current = true;
      setBaseline(latest.updatedAt);
      setConflict(false);
      setDeleted(false);
      setConfirmReload(false);
      setReloadError(null);
    } finally {
      setReloading(false);
    }
  };

  const changeFrequency = (next: ScheduleFrequency) => {
    const current = form.getValues('frequency');
    if (next === current) return;
    if (next === 'custom') {
      const cron =
        current === 'custom'
          ? form.getValues('cron')
          : serializeCron(current, form.getValues('time'), form.getValues('weekdays'));
      form.setValue('cron', cron ?? '', { shouldDirty: true });
      form.clearErrors(['time', 'weekdays']);
    } else {
      form.clearErrors('cron');
      if (current === 'custom') {
        const decoded = decodeCron(form.getValues('cron'));
        form.setValue('time', decoded?.time ?? '09:00', { shouldDirty: true });
        const weeklyFromDaily =
          next === 'weekly' && decoded?.frequency === 'daily' && firstWeekly.current;
        form.setValue(
          'weekdays',
          weeklyFromDaily ? [...defaultWeekdays] : (decoded?.weekdays ?? [...defaultWeekdays]),
          { shouldDirty: true },
        );
        if (weeklyFromDaily) firstWeekly.current = false;
      } else if (
        next === 'weekly' &&
        firstWeekly.current &&
        form.getValues('weekdays').length === 0
      ) {
        form.setValue('weekdays', [...defaultWeekdays], { shouldDirty: true });
        firstWeekly.current = false;
      }
      if (next === 'daily') form.clearErrors('weekdays');
      form.setValue('cron', '', { shouldDirty: true });
    }
    form.setValue('frequency', next, { shouldDirty: true });
  };

  const createCb = {
    onSuccess: () => {
      toastSuccess('定时任务已创建');
      onFinish();
    },
    onError: toastError,
  };
  const submit = form.handleSubmit((values) => {
    if (pending) return;
    const input = projectScheduleInput(values);
    if (!schedule) return create.mutate(input, createCb);
    update.mutate(
      { id: schedule.id, input: { ...input, expectedUpdatedAt: baseline } },
      {
        onSuccess: () => {
          toastSuccess('定时任务已更新');
          onFinish();
        },
        onError: (err) => {
          if (
            err instanceof ApiError &&
            (err.code === 'CONFLICT_STALE' || err.code === 'NOT_FOUND')
          ) {
            setConflict(true);
            if (err.code === 'NOT_FOUND') setDeleted(true);
            toastError(
              new Error(
                err.code === 'NOT_FOUND'
                  ? '该定时任务已被删除，当前草稿已保留；可另存为新建。'
                  : '定时任务已被修改；当前草稿已保留，请加载最新版本后重新编辑。',
              ),
            );
            return;
          }
          toastError(err);
        },
      },
    );
  });
  const saveAsNew = form.handleSubmit((values) => {
    if (!pending && deleted) create.mutate(projectScheduleInput(values), createCb);
  });

  return {
    form,
    firstWeekly,
    pending,
    conflict,
    deleted,
    confirmReload,
    setConfirmReload,
    reloadError,
    setReloadError,
    reload,
    changeFrequency,
    submit,
    saveAsNew,
  };
}
