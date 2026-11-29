import {
  type AccessScope,
  PERMISSION_IDS,
  type PermissionDefinition,
  type PermissionGrant,
  roleMatrixInputSchema,
  systemKeySchema,
} from '@agentport/shared';
import { useCallback, useRef } from 'react';
import {
  type Control,
  type DeepPartial,
  type FieldArrayWithId,
  useFormState,
  useWatch,
} from 'react-hook-form';
import { z } from 'zod';
import { groupLeafIds, type PermissionTreeGroup, SCOPE_ORDER } from '../../lib/access.js';
import { ApiError, errorMessage, type Role, type RoleMatrix } from '../../lib/api.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const formSchema = z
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
    const names = new Map<string, number[]>();
    roles.forEach((role, index) => {
      const indices = names.get(role.name) ?? [];
      indices.push(index);
      names.set(role.name, indices);
    });
    for (const indices of names.values()) {
      if (indices.length < 2) continue;
      for (const index of indices) {
        ctx.addIssue({
          code: 'custom',
          path: ['roles', index, 'name'],
          message: '角色名称不能重复。',
        });
      }
    }
  });

export type FormValues = z.input<typeof formSchema>;
export type FormRole = FormValues['roles'][number];
export type RoleField = FieldArrayWithId<FormValues, 'roles'>;
export type Baseline = ReadonlyMap<string, DeepPartial<FormRole>>;
export type ScopePath = `roles.${number}.scopes.${number}`;
export type RecentAction = { roleName: string; label: string; action: string };
export type MatrixRow =
  | { kind: 'group'; id: string; group: PermissionTreeGroup; children: MatrixRow[] }
  | { kind: 'leaf'; id: string; leaf: PermissionDefinition };

export const EMPTY_PERMISSIONS: PermissionDefinition[] = [];
export const EMPTY_SCOPES: AccessScope[] = [];

const permissionIndex = new Map<string, number>(PERMISSION_IDS.map((id, index) => [id, index]));

export function indexOfPermission(id: string): number {
  const index = permissionIndex.get(id);
  if (index === undefined) throw new Error(`未知权限 ${id}`);
  return index;
}

export function treeRows(groups: readonly PermissionTreeGroup[]): MatrixRow[] {
  return groups.map((group) => ({
    kind: 'group',
    id: group.key,
    group,
    children: [
      ...group.leaves.map((leaf): MatrixRow => ({ kind: 'leaf', id: leaf.id, leaf })),
      ...treeRows(group.children),
    ],
  }));
}

function sortedScopes(scopes: readonly AccessScope[]): AccessScope[] {
  return SCOPE_ORDER.filter((scope) => scopes.includes(scope));
}

function matrixValues(matrix: RoleMatrix): FormValues {
  return {
    expectedRevision: matrix.revision,
    roles: matrix.roles.map((role) => ({
      roleId: role.id,
      name: role.name,
      systemKey: role.systemKey,
      scopes: PERMISSION_IDS.map((id) =>
        sortedScopes(role.grants.filter((grant) => grant.permissionId === id).map((g) => g.scope)),
      ),
    })),
  };
}

function buildMatrixPayload(
  values: FormValues,
  permissions: readonly PermissionDefinition[],
  adminGrants: Role['grants'],
) {
  return roleMatrixInputSchema.safeParse({
    expectedRevision: values.expectedRevision,
    roles: values.roles.map((role) => ({
      ...(role.roleId === null ? {} : { id: role.roleId }),
      name: role.name,
      grants:
        role.systemKey === 'admin'
          ? adminGrants
          : permissions.flatMap((leaf): PermissionGrant[] =>
              (role.scopes[indexOfPermission(leaf.id)] ?? EMPTY_SCOPES)
                .filter((scope) => leaf.scopes.includes(scope))
                .map((scope) => ({ permissionId: leaf.id, scope })),
            ),
    })),
  });
}

function leafToggleUpdates(
  roleIndex: number,
  leaf: PermissionDefinition,
  getCurrent: (path: ScopePath) => AccessScope[],
): { action: string; updates: [ScopePath, AccessScope[]][] } {
  const path: ScopePath = `roles.${roleIndex}.scopes.${indexOfPermission(leaf.id)}`;
  const current = getCurrent(path);
  const next = current.length > 0 || leaf.scopes[0] === undefined ? [] : [leaf.scopes[0]];
  return { action: current.length > 0 ? '撤销' : '授权', updates: [[path, next]] };
}

