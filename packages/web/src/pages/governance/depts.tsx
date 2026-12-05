import * as S from '@agentport/shared';
import { Pencil, Users } from 'lucide-react';
import { useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { DataTable } from '../../components/data-table.js';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import * as FD from '../../components/form-dialog.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { SearchInput } from '../../components/search-input.js';
import * as St from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import { FieldError, FieldGroup } from '../../components/ui/field.js';
import { defined } from '../../components/ui/part-class.js';
import { Switch } from '../../components/ui/switch.js';
import { errorMessage } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import * as F from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { liveFocus, mkCols, RowMenu } from './budgets.js';

const managersOf = (d: S.Department) =>
  d.members
    .filter((m) => m.isManager)
    .map((m) => m.name)
    .join('、');

function DepartmentMembersSheet({
  department,
  canManage,
  onClose,
  finalFocus,
}: {
  department: S.Department;
  canManage: boolean;
  onClose: () => void;
  finalFocus?: (() => HTMLElement | null) | undefined;
}) {
  const dialog = useDialogClose(onClose);
  const save = Q.useSetDepartmentMembers();
  const [query, setQuery] = useState('');
  const settled = useDebouncedValue(query.trim(), 300);
  const accounts = Q.useGovernanceIdentities(canManage ? settled : '', canManage);
  const { watch, setValue, handleSubmit, formState } = useZodForm(S.departmentMembersInputSchema, {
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
  const pending = save.isPending && !saved;
  const guard = useDraftGuard(!saved && canManage && formState.isDirty, pending, dialog.close);
  const known = useRef(
    new Map(
      department.members.map((m) => [
        m.businessId,
        { name: m.name, accountActive: m.accountActive },
      ]),
    ),
  );
  for (const a of accounts.data ?? [])
    known.current.set(a.businessId, { name: a.name, accountActive: a.accountActive });

  const selectedIds = new Set(members.map((m) => m.businessId));
  const selectedRows = members.map((m) => ({
    ...m,
    ...(known.current.get(m.businessId) ?? { name: m.businessId, accountActive: true }),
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
  const formId = 'governance-department-members-form';
  const submit = handleSubmit(
    async (values) => {
      if (pending) return;
      setError(null);
      try {
        await save.mutateAsync({ id: department.id, members: values.members });
        setSaved(true);
        toastSuccess('部门成员已更新');
        guard.finish();
      } catch (e) {
        setError(errorMessage(e));
      }
    },
    () => setError(null),
  );

  return (
    <>
      <InspectorSheet
        size="md"
        open={dialog.open}
        onOpenChange={(n) => {
          if (!n) guard.close();
        }}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        title={department.name}
        eyebrow={<StatusBadge>{members.length} 人</StatusBadge>}
        description="每位用户只能属于一个部门。"
        closeDisabled={pending}
        {...defined({
          finalFocus,
          footer: canManage ? (
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="outline" disabled={pending} onClick={guard.close}>
                取消
              </Button>
              <Button type="submit" form={formId} disabled={pending} aria-busy={pending}>
                {pending ? '正在保存…' : '保存成员'}
              </Button>
            </div>
          ) : undefined,
        })}
      >
        {canManage ? (
          <form
            id={formId}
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
              {accounts.isError && (
                <St.ErrorState
                  error={accounts.error}
                  title="账户列表没有加载出来"
                  onRetry={() => void accounts.refetch()}
                />
              )}
              <div className="flex flex-col divide-y divide-line border-y">
                {allRows.length === 0 ? (
                  <St.EmptyState variant="filter" scale="inline" title="没有匹配的账户" />
                ) : (
                  allRows.map((row) => {
                    const checked = selectedIds.has(row.businessId);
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
                            checked={checked}
                            disabled={pending}
                            onCheckedChange={() =>
                              setValue(
                                'members',
                                checked
                                  ? members.filter((m) => m.businessId !== row.businessId)
                                  : [...members, { businessId: row.businessId, isManager: false }],
                                { shouldDirty: true },
                              )
                            }
                          />
                          <span className="min-w-0 truncate text-fg">{row.name}</span>
                          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                            {row.businessId}
                          </span>
                          {!row.accountActive && <StatusBadge>停用</StatusBadge>}
                        </label>
                        {checked && (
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
                              onCheckedChange={() =>
                                setValue(
                                  'members',
                                  members.map((m) =>
                                    m.businessId === row.businessId
                                      ? { ...m, isManager: !m.isManager }
                                      : m,
                                  ),
                                  { shouldDirty: true },
                                )
                              }
                            />
                          </label>
                        )}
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
          <St.EmptyState variant="idle" scale="inline" title="暂无部门成员" />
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
                  {row.isManager && <StatusBadge>负责人</StatusBadge>}
                  {!row.accountActive && <StatusBadge>停用</StatusBadge>}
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

export function DepartmentsSection({
  canManage,
  creating,
  onCreatingChange,
}: {
  canManage: boolean;
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
}) {
  const q = Q.useDepartments();
  const create = Q.useCreateDepartment();
  const update = Q.useUpdateDepartment();
  const remove = Q.useDeleteDepartment();
  const [renaming, setRenaming] = useState<S.Department | null>(null);
  const [managing, setManaging] = useState<S.Department | null>(null);
  const [deleting, setDeleting] = useState<S.Department | null>(null);
  const manageRef = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLElement | null>(null);
  const rows = q.data ?? [];
  const activeDept = managing ? (rows.find((d) => d.id === managing.id) ?? managing) : null;

  const columns = mkCols<S.Department>([
    [
      'name',
      '部门',
      (d) => (
        <span className="block truncate font-medium text-fg" title={d.name}>
          {d.name}
        </span>
      ),
      '180/1.5',
      'L',
      'name',
    ],
    ['members', '成员', (d) => d.members.length, '88', 'N', (d) => d.members.length],
    [
      'managers',
      '负责人',
      (d) => {
        const names = managersOf(d);
        return (
          <span
            className="block truncate text-muted-foreground"
            {...defined({ title: names || undefined })}
          >
            {names || '—'}
          </span>
        );
      },
      '160/1.3',
      '',
      managersOf,
    ],
    [
      'updatedAt',
      '更新时间',
      (d) => (
        <span className="block truncate font-mono text-xs tabular-nums text-muted-foreground">
          {F.formatDateTime(d.updatedAt)}
        </span>
      ),
      '128',
      '',
      'updatedAt',
    ],
    canManage && [
      'actions',
      '操作',
      (d) => (
        <RowMenu
          triggerRef={menuRef}
          items={[
            {
              icon: <Users aria-hidden="true" />,
              label: '管理成员',
              onClick: () => {
                manageRef.current = menuRef.current;
                setManaging(d);
              },
            },
            { icon: <Pencil aria-hidden="true" />, label: '改名', onClick: () => setRenaming(d) },
          ]}
          onDelete={() => setDeleting(d)}
        />
      ),
      '48',
      'LE',
    ],
  ]);

  const modal = renaming ?? (creating ? undefined : null);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {q.isPending && <St.LoadingState rows={4} />}
      {q.isError && <St.ErrorState error={q.error} onRetry={() => void q.refetch()} />}
      {q.data && rows.length === 0 && (
        <St.EmptyState
          variant="stage"
          scale="section"
          specimen="governance"
          title="创建组织部门"
          description="部门用于按组织汇总成本与设置预算。"
          action={
            canManage ? (
              <Button variant="outline" size="sm" onClick={() => onCreatingChange(true)}>
                新建部门
              </Button>
            ) : undefined
          }
        />
      )}
      {rows.length > 0 && (
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(d) => d.id}
          rowLabel={(d) => d.name}
          label="部门列表"
          storageKey="pace.governance.departments-columns"
          onRowClick={(d, trigger) => {
            manageRef.current = trigger;
            setManaging(d);
          }}
        />
      )}
      <CursorListFooter className="pt-2" query={q} label="部门" />
      {modal !== null && (
        <FD.FormDialog
          title={modal ? '部门改名' : '新建部门'}
          className="max-w-md sm:max-w-md"
          submitLabel={modal ? '保存' : '创建部门'}
          pendingLabel="正在保存…"
          draft="填写的内容会丢失。"
          schema={S.departmentInputSchema}
          defaultValues={{ name: modal?.name ?? '' }}
          onClose={() => (modal ? setRenaming(null) : onCreatingChange(false))}
          {...defined({ finalFocus: modal ? liveFocus(menuRef) : undefined })}
          onSubmit={async (values) => {
            if (modal) {
              await update.mutateAsync({ id: modal.id, name: values.name });
              toastSuccess('部门名称已更新');
            } else {
              await create.mutateAsync(values.name);
              toastSuccess('部门已创建');
            }
          }}
        >
          {(form, { pending }) => (
            <FD.FormField
              control={form.control}
              name="name"
              label="名称"
              required
              disabled={pending}
            />
          )}
        </FD.FormDialog>
      )}
      {activeDept && (
        <DepartmentMembersSheet
          key={activeDept.id}
          department={activeDept}
          canManage={canManage}
          onClose={() => setManaging(null)}
          {...defined({ finalFocus: liveFocus(manageRef) })}
        />
      )}
      {deleting && (
        <ConfirmDialog
          open
          title="删除部门"
          description={`删除「${deleting.name}」后，成员关系一并移除；已有预算保留但不再归属该部门。`}
          {...defined({ finalFocus: liveFocus(menuRef) })}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await remove.mutateAsync(deleting.id);
            toastSuccess('部门已删除');
          }}
        />
      )}
    </div>
  );
}
