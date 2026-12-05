import { type ModelProvider, modelProviderCreateSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import * as I from 'lucide-react';
import { type ComponentProps, type ReactNode, type RefObject, useRef, useState } from 'react';
import type { Control, FieldPath, FieldValues } from 'react-hook-form';
import { z } from 'zod';
import { CopyButton } from '../components/copy-button.js';
import { CrudCollection } from '../components/crud-collection.js';
import type { DataColumn } from '../components/data-table.js';
import { type InspectorSectionSpec, useInspector } from '../components/detail-inspector.js';
import { FilterSelect } from '../components/filter-select.js';
import { FormDialog, FormField, SwitchField } from '../components/form-dialog.js';
import type { RecordRow } from '../components/record-rows.js';
import { StatusBadge } from '../components/status-badge.js';
import { Button } from '../components/ui/button.js';
import * as DM from '../components/ui/dropdown-menu.js';
import * as NI from '../components/ui/number-input.js';
import { defined } from '../components/ui/part-class.js';
import * as PW from '../components/ui/password-input.js';
import type { ListView } from '../components/view-toggle.js';
import { can } from '../lib/access.js';
import * as fmt from '../lib/format.js';
import * as Q from '../lib/queries.js';
import { toastError, toastSuccess } from '../lib/toast.js';

type MP = ModelProvider;
type Meta = { id: string; invalid: boolean; describedBy: string | undefined };
const { formatCost: cost, formatDateTime: dt, formatDuration: dur } = fmt;
const { formatPercent: pct, formatRelative: rel, formatTokens: tok } = fmt;
const HLTH = {
  unknown: ['未检测', 'default'],
  healthy: ['正常', 'success'],
  unhealthy: ['异常', 'danger'],
} as const;
const STATUS_OPTS = [
  { value: 'all', label: '全部状态' },
  { value: 'enabled', label: '已启用' },
  { value: 'disabled', label: '已停用' },
];
const cap = (ms: readonly string[]) => {
  const e = ms.some((m) => /embed/i.test(m));
  return ms.some((m) => !/embed/i.test(m)) && e ? '对话 · 向量' : e ? '向量' : '对话';
};
const host = (v: string) => (URL.canParse(v) ? new URL(v).host : v);
const splitModels = (v: string) =>
  v
    .split(/[,，\n]/)
    .map((m) => m.trim())
    .filter(Boolean);
const a11y = (m: Meta) => ({
  id: m.id,
  'aria-invalid': m.invalid,
  'aria-describedby': m.describedBy,
});
const r = (label: string, value: ReactNode, mono?: boolean): RecordRow => ({
  label,
  value,
  ...(mono ? { mono } : {}),
});
const On = ({ on }: { on: boolean }) => (
  <StatusBadge tone={on ? 'success' : 'default'} className="shrink-0">
    {on ? '已启用' : '已停用'}
  </StatusBadge>
);
const Hlth = ({ s }: { s: MP['health']['state'] }) => (
  <StatusBadge tone={HLTH[s][1]}>{HLTH[s][0]}</StatusBadge>
);
const SmBtn = ({ label, ...p }: { label?: string } & ComponentProps<typeof Button>) => (
  <Button size="sm" {...defined({ 'aria-label': label })} {...p} />
);

function Badges({ models, limit }: { models: readonly string[]; limit?: number }) {
  if (!models.length) return <span className="text-xs text-muted-foreground">未配置模型</span>;
  return (
    <div className={`flex flex-wrap items-center gap-1${limit ? ' justify-end' : ''}`}>
      {(limit ? models.slice(0, limit) : models).map((m) => (
        <StatusBadge key={m} tone="mono" title={m} className="max-w-full">
          <span className="truncate">{m}</span>
        </StatusBadge>
      ))}
      {limit && models.length > limit && (
        <StatusBadge tone="outline">+{models.length - limit}</StatusBadge>
      )}
    </div>
  );
}

function c(
  id: string,
  header: string,
  width: string,
  get: (p: MP) => ReactNode,
  f = '',
  sort?: (p: MP) => string | number | null,
): DataColumn<MP> {
  const mono = f.includes('m') ? ' font-mono' : '';
  const cell = f.includes('$')
    ? (p: MP) => {
        const v = get(p) as number | null;
        return v === null ? <span className="text-muted-foreground">未设预算</span> : cost(v);
      }
    : f.includes('t')
      ? (p: MP) => {
          const v = String(get(p) ?? '—');
          return (
            <span
              className={`block min-w-0 truncate text-xs text-muted-foreground${mono}`}
              title={v === '—' ? undefined : v}
            >
              {v}
            </span>
          );
        }
      : get;
  const sv = sort ?? (f.includes('s') ? (p: MP) => get(p) as string | number | null : undefined);
  return {
    id,
    header,
    width,
    cell,
    ...defined({ sortValue: sv }),
    ...(f.includes('l') ? { locked: true } : {}),
    ...(f.includes('n') ? { numeric: true } : {}),
    ...(f.includes('h') ? { hiddenByDefault: true } : {}),
    ...(f.includes('e') ? { align: 'end' as const } : {}),
  };
}

const nameCell = (p: MP) => (
  <div className="flex min-w-0 items-center gap-2">
    <span className="min-w-0 truncate font-medium text-fg" title={p.name}>
      {p.name}
    </span>
    <On on={p.enabled} />
  </div>
);
const capCell = (p: MP) => (
  <span className="inline-flex min-w-0 items-center gap-1.5 text-xs">
    <span className="truncate text-fg">{cap(p.models)}</span>
    <span className="shrink-0 font-mono text-muted-foreground">{p.models.length} 个模型</span>
  </span>
);
const usageCell = (p: MP) => (
  <span
    className="block truncate tabular-nums text-fg"
    title={`${p.usage.requests} 次请求 · ${tok(p.usage.inputTokens)} 输入 / ${tok(p.usage.outputTokens)} 输出`}
  >
    {cost(p.usage.costUsd)}
  </span>
);

const STATIC_COLS: DataColumn<MP>[] = [
  c('name', '名称', 'minmax(180px,1.5fr)', nameCell, 'l', (p) => p.name),
  c('capability', '能力/类型', 'minmax(140px,1fr)', capCell, '', (p) => p.models.length),
  c('priority', '优先级', '84px', (p) => p.priority, 'ns'),
  c('monthlyBudget', '月预算', '108px', (p) => p.monthlyBudgetUsd, 'ns$'),
  c('usage', '本月用量', '116px', usageCell, 'n', (p) => p.usage.costUsd),
  c('baseUrl', '端点地址', 'minmax(160px,1fr)', (p) => host(p.baseUrl), 'htms'),
  c('models', '支持模型', 'minmax(180px,1.2fr)', (p) => p.models.join(', ') || '—', 'htm'),
  c(
    'health',
    '健康状态',
    '104px',
    (p) => <Hlth s={p.health.state} />,
    'h',
    (p) => p.health.state,
  ),
  c('lastError', '最近错误', 'minmax(160px,1fr)', (p) => p.lastError ?? '—', 'ht'),
  c('credential', '凭证状态', '92px', (p) => (p.hasCredential ? '已配置' : '未配置'), 'hts'),
  c('requests', '本月请求', '92px', (p) => p.usage.requests, 'hns'),
  c(
    'updatedAt',
    '更新时间',
    '108px',
    (p) => rel(p.updatedAt),
    'ht',
    (p) => p.updatedAt,
  ),
];

const cardRows = (p: MP): RecordRow[] => [
  r('模型', <Badges models={p.models} limit={3} />),
  r(
    '健康 · 优先级',
    <span className="inline-flex items-center gap-2">
      <Hlth s={p.health.state} />
      <span className="font-mono text-xs text-muted-foreground">#{p.priority}</span>
    </span>,
  ),
  r(
    '本月用量 / 预算',
    <span>
      {cost(p.usage.costUsd)}
      <span className="text-muted-foreground">
        {' '}
        / {p.monthlyBudgetUsd === null ? '未设预算' : cost(p.monthlyBudgetUsd)}
      </span>
    </span>,
  ),
];

function providerSections(p: MP): InspectorSectionSpec[] {
  const b = p.monthlyBudgetUsd;
  const ratio = b && b > 0 ? p.usage.costUsd / b : null;
  const ep = (
    <span className="inline-flex min-w-0 items-start justify-end gap-1.5">
      <span className="min-w-0 break-all font-mono text-xs">{p.baseUrl}</span>
      <CopyButton value={p.baseUrl} label="复制端点地址" className="-my-1 -mr-1.5 shrink-0" />
    </span>
  );
  const errBox = p.lastError ? (
    <div
      role="alert"
      className="flex items-start gap-2.5 rounded-item border border-line bg-danger-soft p-3"
    >
      <I.CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium text-fg">最近错误</div>
        <pre className="mt-1 whitespace-pre-wrap break-all font-mono text-xs text-muted-foreground">
          {p.lastError}
        </pre>
      </div>
      <CopyButton value={p.lastError} label="复制错误信息" />
    </div>
  ) : (
    <p className="text-xs text-muted-foreground">暂无最近错误记录。</p>
  );
  return [
    {
      title: '基本配置',
      rows: [
        r('状态', <On on={p.enabled} />),
        r('优先级', p.priority, true),
        r('能力/类型', cap(p.models)),
        r('协议', p.protocol, true),
        r('端点地址', ep),
        r('凭证', p.hasCredential ? '已配置' : '未配置'),
        r('更新时间', `${dt(p.updatedAt)} · ${rel(p.updatedAt)}`),
      ],
    },
    {
      title: '支持模型',
      badge: (
        <span className="font-mono text-xs text-muted-foreground">共 {p.models.length} 个</span>
      ),
      content: <Badges models={p.models} />,
    },
    {
      title: '月预算与本月用量',
      rows: [
        r('本月费用', cost(p.usage.costUsd), true),
        r('月预算', b === null ? '未设预算' : cost(b), b !== null),
        ...(ratio !== null ? [r('预算使用率', pct(ratio), true)] : []),
        r('告警阈值', pct(p.alertRatio), true),
        r('本月请求', p.usage.requests, true),
        r(
          '本月 Token',
          `${tok(p.usage.inputTokens)} 输入 / ${tok(p.usage.outputTokens)} 输出`,
          true,
        ),
      ],
    },
    {
      title: '连通与诊断',
      badge: <Hlth s={p.health.state} />,
      rows: [
        r('最近检测', dt(p.health.checkedAt), true),
        r('检测延迟', dur(p.health.latencyMs), true),
        r('检测信息', p.health.message ?? '—'),
        r('最近成功', dt(p.lastSuccessAt), true),
        r('最近错误时间', dt(p.lastErrorAt), true),
      ],
      content: errBox,
    },
  ];
}

export function ModelsPage() {
  const search = useSearch({ from: '/_shell/models' });
  const navigate = useNavigate({ from: '/models' });
  const canManage = can(useQuery(Q.meQuery).data, 'models.manage');
  const providers = Q.useModelProviders();
  const remove = Q.useDeleteModelProvider();
  const test = Q.useTestModelProvider();
  const update = Q.useUpdateModelProvider();
  const [rowMenu] = useState(() => createMenuController<MP>());
  const [dialog, setDialog] = useState<'create' | MP | null>(null);
  const [deleting, setDeleting] = useState<MP | null>(null);
  const insp = useInspector<MP>();
  const menuRef = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const delRef = useRef<HTMLElement | null>(null);

  const rows = providers.data ?? [];
  const trimmedQ = (search.q ?? '').trim();
  const q = trimmedQ.toLowerCase();
  const status = search.status ?? 'all';
  const view: ListView = search.view ?? 'cards';
  const patch = (p: Partial<typeof search>, replace = true) =>
    void navigate({ to: '/models', search: { ...search, ...p }, replace });
  const clear = () =>
    void navigate({
      to: '/models',
      search: search.view ? { view: search.view } : {},
      replace: true,
    });
  const track = (e: { currentTarget: HTMLElement }) => {
    menuRef.current = e.currentTarget;
  };
  const filtered = rows.filter(
    (p) =>
      (status === 'all' || (status === 'enabled' ? p.enabled : !p.enabled)) &&
      (!q ||
        p.name.toLowerCase().includes(q) ||
        p.baseUrl.toLowerCase().includes(q) ||
        p.models.some((m) => m.toLowerCase().includes(q))),
  );
  const chips = [
    ...(trimmedQ
      ? [{ key: 'q', label: '关键词', value: trimmedQ, onRemove: () => patch({ q: undefined }) }]
      : []),
    ...(status !== 'all'
      ? [
          {
            key: 'status',
            label: '状态',
            value: status === 'enabled' ? '已启用' : '已停用',
            onRemove: () => patch({ status: undefined }),
          },
        ]
      : []),
  ];
  const inspected = insp.item ? (rows.find((p) => p.id === insp.item?.id) ?? null) : null;
  const totalCost = rows.reduce((s, p) => s + p.usage.costUsd, 0);
  const budgets = rows.flatMap((p) => (p.monthlyBudgetUsd === null ? [] : [p.monthlyBudgetUsd]));
  const totalBudget = budgets.reduce((s, v) => s + v, 0);
  const testing = (id: string) => test.isPending && test.variables === id;
  const toggling = (id: string) => update.isPending && update.variables?.id === id;

  const runTest = (p: MP) =>
    test.mutate(p.id, {
      onSuccess: (res) =>
        res.ok
          ? toastSuccess(`连接正常${res.latencyMs === null ? '' : ` · ${res.latencyMs} ms`}`)
          : toastError(new Error(res.message)),
      onError: toastError,
    });
  const toggleOn = (p: MP) =>
    update.mutate(
      { id: p.id, input: { enabled: !p.enabled } },
      {
        onSuccess: () => toastSuccess(`${p.enabled ? '已停用' : '已启用'} ${p.name}`),
        onError: toastError,
      },
    );
  const openEdit = (p: MP, ref: HTMLElement | null, close?: boolean) => {
    dialogRef.current = ref;
    if (close) insp.close();
    setDialog(p);
  };
  const openDel = (p: MP, ref: HTMLElement | null, close?: boolean) => {
    delRef.current = ref;
    if (close) insp.close();
    setDeleting(p);
  };

  const menuBtn = (p: MP) => (
    <DM.DropdownMenuTrigger
      controller={rowMenu}
      payload={p}
      render={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`更多操作 ${p.name}`}
          onFocus={track}
          onPointerDown={track}
          onClick={track}
        >
          <I.EllipsisVertical aria-hidden="true" />
        </Button>
      }
    />
  );
  const detailBtn = (p: MP) => (
    <SmBtn
      variant="ghost"
      label={`查看供应商 ${p.name} 详情`}
      onClick={(e) => insp.open(p, e.currentTarget)}
    >
      详情
    </SmBtn>
  );
  const createBtn = canManage ? (
    <Button
      onClick={(e) => {
        dialogRef.current = e.currentTarget;
        setDialog('create');
      }}
    >
      <I.Plus data-icon="inline-start" aria-hidden="true" /> 新建供应商
    </Button>
  ) : undefined;

  const columns: DataColumn<MP>[] = [
    ...STATIC_COLS,
    c(
      'actions',
      '操作',
      canManage ? '116px' : '84px',
      (p) => (
        <div className="flex items-center justify-end gap-1">
          {detailBtn(p)}
          {canManage && menuBtn(p)}
        </div>
      ),
      'le',
    ),
  ];

  const inspFooter = (p: MP) => (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <SmBtn variant="destructive" onClick={() => openDel(p, insp.triggerRef.current, true)}>
        <I.Trash2 data-icon="inline-start" aria-hidden="true" /> 删除
      </SmBtn>
      <div className="flex flex-wrap items-center gap-2">
        <SmBtn variant="outline" disabled={toggling(p.id)} onClick={() => toggleOn(p)}>
          {p.enabled ? '停用' : '启用'}
        </SmBtn>
        <SmBtn variant="outline" disabled={testing(p.id)} onClick={() => runTest(p)}>
          测试连通
        </SmBtn>
        <SmBtn onClick={() => openEdit(p, insp.triggerRef.current, true)}>编辑</SmBtn>
      </div>
    </div>
  );

  return (
    <CrudCollection
      title="模型供应商"
      description={
        rows.length
          ? `本月成本 ${cost(totalCost)}${budgets.length ? ` / 预算 ${cost(totalBudget)}` : ''}`
          : undefined
      }
      headerActions={createBtn}
      rows={filtered}
      rowKey={(p) => p.id}
      rowLabel={(p) => p.name}
      columns={columns}
      tableLabel="模型供应商"
      storageKey="pace.models.columns"
      onRowClick={insp.open}
      view={view}
      onViewChange={(v) => patch({ view: v === 'cards' ? undefined : v }, false)}
      cardGridClassName="grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))]"
      card={{
        hover: 'shadow',
        title: (p) => p.name,
        badge: (p) => <On on={p.enabled} />,
        rows: cardRows,
        footer: (p) => (
          <div className="ml-auto flex items-center gap-1">
            {detailBtn(p)}
            {canManage && (
              <>
                <SmBtn
                  variant="ghost"
                  label={`测试供应商 ${p.name} 连通性`}
                  disabled={testing(p.id)}
                  onClick={() => runTest(p)}
                >
                  测试连通
                </SmBtn>
                {menuBtn(p)}
              </>
            )}
          </div>
        ),
      }}
      search={search.q ?? ''}
      onSearchChange={(v) => patch({ q: v || undefined })}
      searchPlaceholder="名称、地址或模型…"
      filters={
        <FilterSelect
          value={status}
          onValueChange={(v) =>
            patch({ status: v === 'all' ? undefined : (v as 'enabled' | 'disabled') })
          }
          options={STATUS_OPTS}
          label="按启用状态筛选"
          className="w-32"
        />
      }
      filterChips={chips}
      onClearFilters={clear}
      status={providers.status}
      error={providers.error}
      onRetry={() => void providers.refetch()}
      countLabel="个供应商"
      empty={{
        variant: 'stage',
        scale: 'page',
        specimen: 'models',
        title: '配置模型供应商',
        description: '接入 LLM 与向量模型端点后，专家运行与知识库检索即可生效。',
        action: createBtn,
        footer: canManage ? undefined : '当前账户没有管理模型供应商的权限。',
      }}
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: '没有匹配的模型供应商',
        action: (
          <SmBtn variant="outline" onClick={clear}>
            清除全部筛选
          </SmBtn>
        ),
      }}
      inspector={{
        item: inspected,
        onClose: insp.close,
        triggerRef: insp.triggerRef,
        title: (p) => p.name,
        eyebrow: (p) => <On on={p.enabled} />,
        description: (p) => `${host(p.baseUrl)} · 优先级 ${p.priority}`,
        sections: providerSections,
        footer: canManage ? inspFooter : undefined,
      }}
      confirm={
        deleting && {
          open: true,
          title: '删除模型供应商',
          triggerRef: delRef,
          onClose: () => setDeleting(null),
          description: `只有未产生请求日志、也未被运行或审批引用的供应商才能删除。如果「${deleting.name}」已有历史记录，请停用。`,
          onConfirm: async () => {
            await remove.mutateAsync(deleting.id);
            if (insp.item?.id === deleting.id) insp.close();
            toastSuccess('供应商已删除');
          },
        }
      }
      extra={
        <>
          <DM.DropdownMenu controller={rowMenu}>
            <DM.DropdownMenuContent align="end" sideOffset={4} className="w-36">
              {({ payload }) => {
                const p = payload as MP | undefined;
                if (!p || !canManage) return null;
                return (
                  <>
                    <DM.DropdownMenuGroup>
                      <DM.DropdownMenuItem disabled={testing(p.id)} onSelect={() => runTest(p)}>
                        <I.Activity aria-hidden="true" /> 测试连通
                      </DM.DropdownMenuItem>
                      <DM.DropdownMenuItem onSelect={() => openEdit(p, menuRef.current)}>
                        <I.Pencil aria-hidden="true" /> 编辑
                      </DM.DropdownMenuItem>
                      <DM.DropdownMenuItem disabled={toggling(p.id)} onSelect={() => toggleOn(p)}>
                        {p.enabled ? (
                          <I.CirclePause aria-hidden="true" />
                        ) : (
                          <I.CirclePlay aria-hidden="true" />
                        )}
                        {p.enabled ? '停用' : '启用'}
                      </DM.DropdownMenuItem>
                    </DM.DropdownMenuGroup>
                    <DM.DropdownMenuSeparator />
                    <DM.DropdownMenuItem
                      variant="destructive"
                      onSelect={() => openDel(p, menuRef.current)}
                    >
                      <I.Trash2 aria-hidden="true" /> 删除
                    </DM.DropdownMenuItem>
                  </>
                );
              }}
            </DM.DropdownMenuContent>
          </DM.DropdownMenu>
          {dialog && (
            <ProviderDialog
              {...defined({ provider: dialog === 'create' ? undefined : dialog })}
              triggerRef={dialogRef}
              onClose={() => setDialog(null)}
            />
          )}
        </>
      }
    />
  );
}

