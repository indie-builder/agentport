import {
  type BudgetInput,
  type BudgetMetric,
  type BudgetScopeKind,
  type BudgetStatus,
  budgetInputSchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { EllipsisVertical, Pencil, Trash2 } from 'lucide-react';
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import {
  FormField,
  RhfNumber,
  RhfSelect,
  RhfSwitch,
  SelectInput,
} from '../../components/form-fields.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import {
  ActionConfirm,
  ListStateBoundary,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '../../components/ui/field.js';
import { Progress, ProgressIndicator, ProgressTrack } from '../../components/ui/progress.js';
import { errorMessage } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { formatCost, formatPercent } from '../../lib/format.js';
import {
  agentsQuery,
  useBudgets,
  useDeleteBudget,
  useDepartments,
  useGovernanceResources,
  useUpsertBudget,
} from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { AccountCombobox } from './account-combobox.js';

const BUDGET_FORM_ID = 'governance-budget-form';

const SCOPE_KIND_LABEL: Record<BudgetScopeKind, string> = {
  user: '用户',
  department: '部门',
  agent: '专家',
  knowledge_base: '知识库',
  data_domain: '数据域',
};

const METRIC_LABEL: Record<BudgetMetric, string> = {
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

const ENABLED_MAP = {
  on: { label: '启用', tone: 'success' },
  off: { label: '停用', tone: 'default' },
} as const;

const budgetFormSchema = budgetInputSchema
  .pick({ scopeKind: true, scopeId: true, limitValue: true, alertRatio: true, enabled: true })
  .extend({ scopeId: z.string().min(1, '请选择范围。') });

function formatMetric(metric: BudgetMetric, value: number): string {
  if (metric === 'cost_usd_month') return formatCost(value);
  return metric === 'documents' ? `${value} 篇` : `${value} 次`;
}

function BudgetSheet({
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

  const prevKind = useRef(scopeKind);
  useEffect(() => {
    if (prevKind.current !== scopeKind) {
      prevKind.current = scopeKind;
      setValue('scopeId', '', { shouldDirty: true });
    }
  }, [scopeKind, setValue]);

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
  const candidateMore =
    editable &&
    (scopeKind === 'department' || scopeKind === 'knowledge_base' || scopeKind === 'data_domain')
      ? candidateQuery
      : null;

  const submit = handleSubmit(
    async (values) => {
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
            <RhfSelect
              control={control}
              name="scopeKind"
              id="budget-scope-kind"
              label="范围类型"
              options={SCOPE_KIND_OPTIONS}
              disabled={pending || Boolean(budget)}
            />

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
              {candidateMore && 'fetchNextPage' in candidateMore ? (
                <CursorListFooter className="pt-2" query={candidateMore} label="范围" />
              ) : null}
            </FormField>

            <Field data-disabled>
              <FieldLabel>指标</FieldLabel>
              <p className="text-sm text-fg">{METRIC_LABEL[metric]}</p>
              <FieldDescription>{METRIC_HINT[metric]}</FieldDescription>
            </Field>

            <RhfNumber
              control={control}
              name="limitValue"
              id="budget-limit"
              label="上限"
              required
              step={metric === 'cost_usd_month' ? 0.01 : 1}
              inputMode={metric === 'cost_usd_month' ? 'decimal' : 'numeric'}
              emptyValue={Number.NaN}
              disabled={pending}
            />

            <RhfNumber
              control={control}
              name="alertRatio"
              id="budget-alert-ratio"
              label="提醒阈值"
              description="达到上限的该比例时提醒，例如 0.8 表示 80%。"
              step={0.01}
              inputMode="decimal"
              emptyValue={Number.NaN}
              disabled={pending}
            />

            <RhfSwitch
              control={control}
              name="enabled"
              id="budget-enabled"
              label="启用"
              disabled={pending}
            />

            <FieldError>{error ?? undefined}</FieldError>
          </FieldGroup>
        </form>
      </InspectorSheet>
      <DraftGuardDialogs guard={guard} draft="填写的内容会丢失。" pending={pending} />
    </>
  );
}

export function BudgetsSection({
  canManage,
  creating,
  onCreatingChange,
  createButtonRef,
}: {
  canManage: boolean;
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
  createButtonRef?: RefObject<HTMLButtonElement | null> | undefined;
}) {
  const budgets = useBudgets();
  const remove = useDeleteBudget();
  const [editing, setEditing] = useState<BudgetStatus | null>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const rows = budgets.data ?? [];

  const del = useActionConfirm<BudgetStatus>(async (budget) => {
    await remove.mutateAsync(budget.id);
    toastSuccess('预算已删除');
  });

  const columns = useMemo<DataColumn<BudgetStatus>[]>(() => {
    const base: DataColumn<BudgetStatus>[] = [
      {
        id: 'scope',
        header: '范围',
        locked: true,
        width: 'minmax(180px,1.5fr)',
        sortValue: (b) => b.scopeName,
        cell: (b) => (
          <div className="min-w-0">
            <span className="block truncate font-medium text-fg" title={b.scopeName}>
              {b.scopeName}
            </span>
            <span className="block truncate text-xs text-muted-foreground">
              {SCOPE_KIND_LABEL[b.scopeKind]}
            </span>
          </div>
        ),
      },
      col.text('metric', '指标', (b) => METRIC_LABEL[b.metric], { width: '104px' }),
      {
        id: 'usage',
        header: '已用 / 上限',
        width: 'minmax(200px,1.5fr)',
        sortValue: (b) => (b.limitValue > 0 ? b.used / b.limitValue : b.used > 0 ? 1 : 0),
        cell: (b) => {
          const ratio = b.limitValue > 0 ? b.used / b.limitValue : 1;
          const percent = Math.min(100, Math.max(0, Math.round(ratio * 100)));
          const exceeded = b.enabled && b.used >= b.limitValue;
          const near = b.enabled && !exceeded && ratio >= b.alertRatio;
          return (
            <div className="flex min-w-0 flex-col gap-1.5">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="min-w-0 truncate font-mono text-xs tabular-nums text-fg">
                  {formatMetric(b.metric, b.used)} / {formatMetric(b.metric, b.limitValue)}
                </span>
                {exceeded || near ? (
                  <StatusBadge tone={exceeded ? 'danger' : 'warn'} className="shrink-0">
                    {exceeded ? '已超限' : '接近阈值'}
                  </StatusBadge>
                ) : null}
              </div>
              <Progress value={percent} gap="none" aria-label={`${b.scopeName} 用量 ${percent}%`}>
                <ProgressTrack>
                  <ProgressIndicator tone={exceeded ? 'danger' : near ? 'warning' : 'default'} />
                </ProgressTrack>
              </Progress>
            </div>
          );
        },
      },
      {
        id: 'alertRatio',
        header: '提醒阈值',
        numeric: true,
        width: '92px',
        sortValue: (b) => b.alertRatio,
        cell: (b) => formatPercent(b.alertRatio),
      },
      col.status('enabled', '状态', (b) => (b.enabled ? 'on' : 'off'), ENABLED_MAP, {
        width: '84px',
        sortValue: (b) => (b.enabled ? 1 : 0),
      }),
      col.date('updatedAt', '更新时间', (b) => b.updatedAt, { width: '128px' }),
    ];

    if (canManage) {
      base.push(
        col.actions(
          (budget) => (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="更多操作"
                    onFocus={(e) => {
                      menuTriggerRef.current = e.currentTarget;
                    }}
                    onPointerDown={(e) => {
                      menuTriggerRef.current = e.currentTarget;
                    }}
                    onClick={(e) => {
                      menuTriggerRef.current = e.currentTarget;
                    }}
                  >
                    <EllipsisVertical aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => setEditing(budget)}>
                  <Pencil aria-hidden="true" />
                  编辑
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => del.ask(budget)}>
                  <Trash2 aria-hidden="true" />
                  删除
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ),
          { width: '48px' },
        ),
      );
    }

    return base;
  }, [canManage, del]);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ListStateBoundary
        isLoading={budgets.isPending}
        loadingRows={4}
        error={budgets.data === undefined ? budgets.error : undefined}
        refreshError={budgets.data !== undefined && budgets.isError ? budgets.error : undefined}
        onRetry={() => void budgets.refetch()}
        isEmpty={rows.length === 0}
        empty={{
          specimen: 'governance',
          title: '设置成本预算与提醒',
          description: '为个人、部门、专家或知识库配置上限，接近阈值时自动通知。',
          action: canManage ? (
            <Button variant="outline" size="sm" onClick={() => onCreatingChange(true)}>
              新建预算
            </Button>
          ) : undefined,
        }}
      >
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(b) => b.id}
          rowLabel={(b) => b.scopeName}
          label="预算列表"
          storageKey="pace.governance.budgets-columns"
        />
      </ListStateBoundary>
      <CursorListFooter className="pt-2" query={budgets} label="预算" />

      {creating ? (
        <BudgetSheet
          onClose={() => onCreatingChange(false)}
          {...(createButtonRef
            ? {
                finalFocus: () =>
                  createButtonRef.current?.isConnected ? createButtonRef.current : null,
              }
            : {})}
        />
      ) : null}
      {editing ? (
        <BudgetSheet
          budget={editing}
          onClose={() => setEditing(null)}
          finalFocus={() => (menuTriggerRef.current?.isConnected ? menuTriggerRef.current : null)}
        />
      ) : null}
      <ActionConfirm
        state={del}
        title="删除预算"
        description={(b) => `删除后「${b.scopeName}」不再按此上限提醒。`}
      />
    </div>
  );
}
