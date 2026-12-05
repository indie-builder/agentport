import * as S from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { EllipsisVertical, Pencil, Trash2 } from 'lucide-react';
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  type Control,
  Controller,
  type FieldPath,
  type FieldValues,
  type UseFormReturn,
  useWatch,
} from 'react-hook-form';
import { z } from 'zod';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import * as FD from '../../components/form-dialog.js';
import * as St from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import * as Cmb from '../../components/ui/combobox.js';
import * as DM from '../../components/ui/dropdown-menu.js';
import { Field, FieldDescription, FieldError, FieldLabel } from '../../components/ui/field.js';
import * as Num from '../../components/ui/number-input.js';
import { defined } from '../../components/ui/part-class.js';
import { Progress, ProgressIndicator, ProgressTrack } from '../../components/ui/progress.js';
import * as Sel from '../../components/ui/select.js';
import { errorMessage } from '../../lib/api.js';
import * as F from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';

const SCOPE_LABEL: Record<S.BudgetScopeKind, string> = {
  user: '用户',
  department: '部门',
  agent: '专家',
  knowledge_base: '知识库',
  data_domain: '数据域',
};
const SCOPE_OPTS = Object.entries(SCOPE_LABEL).map(([value, label]) => ({ value, label }));
const METRIC_LABEL: Record<S.BudgetMetric, string> = {
  cost_usd_month: '月度成本',
  documents: '文档数',
  queries_month: '月度查询',
};
const METRIC_BY_SCOPE: Record<S.BudgetScopeKind, S.BudgetMetric> = {
  user: 'cost_usd_month',
  department: 'cost_usd_month',
  agent: 'cost_usd_month',
  knowledge_base: 'documents',
  data_domain: 'queries_month',
};
const METRIC_HINT: Record<S.BudgetMetric, string> = {
  cost_usd_month: '按 UTC 自然月已结算成本统计，不预占在途成本。',
  documents: '按该知识库当前文档数统计。',
  queries_month: '按数据域当月查询日志条数统计。',
};

const acctLabel = (a: Pick<S.GovernanceIdentity, 'name' | 'businessId' | 'accountActive'>) =>
  `${a.name}（${a.businessId}）${a.accountActive ? '' : ' · 非活跃'}`;
const fmtMetric = (m: S.BudgetMetric, v: number) =>
  m === 'cost_usd_month' ? F.formatCost(v) : m === 'documents' ? `${v} 篇` : `${v} 次`;
export const liveFocus = (ref?: RefObject<HTMLElement | null>) =>
  ref ? () => (ref.current?.isConnected ? ref.current : null) : undefined;

type ColSpec<T> = [
  string,
  string,
  (r: T) => ReactNode,
  string,
  string?,
  (keyof T | ((r: T) => string | number | null))?,
];
const pw = (w: string) =>
  w.includes('/') ? `minmax(${w.split('/')[0]}px,${w.split('/')[1]}fr)` : `${w}px`;
export const mkCols = <T,>(specs: (ColSpec<T> | false)[]): DataColumn<T>[] =>
  specs
    .filter((s): s is ColSpec<T> => Boolean(s))
    .map(([id, header, cell, w, f = '', sort]) => ({
      id,
      header,
      cell,
      width: pw(w),
      ...(f.includes('L') && { locked: true }),
      ...(f.includes('N') && { numeric: true }),
      ...(f.includes('E') && { align: 'end' as const }),
      ...(sort && {
        sortValue: typeof sort === 'function' ? sort : (r: T) => r[sort] as string | number | null,
      }),
    }));

export function RowMenu({
  triggerRef,
  items,
  onDelete,
}: {
  triggerRef: RefObject<HTMLElement | null>;
  items: { icon: ReactNode; label: string; onClick: () => void }[];
  onDelete: () => void;
}) {
  const cap = (e: { currentTarget: HTMLElement }) => {
    triggerRef.current = e.currentTarget;
  };
  return (
    <DM.DropdownMenu>
      <DM.DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="更多操作"
            onFocus={cap}
            onPointerDown={cap}
            onClick={cap}
          >
            <EllipsisVertical aria-hidden="true" />
          </Button>
        }
      />
      <DM.DropdownMenuContent align="end">
        {items.map((item) => (
          <DM.DropdownMenuItem key={item.label} onClick={item.onClick}>
            {item.icon} {item.label}
          </DM.DropdownMenuItem>
        ))}
        <DM.DropdownMenuSeparator />
        <DM.DropdownMenuItem variant="destructive" onClick={onDelete}>
          <Trash2 aria-hidden="true" /> 删除
        </DM.DropdownMenuItem>
      </DM.DropdownMenuContent>
    </DM.DropdownMenu>
  );
}

