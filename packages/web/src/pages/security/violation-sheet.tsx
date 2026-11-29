import {
  type ViolationCase,
  violationCaseStatusSchema,
  violationCaseUpdateSchema,
} from '@agentport/shared';
import { type ComponentProps, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import { FormField, SelectInput } from '../../components/form-fields.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { MappedStatusBadge } from '../../components/list-scaffold.js';
import { Button } from '../../components/ui/button.js';
import { FieldError, FieldGroup } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { errorMessage } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { formatDateTime } from '../../lib/format.js';
import { useUpdateSecurityViolation } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { RunLinkRow, SecurityDetailRows } from './detail-rows.js';
import {
  SEVERITY_MAP,
  SUBJECT_LABEL,
  VIOLATION_STATUS_ITEMS,
  VIOLATION_STATUS_MAP,
} from './shared.js';

const VIOLATION_FORM_ID = 'security-violation-form';
const violationFormSchema = z.object({
  status: violationCaseStatusSchema,
  assigneeBusinessId: z.string().max(160),
  resolution: violationCaseUpdateSchema.shape.resolution.unwrap().unwrap(),
});

export function ViolationInspectorSheet({
  violation,
  canManage,
  backTo,
  finalFocus,
  onClosed,
}: {
  violation: ViolationCase;
  canManage: boolean;
  backTo: string;
  finalFocus: ComponentProps<typeof InspectorSheet>['finalFocus'];
  onClosed: () => void;
}) {
  const sheet = useDialogClose(onClosed);
  const update = useUpdateSecurityViolation();
  const { register, control, handleSubmit, formState } = useZodForm(violationFormSchema, {
    defaultValues: {
      status: violation.status,
      assigneeBusinessId: violation.assigneeBusinessId ?? '',
      resolution: violation.resolution ?? '',
    },
  });
  const { errors, isDirty } = formState;
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = update.isPending && !saved;
  const guard = useDraftGuard(canManage && !saved && isDirty, pending, sheet.close);

  const submit = handleSubmit(
    async (values) => {
      if (!canManage || pending) return;
      setError(null);
      try {
        await update.mutateAsync({
          id: violation.id,
          input: {
            status: values.status,
            assigneeBusinessId: values.assigneeBusinessId.trim() || null,
            resolution: values.resolution.trim() || null,
          },
        });
        toastSuccess('处置已保存');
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
        open={sheet.open}
        onOpenChange={(next) => {
          if (!next) guard.close();
        }}
        onOpenChangeComplete={sheet.onOpenChangeComplete}
        size="md"
        title={violation.policyName}
        eyebrow={
          <div className="flex items-center gap-1.5">
            <MappedStatusBadge value={violation.severity} map={SEVERITY_MAP} />
            <MappedStatusBadge value={violation.status} map={VIOLATION_STATUS_MAP} />
          </div>
        }
        description={`${SUBJECT_LABEL[violation.subjectKind]} · ${violation.subjectId}`}
        closeDisabled={pending}
        finalFocus={finalFocus}
        footer={
          canManage ? (
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={guard.close}
              >
                取消
              </Button>
              <Button
                type="submit"
                form={VIOLATION_FORM_ID}
                size="sm"
                disabled={pending}
                aria-busy={pending}
              >
                {pending ? '正在保存…' : '保存处置'}
              </Button>
            </div>
          ) : undefined
        }
      >
        <div className="flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <h2 className="text-sm font-medium text-fg">违规信息</h2>
            <SecurityDetailRows
              rows={[
                {
                  label: '状态',
                  value: <MappedStatusBadge value={violation.status} map={VIOLATION_STATUS_MAP} />,
                },
                {
                  label: '严重度',
                  value: <MappedStatusBadge value={violation.severity} map={SEVERITY_MAP} />,
                },
                {
                  label: '主体',
                  value: (
                    <>
                      {SUBJECT_LABEL[violation.subjectKind]}
                      <span className="ml-2 font-mono text-muted-foreground">
                        {violation.subjectId}
                      </span>
                    </>
                  ),
                },
                {
                  label: '负责人',
                  value: violation.assigneeBusinessId || (
                    <span className="text-muted-foreground">未指派</span>
                  ),
                  mono: Boolean(violation.assigneeBusinessId),
                },
                { label: '创建时间', value: formatDateTime(violation.createdAt), mono: true },
                { label: '更新时间', value: formatDateTime(violation.updatedAt), mono: true },
                { label: '记录 ID', value: violation.id, copyLabel: '复制记录 ID' },
                violation.eventId
                  ? { label: '关联事件', value: violation.eventId, copyLabel: '复制事件 ID' }
                  : null,
                violation.runId
                  ? {
                      label: '关联运行',
                      value: <RunLinkRow runId={violation.runId} backTo={backTo} />,
                    }
                  : null,
              ]}
            />
          </section>

          <section className="flex flex-col gap-2 border-t border-line pt-5">
            <h2 className="text-sm font-medium text-fg">违规摘要</h2>
            <p className="rounded-item border border-line bg-sunken p-3 text-sm leading-6 text-fg [overflow-wrap:anywhere]">
              {violation.summary}
            </p>
          </section>

          {canManage ? (
            <section className="flex flex-col gap-3 border-t border-line pt-5">
              <h2 className="text-sm font-medium text-fg">处置更新</h2>
              <form
                id={VIOLATION_FORM_ID}
                aria-label="违规处置"
                noValidate
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit();
                }}
              >
                <FieldGroup className="gap-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <FormField
                      label="状态"
                      htmlFor="violation-status"
                      error={errors.status?.message}
                      disabled={pending}
                    >
                      <Controller
                        control={control}
                        name="status"
                        render={({ field }) => (
                          <SelectInput
                            id="violation-status"
                            value={field.value}
                            options={VIOLATION_STATUS_ITEMS}
                            disabled={pending}
                            triggerRef={field.ref}
                            onBlur={field.onBlur}
                            onValueChange={(next) =>
                              field.onChange(next as ViolationCase['status'])
                            }
                          />
                        )}
                      />
                    </FormField>
                    <FormField
                      label="负责人"
                      htmlFor="violation-assignee"
                      error={errors.assigneeBusinessId?.message}
                      disabled={pending}
                    >
                      <Input
                        id="violation-assignee"
                        autoComplete="off"
                        placeholder="业务 ID"
                        disabled={pending}
                        aria-invalid={Boolean(errors.assigneeBusinessId)}
                        aria-describedby={
                          errors.assigneeBusinessId ? 'violation-assignee-error' : undefined
                        }
                        {...register('assigneeBusinessId')}
                      />
                    </FormField>
                  </div>
                  <FormField
                    label="处置说明"
                    htmlFor="violation-resolution"
                    error={errors.resolution?.message}
                    disabled={pending}
                  >
                    <Textarea
                      id="violation-resolution"
                      rows={4}
                      maxLength={1000}
                      placeholder="记录核查过程与最终处理结论…"
                      disabled={pending}
                      aria-invalid={Boolean(errors.resolution)}
                      aria-describedby={
                        errors.resolution ? 'violation-resolution-error' : undefined
                      }
                      {...register('resolution')}
                    />
                  </FormField>
                  <FieldError>{error ?? undefined}</FieldError>
                </FieldGroup>
              </form>
            </section>
          ) : (
            <section className="flex flex-col gap-2 border-t border-line pt-5">
              <h2 className="text-sm font-medium text-fg">处置说明</h2>
              {violation.resolution ? (
                <p className="rounded-item border border-line bg-sunken p-3 text-sm leading-6 text-fg [overflow-wrap:anywhere]">
                  {violation.resolution}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">暂无处置说明</p>
              )}
            </section>
          )}
        </div>
      </InspectorSheet>
      <DraftGuardDialogs guard={guard} draft="填写的处置内容会丢失。" pending={pending} />
    </>
  );
}
