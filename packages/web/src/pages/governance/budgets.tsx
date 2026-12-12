import {
  budgetInputSchema,
  type BudgetMetric,
  type BudgetScopeKind,
  type BudgetStatus,
  type GovernanceIdentity,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Pencil, Trash2 } from 'lucide-react';
import { type ComponentProps, type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { type UseFormReturn, useWatch } from 'react-hook-form';
import { z } from 'zod';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import * as FD from '../../components/form-dialog.js';
import {
  type RowActionItem,
  RowActionsMenu,
  RowActionTrigger,
  useRowActionsMenu,
} from '../../components/row-actions-menu.js';
import * as St from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import * as Cmb from '../../components/ui/combobox.js';
import { Field, FieldDescription, FieldError, FieldLabel } from '../../components/ui/field.js';
import * as Num from '../../components/ui/number-input.js';
import { defined } from '../../components/ui/part-class.js';
import { Progress, ProgressIndicator, ProgressTrack } from '../../components/ui/progress.js';
import * as Sel from '../../components/ui/select.js';
import { errorMessage } from '../../lib/api.js';
import { focusOf, useTriggerFocus } from '../../lib/dialog-guard.js';
import * as F from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';

const SCOPE = {
  user: ['用户', 'cost_usd_month'],
  department: ['部门', 'cost_usd_month'],
  agent: ['专家', 'cost_usd_month'],
  knowledge_base: ['知识库', 'documents'],
  data_domain: ['数据域', 'queries_month'],
} as const satisfies Record<BudgetScopeKind, readonly [string, BudgetMetric]>;
const SCOPE_OPTS = Object.entries(SCOPE).map(([value, [label]]) => ({ value, label }));
const METRIC = {
  cost_usd_month: ['月度成本', '按 UTC 自然月已结算成本统计，不预占在途成本。'],
  documents: ['文档数', '按该知识库当前文档数统计。'],
  queries_month: ['月度查询', '按数据域当月查询日志条数统计。'],
} as const satisfies Record<BudgetMetric, readonly [string, string]>;

const acctLabel = (a: Pick<GovernanceIdentity, 'name' | 'businessId' | 'accountActive'>) =>
  `${a.name}（${a.businessId}）${a.accountActive ? '' : ' · 非活跃'}`;
const fmtMetric = (m: BudgetMetric, v: number) =>
  m === 'cost_usd_month' ? F.formatCost(v) : `${v} ${m === 'documents' ? '篇' : '次'}`;

type ColSpec<T> = [
  string,
  string,
  (r: T) => ReactNode,
  string,
  string?,
  (keyof T | ((r: T) => string | number | null))?,
];
const pw = (w: string) => (w.includes('/') ? `minmax(${w.split('/')[0]}px,${w.split('/')[1]}fr)` : `${w}px`);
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
      ...(sort && { sortValue: typeof sort === 'function' ? sort : (r: T) => r[sort] as string | number | null }),
    }));

export const dateCell = (iso: string) => (
  <span className="block truncate font-mono text-xs tabular-nums text-muted-foreground">{F.formatDateTime(iso)}</span>
);

export function GovList<T extends { id: string }>(p: {
  query: ComponentProps<typeof CursorListFooter>['query'] & {
    isPending: boolean;
    isError: boolean;
    error: unknown;
    data: T[] | undefined;
    refetch: () => Promise<unknown>;
  };
  columns: DataColumn<T>[];
  rowLabel: (r: T) => string;
  meta: [string, string, string, string, string];
  create?: [string, () => void] | undefined;
  rowActions?:
    ((r: T, trigger: HTMLElement | null) => readonly (RowActionItem | null | false | undefined)[]) | undefined;
  onRowClick?: ((r: T, trigger: HTMLElement) => void) | undefined;
  confirm?:
    { title: string; description: string; onClose: () => void; onConfirm: () => Promise<unknown> } | null | undefined;
  children?: ((rowFocus: ReturnType<typeof useTriggerFocus>) => ReactNode) | undefined;
}) {
  const [tableLabel, storageKey, unitLabel, emptyTitle, emptyDesc] = p.meta;
  const menu = useRowActionsMenu<T>();
  const rowFocus = useTriggerFocus();
  const rows = p.query.data ?? [];
  const columns = p.rowActions
    ? [
        ...p.columns,
        ...mkCols<T>([
          [
            'actions',
            '操作',
            (r) => <RowActionTrigger menu={menu} row={r} label="更多操作" onTrigger={rowFocus.capture} />,
            '48',
            'LE',
          ],
        ]),
      ]
    : p.columns;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {p.query.isPending && <St.LoadingState rows={4} />}
      {p.query.isError && <St.ErrorState error={p.query.error} onRetry={() => void p.query.refetch()} />}
      {p.query.data && rows.length === 0 && (
        <St.EmptyState
          variant="stage"
          scale="section"
          specimen="governance"
          title={emptyTitle}
          description={emptyDesc}
          action={
            p.create && (
              <Button variant="outline" size="sm" onClick={p.create[1]}>
                {p.create[0]}
              </Button>
            )
          }
        />
      )}
      {rows.length > 0 && (
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(r) => r.id}
          rowLabel={p.rowLabel}
          label={tableLabel}
          storageKey={storageKey}
          {...defined({ onRowClick: p.onRowClick })}
        />
      )}
      <CursorListFooter className="pt-2" query={p.query} label={unitLabel} />
      {p.rowActions && <RowActionsMenu menu={menu} items={(r) => p.rowActions?.(r, rowFocus.ref.current) ?? []} />}
      {p.confirm && <ConfirmDialog open {...p.confirm} finalFocus={rowFocus.finalFocus} />}
      {p.children?.(rowFocus)}
    </div>
  );
}

