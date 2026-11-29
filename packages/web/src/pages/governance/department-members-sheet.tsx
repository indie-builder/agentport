import { type Department, departmentMembersInputSchema } from '@agentport/shared';
import { useRef, useState } from 'react';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { SearchInput } from '../../components/search-input.js';
import { EmptyState, ErrorState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import { FieldError, FieldGroup } from '../../components/ui/field.js';
import { Switch } from '../../components/ui/switch.js';
import { errorMessage } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { useGovernanceIdentities, useSetDepartmentMembers } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const DEPARTMENT_MEMBERS_FORM_ID = 'governance-department-members-form';

export function DepartmentMembersSheet({
  department,
  canManage,
  onClose: onClosed,
  finalFocus,
}: {
  department: Department;
  canManage: boolean;
  onClose: () => void;
  finalFocus?: (() => HTMLElement | null) | undefined;
}) {
  const dialog = useDialogClose(onClosed);
  const saveMembers = useSetDepartmentMembers();
  const [query, setQuery] = useState('');
  const settled = useDebouncedValue(query.trim(), 300);
  const accounts = useGovernanceIdentities(canManage ? settled : '', canManage);
  const { watch, setValue, handleSubmit, formState } = useZodForm(departmentMembersInputSchema, {
    defaultValues: {
      members: department.members.map((m) => ({
        businessId: m.businessId,
        isManager: m.isManager,
      })),
    },
  });
  const members = watch('members');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = saveMembers.isPending && !saved;
  const guard = useDraftGuard(!saved && canManage && formState.isDirty, pending, dialog.close);
  const knownMembers = useRef(
    new Map(
      department.members.map((m) => [
        m.businessId,
        { name: m.name, accountActive: m.accountActive },
      ]),
    ),
  );
  for (const a of accounts.data ?? []) {
    knownMembers.current.set(a.businessId, { name: a.name, accountActive: a.accountActive });
  }
  const selectedIds = new Set(members.map((m) => m.businessId));
  const selectedRows = members.map((m) => ({
    ...m,
    ...(knownMembers.current.get(m.businessId) ?? { name: m.businessId, accountActive: true }),
  }));
  const allRows = [
    ...selectedRows,
    ...(canManage
      ? (accounts.data ?? [])
          .filter((a) => !selectedIds.has(a.businessId))
          .map((a) => ({
            businessId: a.businessId,
            name: a.name,
            accountActive: a.accountActive,
            isManager: false,
          }))
      : []),
  ];

  const toggle = (businessId: string) =>
    setValue(
      'members',
      selectedIds.has(businessId)
        ? members.filter((m) => m.businessId !== businessId)
        : [...members, { businessId, isManager: false }],
      { shouldDirty: true },
    );

  const toggleManager = (businessId: string) =>
    setValue(
      'members',
      members.map((m) => (m.businessId === businessId ? { ...m, isManager: !m.isManager } : m)),
      { shouldDirty: true },
    );

  const submit = handleSubmit(
    async (values) => {
      if (pending) return;
      setError(null);
      try {
        await saveMembers.mutateAsync({ id: department.id, members: values.members });
        setSaved(true);
        toastSuccess('部门成员已更新');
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
        size="md"
        open={dialog.open}
        onOpenChange={(next) => {
          if (!next) guard.close();
        }}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        title={department.name}
        eyebrow={<StatusBadge>{members.length} 人</StatusBadge>}
        description="每位用户只能属于一个部门。"
        closeDisabled={pending}
        footer={
          canManage ? (
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="outline" disabled={pending} onClick={guard.close}>
                取消
              </Button>
              <Button
                type="submit"
                form={DEPARTMENT_MEMBERS_FORM_ID}
                disabled={pending}
                aria-busy={pending}
              >
                {pending ? '正在保存…' : '保存成员'}
              </Button>
            </div>
          ) : undefined
        }
        {...(finalFocus === undefined ? {} : { finalFocus })}
      >
        {canManage ? (
          <form
            id={DEPARTMENT_MEMBERS_FORM_ID}
            aria-label="管理部门成员"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <FieldGroup className="gap-4">
              <SearchInput
                label="搜索账户"
                placeholder="搜索姓名或业务 ID…"
                value={query}
                onChange={setQuery}
              />
              {accounts.isError ? (
                <ErrorState
                  error={accounts.error}
                  title="账户列表没有加载出来"
                  onRetry={() => void accounts.refetch()}
                />
              ) : null}
              <div className="flex flex-col divide-y divide-line border-y">
                {allRows.length === 0 ? (
                  <EmptyState variant="filter" scale="inline" title="没有匹配的账户" />
                ) : (
                  allRows.map((row) => {
                    const selected = selectedIds.has(row.businessId);
                    return (
                      <div
                        key={row.businessId}
                        className="flex min-w-0 flex-wrap items-center gap-3 py-2.5"
                      >
                        <label
                          htmlFor={`member-${row.businessId}`}
                          className="flex min-w-0 flex-1 items-center gap-2 text-sm"
                        >
                          <Checkbox
                            id={`member-${row.businessId}`}
                            checked={selected}
                            disabled={pending}
                            onCheckedChange={() => toggle(row.businessId)}
                          />
                          <span className="min-w-0 truncate text-fg">{row.name}</span>
                          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                            {row.businessId}
                          </span>
                          {row.accountActive ? null : <StatusBadge>停用</StatusBadge>}
                        </label>
                        {selected ? (
                          <label
                            htmlFor={`manager-${row.businessId}`}
                            className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground"
                          >
                            负责人
                            <Switch
                              id={`manager-${row.businessId}`}
                              size="sm"
                              checked={row.isManager}
                              disabled={pending}
                              onCheckedChange={() => toggleManager(row.businessId)}
                            />
                          </label>
                        ) : null}
                      </div>
                    );
                  })
                )}
              </div>
              <CursorListFooter query={accounts} label="账户" />
              <FieldError>{error ?? undefined}</FieldError>
            </FieldGroup>
          </form>
        ) : selectedRows.length === 0 ? (
          <EmptyState variant="idle" scale="inline" title="暂无部门成员" />
        ) : (
          <ul className="divide-y divide-line border-y">
            {selectedRows.map((row) => (
              <li
                key={row.businessId}
                className="flex min-w-0 items-center justify-between gap-3 py-2.5 text-sm"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 truncate text-fg">{row.name}</span>
                  <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                    {row.businessId}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {row.isManager ? <StatusBadge>负责人</StatusBadge> : null}
                  {row.accountActive ? null : <StatusBadge>停用</StatusBadge>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </InspectorSheet>
      <DraftGuardDialogs guard={guard} draft="成员改动会丢失。" pending={pending} />
    </>
  );
}