export function NumberControl<T extends FieldValues, N extends FieldPath<T>>({
  control,
  name,
  id,
  step = 1,
  inputMode = 'numeric',
  disabled,
  ariaLabel,
  invalid,
  describedBy,
  stepper,
  className,
}: {
  control: Control<T>;
  name: N;
  id?: string | undefined;
  step?: number | undefined;
  inputMode?: 'numeric' | 'decimal' | undefined;
  disabled?: boolean | undefined;
  ariaLabel?: string | undefined;
  invalid?: boolean | undefined;
  describedBy?: string | undefined;
  stepper?: boolean | undefined;
  className?: string | undefined;
}) {
  return (
    <Controller
      control={control}
      name={name}
      render={({ field }) => (
        <Num.NumberInput
          name={field.name}
          value={Number.isFinite(field.value) ? field.value : null}
          onValueChange={(next, d) => {
            if (d?.reason === 'input-commit') {
              d.cancel();
              return;
            }
            field.onChange(next ?? Number.NaN);
          }}
          step={step}
          {...defined({ disabled, className })}
        >
          <Num.NumberInputGroup>
            {stepper && <Num.NumberInputDecrement />}
            <Num.NumberInputControl
              ref={field.ref}
              inputMode={inputMode}
              onBlur={field.onBlur}
              aria-invalid={invalid}
              {...defined({ id, 'aria-label': ariaLabel, 'aria-describedby': describedBy })}
            />
            {stepper && <Num.NumberInputIncrement />}
          </Num.NumberInputGroup>
        </Num.NumberInput>
      )}
    />
  );
}

export function AccountCombobox({
  id,
  value,
  onChange,
  label,
  valueLabel,
  placeholder = '搜索姓名或业务 ID…',
  disabled = false,
  activeOnly = false,
  excludeBusinessIds = [],
  inputRef,
  onBlur,
  invalid = false,
  describedBy,
}: {
  id?: string | undefined;
  value: string;
  onChange: (businessId: string, account: S.GovernanceIdentity | null) => void;
  label: string;
  valueLabel?: string | undefined;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  activeOnly?: boolean | undefined;
  excludeBusinessIds?: readonly string[] | undefined;
  inputRef?: ComponentProps<typeof Cmb.ComboboxInput>['ref'];
  onBlur?: (() => void) | undefined;
  invalid?: boolean | undefined;
  describedBy?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const settled = useDebouncedValue(searchQuery.trim(), 300);
  const accounts = Q.useGovernanceIdentities(settled, !disabled);
  const cache = useRef(new Map<string, { label: string; account?: S.GovernanceIdentity }>());
  for (const a of accounts.data ?? [])
    cache.current.set(a.businessId, { label: acctLabel(a), account: a });
  if (value && valueLabel && !cache.current.has(value))
    cache.current.set(value, { label: valueLabel });

  const resolved = value ? (cache.current.get(value)?.label ?? valueLabel ?? value) : '';
  const [inputQuery, setInputQuery] = useState(resolved);
  useEffect(() => {
    if (!open) setInputQuery(resolved);
  }, [open, resolved]);

  const excluded = new Set(excludeBusinessIds);
  const items = (accounts.data ?? []).filter(
    (a) => !excluded.has(a.businessId) && (!activeOnly || a.accountActive),
  );
  const status = disabled
    ? 'idle'
    : accounts.isError
      ? 'error'
      : accounts.isPending || accounts.isFetching
        ? 'loading'
        : 'idle';

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Cmb.Combobox
        value={value || null}
        open={open}
        query={inputQuery}
        disabled={disabled}
        filter={false}
        status={status}
        itemToLabel={(k) =>
          cache.current.get(k)?.label ?? (k === value && valueLabel ? valueLabel : k)
        }
        onQueryChange={(next, d) => {
          setInputQuery(next);
          if (!d.composing && (d.reason === 'input-change' || d.reason === 'clear-press'))
            setSearchQuery(next);
        }}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setSearchQuery('');
        }}
        onValueChange={(next) => {
          const nextId = next ?? '';
          const hit =
            items.find((a) => a.businessId === nextId) ??
            cache.current.get(nextId)?.account ??
            null;
          if (hit) cache.current.set(hit.businessId, { label: acctLabel(hit), account: hit });
          onChange(nextId, hit);
        }}
        onLoadMore={() => {
          if (accounts.hasNextPage && !accounts.isFetchingNextPage) void accounts.fetchNextPage();
        }}
      >
        <div ref={setAnchor} className="relative flex min-w-0 items-center">
          <Cmb.ComboboxInput
            {...defined({ id, ref: inputRef, onBlur, 'aria-describedby': describedBy })}
            aria-label={label}
            aria-invalid={invalid}
            placeholder={placeholder}
            withTrigger
          />
          <Cmb.ComboboxTrigger
            variant="ghost"
            aria-label={`展开${label}列表`}
            className="absolute right-1.5"
          />
        </div>
        <Cmb.ComboboxContent anchor={anchor}>
          <Cmb.ComboboxEmpty>
            {accounts.isPending
              ? '加载中…'
              : accounts.isError
                ? errorMessage(accounts.error)
                : '没有匹配的账户'}
          </Cmb.ComboboxEmpty>
          <Cmb.ComboboxList>
            {items.map((a) => (
              <Cmb.ComboboxItem key={a.businessId} value={a.businessId} label={acctLabel(a)}>
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="min-w-0 truncate text-fg">{a.name}</span>
                  <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                    {a.businessId}
                  </span>
                  {!a.accountActive && <StatusBadge>停用</StatusBadge>}
                </span>
              </Cmb.ComboboxItem>
            ))}
          </Cmb.ComboboxList>
        </Cmb.ComboboxContent>
      </Cmb.Combobox>
      {accounts.isError && <FieldError>{errorMessage(accounts.error)}</FieldError>}
    </div>
  );
}