function groupToggleUpdates(
  roleIndex: number,
  leafIds: readonly string[],
  permissions: readonly PermissionDefinition[],
  getCurrent: (path: ScopePath) => AccessScope[],
): { action: string; updates: [ScopePath, AccessScope[]][] } {
  const checked = leafIds.every(
    (id) => getCurrent(`roles.${roleIndex}.scopes.${indexOfPermission(id)}`).length > 0,
  );
  const updates: [ScopePath, AccessScope[]][] = [];
  for (const id of leafIds) {
    const path: ScopePath = `roles.${roleIndex}.scopes.${indexOfPermission(id)}`;
    const scopes = getCurrent(path);
    const fallback = permissions.find((leaf) => leaf.id === id)?.scopes[0];
    if (checked) updates.push([path, []]);
    else if (scopes.length === 0 && fallback !== undefined) updates.push([path, [fallback]]);
  }
  return { action: checked ? '撤销' : '授权', updates };
}

export function roleKey(role: RoleField): string {
  return role.roleId ?? role.id;
}

function roleDisplayName(name: string): string {
  return name.trim() || '未命名角色';
}

export type ChangeKind = 'added' | 'removed' | 'scopes';
export const CHANGE_LABELS: Record<ChangeKind, string> = {
  added: '新增',
  removed: '撤销',
  scopes: '范围调整',
};

export function changeKind(
  before: readonly (AccessScope | undefined)[],
  after: readonly (AccessScope | undefined)[],
): ChangeKind | null {
  if (before.length === after.length && before.every((scope) => after.includes(scope))) return null;
  if (before.length === 0) return 'added';
  if (after.length === 0) return 'removed';
  return 'scopes';
}

export function baselineScopes(baseline: Baseline, roleId: string | null, index: number) {
  return (roleId === null ? undefined : baseline.get(roleId)?.scopes?.[index]) ?? EMPTY_SCOPES;
}

export function countChangedLeaves(
  roles: readonly FormRole[],
  baseline: Baseline,
  permissions: readonly PermissionDefinition[],
): number {
  let count = 0;
  for (const role of roles) {
    for (const leaf of permissions) {
      const permission = indexOfPermission(leaf.id);
      if (
        changeKind(
          baselineScopes(baseline, role.roleId, permission),
          role.scopes[permission] ?? EMPTY_SCOPES,
        ) !== null
      )
        count += 1;
    }
  }
  return count;
}

export function findGroup(
  groups: readonly PermissionTreeGroup[],
  key: string,
): PermissionTreeGroup | undefined {
  for (const group of groups) {
    if (group.key === key) return group;
    const child = findGroup(group.children, key);
    if (child) return child;
  }
  return undefined;
}

function savedRoleName(roleId: string | null, baseline: Baseline): string | undefined {
  return roleId === null ? undefined : baseline.get(roleId)?.name;
}

export function useRoleName(
  control: Control<FormValues>,
  index: number,
  roleId: string | null,
  baseline: Baseline,
) {
  const path = `roles.${index}.name` as const;
  const name = useWatch({ control, name: path, exact: true });
  const { errors } = useFormState({ control, name: path, exact: true });
  const message = errors.roles?.[index]?.name?.message;
  const error = message === '请输入角色名称' ? '角色名称不能为空。' : message;
  const saved = savedRoleName(roleId, baseline);
  return { name, error, displayName: roleDisplayName(error && saved !== undefined ? saved : name) };
}

// 单元格不订阅 errors：RHF exact 订阅仍匹配父路径广播，父级 trigger 会唤醒全部 556 个格子。
export function useRoleDisplayName(
  control: Control<FormValues>,
  index: number,
  roleId: string | null,
  baseline: Baseline,
): string {
  const name = useWatch({ control, name: `roles.${index}.name` as const, exact: true });
  const saved = savedRoleName(roleId, baseline);
  return roleDisplayName(name.trim() === '' && saved !== undefined ? saved : name);
}