const providerSchema = (isEdit: boolean) =>
  modelProviderCreateSchema
    .pick({ name: true, baseUrl: true, priority: true, enabled: true, monthlyBudgetUsd: true })
    .extend({
      models: z.string().refine((v) => splitModels(v).length > 0, '至少填写一个模型。'),
      credential: z
        .string()
        .max(4096)
        .regex(/^[\x21-\x7E]*$/, '只能包含可见 ASCII 字符')
        .refine((v) => isEdit || v.trim().length > 0, '请填写凭证。'),
      alertRatio: z.number().min(0, '不能小于 0。').max(1, '不能大于 1。'),
    });

function NumField<T extends FieldValues, N extends FieldPath<T>>(p: {
  control: Control<T>;
  name: N;
  label: string;
  step: number;
  nullable?: boolean;
  description?: string;
  disabled?: boolean;
}) {
  return (
    <FormField
      control={p.control}
      name={p.name}
      label={p.label}
      {...defined({ description: p.description, disabled: p.disabled })}
    >
      {(f, m) => (
        <NI.NumberInput
          name={f.name}
          value={f.value !== null && Number.isFinite(f.value) ? f.value : null}
          onValueChange={(next, d) => {
            if (d?.reason === 'input-commit') return d.cancel();
            f.onChange(p.nullable ? next : (next ?? Number.NaN));
          }}
          step={p.step}
          {...defined({ disabled: p.disabled })}
        >
          <NI.NumberInputGroup>
            <NI.NumberInputDecrement />
            <NI.NumberInputControl
              ref={f.ref}
              inputMode={p.step < 1 ? 'decimal' : 'numeric'}
              onBlur={f.onBlur}
              {...a11y(m)}
            />
            <NI.NumberInputIncrement />
          </NI.NumberInputGroup>
        </NI.NumberInput>
      )}
    </FormField>
  );
}