const budgetSchema = S.budgetInputSchema.pick({ scopeKind: true, limitValue: true }).extend({
  scopeId: z.string().min(1, '请选择范围。'),
  alertRatio: S.budgetInputSchema.shape.alertRatio.unwrap(),
  enabled: S.budgetInputSchema.shape.enabled.unwrap(),
});
type BudgetVals = z.infer<typeof budgetSchema>;

function BudgetFields({
  form,
  budget,
  pending,
}: {
  form: UseFormReturn<BudgetVals>;
  budget?: S.BudgetStatus | undefined;
  pending: boolean;
}) {
  const scopeKind = useWatch({ control: form.control, name: 'scopeKind' });
  const scopeId = useWatch({ control: form.control, name: 'scopeId' });
  const prevKind = useRef(scopeKind);
  useEffect(() => {
    if (prevKind.current !== scopeKind) {
      prevKind.current = scopeKind;
      form.setValue('scopeId', '', { shouldDirty: true });
    }
  }, [scopeKind, form]);

  const metric = METRIC_BY_SCOPE[scopeKind];
  const editable = !budget;
  const depts = Q.useDepartments(editable && scopeKind === 'department');
  const agents = useQuery({ ...Q.agentsQuery, enabled: editable && scopeKind === 'agent' });
  const kbs = Q.useGovernanceResources(
    'knowledge_base',
    '',
    editable && scopeKind === 'knowledge_base',
  );
  const domains = Q.useGovernanceResources(
    'data_domain',
    '',
    editable && scopeKind === 'data_domain',
  );
  const sources = {
    department: {
      q: depts,
      opts: (depts.data ?? []).map((x) => ({ value: x.id, label: x.name })),
      paged: depts,
    },
    agent: {
      q: agents,
      opts: (agents.data?.items ?? []).map((x) => ({ value: x.id, label: x.name })),
      paged: null,
    },
    knowledge_base: {
      q: kbs,
      opts: (kbs.data ?? []).map((x) => ({ value: x.id, label: x.name })),
      paged: kbs,
    },
    data_domain: {
      q: domains,
      opts: (domains.data ?? []).map((x) => ({ value: x.id, label: x.name })),
      paged: domains,
    },
  } as const;
  const src = scopeKind === 'user' ? null : sources[scopeKind];
  const opts =
    src && budget && scopeId === budget.scopeId && !src.opts.some((o) => o.value === scopeId)
      ? [{ value: budget.scopeId, label: budget.scopeName }, ...src.opts]
      : (src?.opts ?? []);
  const locked = pending || Boolean(budget);
  const loading = editable && Boolean(src?.q.isPending);
  const f = { control: form.control, disabled: pending };

  return (
    <>
      <FD.SelectField
        control={form.control}
        name="scopeKind"
        label="范围类型"
        options={SCOPE_OPTS}
        disabled={locked}
      />
      <FD.FormField control={form.control} name="scopeId" label="范围" required disabled={locked}>
        {(field, { id, invalid, describedBy }) => (
          <>
            {scopeKind === 'user' ? (
              <AccountCombobox
                id={id}
                label="用户"
                value={field.value}
                {...defined({ valueLabel: budget?.scopeName })}
                onChange={(bid) => field.onChange(bid)}
                disabled={locked}
                inputRef={field.ref}
                onBlur={field.onBlur}
                invalid={invalid}
                describedBy={describedBy}
              />
            ) : (
              <Sel.Select
                value={field.value || null}
                items={[...opts]}
                onValueChange={(n) => field.onChange(n ?? '')}
                disabled={locked}
              >
                <Sel.SelectTrigger
                  id={id}
                  className="w-full min-w-0"
                  ref={field.ref}
                  onBlur={field.onBlur}
                  aria-invalid={invalid}
                  aria-describedby={describedBy}
                >
                  <Sel.SelectValue placeholder={loading ? '加载中…' : '选择范围'} />
                </Sel.SelectTrigger>
                <Sel.SelectContent>
                  <Sel.SelectGroup>
                    {opts.length === 0 ? (
                      <Sel.SelectItem value="__empty" disabled>
                        {loading ? '加载中…' : '没有可选范围'}
                      </Sel.SelectItem>
                    ) : (
                      opts.map((o) => (
                        <Sel.SelectItem key={o.value} value={o.value}>
                          {o.label}
                        </Sel.SelectItem>
                      ))
                    )}
                  </Sel.SelectGroup>
                </Sel.SelectContent>
              </Sel.Select>
            )}
            {src?.q.isError && <FieldError>{errorMessage(src.q.error)}</FieldError>}
            {editable && src?.paged && (
              <CursorListFooter className="pt-2" query={src.paged} label="范围" />
            )}
          </>
        )}
      </FD.FormField>
      <Field data-disabled>
        <FieldLabel>指标</FieldLabel>
        <p className="text-sm text-fg">{METRIC_LABEL[metric]}</p>
        <FieldDescription>{METRIC_HINT[metric]}</FieldDescription>
      </Field>
      <FD.FormField {...f} name="limitValue" label="上限" required>
        {(_, { id, invalid, describedBy }) => (
          <NumberControl
            {...f}
            name="limitValue"
            id={id}
            step={metric === 'cost_usd_month' ? 0.01 : 1}
            inputMode={metric === 'cost_usd_month' ? 'decimal' : 'numeric'}
            invalid={invalid}
            describedBy={describedBy}
            stepper
          />
        )}
      </FD.FormField>
      <FD.FormField
        {...f}
        name="alertRatio"
        label="提醒阈值"
        description="达到上限的该比例时提醒，例如 0.8 表示 80%。"
      >
        {(_, { id, invalid, describedBy }) => (
          <NumberControl
            {...f}
            name="alertRatio"
            id={id}
            step={0.01}
            inputMode="decimal"
            invalid={invalid}
            describedBy={describedBy}
            stepper
          />
        )}
      </FD.FormField>
      <FD.SwitchField {...f} name="enabled" label="启用" />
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
  const q = Q.useBudgets();
  const upsert = Q.useUpsertBudget();
  const remove = Q.useDeleteBudget();
  const [editing, setEditing] = useState<S.BudgetStatus | null>(null);
  const [deleting, setDeleting] = useState<S.BudgetStatus | null>(null);
  const menuRef = useRef<HTMLElement | null>(null);
  const rows = q.data ?? [];

  const columns = mkCols<S.BudgetStatus>([
    [
      'scope',
      '范围',
      (b) => (
        <div className="min-w-0">
          <span className="block truncate font-medium text-fg" title={b.scopeName}>
            {b.scopeName}
          </span>
          <span className="block truncate text-xs text-muted-foreground">
            {SCOPE_LABEL[b.scopeKind]}
          </span>
        </div>
      ),
      '180/1.5',
      'L',
      'scopeName',
    ],
    [
      'metric',
      '指标',
      (b) => <span className="block truncate">{METRIC_LABEL[b.metric]}</span>,
      '104',
      '',
      (b) => METRIC_LABEL[b.metric],
    ],
    [
      'usage',
      '已用 / 上限',
      (b) => {
        const ratio = b.limitValue > 0 ? b.used / b.limitValue : 1;
        const pct = Math.min(100, Math.max(0, Math.round(ratio * 100)));
        const over = b.enabled && b.used >= b.limitValue;
        const near = b.enabled && !over && ratio >= b.alertRatio;
        return (
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex min-w-0 items-center justify-between gap-2">
              <span className="min-w-0 truncate font-mono text-xs tabular-nums text-fg">
                {fmtMetric(b.metric, b.used)} / {fmtMetric(b.metric, b.limitValue)}
              </span>
              {(over || near) && (
                <StatusBadge tone={over ? 'danger' : 'warn'} className="shrink-0">
                  {over ? '已超限' : '接近阈值'}
                </StatusBadge>
              )}
            </div>
            <Progress value={pct} gap="none" aria-label={`${b.scopeName} 用量 ${pct}%`}>
              <ProgressTrack>
                <ProgressIndicator tone={over ? 'danger' : near ? 'warning' : 'default'} />
              </ProgressTrack>
            </Progress>
          </div>
        );
      },
      '200/1.5',
      '',
      (b) => (b.limitValue > 0 ? b.used / b.limitValue : b.used > 0 ? 1 : 0),
    ],
    ['alertRatio', '提醒阈值', (b) => F.formatPercent(b.alertRatio), '92', 'N', 'alertRatio'],
    [
      'enabled',
      '状态',
      (b) => (
        <StatusBadge tone={b.enabled ? 'success' : 'default'}>
          {b.enabled ? '启用' : '停用'}
        </StatusBadge>
      ),
      '84',
      '',
      (b) => (b.enabled ? 1 : 0),
    ],
    [
      'updatedAt',
      '更新时间',
      (b) => (
        <span className="block truncate font-mono text-xs tabular-nums text-muted-foreground">
          {F.formatDateTime(b.updatedAt)}
        </span>
      ),
      '128',
      '',
      'updatedAt',
    ],
    canManage && [
      'actions',
      '操作',
      (b) => (
        <RowMenu
          triggerRef={menuRef}
          items={[
            { icon: <Pencil aria-hidden="true" />, label: '编辑', onClick: () => setEditing(b) },
          ]}
          onDelete={() => setDeleting(b)}
        />
      ),
      '48',
      'LE',
    ],
  ]);

  const modal = editing ?? (creating ? undefined : null);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {q.isPending && <St.LoadingState rows={4} />}
      {q.isError && <St.ErrorState error={q.error} onRetry={() => void q.refetch()} />}
      {q.data && rows.length === 0 && (
        <St.EmptyState
          variant="stage"
          scale="section"
          specimen="governance"
          title="设置成本预算与提醒"
          description="为个人、部门、专家或知识库配置上限，接近阈值时自动通知。"
          action={
            canManage ? (
              <Button variant="outline" size="sm" onClick={() => onCreatingChange(true)}>
                新建预算
              </Button>
            ) : undefined
          }
        />
      )}
      {rows.length > 0 && (
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(b) => b.id}
          rowLabel={(b) => b.scopeName}
          label="预算列表"
          storageKey="pace.governance.budgets-columns"
        />
      )}
      <CursorListFooter className="pt-2" query={q} label="预算" />
      {modal !== null && (
        <FD.FormDialog
          title={modal ? '编辑预算' : '新建预算'}
          description="上限达到提醒阈值后发送预算提醒。"
          submitLabel={modal ? '保存更改' : '创建预算'}
          pendingLabel="正在保存…"
          draft="填写的内容会丢失。"
          schema={budgetSchema}
          defaultValues={
            modal
              ? {
                  scopeKind: modal.scopeKind,
                  scopeId: modal.scopeId,
                  limitValue: modal.limitValue,
                  alertRatio: modal.alertRatio,
                  enabled: modal.enabled,
                }
              : {
                  scopeKind: 'user' as S.BudgetScopeKind,
                  scopeId: '',
                  limitValue: 0,
                  alertRatio: 0.8,
                  enabled: true,
                }
          }
          onClose={() => (modal ? setEditing(null) : onCreatingChange(false))}
          {...defined({ finalFocus: liveFocus(modal ? menuRef : createButtonRef) })}
          onSubmit={async (values) => {
            await upsert.mutateAsync({ ...values, metric: METRIC_BY_SCOPE[values.scopeKind] });
            toastSuccess(modal ? '预算已更新' : '预算已创建');
          }}
        >
          {(form, { pending }) => <BudgetFields form={form} budget={modal} pending={pending} />}
        </FD.FormDialog>
      )}
      {deleting && (
        <ConfirmDialog
          open
          title="删除预算"
          description={`删除后「${deleting.scopeName}」不再按此上限提醒。`}
          {...defined({ finalFocus: liveFocus(menuRef) })}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await remove.mutateAsync(deleting.id);
            toastSuccess('预算已删除');
          }}
        />
      )}
    </div>
  );
}