export function NumInput(p: {
  field: {
    name: string;
    value: number;
    onChange: (v: number) => void;
    onBlur: () => void;
    ref: ComponentProps<typeof Num.NumberInputControl>['ref'];
  };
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
    <Num.NumberInput
      name={p.field.name}
      value={Number.isFinite(p.field.value) ? p.field.value : null}
      onValueChange={(next, d) => (d?.reason === 'input-commit' ? d.cancel() : p.field.onChange(next ?? Number.NaN))}
      step={p.step ?? 1}
      {...defined({ disabled: p.disabled, className: p.className })}
    >
      <Num.NumberInputGroup>
        {p.stepper && <Num.NumberInputDecrement />}
        <Num.NumberInputControl
          ref={p.field.ref}
          inputMode={p.inputMode ?? 'numeric'}
          onBlur={p.field.onBlur}
          aria-invalid={p.invalid}
          {...defined({ id: p.id, 'aria-label': p.ariaLabel, 'aria-describedby': p.describedBy })}
        />
        {p.stepper && <Num.NumberInputIncrement />}
      </Num.NumberInputGroup>
    </Num.NumberInput>
  );
}

export function AccountCombobox(p: {
  id?: string | undefined;
  value: string;
  onChange: (businessId: string, account: GovernanceIdentity | null) => void;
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
  const [q, setQ] = useState('');
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const accounts = Q.useGovernanceIdentities(useDebouncedValue(q.trim(), 300), !p.disabled);
  const cache = useRef(new Map<string, { label: string; account?: GovernanceIdentity }>());
  for (const a of accounts.data ?? []) cache.current.set(a.businessId, { label: acctLabel(a), account: a });
  if (p.value && p.valueLabel && !cache.current.has(p.value)) cache.current.set(p.value, { label: p.valueLabel });

  const resolved = p.value ? (cache.current.get(p.value)?.label ?? p.valueLabel ?? p.value) : '';
  const [inputQuery, setInputQuery] = useState(resolved);
  useEffect(() => {
    if (!open) setInputQuery(resolved);
  }, [open, resolved]);

  const excluded = new Set(p.excludeBusinessIds);
  const items = (accounts.data ?? []).filter((a) => !excluded.has(a.businessId) && (!p.activeOnly || a.accountActive));
  const status = p.disabled
    ? 'idle'
    : accounts.isError
      ? 'error'
      : accounts.isPending || accounts.isFetching
        ? 'loading'
        : 'idle';

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Cmb.Combobox
        value={p.value || null}
        open={open}
        query={inputQuery}
        disabled={Boolean(p.disabled)}
        filter={false}
        status={status}
        itemToLabel={(k) => cache.current.get(k)?.label ?? (k === p.value && p.valueLabel ? p.valueLabel : k)}
        onQueryChange={(next, d) => {
          setInputQuery(next);
          if (!d.composing && (d.reason === 'input-change' || d.reason === 'clear-press')) setQ(next);
        }}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQ('');
        }}
        onValueChange={(next) => {
          const id = next ?? '';
          const hit = items.find((a) => a.businessId === id) ?? cache.current.get(id)?.account ?? null;
          if (hit) cache.current.set(hit.businessId, { label: acctLabel(hit), account: hit });
          p.onChange(id, hit);
        }}
        onLoadMore={() => accounts.hasNextPage && !accounts.isFetchingNextPage && void accounts.fetchNextPage()}
      >
        <div ref={setAnchor} className="relative flex min-w-0 items-center">
          <Cmb.ComboboxInput
            {...defined({ id: p.id, ref: p.inputRef, onBlur: p.onBlur, 'aria-describedby': p.describedBy })}
            aria-label={p.label}
            aria-invalid={Boolean(p.invalid)}
            placeholder={p.placeholder ?? '搜索姓名或业务 ID…'}
            withTrigger
          />
          <Cmb.ComboboxTrigger variant="ghost" aria-label={`展开${p.label}列表`} className="absolute right-1.5" />
        </div>
        <Cmb.ComboboxContent anchor={anchor}>
          <Cmb.ComboboxEmpty>
            {accounts.isPending ? '加载中…' : accounts.isError ? errorMessage(accounts.error) : '没有匹配的账户'}
          </Cmb.ComboboxEmpty>
          <Cmb.ComboboxList>
            {items.map((a) => (
              <Cmb.ComboboxItem key={a.businessId} value={a.businessId} label={acctLabel(a)}>
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="min-w-0 truncate text-fg">{a.name}</span>
                  <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{a.businessId}</span>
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

const budgetSchema = budgetInputSchema.pick({ scopeKind: true, limitValue: true }).extend({
  scopeId: z.string().min(1, '请选择范围。'),
  alertRatio: budgetInputSchema.shape.alertRatio.unwrap(),
  enabled: budgetInputSchema.shape.enabled.unwrap(),
});
type BudgetVals = z.infer<typeof budgetSchema>;

function BudgetFields({
  form,
  budget,
  pending,
}: {
  form: UseFormReturn<BudgetVals>;
  budget?: BudgetStatus | undefined;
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

  const metric = SCOPE[scopeKind][1];
  const editable = !budget;
  const depts = Q.useDepartments(editable && scopeKind === 'department');
  const agents = useQuery({ ...Q.agentsQuery, enabled: editable && scopeKind === 'agent' });
  const kbs = Q.useGovernanceResources('knowledge_base', '', editable && scopeKind === 'knowledge_base');
  const domains = Q.useGovernanceResources('data_domain', '', editable && scopeKind === 'data_domain');
  const toItems = (xs?: { id: string; name: string }[]) => (xs ?? []).map((x) => ({ value: x.id, label: x.name }));
  const src =
    scopeKind === 'user'
      ? null
      : {
          department: { q: depts, opts: toItems(depts.data), paged: depts },
          agent: { q: agents, opts: toItems(agents.data?.items), paged: null },
          knowledge_base: { q: kbs, opts: toItems(kbs.data), paged: kbs },
          data_domain: { q: domains, opts: toItems(domains.data), paged: domains },
        }[scopeKind];
  const opts =
    src && budget && scopeId === budget.scopeId && !src.opts.some((o) => o.value === scopeId)
      ? [{ value: budget.scopeId, label: budget.scopeName }, ...src.opts]
      : (src?.opts ?? []);
  const locked = pending || Boolean(budget);
  const loading = editable && Boolean(src?.q.isPending);
  const f = { control: form.control, disabled: pending };
  const isCost = metric === 'cost_usd_month';

  return (
    <>
      <FD.SelectField control={form.control} name="scopeKind" label="范围类型" options={SCOPE_OPTS} disabled={locked} />
      <FD.FormField control={form.control} name="scopeId" label="范围" required disabled={locked}>
        {(field, meta) => (
          <>
            {scopeKind === 'user' ? (
              <AccountCombobox
                {...meta}
                label="用户"
                value={field.value}
                {...defined({ valueLabel: budget?.scopeName })}
                onChange={(bid) => field.onChange(bid)}
                disabled={locked}
                inputRef={field.ref}
                onBlur={field.onBlur}
              />
            ) : (
              <Sel.Select
                value={field.value || null}
                items={[...opts]}
                onValueChange={(n) => field.onChange(n ?? '')}
                disabled={locked}
              >
                <Sel.SelectTrigger
                  id={meta.id}
                  className="w-full min-w-0"
                  ref={field.ref}
                  onBlur={field.onBlur}
                  aria-invalid={meta.invalid}
                  aria-describedby={meta.describedBy}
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
            {editable && src?.paged && <CursorListFooter className="pt-2" query={src.paged} label="范围" />}
          </>
        )}
      </FD.FormField>
      <Field data-disabled>
        <FieldLabel>指标</FieldLabel>
        <p className="text-sm text-fg">{METRIC[metric][0]}</p>
        <FieldDescription>{METRIC[metric][1]}</FieldDescription>
      </Field>
      <FD.FormField {...f} name="limitValue" label="上限" required>
        {(field, meta) => (
          <NumInput
            field={field}
            {...meta}
            disabled={pending}
            step={isCost ? 0.01 : 1}
            inputMode={isCost ? 'decimal' : 'numeric'}
            stepper
          />
        )}
      </FD.FormField>
      <FD.FormField {...f} name="alertRatio" label="提醒阈值" description="达到上限的该比例时提醒，例如 0.8 表示 80%。">
        {(field, meta) => (
          <NumInput field={field} {...meta} disabled={pending} step={0.01} inputMode="decimal" stepper />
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
  const [editing, setEditing] = useState<BudgetStatus | null>(null);
  const [deleting, setDeleting] = useState<BudgetStatus | null>(null);

  const columns = mkCols<BudgetStatus>([
    [
      'scope',
      '范围',
      (b) => (
        <div className="min-w-0">
          <span className="block truncate font-medium text-fg" title={b.scopeName}>
            {b.scopeName}
          </span>
          <span className="block truncate text-xs text-muted-foreground">{SCOPE[b.scopeKind][0]}</span>
        </div>
      ),
      '180/1.5',
      'L',
      'scopeName',
    ],
    [
      'metric',
      '指标',
      (b) => <span className="block truncate">{METRIC[b.metric][0]}</span>,
      '104',
      '',
      (b) => METRIC[b.metric][0],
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
      (b) => <StatusBadge tone={b.enabled ? 'success' : 'default'}>{b.enabled ? '启用' : '停用'}</StatusBadge>,
      '84',
      '',
      (b) => (b.enabled ? 1 : 0),
    ],
    ['updatedAt', '更新时间', (b) => dateCell(b.updatedAt), '128', '', 'updatedAt'],
  ]);

  const modal = editing ?? (creating ? undefined : null);
  return (
    <GovList
      query={q}
      columns={columns}
      rowLabel={(b) => b.scopeName}
      meta={[
        '预算列表',
        'pace.governance.budgets-columns',
        '预算',
        '设置成本预算与提醒',
        '为个人、部门、专家或知识库配置上限，接近阈值时自动通知。',
      ]}
      create={canManage ? ['新建预算', () => onCreatingChange(true)] : undefined}
      rowActions={
        canManage
          ? (b) => [
              { label: '编辑', icon: Pencil, onSelect: () => setEditing(b) },
              { label: '删除', icon: Trash2, danger: true, separatorBefore: true, onSelect: () => setDeleting(b) },
            ]
          : undefined
      }
      confirm={
        deleting && {
          title: '删除预算',
          description: `删除后「${deleting.scopeName}」不再按此上限提醒。`,
          onClose: () => setDeleting(null),
          onConfirm: async () => {
            await remove.mutateAsync(deleting.id);
            toastSuccess('预算已删除');
          },
        }
      }
    >
      {(rowFocus) =>
        modal !== null && (
          <FD.FormDialog
            title={modal ? '编辑预算' : '新建预算'}
            description="上限达到提醒阈值后发送预算提醒。"
            submitLabel={modal ? '保存更改' : '创建预算'}
            pendingLabel="正在保存…"
            draft="填写的内容会丢失。"
            schema={budgetSchema}
            defaultValues={{
              scopeKind: modal?.scopeKind ?? 'user',
              scopeId: modal?.scopeId ?? '',
              limitValue: modal?.limitValue ?? 0,
              alertRatio: modal?.alertRatio ?? 0.8,
              enabled: modal?.enabled ?? true,
            }}
            onClose={() => (modal ? setEditing(null) : onCreatingChange(false))}
            finalFocus={modal ? rowFocus.finalFocus : focusOf(createButtonRef)}
            onSubmit={async (values) => {
              await upsert.mutateAsync({ ...values, metric: SCOPE[values.scopeKind][1] });
              toastSuccess(modal ? '预算已更新' : '预算已创建');
            }}
          >
            {(form, { pending }) => <BudgetFields form={form} budget={modal} pending={pending} />}
          </FD.FormDialog>
        )
      }
    </GovList>
  );
}
