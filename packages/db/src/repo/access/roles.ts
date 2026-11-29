import { fail } from '@agentport/core';
import {
  type AccessScope,
  type PermissionGrant,
  type PermissionId,
  ROLE_IDS_MISSING_MESSAGE,
  type Role,
  type RoleMatrix,
  type RoleMatrixInput,
  type RoleSummary,
  validateGrants,
} from '@agentport/shared';
import { and, asc, count, eq, inArray, ne, type SQL } from 'drizzle-orm';
import type { DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import { authUsers, platformBootstrap, rolePermissions, roles, userRoles } from '../../schema.js';
import { existsWhere, mapGroupBy, replaceChildren } from '../crud.js';

export const BOOTSTRAP_ID = 'initial';

export async function lockAdminMutation(tx: Transaction): Promise<number> {
  await tx.insert(platformBootstrap).values({ id: BOOTSTRAP_ID }).onConflictDoNothing();
  const [row] = await tx
    .select({ revision: platformBootstrap.rolesRevision })
    .from(platformBootstrap)
    .where(eq(platformBootstrap.id, BOOTSTRAP_ID))
    .for('update');
  return row?.revision ?? 0;
}

type MatrixRow = { roleId: string; permissionId: string; scope: string };

export function toSummary(row: {
  id: string;
  name: string;
  systemKey: RoleSummary['systemKey'];
}): RoleSummary {
  return { id: row.id, name: row.name, systemKey: row.systemKey };
}

function toGrant(row: MatrixRow): PermissionGrant {
  return {
    permissionId: row.permissionId as PermissionId,
    scope: row.scope as AccessScope,
  };
}

async function loadRoles(db: DbHandle): Promise<Role[]> {
  const [roleRows, grantRows] = await Promise.all([
    db.select().from(roles).orderBy(asc(roles.createdAt), asc(roles.id)),
    db
      .select({
        roleId: rolePermissions.roleId,
        permissionId: rolePermissions.permissionId,
        scope: rolePermissions.scope,
      })
      .from(rolePermissions)
      .orderBy(asc(rolePermissions.permissionId), asc(rolePermissions.scope)),
  ]);
  const grantsByRole = mapGroupBy(grantRows, (row) => row.roleId);
  return roleRows.map((row) => ({
    ...toSummary(row),
    grants: (grantsByRole.get(row.id) ?? []).map(toGrant),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export async function getUserAccess(
  db: DbHandle,
  businessId: string,
): Promise<{ roles: RoleSummary[]; grants: PermissionGrant[] }> {
  const rows = await db
    .select({
      roleId: roles.id,
      name: roles.name,
      systemKey: roles.systemKey,
      permissionId: rolePermissions.permissionId,
      scope: rolePermissions.scope,
    })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .leftJoin(rolePermissions, eq(rolePermissions.roleId, roles.id))
    .where(eq(userRoles.businessId, businessId))
    .orderBy(asc(roles.createdAt), asc(roles.id));

  const roleMap = new Map<string, RoleSummary>();
  const grantMap = new Map<string, PermissionGrant>();
  for (const row of rows) {
    if (!roleMap.has(row.roleId)) {
      roleMap.set(row.roleId, { id: row.roleId, name: row.name, systemKey: row.systemKey ?? null });
    }
    if (row.permissionId !== null && row.scope !== null) {
      const grant = toGrant(row as MatrixRow);
      grantMap.set(`${grant.permissionId}\u0000${grant.scope}`, grant);
    }
  }
  return { roles: [...roleMap.values()], grants: [...grantMap.values()] };
}

export function roleExists(db: DbHandle, roleId: string): Promise<boolean> {
  return existsWhere(db, roles, eq(roles.id, roleId));
}

export async function getRoleMatrix(db: DbHandle): Promise<RoleMatrix> {
  const [bootstrap] = await db
    .select({ revision: platformBootstrap.rolesRevision })
    .from(platformBootstrap)
    .where(eq(platformBootstrap.id, BOOTSTRAP_ID))
    .limit(1);
  return { revision: bootstrap?.revision ?? 0, roles: await loadRoles(db) };
}

function replaceGrants(tx: Transaction, roleId: string, grants: readonly PermissionGrant[]) {
  return replaceChildren(
    tx,
    rolePermissions,
    rolePermissions.roleId,
    roleId,
    grants.map((grant) => ({ roleId, permissionId: grant.permissionId, scope: grant.scope })),
  );
}

async function activeAdminCount(db: DbHandle, extra?: SQL): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .innerJoin(authUsers, eq(authUsers.businessId, userRoles.businessId))
    .where(and(eq(roles.systemKey, 'admin'), eq(authUsers.disabled, false), extra));
  return row?.total ?? 0;
}

async function assertActiveAdminRemains(tx: Transaction) {
  const [accounts] = await tx.select({ total: count() }).from(authUsers);
  if ((accounts?.total ?? 0) > 0 && (await activeAdminCount(tx)) === 0) {
    fail('CONFLICT', '至少需要一个启用中的平台管理员');
  }
}

export async function replaceRoleMatrix(db: DbHandle, input: RoleMatrixInput): Promise<RoleMatrix> {
  return db.transaction(async (tx) => {
    const revision = await lockAdminMutation(tx);
    if (input.expectedRevision !== revision) {
      fail('CONFLICT', '角色矩阵已被其他修改更新，请刷新后重试');
    }

    const existing = await loadRoles(tx);
    const byId = new Map(existing.map((role) => [role.id, role]));
    const inputIds = new Set(input.roles.flatMap((role) => (role.id ? [role.id] : [])));
    const names = new Set<string>();
    for (const role of input.roles) {
      if (names.has(role.name)) fail('INVALID_INPUT', `角色名称 ${role.name} 重复`);
      names.add(role.name);
      if (role.id !== undefined && !byId.has(role.id)) {
        fail('INVALID_INPUT', `角色 ${role.id} 不存在`);
      }
    }

    const admin = existing.find((role) => role.systemKey === 'admin');
    const keep = new Set(inputIds);
    if (admin) keep.add(admin.id);

    for (const role of existing) {
      if (!keep.has(role.id) && role.systemKey !== 'admin') {
        await tx.delete(roles).where(eq(roles.id, role.id));
      }
    }

    const pending = input.roles.flatMap((role) => {
      const current = role.id === undefined ? undefined : byId.get(role.id);
      return current && current.name !== role.name ? [current] : [];
    });
    if (pending.length > 0) {
      const used = new Set(input.roles.map((role) => role.name));
      for (const role of existing) {
        if (keep.has(role.id)) used.add(role.name);
      }
      for (const current of pending) {
        const base = `__pending_${current.id}`;
        let name = base;
        for (let suffix = 1; used.has(name); suffix += 1) name = `${base}_${suffix}`;
        used.add(name);
        await tx.update(roles).set({ name }).where(eq(roles.id, current.id));
      }
    }

    const now = new Date();
    for (const role of input.roles) {
      const current = role.id === undefined ? undefined : byId.get(role.id);
      if (current?.systemKey === 'admin') {
        await tx
          .update(roles)
          .set({ name: role.name, updatedAt: now })
          .where(eq(roles.id, current.id));
        continue;
      }
      const message = validateGrants(role.grants);
      if (message) fail('INVALID_INPUT', message);
      if (current) {
        await tx
          .update(roles)
          .set({ name: role.name, updatedAt: now })
          .where(eq(roles.id, current.id));
        await replaceGrants(tx, current.id, role.grants);
      } else {
        const id = newId('role');
        await tx.insert(roles).values({ id, name: role.name, createdAt: now, updatedAt: now });
        await replaceGrants(tx, id, role.grants);
      }
    }

    await assertActiveAdminRemains(tx);
    await tx
      .update(platformBootstrap)
      .set({ rolesRevision: revision + 1 })
      .where(eq(platformBootstrap.id, BOOTSTRAP_ID));
    return { revision: revision + 1, roles: await loadRoles(tx) };
  });
}

export async function assertCanRemoveActiveAdmin(
  tx: Transaction,
  businessId: string,
): Promise<void> {
  if (
    (await activeAdminCount(tx, eq(userRoles.businessId, businessId))) > 0 &&
    (await activeAdminCount(tx, ne(userRoles.businessId, businessId))) === 0
  ) {
    fail('CONFLICT', '至少需要一个启用中的平台管理员');
  }
}

export async function assertRoleIdsExist(
  db: DbHandle,
  roleIds: readonly string[],
): Promise<string[]> {
  const unique = [...new Set(roleIds)];
  if (unique.length === 0) return unique;
  const rows = await db.select({ id: roles.id }).from(roles).where(inArray(roles.id, unique));
  if (rows.length !== unique.length) fail('INVALID_INPUT', ROLE_IDS_MISSING_MESSAGE);
  return unique;
}

export async function setUserRoles(
  db: DbHandle,
  businessId: string,
  roleIds: string[],
): Promise<void> {
  return db.transaction(async (tx) => {
    await lockAdminMutation(tx);
    const unique = await assertRoleIdsExist(tx, roleIds);
    const [admin] = await tx
      .select({ id: roles.id })
      .from(roles)
      .where(eq(roles.systemKey, 'admin'))
      .limit(1);
    if (admin && !unique.includes(admin.id)) {
      await assertCanRemoveActiveAdmin(tx, businessId);
    }
    await replaceChildren(
      tx,
      userRoles,
      userRoles.businessId,
      businessId,
      unique.map((roleId) => ({ businessId, roleId })),
    );
  });
}
