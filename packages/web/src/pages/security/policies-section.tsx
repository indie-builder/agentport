import { type ContentPolicy, contentPolicyCreateSchema } from '@agentport/shared';
import { useEffect, useRef, useState } from 'react';
import { useWatch } from 'react-hook-form';
import { z } from 'zod';
import { CopyButton } from '../../components/copy-button.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import {
  FormDialog,
  RhfInput,
  RhfNumber,
  RhfSelect,
  RhfSwitch,
  RhfTextarea,
} from '../../components/form-fields.js';
import {
  ActionConfirm,
  DetailSheet,
  ListStateBoundary,
  MappedStatusBadge,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { Button } from '../../components/ui/button.js';
import { FieldGroup } from '../../components/ui/field.js';
import { errorMessage } from '../../lib/api.js';
import { formatDateTime } from '../../lib/format.js';
import {
  useCreateSecurityPolicy,
  useDeleteSecurityPolicy,
  useSecurityPolicies,
  useUpdateSecurityPolicy,
} from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import {
  ACTION_OPTIONS,
  CopyableCodeRow,
  DIRECTION_LABEL,
  DIRECTION_OPTIONS,
  MATCH_LABEL,
  MATCH_OPTIONS,
  OUTBOUND_ACTION_OPTIONS,
  POLICY_ACTION_MAP,
  POLICY_ENABLED_MAP,
} from './shared.js';

const policyFormSchema = contentPolicyCreateSchema
  .pick({
    name: true,
    description: true,
    direction: true,
    action: true,
    matchType: true,
    pattern: true,
    priority: true,
    enabled: true,
  })
  .extend({ caseSensitive: z.boolean(), agentId: z.string().max(160) });

function PolicyDialog({ policy, onClose }: { policy?: ContentPolicy; onClose: () => void }) {
  const create = useCreateSecurityPolicy();
  const update = useUpdateSecurityPolicy();
  const finishRef = useRef<(() => void) | null>(null);
  const { control, getValues, setValue, handleSubmit, formState } = useZodForm(policyFormSchema, {
    defaultValues: {
      name: policy?.name ?? '',
      description: policy?.description ?? '',
      direction: policy?.direction ?? 'inbound',
      action:
        policy?.direction === 'outbound' && policy.action === 'require_approval'
          ? 'block'
          : (policy?.action ?? 'block'),
      matchType: policy?.matchType ?? 'keyword',
      pattern: policy?.pattern ?? '',
      caseSensitive: policy?.caseSensitive ?? false,
      agentId: policy?.agentId ?? '',
      priority: policy?.priority ?? 100,
      enabled: policy?.enabled ?? true,
    },
  });
  const direction = useWatch({ control, name: 'direction' });
  const actionOptions = direction === 'outbound' ? OUTBOUND_ACTION_OPTIONS : ACTION_OPTIONS;
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = (create.isPending || update.isPending) && !saved;

  useEffect(() => {
    if (direction === 'outbound' && getValues('action') === 'require_approval') {
      setValue('action', 'block', { shouldDirty: true, shouldValidate: true });
    }
  }, [direction, getValues, setValue]);

  const submit = handleSubmit(
    async (values) => {
      if (pending) return;
      setError(null);
      const input = { ...values, agentId: values.agentId.trim() || null };
      try {
        await (policy ? update.mutateAsync({ id: policy.id, input }) : create.mutateAsync(input));
        toastSuccess(policy ? '策略已更新' : '策略已创建');
        setSaved(true);
        finishRef.current?.();
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    () => setError(null),
  );

  return (
    <FormDialog
      title={policy ? '编辑策略' : '新建策略'}
      description="策略按优先级从高到低匹配，命中后执行所选动作。"
      size="lg"
      className="max-w-xl sm:max-w-xl"
      isDirty={!saved && formState.isDirty}
      isSubmitting={pending}
      submitLabel={policy ? '保存更改' : '创建策略'}
      submittingLabel="正在保存…"
      error={error}
      onClose={onClose}
      onSubmit={() => submit()}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <FieldGroup className="gap-5">
            <div className="grid gap-5 sm:grid-cols-2">
              <RhfInput
                control={control}
                name="name"
                id="policy-name"
                label="名称"
                required
                disabled={pending}
              />
              <RhfNumber
                control={control}
                name="priority"
                id="policy-priority"
                label="优先级"
                inputMode="numeric"
                emptyValue={Number.NaN}
                disabled={pending}
              />
            </div>
            <RhfTextarea
              control={control}
              name="description"
              id="policy-description"
              label="描述"
              rows={2}
              disabled={pending}
            />
            <div className="grid gap-5 sm:grid-cols-3">
              <RhfSelect
                control={control}
                name="direction"
                id="policy-direction"
                label="方向"
                options={DIRECTION_OPTIONS}
                disabled={pending}
              />
              <RhfSelect
                control={control}
                name="action"
                id="policy-action"
                label="动作"
                options={actionOptions}
                disabled={pending}
              />
              <RhfSelect
                control={control}
                name="matchType"
                id="policy-match-type"
                label="匹配类型"
                options={MATCH_OPTIONS}
                disabled={pending}
              />
            </div>
            <RhfInput
              control={control}
              name="pattern"
              id="policy-pattern"
              label="匹配规则"
              required
              description="关键词用原文，正则或密钥按所选匹配类型填写。"
              disabled={pending}
            />
            <div className="grid gap-5 sm:grid-cols-2">
              <RhfInput
                control={control}
                name="agentId"
                id="policy-agent"
                label="专家范围"
                placeholder="全部专家"
                description="填写专家 ID 时只作用于该专家，留空表示全部专家。"
                disabled={pending}
              />
              <div className="flex flex-col gap-5">
                <RhfSwitch
                  control={control}
                  name="caseSensitive"
                  id="policy-case-sensitive"
                  label="区分大小写"
                  disabled={pending}
                />
                <RhfSwitch
                  control={control}
                  name="enabled"
                  id="policy-enabled"
                  label="启用"
                  disabled={pending}
                />
              </div>
            </div>
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}

const policyColumns = (
  onInspect: (policy: ContentPolicy, trigger: HTMLElement) => void,
): DataColumn<ContentPolicy>[] => [
  col.text('name', '名称', (p) => p.name, {
    locked: true,
    width: 'minmax(180px,1.5fr)',
    strong: true,
  }),
  col.text('direction', '方向', (p) => DIRECTION_LABEL[p.direction], {
    width: '72px',
    sortable: false,
  }),
  col.status('action', '动作', (p) => p.action, POLICY_ACTION_MAP, {
    width: '96px',
    sortable: false,
  }),
  col.text('matchType', '匹配类型', (p) => MATCH_LABEL[p.matchType], {
    width: '88px',
    sortable: false,
  }),
  col.status('enabled', '状态', (p) => (p.enabled ? 'on' : 'off'), POLICY_ENABLED_MAP, {
    width: '76px',
    sortable: false,
  }),
  col.mono('pattern', '匹配规则', (p) => p.pattern, {
    width: 'minmax(160px,1.2fr)',
    hiddenByDefault: true,
    sortable: false,
  }),
  col.mono('agentId', '专家范围', (p) => p.agentId, {
    width: 'minmax(120px,1fr)',
    hiddenByDefault: true,
    sortable: false,
    fallback: '全部专家',
  }),
  {
    id: 'priority',
    header: '优先级',
    numeric: true,
    width: '76px',
    hiddenByDefault: true,
    sortValue: (p) => p.priority,
    cell: (p) => p.priority,
  },
  {
    id: 'version',
    header: '版本',
    numeric: true,
    width: '64px',
    hiddenByDefault: true,
    sortValue: (p) => p.version,
    cell: (p) => `v${p.version}`,
  },
  col.date('updatedAt', '更新时间', (p) => p.updatedAt, {
    width: '112px',
    hiddenByDefault: true,
    mode: 'relative',
  }),
  col.actions(
    (p) => (
      <Button
        variant="ghost"
        size="sm"
        aria-label={`查看策略 ${p.name} 详情`}
        onClick={(e) => onInspect(p, e.currentTarget)}
      >
        详情
      </Button>
    ),
    { width: '80px', locked: false },
  ),
];

export function PoliciesSection({
  canManage,
  creating,
  onCreatingChange,
}: {
  canManage: boolean;
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
}) {
  const policies = useSecurityPolicies();
  const update = useUpdateSecurityPolicy();
  const remove = useDeleteSecurityPolicy();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<ContentPolicy | null>(null);
  const [toggling, setToggling] = useState(false);
  const triggerRef = useRef<HTMLElement | null>(null);
  const rows = policies.data ?? [];
  const selectedRow = selectedId ? (rows.find((r) => r.id === selectedId) ?? null) : null;

  const del = useActionConfirm<ContentPolicy>(async (policy) => {
    await remove.mutateAsync(policy.id);
    toastSuccess('策略已删除');
    if (selectedId === policy.id) setSelectedId(null);
  });

  const openInspector = (policy: ContentPolicy, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setSelectedId(policy.id);
  };

  const toggleEnabled = async (policy: ContentPolicy) => {
    if (toggling) return;
    setToggling(true);
    try {
      await update.mutateAsync({ id: policy.id, input: { enabled: !policy.enabled } });
      toastSuccess(policy.enabled ? '策略已停用' : '策略已启用');
    } catch (cause) {
      toastError(cause);
    } finally {
      setToggling(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ListStateBoundary
        isLoading={policies.isPending}
        loadingRows={4}
        error={policies.data === undefined ? policies.error : undefined}
        errorTitle="内容策略没有加载出来"
        refreshError={policies.data !== undefined && policies.isError ? policies.error : undefined}
        onRetry={() => void policies.refetch()}
        isEmpty={rows.length === 0}
        empty={{
          specimen: 'security',
          title: '建立内容安全策略',
          description: '定义入站与出站检测规则，支持拦截、脱敏或转交人工审批。',
          action: canManage ? (
            <Button variant="outline" size="sm" onClick={() => onCreatingChange(true)}>
              新建策略
            </Button>
          ) : undefined,
        }}
      >
        <div className="flex items-center justify-end">
          <span role="status" className="text-xs tabular-nums text-muted-foreground">
            共 {rows.length} 条策略
          </span>
        </div>
        <DataTable
          rows={rows}
          columns={policyColumns(openInspector)}
          rowKey={(p) => p.id}
          rowLabel={(p) => p.name}
          label="内容策略"
          storageKey="pace.security.policies-columns"
          hideRowCount
          onRowClick={openInspector}
        />
      </ListStateBoundary>

      <DetailSheet
        item={selectedRow}
        onClose={() => {
          if (!toggling) setSelectedId(null);
        }}
        size="md"
        title={(r) => r.name}
        badge={(r) => (
          <MappedStatusBadge value={r.enabled ? 'on' : 'off'} map={POLICY_ENABLED_MAP} />
        )}
        description={(r) => `v${r.version} · 更新于 ${formatDateTime(r.updatedAt)}`}
        closeDisabled={toggling}
        finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
        footer={(r) =>
          canManage ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                variant="destructive"
                size="sm"
                disabled={toggling}
                onClick={() => del.ask(r)}
              >
                删除
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={toggling}
                  aria-busy={toggling}
                  onClick={() => void toggleEnabled(r)}
                >
                  {r.enabled ? '停用' : '启用'}
                </Button>
                <Button size="sm" disabled={toggling} onClick={() => setEditing(r)}>
                  编辑
                </Button>
              </div>
            </div>
          ) : undefined
        }
        sections={(r) => [
          {
            title: '基础信息',
            rows: [
              { label: '方向', value: DIRECTION_LABEL[r.direction] },
              {
                label: '动作',
                value: <MappedStatusBadge value={r.action} map={POLICY_ACTION_MAP} />,
              },
              { label: '匹配类型', value: MATCH_LABEL[r.matchType] },
              { label: '优先级', value: r.priority, mono: true },
              { label: '区分大小写', value: r.caseSensitive ? '是' : '否' },
              {
                label: '专家范围',
                value: r.agentId ? (
                  <CopyableCodeRow value={r.agentId} label="复制专家 ID" />
                ) : (
                  '全部专家'
                ),
              },
              { label: '策略 ID', value: <CopyableCodeRow value={r.id} label="复制策略 ID" /> },
              { label: '创建时间', value: formatDateTime(r.createdAt), mono: true },
              { label: '更新时间', value: formatDateTime(r.updatedAt), mono: true },
            ],
          },
        ]}
      >
        {(r) => (
          <>
            <section className="flex flex-col gap-2 border-t border-line pt-5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-medium text-muted-foreground">匹配规则</h3>
                <CopyButton value={r.pattern} label="复制规则" className="-my-1 -mr-1.5 shrink-0" />
              </div>
              <pre className="overflow-x-auto rounded-item border border-code-line bg-code p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">
                {r.pattern}
              </pre>
            </section>
            {r.description ? (
              <section className="flex flex-col gap-2 border-t border-line pt-5">
                <h3 className="text-xs font-medium text-muted-foreground">描述</h3>
                <p className="text-sm leading-6 text-fg [overflow-wrap:anywhere]">
                  {r.description}
                </p>
              </section>
            ) : null}
          </>
        )}
      </DetailSheet>

      {creating ? <PolicyDialog onClose={() => onCreatingChange(false)} /> : null}
      {editing ? <PolicyDialog policy={editing} onClose={() => setEditing(null)} /> : null}
      <ActionConfirm
        state={del}
        title="删除内容策略"
        description={(p) => `删除「${p.name}」后，新请求不再按此策略检查；已有事件记录保留。`}
      />
    </div>
  );
}
