import { type UserEnvVar, type UserEnvVarScope, userEnvVarUpsertInputSchema } from '@agentport/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { z } from 'zod';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FilterSelect, toOpts } from '../../components/filter-select.js';
import { FormDialog, FormField, SelectField, TextareaField } from '../../components/form-dialog.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import * as PW from '../../components/ui/password-input.js';
import * as T from '../../components/ui/table.js';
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
const ANY_SCOPE = '__any__' as const;
const FILTER_SCOPE_OPTS: Array<{ value: typeof ANY_SCOPE | UserEnvVarScope; label: string }> = [
  { value: ANY_SCOPE, label: '全部范围' },
  ...SCOPE_OPTS,
];

type UpsertValues = z.input<typeof userEnvVarUpsertInputSchema>;

function EnvVarDialog(p: { editing: UserEnvVar | null; onClose: () => void }) {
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

export function PersonalEnvVarsSection() {
  const qc = useQueryClient();
  const [scopeFilter, setScopeFilter] = useState<typeof ANY_SCOPE | UserEnvVarScope>(ANY_SCOPE);
  const [dialogTarget, setDialogTarget] = useState<'create' | UserEnvVar | null>(null);
  const [deleting, setDeleting] = useState<UserEnvVar | null>(null);

  const query = useQuery({
    queryKey: [...ENV_VARS_KEY, scopeFilter],
    queryFn: ({ signal }) =>
      rpc.personal.listEnvVars({ query: scopeFilter === ANY_SCOPE ? {} : { scope: scopeFilter } }, { signal }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => rpc.personal.deleteEnvVar({ params: { id } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ENV_VARS_KEY }),
    onError: toastError,
  });

  const items = query.data?.items ?? [];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <FilterSelect
            value={scopeFilter}
            onValueChange={(v) => setScopeFilter(v === ANY_SCOPE ? ANY_SCOPE : (v as UserEnvVarScope))}
            options={FILTER_SCOPE_OPTS}
            label="按生效范围筛选"
            className="w-36"
          />
          <span className="text-xs text-muted-foreground">{query.isSuccess ? `共 ${items.length} 项` : ''}</span>
        </div>
        <Button onClick={() => setDialogTarget('create')}>
          <Plus data-icon="inline-start" aria-hidden="true" /> 添加变量
        </Button>
      </div>

      {query.isPending ? (
        <LoadingState rows={3} />
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState
          variant={scopeFilter === ANY_SCOPE ? 'stage' : 'filter'}
          scale="section"
          icon={<KeyRound className="size-5" aria-hidden="true" />}
          title={scopeFilter === ANY_SCOPE ? '还没有个人环境变量' : '当前范围下没有变量'}
          description={
            scopeFilter === ANY_SCOPE
              ? '保存个人 API Key 或密钥，在运行沙箱与个人 MCP 调用时按范围安全注入。'
              : '切换筛选范围或新建变量。'
          }
          action={
            scopeFilter === ANY_SCOPE ? (
              <Button variant="outline" size="sm" onClick={() => setDialogTarget('create')}>
                <Plus data-icon="inline-start" aria-hidden="true" /> 添加变量
              </Button>
            ) : (
              <Button variant="outline" size="sm" onClick={() => setScopeFilter(ANY_SCOPE)}>
                查看全部范围
              </Button>
            )
          }
        />
      ) : (
        <div className="overflow-x-auto rounded-card border border-line bg-surface">
          <T.Table>
            <T.TableHeader>
              <T.TableRow hover="none">
                <T.TableHead className="w-56">变量名</T.TableHead>
                <T.TableHead className="w-36">脱敏值</T.TableHead>
                <T.TableHead className="w-32">生效范围</T.TableHead>
                <T.TableHead>说明</T.TableHead>
                <T.TableHead className="w-40">更新时间</T.TableHead>
                <T.TableHead className="w-24 text-right">操作</T.TableHead>
              </T.TableRow>
            </T.TableHeader>
            <T.TableBody>
              {items.map((item) => (
                <T.TableRow key={item.id}>
                  <T.TableCell className="font-mono text-xs font-medium text-fg">{item.key}</T.TableCell>
                  <T.TableCell className="font-mono text-xs text-muted-foreground">
                    {item.hasValue ? item.maskedValue || '••••' : '未设置'}
                  </T.TableCell>
                  <T.TableCell>
                    <StatusBadge tone={SCOPE_TONE[item.scope]}>{SCOPE_LABEL[item.scope]}</StatusBadge>
                  </T.TableCell>
                  <T.TableCell
                    className="max-w-xs truncate text-xs text-muted-foreground"
                    title={item.description ?? undefined}
                  >
                    {item.description || '—'}
                  </T.TableCell>
                  <T.TableCell className="text-xs tabular-nums text-muted-foreground">
                    {formatDateTime(item.updatedAt)}
                  </T.TableCell>
                  <T.TableCell className="text-right">
                    <div className="inline-flex items-center justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`更新 ${item.key}`}
                        title="更新变量"
                        onClick={() => setDialogTarget(item)}
                      >
                        <Pencil className="size-3.5" aria-hidden="true" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`删除 ${item.key}`}
                        title="删除变量"
                        disabled={remove.isPending}
                        onClick={() => setDeleting(item)}
                      >
                        <Trash2 className="size-3.5 text-danger" aria-hidden="true" />
                      </Button>
                    </div>
                  </T.TableCell>
                </T.TableRow>
              ))}
            </T.TableBody>
          </T.Table>
        </div>
      )}

      {dialogTarget !== null && (
        <EnvVarDialog editing={dialogTarget === 'create' ? null : dialogTarget} onClose={() => setDialogTarget(null)} />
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
