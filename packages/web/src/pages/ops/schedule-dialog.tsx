import type { AgentSummary, Schedule } from '@agentport/shared';
import { useRef } from 'react';
import { Controller } from 'react-hook-form';
import { AgentPicker } from '../../components/agent/agent-picker.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormDialog, FormField } from '../../components/form-fields.js';
import { ErrorState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { errorMessage } from '../../lib/api.js';
import { useAgentsTruncated } from '../../lib/queries.js';
import { buildScheduleAgentOptions, useScheduleEditor } from './cron.js';
import { ariaErr, SchedulePlanFields } from './schedule-plan-fields.js';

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
  const ed = useScheduleEditor(schedule, () => finishRef.current());
  const { register, control, watch, formState, setValue } = ed.form;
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
                      onClick={() => {
                        ed.setConfirmReload(true);
                        ed.setReloadError(null);
                      }}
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

                <SchedulePlanFields
                  control={control}
                  register={register}
                  setValue={setValue}
                  errors={errors}
                  watched={watched}
                  pending={pending}
                  onChangeFrequency={ed.changeFrequency}
                  onTouchWeekdays={() => {
                    ed.firstWeekly.current = false;
                  }}
                />
              </div>
            </>
          );
        }}
      </FormDialog>
      <ConfirmDialog
        open={ed.confirmReload}
        onClose={() => {
          if (!pending) {
            ed.setConfirmReload(false);
            ed.setReloadError(null);
          }
        }}
        title="放弃草稿并加载最新版本？"
        description="当前未保存的更改会丢失。加载失败时会保留当前草稿。"
        confirmLabel="放弃并加载"
        confirmDisabled={pending}
        onConfirm={ed.reload}
        onError={(err) => ed.setReloadError(errorMessage(err))}
      >
        {ed.reloadError ? <FieldError>{ed.reloadError}</FieldError> : null}
      </ConfirmDialog>
    </>
  );
}
