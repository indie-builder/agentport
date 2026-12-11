import { type ModelProvider, modelProviderCreateSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { type ComponentProps, type ReactNode, type RefObject, useState } from 'react';
import type { Control, FieldPath, FieldValues } from 'react-hook-form';
import { z } from 'zod';

import { CopyButton } from '../components/copy-button.js';
import {
  col,
  CrudCollection,
  mkChip,
  RowActionsMenu,
  RowActionTrigger,
  toOpts,
  useRowActionsMenu,
} from '../components/crud-collection.js';
import type { DataColumn } from '../components/data-table.js';
import { type InspectorSectionSpec, useInspector } from '../components/detail-inspector.js';
import { FilterSelect } from '../components/filter-select.js';
import { FormDialog, FormField, SwitchField } from '../components/form-dialog.js';
import type { RecordRow } from '../components/record-rows.js';
import { StatusBadge } from '../components/status-badge.js';
import { Button } from '../components/ui/button.js';
import * as NI from '../components/ui/number-input.js';
import { defined } from '../components/ui/part-class.js';
import * as PW from '../components/ui/password-input.js';
import type { ListView } from '../components/view-toggle.js';
import { can } from '../lib/access.js';
import { useTriggerFocus } from '../lib/dialog-guard.js';
import * as fmt from '../lib/format.js';
import * as Q from '../lib/queries.js';
import { toastError, toastSuccess } from '../lib/toast.js';

type MP = ModelProvider;
const { formatCost: cost, formatDateTime: dt, formatDuration: dur } = fmt;
const { formatPercent: pct, formatRelative: rel, formatTokens: tok } = fmt;
const HLTH = {
  unknown: ['未检测', 'default'],
  healthy: ['正常', 'success'],
  unhealthy: ['异常', 'danger'],
} as const;
const STATUS_OPTS = toOpts({ enabled: '已启用', disabled: '已停用' }, '全部状态');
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
const row = (label: string, value: ReactNode, mono?: boolean): RecordRow => ({
  label,
  value,
  ...(mono ? { mono } : {}),
});
const trunc = (v: string, mono?: boolean) => (
  <span
    className={`block min-w-0 truncate text-xs text-muted-foreground${mono ? ' font-mono' : ''}`}
    title={v === '—' ? undefined : v}
  >
    {v}
  </span>
);
const On = ({ on }: { on: boolean }) => (
  <StatusBadge tone={on ? 'success' : 'default'} className="shrink-0">
    {on ? '已启用' : '已停用'}
  </StatusBadge>
);
const Hlth = ({ s }: { s: MP['health']['state'] }) => <StatusBadge tone={HLTH[s][1]}>{HLTH[s][0]}</StatusBadge>;
const SmBtn = ({ label, ...p }: { label?: string } & ComponentProps<typeof Button>) => (
  <Button size="sm" {...defined({ 'aria-label': label })} {...p} />
);

function Badges({ models }: { models: readonly string[] }) {
  if (!models.length) return <span className="text-xs text-muted-foreground">未配置模型</span>;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {models.map((m) => (
        <StatusBadge key={m} tone="mono" title={m} className="max-w-full">
          <span className="truncate">{m}</span>
        </StatusBadge>
      ))}
    </div>
  );
}

const STATIC_COLS: DataColumn<MP>[] = [
  col(
    'name',
    '名称',
    (p) => (
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 truncate font-medium text-fg" title={p.name}>
          {p.name}
        </span>
        <On on={p.enabled} />
      </div>
    ),
    { width: 'minmax(180px,1.5fr)', locked: true, sortValue: (p) => p.name },
  ),
  col(
    'capability',
    '能力/类型',
    (p) => (
      <span className="inline-flex min-w-0 items-center gap-1.5 text-xs">
        <span className="truncate text-fg">{cap(p.models)}</span>
        <span className="shrink-0 font-mono text-muted-foreground">{p.models.length} 个模型</span>
      </span>
    ),
    { width: 'minmax(140px,1fr)', sortValue: (p) => p.models.length },
  ),
  col('priority', '优先级', (p) => p.priority, { width: '84px', numeric: true, sortValue: (p) => p.priority }),
  col(
    'monthlyBudget',
    '月预算',
    (p) =>
      p.monthlyBudgetUsd === null ? <span className="text-muted-foreground">未设预算</span> : cost(p.monthlyBudgetUsd),
    { width: '108px', numeric: true, sortValue: (p) => p.monthlyBudgetUsd },
  ),
  col(
    'usage',
    '本月用量',
    (p) => (
      <span
        className="block truncate tabular-nums text-fg"
        title={`${p.usage.requests} 次请求 · ${tok(p.usage.inputTokens)} 输入 / ${tok(p.usage.outputTokens)} 输出`}
      >
        {cost(p.usage.costUsd)}
      </span>
    ),
    { width: '116px', numeric: true, sortValue: (p) => p.usage.costUsd },
  ),
  col('baseUrl', '端点地址', (p) => trunc(host(p.baseUrl), true), {
    width: 'minmax(160px,1fr)',
    hiddenByDefault: true,
    sortValue: (p) => host(p.baseUrl),
  }),
  col('models', '支持模型', (p) => trunc(p.models.join(', ') || '—', true), {
    width: 'minmax(180px,1.2fr)',
    hiddenByDefault: true,
  }),
  col('health', '健康状态', (p) => <Hlth s={p.health.state} />, {
    width: '104px',
    hiddenByDefault: true,
    sortValue: (p) => p.health.state,
  }),
  col('lastError', '最近错误', (p) => trunc(p.lastError ?? '—'), { width: 'minmax(160px,1fr)', hiddenByDefault: true }),
  col('credential', '凭证状态', (p) => trunc(p.hasCredential ? '已配置' : '未配置'), {
    width: '92px',
    hiddenByDefault: true,
    sortValue: (p) => (p.hasCredential ? '已配置' : '未配置'),
  }),
  col('requests', '本月请求', (p) => p.usage.requests, {
    width: '92px',
    hiddenByDefault: true,
    numeric: true,
    sortValue: (p) => p.usage.requests,
  }),
  col('updatedAt', '更新时间', (p) => trunc(rel(p.updatedAt)), {
    width: '108px',
    hiddenByDefault: true,
    sortValue: (p) => p.updatedAt,
  }),
];