export function useRoleMatrixEditor({
  permissions,
  searching,
  onClearFeedback,
  onConflict,
  onError,
  saveMatrix,
}: {
  permissions: readonly PermissionDefinition[];
  searching: boolean;
  onClearFeedback: () => void;
  onConflict: (message: string | null) => void;
  onError: (message: string | null) => void;
  saveMatrix: {
    isPending: boolean;
    mutateAsync: (input: {
      expectedRevision: number;
      roles: { id?: string; name: string; grants: PermissionGrant[] }[];
    }) => Promise<RoleMatrix>;
  };
}) {
  const form = useZodForm(formSchema, {
    defaultValues: { expectedRevision: 0, roles: [] },
    mode: 'onChange',
    shouldUnregister: false,
  });
  const { getValues, setValue, reset, trigger } = form;
  const adminGrants = useRef<Role['grants']>([]);
  const loadedRevision = useRef<number | null>(null);
  const recentAction = useRef<RecentAction | null>(null);

  const resetMatrix = useCallback(
    (data: RoleMatrix): void => {
      adminGrants.current = data.roles.find((role) => role.systemKey === 'admin')?.grants ?? [];
      loadedRevision.current = data.revision;
      recentAction.current = null;
      reset(matrixValues(data));
      onConflict(null);
    },
    [reset, onConflict],
  );

  const commitScopeEdit = useCallback(
    (roleIndex: number, label: string, action: string, updates: [ScopePath, AccessScope[]][]) => {
      recentAction.current = {
        roleName: roleDisplayName(getValues(`roles.${roleIndex}.name`)),
        label,
        action,
      };
      for (const [path, scopes] of updates) setValue(path, scopes, { shouldDirty: true });
      onClearFeedback();
    },
    [getValues, setValue, onClearFeedback],
  );

  const toggleLeaf = useCallback(
    (roleIndex: number, leaf: PermissionDefinition) => {
      const res = leafToggleUpdates(roleIndex, leaf, (p) => getValues(p));
      commitScopeEdit(roleIndex, leaf.label, res.action, res.updates);
    },
    [commitScopeEdit, getValues],
  );

  const toggleGroup = useCallback(
    (roleIndex: number, group: PermissionTreeGroup) => {
      if (searching) return;
      const res = groupToggleUpdates(roleIndex, groupLeafIds(group), permissions, (p) =>
        getValues(p),
      );
      commitScopeEdit(roleIndex, group.label, res.action, res.updates);
    },
    [commitScopeEdit, getValues, permissions, searching],
  );

  const changeScopes = useCallback(
    (roleIndex: number, leaf: PermissionDefinition, next: AccessScope[]) => {
      const scopes = sortedScopes(next.filter((scope) => leaf.scopes.includes(scope)));
      commitScopeEdit(roleIndex, leaf.label, scopes.length === 0 ? '撤销' : '范围调整', [
        [`roles.${roleIndex}.scopes.${indexOfPermission(leaf.id)}`, scopes],
      ]);
    },
    [commitScopeEdit],
  );

  const changeName = useCallback(
    (index: number, name: string) => {
      setValue(`roles.${index}.name`, name, { shouldDirty: true });
      void trigger('roles');
      onClearFeedback();
    },
    [setValue, trigger, onClearFeedback],
  );

  const submit = form.handleSubmit(async (values) => {
    if (saveMatrix.isPending) return;
    onError(null);
    const input = buildMatrixPayload(values, permissions, adminGrants.current);
    if (!input.success) {
      onError(input.error.issues.map((issue) => issue.message).join('；'));
      return;
    }
    try {
      const saved = await saveMatrix.mutateAsync({
        ...input.data,
        roles: input.data.roles.map(({ id, ...role }) => ({
          ...role,
          ...(id === undefined ? {} : { id }),
        })),
      });
      resetMatrix(saved);
      toastSuccess('角色矩阵已保存');
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        onConflict(cause.message || '角色矩阵已被其他操作修改。重新加载会放弃当前草稿。');
      } else onError(errorMessage(cause));
    }
  });

  return {
    form,
    loadedRevision,
    recentAction,
    resetMatrix,
    toggleLeaf,
    toggleGroup,
    changeScopes,
    changeName,
    submit,
  };
}
