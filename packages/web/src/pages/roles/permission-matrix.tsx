import type { PermissionDefinition } from '@agentport/shared';
import {
  createExpandedRowModel,
  type Row,
  rowExpandingFeature,
  tableFeatures,
} from '@tanstack/react-table';
import { ChevronDown, ChevronRight, Settings } from 'lucide-react';
import { type CSSProperties, memo, useMemo } from 'react';
import { type Control, useController, useWatch } from 'react-hook-form';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table.js';
import { groupLeafIds, type PermissionTreeGroup } from '../../lib/access.js';
import {
  type Baseline,
  baselineScopes,
  CHANGE_LABELS,
  changeKind,
  EMPTY_SCOPES,
  type FormValues,
  findGroup,
  indexOfPermission,
  type MatrixRow,
  type RoleField,
  roleKey,
  type ScopePath,
  useRoleDisplayName,
  useRoleName,
} from './matrix-utils.js';

export const matrixFeatures = tableFeatures({
  rowExpandingFeature,
  expandedRowModel: createExpandedRowModel(),
});

export const matrixColumns = [{ id: 'permission' }];

interface MatrixControlProps {
  control: Control<FormValues>;
  baseline: Baseline;
}

export const PermissionMatrix = memo(function PermissionMatrix({
  rows,
  fields,
  control,
  baseline,
  tree,
  canManage,
  pending,
  searching,
  onOpenSettings,
  onToggleLeaf,
  onToggleGroup,
}: MatrixControlProps & {
  rows: Row<typeof matrixFeatures, MatrixRow>[];
  fields: RoleField[];
  tree: PermissionTreeGroup[];
  canManage: boolean;
  pending: boolean;
  searching: boolean;
  onOpenSettings: (key: string, source: HTMLElement | null) => void;
  onToggleLeaf: (index: number, leaf: PermissionDefinition) => void;
  onToggleGroup: (index: number, group: PermissionTreeGroup) => void;
}) {
  return (
    <section className="min-h-0 min-w-0 flex-1 overflow-hidden rounded-card ring-1 ring-line [&>[data-slot=table-container]]:h-full [&>[data-slot=table-container]]:overflow-auto">
      <Table aria-label="角色权限矩阵">
        <TableHeader className="sticky top-0 z-20">
          <TableRow>
            <TableHead scope="col" bordered className="sticky left-0 z-20 bg-sunken">
              功能
            </TableHead>
            {fields.map((role, index) => (
              <RoleHeader
                key={role.id}
                role={role}
                index={index}
                control={control}
                baseline={baseline}
                pending={pending}
                onOpen={onOpenSettings}
              />
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const data = row.original;
            const open = row.getIsExpanded();
            return (
              <TableRow
                key={row.id}
                hover="none"
                data-group={data.kind === 'group' ? data.group.key : undefined}
                data-permission={data.kind === 'leaf' ? data.leaf.id : undefined}
              >
                <TableHead
                  scope="row"
                  bordered
                  className={
                    data.kind === 'group'
                      ? 'sticky left-0 z-10 h-10 bg-surface text-sm font-medium text-fg'
                      : 'sticky left-0 z-10 h-10 bg-surface text-sm font-normal text-fg'
                  }
                >
                  {data.kind === 'group' ? (
                    <div
                      className="flex items-center pl-(--tree-indent)"
                      style={{ '--tree-indent': `${row.depth * 16}px` } as CSSProperties}
                    >
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`${open ? '收起' : '展开'} ${data.group.label}`}
                        aria-expanded={open}
                        disabled={searching}
                        title={
                          searching ? '搜索期间自动展开匹配路径，清空搜索后可恢复折叠' : undefined
                        }
                        onClick={() => row.toggleExpanded()}
                      >
                        {open ? <ChevronDown /> : <ChevronRight />}
                      </Button>
                      <span className="pl-1">{data.group.label}</span>
                    </div>
                  ) : (
                    <div
                      className="pl-(--tree-indent)"
                      style={{ '--tree-indent': `${(row.depth - 1) * 16 + 32}px` } as CSSProperties}
                    >
                      {data.leaf.label}
                    </div>
                  )}
                </TableHead>
                {fields.map((role, index) =>
                  data.kind === 'leaf' ? (
                    <LeafCell
                      key={role.id}
                      control={control}
                      baseline={baseline}
                      role={role}
                      index={index}
                      leaf={data.leaf}
                      disabled={!canManage || pending || role.systemKey === 'admin'}
                      onToggle={onToggleLeaf}
                    />
                  ) : (
                    <GroupCell
                      key={role.id}
                      control={control}
                      baseline={baseline}
                      role={role}
                      index={index}
                      group={data.group}
                      fullGroup={findGroup(tree, data.group.key) ?? data.group}
                      aggregate={row.depth === 0 || !open || searching}
                      disabled={!canManage || pending || role.systemKey === 'admin' || searching}
                      onToggle={onToggleGroup}
                    />
                  ),
                )}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </section>
  );
});

function RoleHeader({
  role,
  index,
  control,
  baseline,
  pending,
  onOpen,
}: MatrixControlProps & {
  role: RoleField;
  index: number;
  pending: boolean;
  onOpen: (key: string, source: HTMLElement | null) => void;
}) {
  const { displayName, error } = useRoleName(control, index, role.roleId, baseline);
  return (
    <TableHead scope="col" className="min-w-32 bg-sunken text-center align-middle">
      <div className="flex flex-col items-center gap-0.5">
        <div className="flex items-center gap-1">
          <span className="max-w-40 truncate font-medium text-fg">{displayName}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`设置角色 ${displayName}`}
            title={`打开角色设置：${displayName}`}
            disabled={pending}
            onClick={(event) => onOpen(roleKey(role), event.currentTarget)}
          >
            <Settings />
          </Button>
        </div>
        {error ? <span className="text-sm font-normal text-danger">{error}</span> : null}
      </div>
    </TableHead>
  );
}

const LeafCell = memo(function LeafCell({
  control,
  baseline,
  role,
  index,
  leaf,
  disabled,
  onToggle,
}: MatrixControlProps & {
  role: RoleField;
  index: number;
  leaf: PermissionDefinition;
  disabled: boolean;
  onToggle: (index: number, leaf: PermissionDefinition) => void;
}) {
  const permission = indexOfPermission(leaf.id);
  const { field } = useController({ control, name: `roles.${index}.scopes.${permission}` });
  const displayName = useRoleDisplayName(control, index, role.roleId, baseline);
  const kind = changeKind(baselineScopes(baseline, role.roleId, permission), field.value);
  const description =
    kind === null ? undefined : `${displayName}：${leaf.label} 未保存，${CHANGE_LABELS[kind]}`;
  return (
    <MatrixCell
      roleName={displayName}
      label={leaf.label}
      checked={field.value.length > 0}
      indeterminate={false}
      disabled={disabled}
      changed={kind !== null}
      description={description}
      inputRef={field.ref}
      onBlur={field.onBlur}
      onToggle={() => onToggle(index, leaf)}
    />
  );
});

const GroupCell = memo(function GroupCell({
  control,
  baseline,
  role,
  index,
  group,
  fullGroup,
  aggregate,
  disabled,
  onToggle,
}: MatrixControlProps & {
  role: RoleField;
  index: number;
  group: PermissionTreeGroup;
  fullGroup: PermissionTreeGroup;
  aggregate: boolean;
  disabled: boolean;
  onToggle: (index: number, group: PermissionTreeGroup) => void;
}) {
  const ids = useMemo(() => groupLeafIds(fullGroup), [fullGroup]);
  const names = useMemo(
    () => ids.map((id): ScopePath => `roles.${index}.scopes.${indexOfPermission(id)}`),
    [ids, index],
  );
  const scopes = useWatch({ control, name: names, exact: true });
  const displayName = useRoleDisplayName(control, index, role.roleId, baseline);
  const visibleIds = groupLeafIds(group);
  const grantedCount = visibleIds.filter((id) => (scopes[ids.indexOf(id)]?.length ?? 0) > 0).length;
  const changedCount = ids.filter(
    (id, position) =>
      changeKind(
        baselineScopes(baseline, role.roleId, indexOfPermission(id)),
        scopes[position] ?? EMPTY_SCOPES,
      ) !== null,
  ).length;
  const changed = aggregate && changedCount > 0;
  return (
    <MatrixCell
      roleName={displayName}
      label={group.label}
      checked={visibleIds.length > 0 && grantedCount === visibleIds.length}
      indeterminate={grantedCount > 0 && grantedCount < visibleIds.length}
      disabled={disabled}
      changed={changed}
      description={
        changed
          ? `${displayName}：${group.label} 未保存：本组 ${changedCount} 项权限变化`
          : undefined
      }
      onToggle={() => onToggle(index, fullGroup)}
    />
  );
});

interface MatrixCellProps {
  roleName: string;
  label: string;
  checked: boolean;
  indeterminate: boolean;
  disabled: boolean;
  changed: boolean;
  description: string | undefined;
  inputRef?: (element: HTMLElement | null) => void;
  onBlur?: () => void;
  onToggle: () => void;
}

function MatrixCell(p: MatrixCellProps) {
  return (
    <TableCell
      data-changed={p.changed}
      title={p.description}
      className={p.changed ? 'relative bg-selected text-center' : 'bg-surface text-center'}
    >
      {p.changed ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-fg"
        />
      ) : null}
      <div className="flex justify-center">
        <Checkbox
          ref={p.inputRef}
          onBlur={p.onBlur}
          aria-label={`${p.roleName}：${p.label}`}
          aria-description={p.description}
          checked={p.checked}
          indeterminate={p.indeterminate}
          disabled={p.disabled}
          onCheckedChange={p.onToggle}
        />
      </div>
    </TableCell>
  );
}
