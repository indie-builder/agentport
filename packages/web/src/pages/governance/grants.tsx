import * as S from '@agentport/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { KeyRound, Plus, ShieldCheck } from 'lucide-react';
import { useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import * as FD from '../../components/form-dialog.js';
import { SearchInput } from '../../components/search-input.js';
import * as St from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import { FieldError, FieldLegend, FieldSet } from '../../components/ui/field.js';
import { cn } from '../../lib/cn.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { AccountCombobox, mkCols } from './budgets.js';

const KIND_LABEL: Record<S.ResourceKind, string> = {
  knowledge_base: '知识库',
  data_domain: '数据域',
  skill: '技能',
  server: '连接器',
  plugin: '插件',
  runtime_environment: '运行环境',
};
const KIND_OPTS = S.resourceKindSchema.options.map((v) => ({ value: v, label: KIND_LABEL[v] }));

const grantSchema = z
  .object({
    businessId: S.resourceGrantInputSchema.shape.businessId,
    canUse: S.resourceGrantInputSchema.shape.canUse,
    canManage: S.resourceGrantInputSchema.shape.canManage,
  })
  .refine((v) => v.canUse || v.canManage, {
    message: '至少选择「可使用」或「可管理」。',
    path: ['canUse'],
  });

export function GrantsSection({ canManage }: { canManage: boolean }) {
  const search = useSearch({ from: '/_shell/governance' });
  const navigate = useNavigate({ from: '/governance' });
  const kind = search.resourceKind ?? 'knowledge_base';
  const query = search.resourceQ ?? '';
  const settled = useDebouncedValue(query.trim(), 300);
  const resources = Q.useGovernanceResources(kind, settled);
  const resourceId = search.resourceId ?? '';
  const grants = Q.useResourceGrants(kind, resourceId);
  const upsert = Q.useUpsertResourceGrant();
  const revoke = Q.useDeleteResourceGrant();
  const [adding, setAdding] = useState(false);
  const [revoking, setRevoking] = useState<S.ResourceGrant | null>(null);
  const cache = useRef(new Map<string, S.GovernanceResource>());
  const items = resources.data ?? [];
  for (const item of items) cache.current.set(`${kind}:${item.id}`, item);
  const selected =
    items.find((i) => i.id === resourceId) ?? cache.current.get(`${kind}:${resourceId}`) ?? null;
  const notFound =
    resources.isSuccess && !resources.hasNextPage && !settled && resourceId.length > 0 && !selected;
  const grantRows = grants.data ?? [];
  const go = (patch: Partial<typeof search>) =>
    void navigate({ to: '/governance', search: { ...search, ...patch }, replace: true });

  const columns = mkCols<S.ResourceGrant>([
    [
      'account',
      '账户',
      (g) => (
        <div className="min-w-0">
          <span className="block truncate font-medium text-fg" title={g.name}>
            {g.name}
          </span>
          <span
            className="block truncate font-mono text-xs text-muted-foreground"
            title={g.businessId}
          >
            {g.businessId}
          </span>
        </div>
      ),
      '180/1.5',
      'L',
      'name',
    ],
    [
      'permissions',
      '权限',
      (g) => (
        <div className="flex flex-wrap items-center gap-1">
          {g.canUse && <StatusBadge>可使用</StatusBadge>}
          {g.canManage && <StatusBadge>可管理</StatusBadge>}
          {!g.accountActive && <StatusBadge tone="danger">停用</StatusBadge>}
        </div>
      ),
      '160/1.2',
      '',
      (g) => (g.canManage ? 2 : 0) + (g.canUse ? 1 : 0),
    ],
    canManage && [
      'actions',
      '操作',
      (g) => (
        <Button
          variant="ghost"
          size="sm"
          aria-label={`撤销 ${g.name} 的授权`}
          onClick={() => setRevoking(g)}
        >
          撤销
        </Button>
      ),
      '72',
      'LE',
    ],
  ]);

  return (
    <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
      <div className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-surface p-3">
        <div className="flex min-w-0 flex-col gap-2">
          <FilterSelect
            value={kind}
            label="资源类型"
            className="w-full min-w-0"
            options={KIND_OPTS}
            onValueChange={(next) => {
              const parsed = S.resourceKindSchema.safeParse(next);
              if (parsed.success)
                go({ resourceKind: parsed.data, resourceId: undefined, resourceQ: undefined });
            }}
          />
          <SearchInput
            label="搜索资源"
            placeholder="搜索资源名称…"
            value={query}
            onChange={(next) => go({ resourceQ: next || undefined })}
          />
        </div>
        <nav
          aria-label="资源列表"
          className="flex min-h-[260px] max-h-[calc(100vh-280px)] min-w-0 flex-col gap-0.5 overflow-y-auto overscroll-contain"
        >
          {resources.isPending && <St.LoadingState rows={4} />}
          {resources.isError && (
            <St.ErrorState error={resources.error} onRetry={() => void resources.refetch()} />
          )}
          {resources.data && items.length === 0 && (
            <St.EmptyState variant="filter" scale="inline" title="没有匹配的资源" />
          )}
          {items.map((item) => {
            const active = item.id === resourceId;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'true' : undefined}
                onClick={() => go({ resourceId: item.id })}
                className={cn(
                  'flex min-w-0 flex-col gap-0.5 rounded-item px-2.5 py-2 text-left transition-colors duration-150 ease-out-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  active ? 'bg-selected text-fg' : 'text-fg hover:bg-hover',
                )}
              >
                <span
                  className={cn('block min-w-0 truncate text-sm', active && 'font-medium')}
                  title={item.name}
                >
                  {item.name}
                </span>
                {item.ownerName && (
                  <span className="block min-w-0 truncate text-xs text-muted-foreground">
                    {item.ownerName}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
        <CursorListFooter query={resources} label="资源" />
      </div>

      <div className="flex min-w-0 flex-col gap-4">
        {!resourceId || notFound ? (
          <St.EmptyState
            variant="idle"
            scale="section"
            icon={<KeyRound className="size-5" aria-hidden="true" />}
            title={resourceId ? '未找到该资源' : '先选择一个资源'}
            description={
              resourceId
                ? '该资源可能已被删除，或当前账户无权查看，请在左侧重新选择。'
                : '在左侧选择具体知识库、数据域、技能、连接器、插件或运行环境，查看并分配细粒度权限。'
            }
          />
        ) : (
          <>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span
                  className="min-w-0 truncate text-base font-medium text-fg"
                  title={selected?.name ?? resourceId}
                >
                  {selected?.name ?? resourceId}
                </span>
                <StatusBadge>{KIND_LABEL[kind]}</StatusBadge>
                {selected?.ownerName && (
                  <span className="text-xs text-muted-foreground">
                    所有者：{selected.ownerName}
                  </span>
                )}
              </div>
              {canManage && (
                <Button disabled={grants.isPending} onClick={() => setAdding(true)}>
                  <Plus data-icon="inline-start" aria-hidden="true" /> 新增授权
                </Button>
              )}
            </div>
            {grants.isPending && <St.LoadingState rows={3} />}
            {grants.isError && (
              <St.ErrorState error={grants.error} onRetry={() => void grants.refetch()} />
            )}
            {grants.data && grantRows.length === 0 && (
              <St.EmptyState
                variant="clear"
                scale="section"
                icon={<ShieldCheck className="size-5" aria-hidden="true" />}
                title="暂未配置额外授权"
                description="当前仅资源所有者与平台管理员可访问。"
                action={
                  canManage ? (
                    <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
                      新增授权
                    </Button>
                  ) : undefined
                }
              />
            )}
            {grantRows.length > 0 && (
              <DataTable
                rows={grantRows}
                columns={columns}
                rowKey={(g) => `${g.resourceKind}-${g.resourceId}-${g.businessId}`}
                rowLabel={(g) => g.name}
                label="资源授权列表"
                storageKey="pace.governance.grants-columns"
              />
            )}
          </>
        )}
      </div>

      {adding && !notFound && (
        <FD.FormDialog
          title="新增资源授权"
          description={`${KIND_LABEL[kind]} · ${selected?.name ?? resourceId}`}
          className="max-w-lg sm:max-w-lg"
          submitLabel="保存授权"
          pendingLabel="正在保存…"
          draft="填写的内容会丢失。"
          schema={grantSchema}
          defaultValues={{ businessId: '', canUse: true, canManage: false }}
          onClose={() => setAdding(false)}
          onSubmit={async (values) => {
            await upsert.mutateAsync({ resourceKind: kind, resourceId, ...values });
            toastSuccess('授权已保存');
          }}
        >
          {(form, { pending }) => {
            const permErr = form.formState.errors.canUse?.message;
            return (
              <>
                <FD.FormField
                  control={form.control}
                  name="businessId"
                  label="账户"
                  required
                  disabled={pending}
                >
                  {(field, { id, invalid, describedBy }) => (
                    <AccountCombobox
                      id={id}
                      label="账户"
                      value={field.value}
                      onChange={(bid) => field.onChange(bid)}
                      disabled={pending}
                      excludeBusinessIds={grantRows.map((g) => g.businessId)}
                      inputRef={field.ref}
                      onBlur={field.onBlur}
                      invalid={invalid}
                      describedBy={describedBy}
                    />
                  )}
                </FD.FormField>
                <FieldSet className="gap-2">
                  <FieldLegend variant="label" className="mb-2">
                    权限
                  </FieldLegend>
                  <div className="flex flex-col gap-2">
                    {(
                      [
                        ['canUse', 'grant-can-use', '可使用', '读取与执行'],
                        ['canManage', 'grant-can-manage', '可管理', '包含全部管理操作'],
                      ] as const
                    ).map(([name, id, title, hint]) => (
                      <Controller
                        key={name}
                        control={form.control}
                        name={name}
                        render={({ field }) => (
                          <label htmlFor={id} className="flex items-center gap-2 text-sm text-fg">
                            <Checkbox
                              id={id}
                              checked={field.value}
                              disabled={pending}
                              aria-invalid={Boolean(permErr)}
                              aria-describedby={permErr ? 'grant-permissions-error' : undefined}
                              onCheckedChange={field.onChange}
                            />
                            {title}
                            <span className="text-xs text-muted-foreground">{hint}</span>
                          </label>
                        )}
                      />
                    ))}
                  </div>
                  <FieldError id="grant-permissions-error">{permErr}</FieldError>
                </FieldSet>
              </>
            );
          }}
        </FD.FormDialog>
      )}
      {revoking && (
        <ConfirmDialog
          open
          title="撤销资源授权"
          description={`撤销后「${revoking.name}」将失去对该资源的${revoking.canManage ? '管理' : '使用'}权限。`}
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            await revoke.mutateAsync(revoking);
            toastSuccess('授权已撤销');
          }}
        />
      )}
    </div>
  );
}
