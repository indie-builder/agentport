import { AppError, fail } from '@agentport/core';
import {
  type AccessFilter,
  type AccessScope,
  type AgentMember,
  type PermissionGrant,
  type PermissionId,
  type ResourceAccessFilter,
  type ResourceAccessLevel,
  type ResourceKind,
  ROLE_IDS_MISSING_MESSAGE,
  type Role,
  type RoleMatrix,
  type RoleMatrixInput,
  type RoleSummary,
  validateGrants,
} from '@agentport/shared';
import {
  type AnyColumn,
  and,
  asc,
  count,
  eq,
  inArray,
  ne,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import type { DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as s from '../schema.js';
import * as c from './crud.js';

export const BOOTSTRAP_ID = 'initial';

export const identityIds = sql`
  select ${s.authUsers.businessId} as business_id from ${s.authUsers}
  union select ${s.userRoles.businessId} from ${s.userRoles}
  union select ${s.agents.createdBy} from ${s.agents}
  union select ${s.agents.ownerBusinessId} from ${s.agents}
  union select ${s.agentMembers.businessId} from ${s.agentMembers}
  union select ${s.conversations.createdBy} from ${s.conversations} where ${s.conversations.createdBy} is not null
  union select ${s.messages.senderBusinessId} from ${s.messages} where ${s.messages.senderBusinessId} is not null
  union select ${s.agentRuns.initiatedBy} from ${s.agentRuns} where ${s.agentRuns.initiatedBy} is not null
  union select ${s.agentSchedules.createdBy} from ${s.agentSchedules}
  union select ${s.agentSchedules.executeAsBusinessId} from ${s.agentSchedules}
  union select ${s.evalCases.createdBy} from ${s.evalCases}
  union select ${s.evalRuns.createdBy} from ${s.evalRuns}
  union select ${s.userPreferences.businessId} from ${s.userPreferences}
  union select ${s.memoryReviews.businessId} from ${s.memoryReviews}
  union select ${s.memoryChanges.businessId} from ${s.memoryChanges}
  union select ${s.knowledgeBases.ownerBusinessId} from ${s.knowledgeBases} where ${s.knowledgeBases.ownerBusinessId} is not null
  union select ${s.dataDomains.ownerBusinessId} from ${s.dataDomains} where ${s.dataDomains.ownerBusinessId} is not null
  union select ${s.skills.ownerBusinessId} from ${s.skills} where ${s.skills.ownerBusinessId} is not null
  union select ${s.servers.ownerBusinessId} from ${s.servers} where ${s.servers.ownerBusinessId} is not null
  union select ${s.plugins.ownerBusinessId} from ${s.plugins} where ${s.plugins.ownerBusinessId} is not null
  union select ${s.runtimeEnvironments.ownerBusinessId} from ${s.runtimeEnvironments} where ${s.runtimeEnvironments.ownerBusinessId} is not null
  union select ${s.resourceGrants.businessId} from ${s.resourceGrants} where ${s.resourceGrants.businessId} is not null
  union select ${s.departmentMembers.businessId} from ${s.departmentMembers} where ${s.departmentMembers.businessId} is not null
`;

export async function hasBusinessHistory(db: DbHandle, businessId: string) {
  const result = await db.execute<{ exists: boolean }>(
    sql`select exists(select 1 from (${identityIds}) ids where ids.business_id = ${businessId}) as "exists"`,
  );
  return result[0]?.exists === true;
}

export async function lockAdminMutation(tx: Transaction) {
  await tx.insert(s.platformBootstrap).values({ id: BOOTSTRAP_ID }).onConflictDoNothing();
  const [row] = await tx
    .select({ revision: s.platformBootstrap.rolesRevision })
    .from(s.platformBootstrap)
    .where(eq(s.platformBootstrap.id, BOOTSTRAP_ID))
    .for('update');
  return row?.revision ?? 0;
}

type MatrixRow = { roleId: string; permissionId: string; scope: string };
export const toSummary = (row: {
  id: string;
  name: string;
  systemKey: RoleSummary['systemKey'];
}): RoleSummary => ({
  id: row.id,
  name: row.name,
  systemKey: row.systemKey,
});
const toGrant = (row: MatrixRow): PermissionGrant => ({
  permissionId: row.permissionId as PermissionId,
  scope: row.scope as AccessScope,
});

async function loadRoles(db: DbHandle): Promise<Role[]> {
  const [roleRows, grantRows] = await Promise.all([
    c.listWhere(db, s.roles, undefined, asc(s.roles.createdAt), asc(s.roles.id)),
    db
      .select({
        roleId: s.rolePermissions.roleId,
        permissionId: s.rolePermissions.permissionId,
        scope: s.rolePermissions.scope,
      })
      .from(s.rolePermissions)
      .orderBy(asc(s.rolePermissions.permissionId), asc(s.rolePermissions.scope)),
  ]);
  const grantsByRole = c.mapGroupBy(grantRows, (row) => row.roleId);
  return roleRows.map((row) => ({
    ...toSummary(row),
    grants: (grantsByRole.get(row.id) ?? []).map(toGrant),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export async function getUserAccess(db: DbHandle, businessId: string) {
  const rows = await db
    .select({
      roleId: s.roles.id,
      name: s.roles.name,
      systemKey: s.roles.systemKey,
      permissionId: s.rolePermissions.permissionId,
      scope: s.rolePermissions.scope,
    })
    .from(s.userRoles)
    .innerJoin(s.roles, eq(s.roles.id, s.userRoles.roleId))
    .leftJoin(s.rolePermissions, eq(s.rolePermissions.roleId, s.roles.id))
    .where(eq(s.userRoles.businessId, businessId))
    .orderBy(asc(s.roles.createdAt), asc(s.roles.id));
  const roleMap = new Map<string, RoleSummary>();
  const grantMap = new Map<string, PermissionGrant>();
  for (const row of rows) {
    if (!roleMap.has(row.roleId))
      roleMap.set(row.roleId, { id: row.roleId, name: row.name, systemKey: row.systemKey ?? null });
    if (row.permissionId !== null && row.scope !== null) {
      const grant = toGrant(row as MatrixRow);
      grantMap.set(`${grant.permissionId}\u0000${grant.scope}`, grant);
    }
  }
  return { roles: [...roleMap.values()], grants: [...grantMap.values()] };
}

export const roleExists = (db: DbHandle, roleId: string) =>
  c.existsWhere(db, s.roles, eq(s.roles.id, roleId));

export async function getRoleMatrix(db: DbHandle): Promise<RoleMatrix> {
  const revision = await c.pickVal(
    db,
    s.platformBootstrap,
    s.platformBootstrap.rolesRevision,
    eq(s.platformBootstrap.id, BOOTSTRAP_ID),
  );
  return { revision: revision ?? 0, roles: await loadRoles(db) };
}

const replaceGrants = (tx: Transaction, roleId: string, grants: readonly PermissionGrant[]) =>
  c.replaceChildren(
    tx,
    s.rolePermissions,
    s.rolePermissions.roleId,
    roleId,
    grants.map((g) => ({ roleId, permissionId: g.permissionId, scope: g.scope })),
  );

async function activeAdminCount(db: DbHandle, extra?: SQL) {
  const [row] = await db
    .select({ total: count() })
    .from(s.userRoles)
    .innerJoin(s.roles, eq(s.roles.id, s.userRoles.roleId))
    .innerJoin(s.authUsers, eq(s.authUsers.businessId, s.userRoles.businessId))
    .where(and(eq(s.roles.systemKey, 'admin'), eq(s.authUsers.disabled, false), extra));
  return row?.total ?? 0;
}

export const replaceRoleMatrix = (db: DbHandle, input: RoleMatrixInput): Promise<RoleMatrix> =>
  db.transaction(async (tx) => {
    const revision = await lockAdminMutation(tx);
    if (input.expectedRevision !== revision)
      fail('CONFLICT', '角色矩阵已被其他修改更新，请刷新后重试');
    const existing = await loadRoles(tx);
    const byId = new Map(existing.map((role) => [role.id, role]));
    const names = new Set<string>();
    for (const role of input.roles) {
      if (names.has(role.name)) fail('INVALID_INPUT', `角色名称 ${role.name} 重复`);
      names.add(role.name);
      if (role.id !== undefined && !byId.has(role.id))
        fail('INVALID_INPUT', `角色 ${role.id} 不存在`);
    }
    const keep = new Set(input.roles.flatMap((role) => (role.id ? [role.id] : [])));
    const admin = existing.find((role) => role.systemKey === 'admin');
    if (admin) keep.add(admin.id);
    for (const role of existing) {
      if (!keep.has(role.id) && role.systemKey !== 'admin')
        await c.deleteById(tx, s.roles, role.id);
    }
    const pending = input.roles.flatMap((role) => {
      const current = role.id === undefined ? undefined : byId.get(role.id);
      return current && current.name !== role.name ? [current] : [];
    });
    if (pending.length > 0) {
      const used = new Set([
        ...input.roles.map((r) => r.name),
        ...existing.filter((r) => keep.has(r.id)).map((r) => r.name),
      ]);
      for (const current of pending) {
        const base = `__pending_${current.id}`;
        let name = base;
        for (let suffix = 1; used.has(name); suffix += 1) name = `${base}_${suffix}`;
        used.add(name);
        await c.updateById(tx, s.roles, current.id, { name });
      }
    }
    const now = new Date();
    for (const role of input.roles) {
      const current = role.id === undefined ? undefined : byId.get(role.id);
      if (current?.systemKey === 'admin') {
        await c.updateById(tx, s.roles, current.id, { name: role.name, updatedAt: now });
        continue;
      }
      const message = validateGrants(role.grants);
      if (message) fail('INVALID_INPUT', message);
      if (current) {
        await c.updateById(tx, s.roles, current.id, { name: role.name, updatedAt: now });
        await replaceGrants(tx, current.id, role.grants);
      } else {
        const id = newId('role');
        await tx.insert(s.roles).values({ id, name: role.name, createdAt: now, updatedAt: now });
        await replaceGrants(tx, id, role.grants);
      }
    }
    if ((await c.countWhere(tx, s.authUsers)) > 0 && (await activeAdminCount(tx)) === 0)
      fail('CONFLICT', '至少需要一个启用中的平台管理员');
    await c.updateById(tx, s.platformBootstrap, BOOTSTRAP_ID, { rolesRevision: revision + 1 });
    return { revision: revision + 1, roles: await loadRoles(tx) };
  });

export async function assertCanRemoveActiveAdmin(tx: Transaction, businessId: string) {
  if (
    (await activeAdminCount(tx, eq(s.userRoles.businessId, businessId))) > 0 &&
    (await activeAdminCount(tx, ne(s.userRoles.businessId, businessId))) === 0
  ) {
    fail('CONFLICT', '至少需要一个启用中的平台管理员');
  }
}

export async function assertRoleIdsExist(db: DbHandle, roleIds: readonly string[]) {
  const unique = [...new Set(roleIds)];
  if (unique.length === 0) return unique;
  const rows = await db.select({ id: s.roles.id }).from(s.roles).where(inArray(s.roles.id, unique));
  if (rows.length !== unique.length) fail('INVALID_INPUT', ROLE_IDS_MISSING_MESSAGE);
  return unique;
}

export const setUserRoles = (db: DbHandle, businessId: string, roleIds: string[]) =>
  db.transaction(async (tx) => {
    await lockAdminMutation(tx);
    const unique = await assertRoleIdsExist(tx, roleIds);
    const adminId = await c.pickVal(tx, s.roles, s.roles.id, eq(s.roles.systemKey, 'admin'));
    if (adminId !== null && !unique.includes(adminId))
      await assertCanRemoveActiveAdmin(tx, businessId);
    await c.replaceChildren(
      tx,
      s.userRoles,
      s.userRoles.businessId,
      businessId,
      unique.map((roleId) => ({ businessId, roleId })),
    );
  });

export const getResourceGrant = (
  db: DbHandle,
  kind: ResourceKind,
  resourceId: string,
  businessId: string,
) =>
  c.pickOne(
    db,
    s.resourceGrants,
    { canUse: s.resourceGrants.canUse, canManage: s.resourceGrants.canManage },
    and(
      eq(s.resourceGrants.resourceKind, kind),
      eq(s.resourceGrants.resourceId, resourceId),
      eq(s.resourceGrants.businessId, businessId),
    ),
  );

export async function listResourceGrantIds(
  db: DbHandle,
  kind: ResourceKind,
  businessId: string,
  level: ResourceAccessLevel,
) {
  return (
    await db
      .select({ id: s.resourceGrants.resourceId })
      .from(s.resourceGrants)
      .where(
        and(
          eq(s.resourceGrants.resourceKind, kind),
          eq(s.resourceGrants.businessId, businessId),
          level === 'manage'
            ? eq(s.resourceGrants.canManage, true)
            : sql`(${s.resourceGrants.canUse} or ${s.resourceGrants.canManage})`,
        ),
      )
  ).map((row) => row.id);
}

export function resourceScopeWhere(
  access: ResourceAccessFilter,
  idColumn: SQLWrapper,
  ownerColumn: SQLWrapper,
): SQL | undefined {
  if (access.platform) return undefined;
  const visible: SQL[] = [];
  if (access.own) visible.push(sql`${ownerColumn} = ${access.businessId}`);
  if (access.grantedIds.length > 0) visible.push(inArray(idColumn, [...access.grantedIds]));
  return visible.length === 0 ? sql`false` : sql`(${sql.join(visible, sql` or `)})`;
}

export async function getAgentRelation(db: DbHandle, agentId: string, businessId: string) {
  const {
    id,
    isDefault,
    ownerBusinessId,
    visibility,
    publishedVersion,
    enabled,
    archivedAt,
    deletedAt,
  } = s.agents;
  const agent = await c.pickOne(
    db,
    s.agents,
    {
      id,
      isDefault,
      ownerBusinessId,
      visibility,
      publishedVersion,
      enabled,
      archivedAt,
      deletedAt,
    },
    eq(id, agentId),
  );
  if (!agent)
    return {
      exists: false,
      isDefault: false,
      ownerBusinessId: null,
      canUse: false,
      canMaintain: false,
      organizationVisible: false,
      inactive: false,
    };
  const inactive = c.isAgentInactive(agent);
  const base = {
    exists: true,
    isDefault: agent.isDefault,
    ownerBusinessId: agent.ownerBusinessId,
    organizationVisible:
      agent.visibility === 'organization' &&
      agent.publishedVersion !== null &&
      agent.enabled &&
      !inactive,
    inactive,
  };
  if (agent.ownerBusinessId === businessId) return { ...base, canUse: true, canMaintain: true };
  const member = await c.pickOne(
    db,
    s.agentMembers,
    { canUse: s.agentMembers.canUse, canMaintain: s.agentMembers.canMaintain },
    and(eq(s.agentMembers.agentId, agentId), eq(s.agentMembers.businessId, businessId)),
  );
  return { ...base, canUse: member?.canUse ?? false, canMaintain: member?.canMaintain ?? false };
}

const queryMembers = (db: DbHandle) =>
  db
    .select({
      businessId: s.agentMembers.businessId,
      name: s.authUsers.name,
      userId: s.authUsers.id,
      disabled: s.authUsers.disabled,
      canUse: s.agentMembers.canUse,
      canMaintain: s.agentMembers.canMaintain,
    })
    .from(s.agentMembers)
    .leftJoin(s.authUsers, eq(s.authUsers.businessId, s.agentMembers.businessId));

const toAgentMember = (row: {
  businessId: string;
  name: string | null;
  userId: string | null;
  disabled: boolean | null;
  canUse: boolean;
  canMaintain: boolean;
}): AgentMember => ({
  businessId: row.businessId,
  name: row.name ?? row.businessId,
  accountActive: row.userId !== null && row.disabled === false,
  canUse: row.canUse,
  canMaintain: row.canMaintain,
});

export const listAgentMembers = async (db: DbHandle, agentId: string) =>
  (
    await queryMembers(db)
      .where(eq(s.agentMembers.agentId, agentId))
      .orderBy(asc(s.agentMembers.businessId))
  ).map(toAgentMember);

export const setAgentMember = (
  db: DbHandle,
  agentId: string,
  input: { businessId: string; canUse: boolean; canMaintain: boolean },
) =>
  db.transaction(async (tx) => {
    if (!input.canUse && !input.canMaintain) fail('INVALID_INPUT', '至少授予使用或维护权限');
    if (!(await c.existsWhere(tx, s.agents, eq(s.agents.id, agentId))))
      fail('NOT_FOUND', '专家不存在');
    if (!(await hasBusinessHistory(tx, input.businessId)))
      fail('INVALID_INPUT', '成员必须是已登记的业务身份');
    await tx
      .insert(s.agentMembers)
      .values({ agentId, ...input })
      .onConflictDoUpdate({
        target: [s.agentMembers.agentId, s.agentMembers.businessId],
        set: { canUse: input.canUse, canMaintain: input.canMaintain },
      });
    const [row] = await queryMembers(tx)
      .where(
        and(eq(s.agentMembers.agentId, agentId), eq(s.agentMembers.businessId, input.businessId)),
      )
      .limit(1);
    if (!row) throw new AppError('NOT_FOUND', '成员不存在');
    return toAgentMember(row);
  });

export const deleteAgentMember = (db: DbHandle, agentId: string, businessId: string) =>
  c.deleteWhere(
    db,
    s.agentMembers,
    and(eq(s.agentMembers.agentId, agentId), eq(s.agentMembers.businessId, businessId)),
  );

export const transferAgent = (db: DbHandle, agentId: string, ownerBusinessId: string) =>
  c.updateAny(db, s.agents, eq(s.agents.id, agentId), { ownerBusinessId, updatedAt: new Date() });

export function ownerScopeWhere(column: AnyColumn, access: AccessFilter): SQL | undefined {
  if (access.scopes.includes('platform')) return undefined;
  return access.scopes.includes('own_data') ? eq(column, access.businessId) : sql`false`;
}

export function maintainedAgentScopeWhere(
  access: AccessFilter,
  agentIdColumn: SQLWrapper,
): SQL | undefined {
  if (access.scopes.includes('platform')) return undefined;
  const visible: SQL[] = [];
  if (access.scopes.includes('maintained_agents')) {
    visible.push(
      sql`(exists (select 1 from ${s.agents} a where a.id = ${agentIdColumn} and a.owner_business_id = ${access.businessId}) or exists (select 1 from ${s.agentMembers} m where m.agent_id = ${agentIdColumn} and m.business_id = ${access.businessId} and m.can_maintain))`,
    );
  }
  if (access.scopes.includes('owned_agents')) {
    visible.push(
      sql`exists (select 1 from ${s.agents} a where a.id = ${agentIdColumn} and a.owner_business_id = ${access.businessId})`,
    );
  }
  return visible.length === 0 ? sql`false` : sql`(${sql.join(visible, sql` or `)})`;
}
