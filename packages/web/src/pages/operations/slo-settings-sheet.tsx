import { type SloSettings, sloSettingsSchema } from '@agentport/shared';
import { useEffect, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import { FormField, NumberField } from '../../components/form-fields.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { ErrorState, LoadingState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { Field, FieldError, FieldGroup, FieldLabel } from '../../components/ui/field.js';
import { Switch } from '../../components/ui/switch.js';
import { errorMessage } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { useSloSettings, useUpdateSloSettings } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const SLO_FORM_ID = 'operations-slo-form';
const PCT_MSG = '须在 0–100 之间';
const sloFormSchema = sloSettingsSchema.extend({
  runSuccessTarget: z.number().min(0, PCT_MSG).max(100, PCT_MSG),
  providerErrorRateTarget: z.number().min(0, PCT_MSG).max(100, PCT_MSG),
});

const toPercent = (ratio: number) => Number((ratio * 100).toFixed(2));
const fromPercent = (percent: number) => Number((percent / 100).toFixed(4));
const toFormValues = (s: SloSettings): SloSettings => ({
  ...s,
  runSuccessTarget: toPercent(s.runSuccessTarget),
  providerErrorRateTarget: toPercent(s.providerErrorRateTarget),
});

const SLO_FIELDS = [
  ['windowMinutes', 'slo-window', '统计窗口（分钟）', 1, 'numeric', '5–1440 分钟。'],
  [
    'runSuccessTarget',
    'slo-success-target',
    '成功率目标（%）',
    0.5,
    'decimal',
    '0–100%，例如 95。',
  ],
  ['runP95LatencyMs', 'slo-p95', 'P95 目标（ms）', 1, 'numeric', undefined],
  ['queueOldestWaitMs', 'slo-queue-wait', '队列等待目标（ms）', 1, 'numeric', undefined],
  [
    'providerErrorRateTarget',
    'slo-provider-error',
    '供应商错误率目标（%）',
    0.5,
    'decimal',
    '0–100%，例如 5。',
  ],
] as const;

export function SloSettingsSheet({
  onClosed,
  finalFocus,
}: {
  onClosed: () => void;
  finalFocus?: () => HTMLElement | null;
}) {
  const dialog = useDialogClose(onClosed);
  const slo = useSloSettings();
  const settings = slo.data;
  const update = useUpdateSloSettings();
  const { control, handleSubmit, reset, formState } = useZodForm(sloFormSchema, {
    defaultValues: settings
      ? toFormValues(settings)
      : {
          enabled: true,
          windowMinutes: 60,
          runSuccessTarget: 95,
          runP95LatencyMs: 120_000,
          queueOldestWaitMs: 60_000,
          providerErrorRateTarget: 5,
        },
  });
  const { errors, isDirty } = formState;
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = update.isPending && !saved;
  const guard = useDraftGuard(!saved && Boolean(settings) && isDirty, pending, dialog.close);

  const settingsRef = useRef(settings);
  useEffect(() => {
    if (!settings || settingsRef.current === settings) return;
    settingsRef.current = settings;
    if (!isDirty) reset(toFormValues(settings));
  }, [settings, isDirty, reset]);

  const submit = handleSubmit(
    async (values) => {
      if (pending) return;
      setError(null);
      try {
        await update.mutateAsync({
          ...values,
          runSuccessTarget: fromPercent(values.runSuccessTarget),
          providerErrorRateTarget: fromPercent(values.providerErrorRateTarget),
        });
        toastSuccess('SLO 设置已保存');
        setSaved(true);
        guard.finish();
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    () => setError(null),
  );

  return (
    <>
      <InspectorSheet
        size="sm"
        open={dialog.open}
        onOpenChange={(next) => {
          if (!next) guard.close();
        }}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        title="SLO 设置"
        description="目标用于评估观测窗口；无样本时显示无数据。"
        closeDisabled={pending}
        {...(finalFocus === undefined ? {} : { finalFocus })}
        {...(settings
          ? {
              footer: (
                <div className="flex items-center justify-end gap-2">
                  <Button type="button" variant="outline" disabled={pending} onClick={guard.close}>
                    取消
                  </Button>
                  <Button type="submit" form={SLO_FORM_ID} disabled={pending} aria-busy={pending}>
                    {pending ? '正在保存…' : '保存设置'}
                  </Button>
                </div>
              ),
            }
          : {})}
      >
        {slo.isPending ? (
          <LoadingState rows={4} />
        ) : settings ? (
          <form
            id={SLO_FORM_ID}
            aria-label="SLO 设置"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <FieldGroup className="gap-5">
              <Field
                orientation="horizontal"
                className="items-center gap-3"
                data-disabled={pending}
              >
                <FieldLabel htmlFor="slo-enabled">启用 SLO 告警</FieldLabel>
                <Controller
                  control={control}
                  name="enabled"
                  render={({ field }) => (
                    <Switch
                      id="slo-enabled"
                      ref={field.ref}
                      checked={field.value}
                      disabled={pending}
                      onCheckedChange={field.onChange}
                      onBlur={field.onBlur}
                    />
                  )}
                />
              </Field>
              {SLO_FIELDS.map(([name, id, label, step, inputMode, hint]) => (
                <FormField
                  key={name}
                  label={label}
                  htmlFor={id}
                  description={hint}
                  error={errors[name]?.message}
                  disabled={pending}
                >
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
                        step={step}
                        inputMode={inputMode}
                        disabled={pending}
                        aria-invalid={Boolean(errors[name])}
                      />
                    )}
                  />
                </FormField>
              ))}
              <FieldError>{error ?? undefined}</FieldError>
            </FieldGroup>
          </form>
        ) : (
          <ErrorState
            error={slo.error}
            onRetry={() => void slo.refetch()}
            title="SLO 设置没有加载出来"
          />
        )}
      </InspectorSheet>
      <DraftGuardDialogs guard={guard} draft="填写的 SLO 设置会丢失。" pending={pending} />
    </>
  );
}
