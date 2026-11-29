import { type Department, departmentInputSchema } from '@agentport/shared';
import { EllipsisVertical, Pencil, Trash2, Users } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { FormDialog, FormField } from '../../components/form-fields.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { Input } from '../../components/ui/input.js';
import { errorMessage } from '../../lib/api.js';
import {
  useCreateDepartment,
  useDeleteDepartment,
  useDepartments,
  useUpdateDepartment,
} from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { DepartmentMembersSheet } from './department-members-sheet.js';

const managerNames = (d: Department) =>
  d.members
    .filter((m) => m.isManager)
    .map((m) => m.name)
    .join('、');

export function DepartmentsSection({
  canManage,
  creating,
  onCreatingChange,
}: {
  canManage: boolean;
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
}) {
  const departments = useDepartments();
  const remove = useDeleteDepartment();
  const [renaming, setRenaming] = useState<Department | null>(null);
  const [managing, setManaging] = useState<Department | null>(null);
  const [deleting, setDeleting] = useState<Department | null>(null);
  const manageTriggerRef = useRef<HTMLElement | null>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const rows = departments.data ?? [];
  const activeDepartment = managing ? (rows.find((i) => i.id === managing.id) ?? managing) : null;

  const columns = useMemo<DataColumn<Department>[]>(() => {
    const base: DataColumn<Department>[] = [
      col.text('name', '部门', (d) => d.name, {
        locked: true,
        width: 'minmax(180px,1.5fr)',
        strong: true,
      }),
      {
        id: 'members',
        header: '成员',
        numeric: true,
        width: '88px',
        sortValue: (d) => d.members.length,
        cell: (d) => d.members.length,
      },
      col.text('managers', '负责人', (d) => managerNames(d) || null, {
        width: 'minmax(160px,1.3fr)',
        muted: true,
      }),
      col.date('updatedAt', '更新时间', (d) => d.updatedAt, { width: '128px' }),
    ];

    if (canManage) {
      base.push(
        col.actions(
          (department) => (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="更多操作"
                    onFocus={(e) => {
                      menuTriggerRef.current = e.currentTarget;
                    }}
                    onPointerDown={(e) => {
                      menuTriggerRef.current = e.currentTarget;
                    }}
                    onClick={(e) => {
                      menuTriggerRef.current = e.currentTarget;
                    }}
                  >
                    <EllipsisVertical aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onClick={() => {
                    manageTriggerRef.current = menuTriggerRef.current;
                    setManaging(department);
                  }}
                >
                  <Users aria-hidden="true" />
                  管理成员
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setRenaming(department)}>
                  <Pencil aria-hidden="true" />
                  改名
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => setDeleting(department)}>
                  <Trash2 aria-hidden="true" />
                  删除
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ),
          { width: '48px' },
        ),
      );
    }

    return base;
  }, [canManage]);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ListStateBoundary
        isLoading={departments.isPending}
        loadingRows={4}
        error={departments.data === undefined ? departments.error : undefined}
        refreshError={
          departments.data !== undefined && departments.isError ? departments.error : undefined
        }
        onRetry={() => void departments.refetch()}
        isEmpty={rows.length === 0}
        empty={{
          specimen: 'governance',
          title: '创建组织部门',
          description: '部门用于按组织汇总成本与设置预算。',
          action: canManage ? (
            <Button variant="outline" size="sm" onClick={() => onCreatingChange(true)}>
              新建部门
            </Button>
          ) : undefined,
        }}
      >
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(d) => d.id}
          rowLabel={(d) => d.name}
          label="部门列表"
          storageKey="pace.governance.departments-columns"
          onRowClick={(department, trigger) => {
            manageTriggerRef.current = trigger;
            setManaging(department);
          }}
        />
      </ListStateBoundary>
      <CursorListFooter className="pt-2" query={departments} label="部门" />

      {creating ? <DepartmentDialog onClose={() => onCreatingChange(false)} /> : null}
      {renaming ? (
        <DepartmentDialog
          department={renaming}
          onClose={() => setRenaming(null)}
          finalFocus={() => (menuTriggerRef.current?.isConnected ? menuTriggerRef.current : null)}
        />
      ) : null}
      {activeDepartment ? (
        <DepartmentMembersSheet
          key={activeDepartment.id}
          department={activeDepartment}
          canManage={canManage}
          onClose={() => setManaging(null)}
          finalFocus={() =>
            manageTriggerRef.current?.isConnected ? manageTriggerRef.current : null
          }
        />
      ) : null}
      {deleting ? (
        <ConfirmDialog
          open
          title="删除部门"
          description={`删除「${deleting.name}」后，成员关系一并移除；已有预算保留但不再归属该部门。`}
          finalFocus={() => (menuTriggerRef.current?.isConnected ? menuTriggerRef.current : null)}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await remove.mutateAsync(deleting.id);
            toastSuccess('部门已删除');
          }}
        />
      ) : null}
    </div>
  );
}

function DepartmentDialog({
  department,
  onClose,
  finalFocus,
}: {
  department?: Department | undefined;
  onClose: () => void;
  finalFocus?: (() => HTMLElement | null) | undefined;
}) {
  const create = useCreateDepartment();
  const update = useUpdateDepartment();
  const finishRef = useRef<(() => void) | null>(null);
  const { register, handleSubmit, formState } = useZodForm(departmentInputSchema, {
    defaultValues: { name: department?.name ?? '' },
  });
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = (create.isPending || update.isPending) && !saved;

  const submit = handleSubmit(
    async (values) => {
      if (pending) return;
      setError(null);
      try {
        if (department) {
          await update.mutateAsync({ id: department.id, name: values.name });
          toastSuccess('部门名称已更新');
        } else {
          await create.mutateAsync(values.name);
          toastSuccess('部门已创建');
        }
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
      title={department ? '部门改名' : '新建部门'}
      size="sm"
      isDirty={!saved && formState.isDirty}
      isSubmitting={pending}
      submitLabel={department ? '保存' : '创建部门'}
      submittingLabel="正在保存…"
      error={error}
      onClose={onClose}
      onSubmit={() => submit()}
      {...(finalFocus === undefined ? {} : { finalFocus })}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <FormField
            label="名称"
            htmlFor="department-name"
            required
            error={formState.errors.name?.message}
            errorId="department-name-error"
            disabled={pending}
          >
            <Input
              id="department-name"
              autoComplete="off"
              disabled={pending}
              aria-invalid={Boolean(formState.errors.name)}
              aria-describedby={formState.errors.name ? 'department-name-error' : undefined}
              {...register('name')}
            />
          </FormField>
        );
      }}
    </FormDialog>
  );
}