function ProviderDialog({
  provider,
  onClose,
  triggerRef,
}: {
  provider?: MP;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
}) {
  const create = Q.useCreateModelProvider();
  const update = Q.useUpdateModelProvider();
  return (
    <FormDialog
      onClose={onClose}
      triggerRef={triggerRef}
      title={provider ? '编辑供应商' : '新建供应商'}
      description={provider ? '凭证留空时保留现有配置。' : '凭证只保存到服务端，不会回显。'}
      className="max-w-xl sm:max-w-xl"
      schema={providerSchema(Boolean(provider))}
      submitLabel={provider ? '保存更改' : '创建供应商'}
      pendingLabel="正在保存…"
      draft="填写的内容会丢失。"
      defaultValues={{
        name: provider?.name ?? '',
        baseUrl: provider?.baseUrl ?? '',
        models: provider?.models.join(', ') ?? '',
        credential: '',
        priority: provider?.priority ?? 100,
        enabled: provider?.enabled ?? true,
        monthlyBudgetUsd: provider?.monthlyBudgetUsd ?? null,
        alertRatio: provider?.alertRatio ?? 0.8,
      }}
      onSubmit={async ({ credential: raw, models, ...rest }) => {
        const base = { ...rest, models: splitModels(models) };
        const credential = raw.trim();
        await (provider
          ? update.mutateAsync({
              id: provider.id,
              input: { ...base, ...(credential ? { credential } : {}) },
            })
          : create.mutateAsync({ ...base, protocol: 'anthropic', credential }));
        toastSuccess(provider ? '供应商已更新' : '供应商已创建');
      }}
    >
      {({ control }, { pending }) => {
        const fp = { control, disabled: pending };
        return (
          <>
            <FormField {...fp} name="name" label="名称" required />
            <FormField
              {...fp}
              name="baseUrl"
              label="Base URL"
              type="url"
              required
              placeholder="https://api.example.com"
            />
            <FormField
              {...fp}
              name="credential"
              label="凭证"
              required={!provider}
              description={provider ? '留空保留当前凭证。' : '不会在界面回显。'}
            >
              {(f, m) => (
                <PW.PasswordInput name={f.name} autoComplete="new-password" disabled={pending}>
                  <PW.PasswordInputControl
                    ref={f.ref}
                    onChange={f.onChange}
                    onBlur={f.onBlur}
                    {...a11y(m)}
                  />
                  <PW.PasswordInputToggle />
                </PW.PasswordInput>
              )}
            </FormField>
            <FormField
              {...fp}
              name="models"
              label="模型"
              required
              placeholder="claude-sonnet-4-5, claude-haiku-4-5"
              description="用逗号分隔多个模型 ID。"
            />
            <div className="grid gap-4 sm:grid-cols-2">
              <NumField {...fp} name="priority" label="优先级" step={1} />
              <NumField
                {...fp}
                name="monthlyBudgetUsd"
                label="月预算（USD）"
                step={0.01}
                nullable
                description="留空表示不设预算。"
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <NumField
                {...fp}
                name="alertRatio"
                label="告警比例"
                step={0.01}
                description="达到预算的该比例时告警，例如 0.8 表示 80%。"
              />
              <SwitchField {...fp} name="enabled" label="启用" className="self-end pb-1" />
            </div>
          </>
        );
      }}
    </FormDialog>
  );
}
