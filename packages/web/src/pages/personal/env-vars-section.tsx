import { type UserEnvVar, type UserEnvVarScope, userEnvVarUpsertInputSchema } from '@agentport/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Pencil, Plus, Trash2 } from 'lucide-react';
import { type RefObject, useState } from 'react';
import type { z } from 'zod';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { col, DataTable } from '../../components/data-table.js';
import { toOpts } from '../../components/filter-select.js';
import { FormDialog, FormField, SelectField, TextareaField } from '../../components/form-dialog.js';
import { RowActionsMenu, RowActionTrigger, useRowActionsMenu } from '../../components/row-actions-menu.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import * as PW from '../../components/ui/password-input.js';
import { formatDateTime } from '../../lib/format.js';
import { rpc } from '../../lib/orpc.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

const ENV_VARS_KEY = ['personal', 'env-vars'] as const;

const SCOPE_LABEL: Record<UserEnvVarScope, string> = {
  sandbox: '沙箱运行',
  mcp_header: 'MCP 请求头',
  all: '全部',
};

const SCOPE_TONE: Record<UserEnvVarScope, 'default' | 'brand' | 'success'> = {
  sandbox: 'default',
  mcp_header: 'brand',
  all: 'success',
};

const SCOPE_OPTS = toOpts(SCOPE_LABEL) as { value: UserEnvVarScope; label: string }[];
export const ANY_ENV_SCOPE = '__any__' as const;
export type EnvScopeFilter = typeof ANY_ENV_SCOPE | UserEnvVarScope;
export const ENV_SCOPE_FILTER_OPTS: Array<{ value: EnvScopeFilter; label: string }> = [
  { value: ANY_ENV_SCOPE, label: '全部范围' },
  ...SCOPE_OPTS,
];

export function usePersonalEnvVars(scopeFilter: EnvScopeFilter, enabled = true) {
  return useQuery({
    queryKey: [...ENV_VARS_KEY, scopeFilter],
    enabled,
    queryFn: ({ signal }) =>
      rpc.personal.listEnvVars({ query: scopeFilter === ANY_ENV_SCOPE ? {} : { scope: scopeFilter } }, { signal }),
  });
}

type UpsertValues = z.input<typeof userEnvVarUpsertInputSchema>;

function EnvVarDialog(p: {
  editing: UserEnvVar | null;
  onClose: () => void;
  triggerRef?: RefObject<HTMLButtonElement | null> | undefined;
}) {
  const qc = useQueryClient();
  const upsert = useMutation({
    mutationFn: (body: z.output<typeof userEnvVarUpsertInputSchema>) => rpc.personal.upsertEnvVar({ body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ENV_VARS_KEY }),
  });
  const isEdit = p.editing !== null;
  const defaults: UpsertValues = {
    key: p.editing?.key ?? '',
    value: '',
    scope: p.editing?.scope ?? 'sandbox',
    description: p.editing?.description ?? '',
  };

  return (
    <FormDialog
      title={isEdit ? `更新变量 ${p.editing?.key}` : '添加环境变量'}
      description="变量值加密存储且仅写不可读，保存后仅展示脱敏尾码。"
      draft="当前填写的变量内容会丢失。"
      submitLabel={isEdit ? '保存更新' : '保存变量'}
      pendingLabel="保存中…"
      onClose={p.onClose}
      {...(p.triggerRef ? { triggerRef: p.triggerRef } : {})}
      schema={userEnvVarUpsertInputSchema}
      defaultValues={defaults}
      onSubmit={async (values) => {
        await upsert.mutateAsync({
          key: values.key,
          value: values.value,
          scope: values.scope,
          description: values.description?.trim() ? values.description.trim() : null,
        });
        toastSuccess(isEdit ? `已更新 ${values.key}` : `已添加 ${values.key}`);
      }}
    >
      {(form, { pending }) => (
        <>
          <FormField
            control={form.control}
            name="key"
            label="变量名"
            placeholder="GITHUB_TOKEN"
            description="以大写字母开头，仅含大写字母、数字与下划线。"
            mono
            required
            disabled={pending || isEdit}
          />
          <FormField
            control={form.control}
            name="value"
            label={isEdit ? '新变量值（覆写）' : '变量值'}
            description={
              isEdit
                ? `当前已加密存储（${p.editing?.maskedValue ?? '••••'}），提交将覆盖原值。`
                : '提交后立即加密存储，页面不会回显明文。'
            }
            required
            disabled={pending}
          >
            {(field, meta) => (
              <PW.PasswordInput
                name={field.name}
                value={field.value}
                onValueChange={field.onChange}
                autoComplete="new-password"
                disabled={pending}
              >
                <PW.PasswordInputControl
                  id={meta.id}
                  ref={field.ref}
                  placeholder="输入密钥或环境变量值"
                  onBlur={field.onBlur}
                  aria-invalid={meta.invalid}
                  aria-describedby={meta.describedBy}
                />
                <PW.PasswordInputToggle />
              </PW.PasswordInput>
            )}
          </FormField>
          <SelectField
            control={form.control}
            name="scope"
            label="生效范围"
            description="沙箱运行会注入你的执行环境；MCP 请求头可用于个人鉴权模板。"
            options={SCOPE_OPTS}
            disabled={pending}
          />
          <TextareaField
            control={form.control}
            name="description"
            label="说明"
            placeholder="可选，记录用途或过期提醒（最多 500 字）"
            rows={2}
            disabled={pending}
          />
        </>
      )}
    </FormDialog>
  );
}

