import { PERMISSION_IDS, roleMatrixInputSchema, systemKeySchema } from '@agentport/shared';
import * as React from 'react';
import * as RHF from 'react-hook-form';
import { z } from 'zod';

import { Button } from '../../components/ui/button.js';
import type * as A from '../../lib/access.js';
import type { AccessScope, PermissionDefinition } from '../../lib/api.js';

export const formSchema = z
  .object({
    expectedRevision: roleMatrixInputSchema.shape.expectedRevision,
    roles: z.array(
      z.object({
        roleId: z.string().nullable(),
        systemKey: systemKeySchema.nullable(),
        name: z.string().trim().pipe(roleMatrixInputSchema.shape.roles.element.shape.name),
        scopes: z.custom<AccessScope[][]>(() => true),
      }),
    ),
  })
  .superRefine(({ roles }, ctx) => {
    const seen = new Map<string, number[]>();
    roles.forEach((r, i) => seen.set(r.name, [...(seen.get(r.name) ?? []), i]));
    for (const i of [...seen.values()].filter((v) => v.length > 1).flat())
      ctx.addIssue({ code: 'custom', path: ['roles', i, 'name'], message: '角色名称不能重复。' });
  });

export type FormValues = z.input<typeof formSchema>;
export type FormRole = FormValues['roles'][number];
export type RoleField = RHF.FieldArrayWithId<FormValues, 'roles'>;
export type RC = { role: RoleField; i: number };
export type Baseline = ReadonlyMap<string, RHF.DeepPartial<FormRole>>;
export type FlatRow =
  | { kind: 'group'; id: string; depth: number; group: A.PermissionTreeGroup; open: boolean }
  | { kind: 'leaf'; id: string; depth: number; leaf: PermissionDefinition };
export type Actions = {
  open: (k: string, el: HTMLElement | null) => void;
  leaf: (i: number, l: PermissionDefinition) => void;
  group: (i: number, g: A.PermissionTreeGroup) => void;
  name: (i: number, n: string) => void;
  scopes: (i: number, l: PermissionDefinition, s: AccessScope[]) => void;
};
export type MatrixCtx = {
  control: RHF.Control<FormValues>;
  baseline: Baseline;
  perms: readonly PermissionDefinition[];
  tree: A.PermissionTreeGroup[];
  canManage: boolean;
  pending: boolean;
  searching: boolean;
  act: React.RefObject<Actions>;
};

export const MatrixContext = React.createContext<MatrixCtx | null>(null);
export const useMatrixCtx = () => {
  const c = React.useContext(MatrixContext);
  if (!c) throw new Error('missing MatrixCtx');
  return c;
};

const permIdx = new Map<string, number>(PERMISSION_IDS.map((id, i) => [id, i]));
export const idxOf = (id: string) => {
  const i = permIdx.get(id);
  if (i === undefined) throw new Error(`未知权限 ${id}`);
  return i;
};

export const NO_SCOPES: AccessScope[] = [];
export const SEARCH_TIP = '搜索期间自动展开匹配路径，清空搜索后可恢复折叠';

export const roleKey = (r: RoleField) => r.roleId ?? r.id;
export const displayOf = (n: string) => n.trim() || '未命名角色';
export const savedName = (id: string | null, b: Baseline) => (id === null ? undefined : b.get(id)?.name);
export const diffKind = (b: Baseline, rid: string | null, pi: number, after: readonly (AccessScope | undefined)[]) => {
  const prev = (rid === null ? undefined : b.get(rid)?.scopes?.[pi]) ?? NO_SCOPES;
  return prev.length === after.length && prev.every((s) => after.includes(s))
    ? null
    : !prev.length
      ? 'added'
      : !after.length
        ? 'removed'
        : 'scopes';
};

export const oBtn = (label: React.ReactNode, onClick: () => void, p?: React.ComponentProps<typeof Button>) => (
  <Button variant="outline" size="sm" onClick={onClick} {...p}>
    {label}
  </Button>
);

export function useRoleName(i: number, roleId: string | null) {
  const { control, baseline } = useMatrixCtx();
  const path = `roles.${i}.name` as const;
  const name = RHF.useWatch({ control, name: path, exact: true });
  const msg = RHF.useFormState({ control, name: path, exact: true }).errors.roles?.[i]?.name?.message;
  const error = msg === '请输入角色名称' ? '角色名称不能为空。' : msg;
  const saved = savedName(roleId, baseline);
  return { name, error, displayName: displayOf(error && saved !== undefined ? saved : name) };
}

// 单元格不订阅 errors：RHF exact 订阅仍匹配父路径广播，父级 trigger 会唤醒全部 556 个格子。
export function useRoleDisplayName(i: number, roleId: string | null) {
  const { control, baseline } = useMatrixCtx();
  const name = RHF.useWatch({ control, name: `roles.${i}.name` as const, exact: true });
  const saved = savedName(roleId, baseline);
  return displayOf(name.trim() === '' && saved !== undefined ? saved : name);
}
