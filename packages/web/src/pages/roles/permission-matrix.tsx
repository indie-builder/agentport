import * as I from 'lucide-react';
import * as React from 'react';
import * as RHF from 'react-hook-form';

import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import * as T from '../../components/ui/table.js';
import * as A from '../../lib/access.js';
import type { PermissionDefinition } from '../../lib/api.js';
import {
  diffKind,
  type FlatRow,
  idxOf,
  NO_SCOPES,
  type RC,
  type RoleField,
  roleKey,
  SEARCH_TIP,
  useMatrixCtx,
  useRoleDisplayName,
  useRoleName,
} from './model.js';

type ScopePath = `roles.${number}.scopes.${number}`;
const CHANGE_LABELS = { added: '新增', removed: '撤销', scopes: '范围调整' } as const;

const findGroup = (gs: readonly A.PermissionTreeGroup[], key: string): A.PermissionTreeGroup | undefined => {
  for (const g of gs) {
    const hit = g.key === key ? g : findGroup(g.children, key);
    if (hit) return hit;
  }
  return undefined;
};

export const PermissionMatrix = React.memo(function PermissionMatrix(p: {
  rows: FlatRow[];
  fields: RoleField[];
  onToggleRow: (id: string) => void;
}) {
  const { searching } = useMatrixCtx();
  return (
    <section className="min-h-0 min-w-0 flex-1 overflow-hidden rounded-card ring-1 ring-line [&>[data-slot=table-container]]:h-full [&>[data-slot=table-container]]:overflow-auto">
      <T.Table aria-label="角色权限矩阵">
        <T.TableHeader className="sticky top-0 z-20">
          <T.TableRow>
            <T.TableHead scope="col" bordered className="sticky left-0 z-20 bg-sunken">
              功能
            </T.TableHead>
            {p.fields.map((role, i) => (
              <RoleHeader key={role.id} role={role} i={i} />
            ))}
          </T.TableRow>
        </T.TableHeader>
        <T.TableBody>
          {p.rows.map((row) => {
            const isGrp = row.kind === 'group';
            const open = isGrp && row.open;
            const px = isGrp ? row.depth * 16 : (row.depth - 1) * 16 + 32;
            const grpLabel = isGrp ? (
              <>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`${open ? '收起' : '展开'} ${row.group.label}`}
                  aria-expanded={open}
                  disabled={searching}
                  title={searching ? SEARCH_TIP : undefined}
                  onClick={() => p.onToggleRow(row.id)}
                >
                  {open ? <I.ChevronDown /> : <I.ChevronRight />}
                </Button>
                <span className="pl-1">{row.group.label}</span>
              </>
            ) : (
              row.leaf.label
            );
            return (
              <T.TableRow
                key={row.id}
                hover="none"
                data-group={isGrp ? row.group.key : undefined}
                data-permission={isGrp ? undefined : row.leaf.id}
              >
                <T.TableHead
                  scope="row"
                  bordered
                  className={`sticky left-0 z-10 h-10 bg-surface text-sm text-fg ${isGrp ? 'font-medium' : 'font-normal'}`}
                >
                  <div
                    className="flex items-center pl-(--tree-indent)"
                    style={{ '--tree-indent': `${px}px` } as React.CSSProperties}
                  >
                    {grpLabel}
                  </div>
                </T.TableHead>
                {p.fields.map((role, i) =>
                  isGrp ? (
                    <GroupCell
                      key={role.id}
                      role={role}
                      i={i}
                      group={row.group}
                      aggregate={row.depth === 0 || !open || searching}
                    />
                  ) : (
                    <LeafCell key={role.id} role={role} i={i} leaf={row.leaf} />
                  ),
                )}
              </T.TableRow>
            );
          })}
        </T.TableBody>
      </T.Table>
    </section>
  );
});

function RoleHeader({ role, i }: RC) {
  const { pending, act } = useMatrixCtx();
  const { displayName, error } = useRoleName(i, role.roleId);
  return (
    <T.TableHead scope="col" className="min-w-32 bg-sunken text-center align-middle">
      <div className="flex flex-col items-center gap-0.5">
        <div className="flex items-center gap-1">
          <span className="max-w-40 truncate font-medium text-fg">{displayName}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`设置角色 ${displayName}`}
            title={`打开角色设置：${displayName}`}
            disabled={pending}
            onClick={(e) => act.current.open(roleKey(role), e.currentTarget)}
          >
            <I.Settings />
          </Button>
        </div>
        {error && <span className="text-sm font-normal text-danger">{error}</span>}
      </div>
    </T.TableHead>
  );
}

const cell = (
  aria: string,
  checked: boolean,
  disabled: boolean,
  tip: string | undefined,
  onToggle: () => void,
  opt?: { indeterminate?: boolean; ref?: (el: HTMLElement | null) => void; onBlur?: () => void },
) => (
  <T.TableCell
    data-changed={tip !== undefined}
    title={tip}
    className={tip ? 'relative bg-selected text-center' : 'bg-surface text-center'}
  >
    {tip && (
      <span aria-hidden="true" className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-fg" />
    )}
    <div className="flex justify-center">
      <Checkbox
        {...opt}
        aria-label={aria}
        aria-description={tip}
        checked={checked}
        indeterminate={opt?.indeterminate ?? false}
        disabled={disabled}
        onCheckedChange={onToggle}
      />
    </div>
  </T.TableCell>
);

const LeafCell = React.memo(function LeafCell({ role, i, leaf }: RC & { leaf: PermissionDefinition }) {
  const { control, baseline, canManage, pending, act } = useMatrixCtx();
  const pi = idxOf(leaf.id);
  const { field } = RHF.useController({ control, name: `roles.${i}.scopes.${pi}` });
  const name = useRoleDisplayName(i, role.roleId);
  const kind = diffKind(baseline, role.roleId, pi, field.value);
  const tip = kind ? `${name}：${leaf.label} 未保存，${CHANGE_LABELS[kind]}` : undefined;
  return cell(
    `${name}：${leaf.label}`,
    field.value.length > 0,
    !canManage || pending || role.systemKey === 'admin',
    tip,
    () => act.current.leaf(i, leaf),
    { ref: field.ref, onBlur: field.onBlur },
  );
});

const GroupCell = React.memo(function GroupCell({
  role,
  i,
  group,
  aggregate,
}: RC & { group: A.PermissionTreeGroup; aggregate: boolean }) {
  const { control, baseline, tree, canManage, pending, searching, act } = useMatrixCtx();
  const full = findGroup(tree, group.key) ?? group;
  const ids = React.useMemo(() => A.groupLeafIds(full), [full]);
  const names = React.useMemo(() => ids.map((id): ScopePath => `roles.${i}.scopes.${idxOf(id)}`), [ids, i]);
  const scopes = RHF.useWatch({ control, name: names, exact: true });
  const name = useRoleDisplayName(i, role.roleId);
  const vis = A.groupLeafIds(group);
  const granted = vis.filter((id) => (scopes[ids.indexOf(id)]?.length ?? 0) > 0).length;
  const delta = ids.filter((id, pos) => diffKind(baseline, role.roleId, idxOf(id), scopes[pos] ?? NO_SCOPES)).length;
  const tip = aggregate && delta > 0 ? `${name}：${group.label} 未保存：本组 ${delta} 项权限变化` : undefined;
  return cell(
    `${name}：${group.label}`,
    vis.length > 0 && granted === vis.length,
    !canManage || pending || role.systemKey === 'admin' || searching,
    tip,
    () => act.current.group(i, full),
    { indeterminate: granted > 0 && granted < vis.length },
  );
});
