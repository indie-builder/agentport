import type { AgentSummary, Schedule } from '@agentport/shared';
import { useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { AgentPicker } from '../../components/agent/agent-picker.js';
import {
  FormDialog,
  FormField,
  RhfInput,
  RhfSelect,
  RhfSwitch,
  SelectInput,
} from '../../components/form-fields.js';
import { ActionConfirm } from '../../components/list-scaffold.js';
import { ErrorState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { createTimeInputController, TimeInput } from '../../components/ui/time-input.js';
import { ToggleGroup, ToggleGroupItem } from '../../components/ui/toggle-group.js';
import { cn } from '../../lib/cn.js';
import { useAgentsTruncated } from '../../lib/queries.js';
import {
  buildScheduleAgentOptions,
  buildTimeZoneChoices,
  frequencyOptions,
  missedPolicyOptions,
  useScheduleEditor,
  weekdayOptions,
} from './cron.js';

const ariaErr = (hasError: unknown, id: string) => ({
  'aria-invalid': Boolean(hasError),
  ...(hasError ? { 'aria-describedby': id } : {}),
});

export function ScheduleDialog({
  schedule,
  agents,
  agentsError,
  onRetryAgents,
  onClose: onClosed,
}: {
  schedule?: Schedule;
  agents: AgentSummary[];
  agentsError: unknown;
  onRetryAgents: () => void;
  onClose: () => void;
}) {
  const agentsTruncated = useAgentsTruncated().data ?? false;
  const finishRef = useRef<() => void>(() => onClosed());
  const [timeController] = useState(createTimeInputController);
  const ed = useScheduleEditor(schedule, () => finishRef.current());
  const { register, control, watch, formState } = ed.form;
  const { errors, isDirty } = formState;
  const watched = watch();
  const pending = ed.pending;

  return (
    <>
      <FormDialog
        onClose={onClosed}
        title={schedule ? '编辑定时任务' : '新建定时任务'}
        className="max-w-256 sm:max-w-256"
        formId="schedule-form"
        formClassName="@container gap-0"
        isDirty={isDirty}
        isSubmitting={pending}
        onSubmit={ed.submit}
        submitLabel={schedule ? '保存更改' : '创建任务'}
        submittingLabel={schedule ? '保存中…' : '创建中…'}
        confirmDiscard={{ draft: '这次填写的定时任务内容会丢失。' }}
      >
        {(controls) => {
          finishRef.current = controls.finish;
          return (
            <>
              {ed.conflict ? (
                <div role="alert" className="flex flex-wrap items-center gap-2 pb-4 text-sm">
                  <p>
                    {ed.deleted
                      ? '定时任务已被删除，当前草稿已保留。'
                      : '定时任务已被修改，当前草稿已保留。加载最新版本会放弃此草稿。'}
                  </p>
                  {ed.deleted ? (
                    <Button variant="outline" size="sm" disabled={pending} onClick={ed.saveAsNew}>
                      另存为新建
                    </Button>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={pending}
                      onClick={() => ed.reloadConfirm.ask(true)}
                    >
                      重新加载
                    </Button>
                  )}
                </div>
              ) : null}
              {agentsError ? (
                <div className="pb-4">
                  <ErrorState
                    error={agentsError}
                    onRetry={onRetryAgents}
                    title="专家列表没有加载出来"
                  />
                </div>
              ) : null}
              <div className="grid grid-cols-1 gap-6 @min-[800px]:grid-cols-[minmax(0,1fr)_320px]">
                <FieldGroup className="gap-4">
                  <FormField
                    label={<span className="sr-only">名称</span>}
                    htmlFor="schedule-name"
                    required
                    disabled={pending}
                    error={errors.name?.message}
                    className="gap-1.5"
                    errorId="schedule-name-error"
                  >
                    <Input
                      {...register('name')}
                      value={watched.name}
                      id="schedule-name"
                      variant="ghost"
                      disabled={pending}
                      placeholder="任务名称"
                      className="-mx-2.5 w-[calc(100%+1.25rem)]! text-base font-medium md:text-base"
                      aria-required="true"
                      {...ariaErr(errors.name, 'schedule-name-error')}
                    />
                  </FormField>
                  <div className="flex flex-col gap-3">
                    <FormField
                      label="任务内容"
                      htmlFor="schedule-prompt"
                      required
                      disabled={pending}
                      error={errors.prompt?.message}
                      className="gap-1.5"
                      errorId="schedule-prompt-error"
                    >
                      <Textarea
                        {...register('prompt')}
                        value={watched.prompt}
                        id="schedule-prompt"
                        variant="ghost"
                        disabled={pending}
                        rows={8}
                        className="-mx-2.5 min-h-40 w-[calc(100%+1.25rem)]!"
                        placeholder="希望专家定期完成什么？"
                        aria-required="true"
                        {...ariaErr(errors.prompt, 'schedule-prompt-error')}
                      />
                    </FormField>
                    <Field
                      className="gap-1.5"
                      data-disabled={pending || Boolean(schedule)}
                      data-invalid={Boolean(errors.agentId)}
                    >
                      <div className="flex items-center gap-3">
                        <FieldLabel htmlFor="schedule-agent">执行专家</FieldLabel>
                        <Controller
                          control={control}
                          name="agentId"
                          render={({ field }) => (
                            <AgentPicker
                              triggerVariant="field"
                              agent={agents.find((a) => a.id === watched.agentId) ?? null}
                              agentId={field.value}
                              agentOptions={buildScheduleAgentOptions(agents, schedule)}
                              truncated={agentsTruncated}
                              onSwitchAgent={field.onChange}
                              triggerRef={field.ref}
                              onBlur={field.onBlur}
                              placeholder="选择专家"
                              triggerId="schedule-agent"
                              triggerAriaLabel="执行专家"
                              triggerClassName="max-w-60 min-w-0"
                              disabled={pending || Boolean(schedule)}
                              ariaInvalid={Boolean(errors.agentId)}
                              ariaDescribedby={
                                [
                                  schedule && 'schedule-agent-hint',
                                  errors.agentId && 'schedule-agent-error',
                                ]
                                  .filter(Boolean)
                                  .join(' ') || undefined
                              }
                            />
                          )}
                        />
                      </div>
                      {schedule ? (
                        <FieldDescription id="schedule-agent-hint">创建后不可更换</FieldDescription>
                      ) : null}
                      <FieldError id="schedule-agent-error">{errors.agentId?.message}</FieldError>
                    </Field>
                  </div>
                </FieldGroup>

                <FieldSet variant="aside" className="w-full gap-5 @min-[800px]:self-start">
                  <FieldLegend className="mb-0 flex h-8 items-center">执行计划</FieldLegend>
                  <FieldGroup className="gap-5">
                    <div
                      className={cn(
                        'grid gap-3',
                        watched.frequency === 'custom' ? 'grid-cols-1' : 'grid-cols-2',
                      )}
                    >
                      <FormField
                        label="频率"
                        htmlFor="schedule-frequency"
                        disabled={pending}
                        className="min-w-0 gap-1.5"
                      >
                        <Controller
                          control={control}
                          name="frequency"
                          render={({ field }) => (
                            <SelectInput
                              id="schedule-frequency"
                              disabled={pending}
                              value={field.value}
                              options={frequencyOptions}
                              triggerRef={field.ref}
                              onBlur={field.onBlur}
                              onValueChange={(next) => {
                                if (next === 'daily' || next === 'weekly' || next === 'custom')
                                  ed.changeFrequency(next);
                              }}
                            />
                          )}
                        />
                      </FormField>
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
                                ref={(node) =>
                                  field.ref(node ? { focus: () => timeController.focus() } : null)
                                }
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
                      <RhfSelect
                        control={control}
                        name="timezone"
                        id="schedule-timezone"
                        label="时区"
                        options={buildTimeZoneChoices(watched.timezone)}
                        disabled={pending}
                        className="min-w-0 gap-1.5"
                      />
                      <RhfSelect
                        control={control}
                        name="missedPolicy"
                        id="schedule-missed-policy"
                        label="错过触发"
                        options={missedPolicyOptions}
                        disabled={pending}
                        className="min-w-0 gap-1.5"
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
                                ed.firstWeekly.current = false;
                                field.onChange(next);
                              }}
                              onBlur={field.onBlur}
                              disabled={pending}
                              aria-label="星期"
                              {...ariaErr(errors.weekdays, 'schedule-weekdays-error')}
                              className="flex-wrap"
                            >
                              {weekdayOptions.map((day) => (
                                <ToggleGroupItem
                                  key={day.value}
                                  value={day.value}
                                  aria-label={day.name}
                                >
                                  {day.label}
                                </ToggleGroupItem>
                              ))}
                            </ToggleGroup>
                          )}
                        />
                      </FormField>
                    ) : null}
                    {watched.frequency === 'custom' ? (
                      <RhfInput
                        control={control}
                        name="cron"
                        id="schedule-cron"
                        label="cron"
                        required
                        placeholder="0 9 * * *"
                        inputClassName="font-mono"
                        description="五段：分 时 日 月 周，按任务时区解析；切换频率会替换此表达式。"
                        className="min-w-0 gap-1.5"
                        disabled={pending}
                      />
                    ) : null}
                    <RhfSwitch
                      control={control}
                      name="enabled"
                      id="schedule-enabled"
                      label="启用"
                      disabled={pending}
                    />
                  </FieldGroup>
                </FieldSet>
              </div>
            </>
          );
        }}
      </FormDialog>
      <ActionConfirm
        state={ed.reloadConfirm}
        title="放弃草稿并加载最新版本？"
        description="当前未保存的更改会丢失。加载失败时会保留当前草稿。"
        confirmLabel="放弃并加载"
        tone="default"
      />
    </>
  );
}