function providerSections(p: MP): InspectorSectionSpec[] {
  const b = p.monthlyBudgetUsd;
  const ratio = b && b > 0 ? p.usage.costUsd / b : null;
  return [
    {
      title: '基本配置',
      rows: [
        row('状态', <On on={p.enabled} />),
        row('优先级', p.priority, true),
        row('能力/类型', cap(p.models)),
        row('协议', p.protocol, true),
        row(
          '端点地址',
          <span className="inline-flex min-w-0 items-start justify-end gap-1.5">
            <span className="min-w-0 break-all font-mono text-xs">{p.baseUrl}</span>
            <CopyButton value={p.baseUrl} label="复制端点地址" className="-my-1 -mr-1.5 shrink-0" />
          </span>,
        ),
        row('凭证', p.hasCredential ? '已配置' : '未配置'),
        row('更新时间', `${dt(p.updatedAt)} · ${rel(p.updatedAt)}`),
      ],
    },
    {
      title: '支持模型',
      badge: <span className="font-mono text-xs text-muted-foreground">共 {p.models.length} 个</span>,
      content: <Badges models={p.models} />,
    },
    {
      title: '月预算与本月用量',
      rows: [
        row('本月费用', cost(p.usage.costUsd), true),
        row('月预算', b === null ? '未设预算' : cost(b), b !== null),
        ...(ratio !== null ? [row('预算使用率', pct(ratio), true)] : []),
        row('告警阈值', pct(p.alertRatio), true),
        row('本月请求', p.usage.requests, true),
        row('本月 Token', `${tok(p.usage.inputTokens)} 输入 / ${tok(p.usage.outputTokens)} 输出`, true),
      ],
    },
    {
      title: '连通与诊断',
      badge: <Hlth s={p.health.state} />,
      rows: [
        row('最近检测', dt(p.health.checkedAt), true),
        row('检测延迟', dur(p.health.latencyMs), true),
        row('检测信息', p.health.message ?? '—'),
        row('最近成功', dt(p.lastSuccessAt), true),
        row('最近错误时间', dt(p.lastErrorAt), true),
      ],
      content: p.lastError ? (
        <div role="alert" className="flex items-start gap-2.5 rounded-item border border-line bg-danger-soft p-3">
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
      ),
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
  const rowMenu = useRowActionsMenu<MP>();
  const [dialog, setDialog] = useState<'create' | MP | null>(null);
  const [deleting, setDeleting] = useState<MP | null>(null);
  const insp = useInspector<MP>();
  const menuFocus = useTriggerFocus();
  const dialogFocus = useTriggerFocus();
  const delFocus = useTriggerFocus();

  const rows = providers.data ?? [];
  const trimmedQ = (search.q ?? '').trim();
  const q = trimmedQ.toLowerCase();
  const status = search.status ?? 'all';
  const view: ListView = search.view ?? 'cards';
  const patch = (p: Partial<typeof search>, replace = true) =>
    void navigate({ to: '/models', search: { ...search, ...p }, replace });
  const clear = () => void navigate({ to: '/models', search: search.view ? { view: search.view } : {}, replace: true });
  const filtered = rows.filter(
    (p) =>
      (status === 'all' || (status === 'enabled' ? p.enabled : !p.enabled)) &&
      (!q ||
        p.name.toLowerCase().includes(q) ||
        p.baseUrl.toLowerCase().includes(q) ||
        p.models.some((m) => m.toLowerCase().includes(q))),
  );
  const chips = [
    ...mkChip('q', '关键词', trimmedQ, () => patch({ q: undefined })),
    ...mkChip('status', '状态', status !== 'all' && (status === 'enabled' ? '已启用' : '已停用'), () =>
      patch({ status: undefined }),
    ),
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
      { onSuccess: () => toastSuccess(`${p.enabled ? '已停用' : '已启用'} ${p.name}`), onError: toastError },
    );
  const openEdit = (p: MP, ref: HTMLElement | null, close?: boolean) => {
    dialogFocus.capture(ref);
    if (close) insp.close();
    setDialog(p);
  };
  const openDel = (p: MP, ref: HTMLElement | null, close?: boolean) => {
    delFocus.capture(ref);
    if (close) insp.close();
    setDeleting(p);
  };
  const detailBtn = (p: MP) => (
    <SmBtn variant="ghost" label={`查看供应商 ${p.name} 详情`} onClick={(e) => insp.open(p, e.currentTarget)}>
      详情
    </SmBtn>
  );
  const menuBtn = (p: MP) => (
    <RowActionTrigger menu={rowMenu} row={p} label={`更多操作 ${p.name}`} onTrigger={menuFocus.capture} />
  );
  const createBtn = canManage ? (
    <Button
      onClick={(e) => {
        dialogFocus.capture(e.currentTarget);
        setDialog('create');
      }}
    >
      <I.Plus data-icon="inline-start" aria-hidden="true" /> 新建供应商
    </Button>
  ) : undefined;

  return (
    <CrudCollection
      title="模型供应商"
      description={
        rows.length ? `本月成本 ${cost(totalCost)}${budgets.length ? ` / 预算 ${cost(totalBudget)}` : ''}` : undefined
      }
      headerActions={createBtn}
      rows={filtered}
      rowKey={(p) => p.id}
      rowLabel={(p) => p.name}
      columns={[
        ...STATIC_COLS,
        col<MP>(
          'actions',
          '操作',
          (p) => (
            <div className="flex items-center justify-end gap-1">
              {detailBtn(p)}
              {canManage && menuBtn(p)}
            </div>
          ),
          { width: canManage ? '116px' : '84px', locked: true, align: 'end' },
        ),
      ]}
      tableLabel="模型供应商"
      storageKey="pace.models.columns"
      onRowClick={insp.open}
      view={view}
      onViewChange={(v) => patch({ view: v === 'cards' ? undefined : v }, false)}
      cardGridClassName="grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))]"
      card={{
        hover: 'shadow',
        actions: () => null,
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
          onValueChange={(v) => patch({ status: v === 'all' ? undefined : (v as 'enabled' | 'disabled') })}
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
        footer: canManage
          ? (p) => (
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
            )
          : undefined,
      }}
      confirm={
        deleting && {
          open: true,
          title: '删除模型供应商',
          triggerRef: delFocus.ref,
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
          <RowActionsMenu
            menu={rowMenu}
            items={(p) =>
              canManage
                ? [
                    { label: '测试连通', icon: I.Activity, disabled: testing(p.id), onSelect: () => runTest(p) },
                    { label: '编辑', icon: I.Pencil, onSelect: () => openEdit(p, menuFocus.ref.current) },
                    {
                      label: p.enabled ? '停用' : '启用',
                      icon: p.enabled ? I.CirclePause : I.CirclePlay,
                      disabled: toggling(p.id),
                      onSelect: () => toggleOn(p),
                    },
                    {
                      label: '删除',
                      icon: I.Trash2,
                      danger: true,
                      separatorBefore: true,
                      onSelect: () => openDel(p, menuFocus.ref.current),
                    },
                  ]
                : []
            }
          />
          {dialog && (
            <ProviderDialog
              {...defined({ provider: dialog === 'create' ? undefined : dialog })}
              triggerRef={dialogFocus.ref}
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
      alertRatio: z.number().min(0).max(1),
    });

const NumField = <T extends FieldValues, N extends FieldPath<T>>(p: {
  control: Control<T>;
  name: N;
  label: string;
  step: number;
  nullable?: boolean;
  description?: string;
  disabled?: boolean;
}) => (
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
            id={m.id}
            ref={f.ref}
            inputMode={p.step < 1 ? 'decimal' : 'numeric'}
            onBlur={f.onBlur}
            aria-invalid={m.invalid}
            aria-describedby={m.describedBy}
          />
          <NI.NumberInputIncrement />
        </NI.NumberInputGroup>
      </NI.NumberInput>
    )}
  </FormField>
);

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
          ? update.mutateAsync({ id: provider.id, input: { ...base, ...(credential ? { credential } : {}) } })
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
                    id={m.id}
                    ref={f.ref}
                    onChange={f.onChange}
                    onBlur={f.onBlur}
                    aria-invalid={m.invalid}
                    aria-describedby={m.describedBy}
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
