import { type Department, departmentInputSchema, departmentMembersInputSchema } from '@agentport/shared';
import { Pencil, Trash2, Users } from 'lucide-react';
import { type RefObject, useState } from 'react';

import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { DetailInspector, useInspector } from '../../components/detail-inspector.js';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import * as FD from '../../components/form-dialog.js';
import { SearchInput } from '../../components/search-input.js';
import * as St from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import { FieldError, FieldGroup } from '../../components/ui/field.js';
import { defined } from '../../components/ui/part-class.js';
import { Switch } from '../../components/ui/switch.js';
import { errorMessage } from '../../lib/api.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { mkCols } from '../_shared-columns.js';
import { dateCell, GovList } from './budgets.js';

const managersOf = (d: Department) =>
  d.members
    .filter((m) => m.isManager)
    .map((m) => m.name)
    .join('、');

function DepartmentMembersSheet({
  department,
  canManage,
  onClose,
  triggerRef,
}: {
  department: Department;
  canManage: boolean;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
}) {
  const save = Q.useSetDepartmentMembers();
  const [query, setQuery] = useState('');
  const accounts = Q.useGovernanceIdentities(useDebouncedValue(canManage ? query.trim() : '', 300), canManage);
  const { watch, setValue, handleSubmit, formState } = useZodForm(departmentMembersInputSchema, {
    defaultValues: { members: department.members.map(({ businessId, isManager }) => ({ businessId, isManager })) },
  });
  const members = watch('members');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = save.isPending && !saved;
  const guard = useDraftGuard(!saved && canManage && formState.isDirty, pending, onClose);
  const [addedMeta, setAddedMeta] = useState<Map<string, { name: string; accountActive: boolean }>>(() => new Map());
  const known = new Map<string, { name: string; accountActive: boolean }>(
    department.members.map((m) => [m.businessId, { name: m.name, accountActive: m.accountActive }]),
  );
  for (const [id, info] of addedMeta) known.set(id, info);
  for (const a of accounts.data ?? []) known.set(a.businessId, { name: a.name, accountActive: a.accountActive });

  const selectedIds = new Set(members.map((m) => m.businessId));
  const rows = [
    ...members.map((m) => ({
      ...m,
      ...(known.get(m.businessId) ?? { name: m.businessId, accountActive: true }),
    })),
    ...(canManage
      ? (accounts.data ?? [])
          .filter((a) => !selectedIds.has(a.businessId))
          .map(({ businessId, name, accountActive }) => ({ businessId, name, accountActive, isManager: false }))
      : []),
  ];
  const formId = 'governance-department-members-form';
  const updateMembers = (next: typeof members) => setValue('members', next, { shouldDirty: true });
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

  const memberList =
    rows.length === 0 ? (
      <St.EmptyState
        variant={canManage ? 'filter' : 'idle'}
        scale="inline"
        title={canManage ? '没有匹配的账户' : '暂无部门成员'}
      />
    ) : (
      <ul className="divide-y divide-line border-y">
        {rows.map((row) => {
          const checked = selectedIds.has(row.businessId);
          return (
            <li
              key={row.businessId}
              className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-2.5 text-sm"
            >
              {canManage ? (
                <>
                  <label htmlFor={`member-${row.businessId}`} className="flex min-w-0 flex-1 items-center gap-2">
                    <Checkbox
                      id={`member-${row.businessId}`}
                      checked={checked}
                      disabled={pending}
                      onCheckedChange={() => {
                        if (!checked)
                          setAddedMeta((prev) =>
                            new Map(prev).set(row.businessId, { name: row.name, accountActive: row.accountActive }),
                          );
                        updateMembers(
                          checked
                            ? members.filter((m) => m.businessId !== row.businessId)
                            : [...members, { businessId: row.businessId, isManager: false }],
                        );
                      }}
                    />
                    <span className="min-w-0 truncate text-fg">{row.name}</span>
                    <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{row.businessId}</span>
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
                          updateMembers(
                            members.map((m) =>
                              m.businessId === row.businessId ? { ...m, isManager: !m.isManager } : m,
                            ),
                          )
                        }
                      />
                    </label>
                  )}
                </>
              ) : (
                <>
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate text-fg">{row.name}</span>
                    <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{row.businessId}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {row.isManager && <StatusBadge>负责人</StatusBadge>}
                    {!row.accountActive && <StatusBadge>停用</StatusBadge>}
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ul>
    );

  return (
    <>
      <DetailInspector
        item={department}
        onClose={guard.close}
        triggerRef={triggerRef}
        closeDisabled={pending}
        title={department.name}
        eyebrow={<StatusBadge>{members.length} 人</StatusBadge>}
        description="每位用户只能属于一个部门。"
        footer={
          canManage ? (
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="outline" disabled={pending} onClick={guard.close}>
                取消
              </Button>
              <Button type="submit" form={formId} disabled={pending} aria-busy={pending}>
                {pending ? '正在保存…' : '保存成员'}
              </Button>
            </div>
          ) : undefined
        }
      >
        {() =>
          canManage ? (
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
                <SearchInput label="搜索账户" placeholder="搜索姓名或业务 ID…" value={query} onChange={setQuery} />
                {accounts.isError && (
                  <St.ErrorState
                    error={accounts.error}
                    title="账户列表没有加载出来"
                    onRetry={() => void accounts.refetch()}
                  />
                )}
                {memberList}
                <CursorListFooter query={accounts} label="账户" />
                <FieldError>{error ?? undefined}</FieldError>
              </FieldGroup>
            </form>
          ) : (
            memberList
          )
        }
      </DetailInspector>
      <DraftGuardDialogs guard={guard} draft="成员改动会丢失。" pending={pending} />
    </>
  );
}

export function DepartmentsSection({
  canManage,
  creating,
  onCreatingChange,
  createFinalFocus,
}: {
  canManage: boolean;
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
  createFinalFocus?: (() => HTMLElement | null) | undefined;
}) {
  const q = Q.useDepartments();
  const create = Q.useCreateDepartment();
  const update = Q.useUpdateDepartment();
  const remove = Q.useDeleteDepartment();
  const insp = useInspector<Department>();
  const [renaming, setRenaming] = useState<Department | null>(null);
  const [deleting, setDeleting] = useState<Department | null>(null);
  const rows = q.data ?? [];
  const activeDept = insp.item ? (rows.find((d) => d.id === insp.item?.id) ?? insp.item) : null;

  const columns = mkCols<Department>([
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
          <span className="block truncate text-muted-foreground" {...defined({ title: names || undefined })}>
            {names || '—'}
          </span>
        );
      },
      '160/1.3',
      '',
      managersOf,
    ],
    ['updatedAt', '更新时间', (d) => dateCell(d.updatedAt), '128', '', 'updatedAt'],
  ]);

  const modal = renaming ?? (creating ? undefined : null);
  return (
    <GovList
      query={q}
      columns={columns}
      rowLabel={(d) => d.name}
      meta={[
        '部门列表',
        'pace.governance.departments-columns',
        '部门',
        '创建组织部门',
        '部门用于按组织汇总成本与设置预算。',
      ]}
      create={canManage ? ['新建部门', () => onCreatingChange(true)] : undefined}
      onRowClick={(d, el) => insp.open(d, el)}
      rowActions={
        canManage
          ? (d, trigger) => [
              { label: '管理成员', icon: Users, onSelect: () => insp.open(d, trigger) },
              { label: '改名', icon: Pencil, onSelect: () => setRenaming(d) },
              { label: '删除', icon: Trash2, danger: true, separatorBefore: true, onSelect: () => setDeleting(d) },
            ]
          : undefined
      }
      confirm={
        deleting && {
          title: '删除部门',
          description: `删除「${deleting.name}」后，成员关系一并移除；已有预算保留但不再归属该部门。`,
          onClose: () => setDeleting(null),
          onConfirm: async () => {
            await remove.mutateAsync(deleting.id);
            toastSuccess('部门已删除');
          },
        }
      }
    >
      {(rowFocus) => (
        <>
          {modal !== null && (
            <FD.FormDialog
              title={modal ? '部门改名' : '新建部门'}
              className="max-w-md sm:max-w-md"
              submitLabel={modal ? '保存' : '创建部门'}
              pendingLabel="正在保存…"
              draft="填写的内容会丢失。"
              schema={departmentInputSchema}
              defaultValues={{ name: modal?.name ?? '' }}
              onClose={() => (modal ? setRenaming(null) : onCreatingChange(false))}
              {...defined({ finalFocus: modal ? rowFocus.finalFocus : createFinalFocus })}
              onSubmit={async ({ name }) => {
                if (modal) await update.mutateAsync({ id: modal.id, name });
                else await create.mutateAsync(name);
                toastSuccess(modal ? '部门名称已更新' : '部门已创建');
              }}
            >
              {(form, { pending }) => (
                <FD.FormField control={form.control} name="name" label="名称" required disabled={pending} />
              )}
            </FD.FormDialog>
          )}
          {activeDept && (
            <DepartmentMembersSheet
              key={activeDept.id}
              department={activeDept}
              canManage={canManage}
              onClose={insp.close}
              triggerRef={insp.triggerRef}
            />
          )}
        </>
      )}
    </GovList>
  );
}
