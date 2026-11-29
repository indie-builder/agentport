import { useState } from 'react';
import {
  type Control,
  Controller,
  type FieldErrors,
  type FieldPath,
  type UseFormRegister,
  type UseFormSetValue,
} from 'react-hook-form';
import { FormField, SelectInput, type SelectOption } from '../../components/form-fields.js';
import { FieldGroup, FieldLegend, FieldSet } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Switch } from '../../components/ui/switch.js';
import { createTimeInputController, TimeInput } from '../../components/ui/time-input.js';
import { ToggleGroup, ToggleGroupItem } from '../../components/ui/toggle-group.js';
import { cn } from '../../lib/cn.js';
import {
  buildTimeZoneChoices,
  frequencyOptions,
  missedPolicyOptions,
  type ScheduleFormValues,
  type ScheduleFrequency,
  weekdayOptions,
} from './cron.js';

export function ariaErr(hasError: unknown, id: string) {
  return {
    'aria-invalid': Boolean(hasError),
    ...(hasError ? { 'aria-describedby': id } : {}),
  };
}

function SelectField(p: {
  control: Control<ScheduleFormValues>;
  name: FieldPath<ScheduleFormValues>;
  id: string;
  label: string;
  options: readonly SelectOption[];
  disabled: boolean;
  error?: string | undefined;
  onChange?: ((value: string) => void) | undefined;
}) {
  return (
    <FormField
      label={p.label}
      htmlFor={p.id}
      disabled={p.disabled}
      error={p.error}
      errorId={`${p.id}-error`}
      className="min-w-0 gap-1.5"
    >
      <Controller
        control={p.control}
        name={p.name}
        render={({ field }) => (
          <SelectInput
            id={p.id}
            disabled={p.disabled}
            value={String(field.value)}
            options={p.options}
            triggerRef={field.ref}
            onBlur={field.onBlur}
            {...ariaErr(p.error, `${p.id}-error`)}
            onValueChange={p.onChange ?? field.onChange}
          />
        )}
      />
    </FormField>
  );
}

export function SchedulePlanFields({
  control,
  register,
  setValue,
  errors,
  watched,
  pending,
  onChangeFrequency,
  onTouchWeekdays,
}: {
  control: Control<ScheduleFormValues>;
  register: UseFormRegister<ScheduleFormValues>;
  setValue: UseFormSetValue<ScheduleFormValues>;
  errors: FieldErrors<ScheduleFormValues>;
  watched: ScheduleFormValues;
  pending: boolean;
  onChangeFrequency: (next: ScheduleFrequency) => void;
  onTouchWeekdays: () => void;
}) {
  const [timeController] = useState(createTimeInputController);

  return (
    <FieldSet variant="aside" className="w-full gap-5 @min-[800px]:self-start">
      <FieldLegend className="mb-0 flex h-8 items-center">执行计划</FieldLegend>
      <FieldGroup className="gap-5">
        <div
          className={cn(
            'grid gap-3',
            watched.frequency === 'custom' ? 'grid-cols-1' : 'grid-cols-2',
          )}
        >
          <SelectField
            control={control}
            name="frequency"
            id="schedule-frequency"
            label="频率"
            options={frequencyOptions}
            disabled={pending}
            onChange={(next) => {
              if (next === 'daily' || next === 'weekly' || next === 'custom')
                onChangeFrequency(next);
            }}
          />
          {watched.frequency !== 'custom' ? (
            <FormField
              label="时间"
              htmlFor="schedule-time"
              required
              disabled={pending}
              error={errors.time?.message}
              className="min-w-0 gap-1.5"
              errorId="schedule-time-error"
            >
              <Controller
                control={control}
                name="time"
                render={({ field }) => (
                  <TimeInput
                    controller={timeController}
                    ref={(node) => field.ref(node ? { focus: () => timeController.focus() } : null)}
                    id="schedule-time"
                    hourCycle={24}
                    value={field.value || null}
                    onValueChange={(next) => field.onChange(next ?? '')}
                    onBlur={(e) => {
                      if (
                        !(
                          e.relatedTarget instanceof Node &&
                          e.currentTarget.contains(e.relatedTarget)
                        )
                      ) {
                        field.onBlur();
                      }
                    }}
                    disabled={pending}
                    required
                    {...ariaErr(errors.time, 'schedule-time-error')}
                  />
                )}
              />
            </FormField>
          ) : null}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <SelectField
            control={control}
            name="timezone"
            id="schedule-timezone"
            label="时区"
            options={buildTimeZoneChoices(watched.timezone)}
            disabled={pending}
            error={errors.timezone?.message}
          />
          <SelectField
            control={control}
            name="missedPolicy"
            id="schedule-missed-policy"
            label="错过触发"
            options={missedPolicyOptions}
            disabled={pending}
            onChange={(next) => {
              if (next === 'skip' || next === 'run_once')
                setValue('missedPolicy', next, { shouldDirty: true });
            }}
          />
        </div>
        {watched.frequency === 'weekly' ? (
          <FormField
            label="星期"
            required
            disabled={pending}
            error={errors.weekdays?.message}
            className="gap-1.5"
            errorId="schedule-weekdays-error"
          >
            <Controller
              control={control}
              name="weekdays"
              render={({ field }) => (
                <ToggleGroup
                  ref={field.ref}
                  multiple
                  size="icon"
                  spacing={2}
                  tabIndex={-1}
                  value={field.value}
                  onValueChange={(next) => {
                    onTouchWeekdays();
                    field.onChange(next);
                  }}
                  onBlur={field.onBlur}
                  disabled={pending}
                  aria-label="星期"
                  {...ariaErr(errors.weekdays, 'schedule-weekdays-error')}
                  className="flex-wrap"
                >
                  {weekdayOptions.map((day) => (
                    <ToggleGroupItem key={day.value} value={day.value} aria-label={day.name}>
                      {day.label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              )}
            />
          </FormField>
        ) : null}
        {watched.frequency === 'custom' ? (
          <FormField
            label="cron"
            htmlFor="schedule-cron"
            required
            disabled={pending}
            description="五段：分 时 日 月 周，按任务时区解析；切换频率会替换此表达式。"
            descriptionId="schedule-cron-hint"
            error={errors.cron?.message}
            errorId="schedule-cron-error"
            className="min-w-0 gap-1.5"
          >
            <Input
              {...register('cron')}
              value={watched.cron}
              id="schedule-cron"
              disabled={pending}
              placeholder="0 9 * * *"
              className="font-mono"
              aria-required="true"
              aria-invalid={Boolean(errors.cron)}
              aria-describedby={
                errors.cron ? 'schedule-cron-hint schedule-cron-error' : 'schedule-cron-hint'
              }
            />
          </FormField>
        ) : null}
        <FormField
          label="启用"
          htmlFor="schedule-enabled"
          orientation="horizontal"
          disabled={pending}
          className="items-center gap-3"
        >
          <Controller
            control={control}
            name="enabled"
            render={({ field }) => (
              <Switch
                ref={field.ref}
                id="schedule-enabled"
                checked={field.value}
                disabled={pending}
                onCheckedChange={field.onChange}
                onBlur={field.onBlur}
              />
            )}
          />
        </FormField>
      </FieldGroup>
    </FieldSet>
  );
}