export function PersonalEnvVarsSection(p: {
  scopeFilter: EnvScopeFilter;
  onResetScope: () => void;
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
  createTriggerRef?: RefObject<HTMLButtonElement | null> | undefined;
}) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<UserEnvVar | null>(null);
  const [deleting, setDeleting] = useState<UserEnvVar | null>(null);
  const rowMenu = useRowActionsMenu<UserEnvVar>();

  const query = usePersonalEnvVars(p.scopeFilter);

  const remove = useMutation({
    mutationFn: (id: string) => rpc.personal.deleteEnvVar({ params: { id } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ENV_VARS_KEY }),
    onError: toastError,
  });

  const items = query.data?.items ?? [];
  const columns = [
    col<UserEnvVar>(
      'key',
      '变量名',
      (item) => <span className="block truncate font-mono text-xs font-medium text-fg">{item.key}</span>,
      { locked: true, width: 'minmax(160px,1.2fr)' },
    ),
    col<UserEnvVar>(
      'maskedValue',
      '脱敏值',
      (item) => (
        <span className="font-mono text-xs text-muted-foreground">
          {item.hasValue ? item.maskedValue || '••••' : '未设置'}
        </span>
      ),
      { width: '128px' },
    ),
    col<UserEnvVar>(
      'scope',
      '生效范围',
      (item) => <StatusBadge tone={SCOPE_TONE[item.scope]}>{SCOPE_LABEL[item.scope]}</StatusBadge>,
      { width: '112px' },
    ),
    col<UserEnvVar>(
      'description',
      '说明',
      (item) => (
        <span className="block truncate text-xs text-muted-foreground" title={item.description ?? undefined}>
          {item.description || '—'}
        </span>
      ),
      { width: 'minmax(140px,1.4fr)' },
    ),
    col<UserEnvVar>(
      'updatedAt',
      '更新时间',
      (item) => <span className="text-xs tabular-nums text-muted-foreground">{formatDateTime(item.updatedAt)}</span>,
      { width: '132px' },
    ),
    col<UserEnvVar>(
      'actions',
      '操作',
      (item) => <RowActionTrigger menu={rowMenu} row={item} label={`${item.key} 更多操作`} />,
      { locked: true, align: 'end', width: '56px' },
    ),
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {query.isPending ? (
        <LoadingState rows={3} />
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState
          variant={p.scopeFilter === ANY_ENV_SCOPE ? 'stage' : 'filter'}
          scale="section"
          icon={<KeyRound className="size-5" aria-hidden="true" />}
          title={p.scopeFilter === ANY_ENV_SCOPE ? '还没有个人环境变量' : '当前范围下没有变量'}
          description={
            p.scopeFilter === ANY_ENV_SCOPE
              ? '保存个人 API Key 或密钥，在运行沙箱与个人 MCP 调用时按范围安全注入。'
              : '切换筛选范围或新建变量。'
          }
          action={
            p.scopeFilter === ANY_ENV_SCOPE ? (
              <Button variant="outline" size="sm" onClick={() => p.onCreatingChange(true)}>
                <Plus data-icon="inline-start" aria-hidden="true" /> 添加变量
              </Button>
            ) : (
              <Button variant="outline" size="sm" onClick={p.onResetScope}>
                查看全部范围
              </Button>
            )
          }
        />
      ) : (
        <DataTable rows={items} columns={columns} rowKey={(item) => item.id} label="个人环境变量" hideRowCount />
      )}

      <RowActionsMenu
        menu={rowMenu}
        items={(item) => [
          { label: '更新变量', icon: Pencil, onSelect: () => setEditing(item) },
          {
            label: '删除变量',
            icon: Trash2,
            danger: true,
            separatorBefore: true,
            disabled: remove.isPending,
            onSelect: () => setDeleting(item),
          },
        ]}
      />

      {(p.creating || editing !== null) && (
        <EnvVarDialog
          editing={editing}
          triggerRef={editing === null ? p.createTriggerRef : undefined}
          onClose={() => {
            if (editing !== null) setEditing(null);
            else p.onCreatingChange(false);
          }}
        />
      )}

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={`删除环境变量「${deleting?.key ?? ''}」？`}
        description="删除后将不再注入到后续沙箱运行或 MCP 请求中，无法恢复。"
        confirmLabel="删除变量"
        confirmDisabled={remove.isPending}
        onConfirm={async () => {
          if (!deleting) return;
          await remove.mutateAsync(deleting.id);
          toastSuccess(`已删除 ${deleting.key}`);
          setDeleting(null);
        }}
      />
    </div>
  );
}
