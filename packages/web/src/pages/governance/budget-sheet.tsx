import {
  type BudgetInput,
  type BudgetMetric,
  type BudgetScopeKind,
  type BudgetStatus,
  budgetInputSchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import { FormField, NumberField, SelectInput } from '../../components/form-fields.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { Button } from '../../components/ui/button.js';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '../../components/ui/field.js';
import { Switch } from '../../components/ui/switch.js';
import { errorMessage } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import {
  agentsQuery,
  useDepartments,
  useGovernanceResources,
  useUpsertBudget,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { AccountCombobox } from './account-combobox.js';

const BUDGET_FORM_ID = 'governance-budget-form';

export const SCOPE_KIND_LABEL: Record<BudgetScopeKind, string> = {
  user: '用户',
  department: '部门',
  agent: '专家',
  knowledge_base: '知识库',
  data_domain: '数据域',
};

export const METRIC_LABEL: Record<BudgetMetric, string> = {
  cost_usd_month: '月度成本',
  documents: '文档数',
  queries_month: '月度查询',
};

const METRIC_BY_SCOPE: Record<BudgetScopeKind, BudgetMetric> = {
  user: 'cost_usd_month',
  department: 'cost_usd_month',
  agent: 'cost_usd_month',
  knowledge_base: 'documents',
  data_domain: 'queries_month',
};

const METRIC_HINT: Record<BudgetMetric, string> = {
  cost_usd_month: '按 UTC 自然月已结算成本统计，不预占在途成本。',
  documents: '按该知识库当前文档数统计。',
  queries_month: '按数据域当月查询日志条数统计。',
};

const SCOPE_KIND_OPTIONS = Object.entries(SCOPE_KIND_LABEL).map(([value, label]) => ({
  value,
  label,
}));

const budgetFormSchema = budgetInputSchema
  .pick({ scopeKind: true, scopeId: true, limitValue: true, alertRatio: true, enabled: true })
  .extend({ scopeId: z.string().min(1, '请选择范围。') });

type BudgetFormValues = z.infer<typeof budgetFormSchema>;

export function BudgetSheet({
  budget,
  onClose: onClosed,
  finalFocus,
}: {
  budget?: BudgetStatus | undefined;
  onClose: () => void;
  finalFocus?: (() => HTMLElement | null) | undefined;
}) {
  const dialog = useDialogClose(onClosed);
  const upsert = useUpsertBudget();
  const { control, handleSubmit, watch, setValue, formState } = useZodForm(budgetFormSchema, {
    defaultValues: budget
      ? {
          scopeKind: budget.scopeKind,
          scopeId: budget.scopeId,
          limitValue: budget.limitValue,
          alertRatio: budget.alertRatio,
          enabled: budget.enabled,
        }
      : { scopeKind: 'user', scopeId: '', limitValue: 0, alertRatio: 0.8, enabled: true },
  });
  const { errors, isDirty } = formState;
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = upsert.isPending && !saved;
  const guard = useDraftGuard(!saved && isDirty, pending, dialog.close);
  const scopeKind = watch('scopeKind');
  const scopeId = watch('scopeId');
  const metric = METRIC_BY_SCOPE[scopeKind];

  const editable = !budget;
  const departments = useDepartments(editable && scopeKind === 'department');
  const agents = useQuery({ ...agentsQuery, enabled: editable && scopeKind === 'agent' });
  const knowledgeBases = useGovernanceResources(
    'knowledge_base',
    '',
    editable && scopeKind === 'knowledge_base',
  );
  const dataDomains = useGovernanceResources(
    'data_domain',
    '',
    editable && scopeKind === 'data_domain',
  );

  const options =
    scopeKind === 'department'
      ? (departments.data ?? []).map((d) => ({ value: d.id, label: d.name }))
      : scopeKind === 'agent'
        ? (agents.data?.items ?? []).map((a) => ({ value: a.id, label: a.name }))
        : scopeKind === 'knowledge_base'
          ? (knowledgeBases.data ?? []).map((b) => ({ value: b.id, label: b.name }))
          : (dataDomains.data ?? []).map((d) => ({ value: d.id, label: d.name }));
  const selectOptions =
    budget && scopeId === budget.scopeId && !options.some((o) => o.value === scopeId)
      ? [{ value: budget.scopeId, label: budget.scopeName }, ...options]
      : options;

  const candidateQuery =
    scopeKind === 'department'
      ? departments
      : scopeKind === 'agent'
        ? agents
        : scopeKind === 'knowledge_base'
          ? knowledgeBases
          : scopeKind === 'data_domain'
            ? dataDomains
            : null;
  const candidateMore = !editable
    ? null
    : scopeKind === 'department'
      ? departments
      : scopeKind === 'knowledge_base'
        ? knowledgeBases
        : scopeKind === 'data_domain'
          ? dataDomains
          : null;

  const submit = handleSubmit(
    async (values: BudgetFormValues) => {
      if (pending) return;
      setError(null);
      try {
        const input: BudgetInput = { ...values, metric };
        await upsert.mutateAsync(input);
        setSaved(true);
        toastSuccess(budget ? '预算已更新' : '预算已创建');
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
        title={budget ? '编辑预算' : '新建预算'}
        description="上限达到提醒阈值后发送预算提醒。"
        closeDisabled={pending}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" disabled={pending} onClick={guard.close}>
              取消
            </Button>
            <Button type="submit" form={BUDGET_FORM_ID} disabled={pending} aria-busy={pending}>
              {pending ? '正在保存…' : budget ? '保存更改' : '创建预算'}
            </Button>
          </div>
        }
        {...(finalFocus === undefined ? {} : { finalFocus })}
      >
        <form
          id={BUDGET_FORM_ID}
          aria-label={budget ? '编辑预算' : '新建预算'}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <FieldGroup className="gap-5">
            <FormField
              label="范围类型"
              htmlFor="budget-scope-kind"
              disabled={pending || Boolean(budget)}
            >
              <Controller
                control={control}
                name="scopeKind"
                render={({ field }) => (
                  <SelectInput
                    id="budget-scope-kind"
                    value={field.value}
                    options={SCOPE_KIND_OPTIONS}
                    disabled={pending || Boolean(budget)}
                    triggerRef={field.ref}
                    onBlur={field.onBlur}
                    onValueChange={(next) => {
                      field.onChange(next as BudgetScopeKind);
                      setValue('scopeId', '', { shouldDirty: true });
                    }}
                  />
                )}
              />
            </FormField>

            <FormField
              label="范围"
              htmlFor="budget-scope-id"
              required
              error={errors.scopeId?.message}
              errorId="budget-scope-id-error"
              disabled={pending || Boolean(budget)}
            >
              <Controller
                control={control}
                name="scopeId"
                render={({ field }) =>
                  scopeKind === 'user' ? (
                    <AccountCombobox
                      id="budget-scope-id"
                      label="用户"
                      value={field.value}
                      {...(budget?.scopeName ? { valueLabel: budget.scopeName } : {})}
                      onChange={field.onChange}
                      disabled={pending || Boolean(budget)}
                      inputRef={field.ref}
                      onBlur={field.onBlur}
                      invalid={Boolean(errors.scopeId)}
                      describedBy={errors.scopeId ? 'budget-scope-id-error' : undefined}
                    />
                  ) : (
                    <SelectInput
                      id="budget-scope-id"
                      value={field.value || undefined}
                      options={selectOptions}
                      placeholder={editable && candidateQuery?.isPending ? '加载中…' : '选择范围'}
                      emptyLabel={
                        editable && candidateQuery?.isPending ? '加载中…' : '没有可选范围'
                      }
                      disabled={pending || Boolean(budget)}
                      triggerRef={field.ref}
                      onBlur={field.onBlur}
                      aria-invalid={Boolean(errors.scopeId)}
                      aria-describedby={errors.scopeId ? 'budget-scope-id-error' : undefined}
                      onValueChange={field.onChange}
                    />
                  )
                }
              />
              {candidateQuery?.isError ? (
                <FieldError>{errorMessage(candidateQuery.error)}</FieldError>
              ) : null}
              {candidateMore ? (
                <CursorListFooter className="pt-2" query={candidateMore} label="范围" />
              ) : null}
            </FormField>

            <Field data-disabled>
              <FieldLabel>指标</FieldLabel>
              <p className="text-sm text-fg">{METRIC_LABEL[metric]}</p>
              <FieldDescription>{METRIC_HINT[metric]}</FieldDescription>
            </Field>

            <FormField
              label="上限"
              htmlFor="budget-limit"
              required
              error={errors.limitValue?.message}
              errorId="budget-limit-error"
              disabled={pending}
            >
              <Controller
                control={control}
                name="limitValue"
                render={({ field }) => (
                  <NumberField
                    id="budget-limit"
                    name={field.name}
                    value={
                      typeof field.value === 'number' && Number.isFinite(field.value)
                        ? field.value
                        : null
                    }
                    onValueChange={(next) => field.onChange(next ?? Number.NaN)}
                    onBlur={field.onBlur}
                    controlRef={field.ref}
                    step={metric === 'cost_usd_month' ? 0.01 : 1}
                    inputMode={metric === 'cost_usd_month' ? 'decimal' : 'numeric'}
                    disabled={pending}
                    aria-invalid={Boolean(errors.limitValue)}
                  />
                )}
              />
            </FormField>

            <FormField
              label="提醒阈值"
              htmlFor="budget-alert-ratio"
              description="达到上限的该比例时提醒，例如 0.8 表示 80%。"
              descriptionId="budget-alert-ratio-hint"
              error={errors.alertRatio?.message}
              errorId="budget-alert-ratio-error"
              disabled={pending}
            >
              <Controller
                control={control}
                name="alertRatio"
                render={({ field }) => (
                  <NumberField
                    id="budget-alert-ratio"
                    name={field.name}
                    value={
                      typeof field.value === 'number' && Number.isFinite(field.value)
                        ? field.value
                        : null
                    }
                    onValueChange={(next) => field.onChange(next ?? Number.NaN)}
                    onBlur={field.onBlur}
                    controlRef={field.ref}
                    step={0.01}
                    inputMode="decimal"
                    disabled={pending}
                    aria-invalid={Boolean(errors.alertRatio)}
                  />
                )}
              />
            </FormField>

            <Field orientation="horizontal" className="items-center gap-3" data-disabled={pending}>
              <FieldLabel htmlFor="budget-enabled">启用</FieldLabel>
              <Controller
                control={control}
                name="enabled"
                render={({ field }) => (
                  <Switch
                    id="budget-enabled"
                    ref={field.ref}
                    checked={field.value ?? true}
                    disabled={pending}
                    onCheckedChange={field.onChange}
                    onBlur={field.onBlur}
                  />
                )}
              />
            </Field>

            <FieldError>{error ?? undefined}</FieldError>
          </FieldGroup>
        </form>
      </InspectorSheet>
      <DraftGuardDialogs guard={guard} draft="填写的内容会丢失。" pending={pending} />
    </>
  );
}
