import { AppError, fail } from '@agentport/core';
import {
  type AccessFilter,
  type AccessScope,
  type Account,
  type AgentMember,
  DEFAULT_ROLES,
  PERMISSIONS,
  type PermissionGrant,
  type PermissionId,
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
  exists,
  inArray,
  isNull,
  ne,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { ensureDefaultAgent, isAgentInactive } from './agents.js';
import type { CursorPage } from './crud.js';
import * as C from './crud.js';
import { lockBootstrap } from './crud.js';
import { containsPattern, ilikeContains } from './like.js';

const {
  agentMembers: am,
  agents: ag,
  apiTokens: tok,
  authAccounts: aa,
  authSessions: asess,
  authUsers: au,
  platformBootstrap: pb,
  resourceGrants: rg,
  rolePermissions: rp,
  roles: ro,
  userPreferences: up,
  userRoles: ur,
  webhookEndpoints: we,
} = S;

export const BOOTSTRAP_ID = 'initial';

// ── Resource grants & SQL access scopes ───────────────────────────────────────

export const getResourceGrant = async (
  db: DbHandle,
  kind: ResourceKind,
  resourceId: string,
  businessId: string,
) =>
  C.first(
    await db
      .select({ canUse: rg.canUse, canManage: rg.canManage })
      .from(rg)
      .where(
        and(
          eq(rg.resourceKind, kind),
          eq(rg.resourceId, resourceId),
          eq(rg.businessId, businessId),
        ),
      )
      .limit(1),
  );

export async function listResourceGrantIds(
  db: DbHandle,
  kind: ResourceKind,
  businessId: string,
  level: ResourceAccessLevel,
) {
  const rows = await db
    .select({ id: rg.resourceId })
    .from(rg)
    .where(
      and(
        eq(rg.resourceKind, kind),
        eq(rg.businessId, businessId),
        level === 'manage' ? eq(rg.canManage, true) : sql`(${rg.canUse} or ${rg.canManage})`,
      ),
    );
  return rows.map((r) => r.id);
}

export { resourceScopeWhere } from './crud.js';

export function ownerScopeWhere(col: AnyColumn, access: AccessFilter): SQL | undefined {
  if (access.scopes.includes('platform')) return undefined;
  return access.scopes.includes('own_data') ? eq(col, access.businessId) : sql`false`;
}

export function maintainedAgentScopeWhere(access: AccessFilter, agentIdCol: SQLWrapper) {
  if (access.scopes.includes('platform')) return undefined;
  const v: SQL[] = [];
  if (access.scopes.includes('maintained_agents'))
    v.push(
      sql`(exists (select 1 from ${ag} a where a.id = ${agentIdCol} and a.owner_business_id = ${access.businessId})
        or exists (select 1 from ${am} m where m.agent_id = ${agentIdCol} and m.business_id = ${access.businessId} and m.can_maintain))`,
    );
  if (access.scopes.includes('owned_agents'))
    v.push(
      sql`exists (select 1 from ${ag} a where a.id = ${agentIdCol} and a.owner_business_id = ${access.businessId})`,
    );
  return v.length === 0 ? sql`false` : sql`(${sql.join(v, sql` or `)})`;
}

// ── Roles, grants & admin invariants ──────────────────────────────────────────

export async function lockAdminMutation(tx: Transaction) {
  await tx.insert(pb).values({ id: BOOTSTRAP_ID }).onConflictDoNothing();
  const [row] = await tx
    .select({ revision: pb.rolesRevision })
    .from(pb)
    .where(eq(pb.id, BOOTSTRAP_ID))
    .for('update');
  return row?.revision ?? 0;
}

const toSummary = (r: {
  id: string;
  name: string;
  systemKey: RoleSummary['systemKey'];
}): RoleSummary => ({
  id: r.id,
  name: r.name,
  systemKey: r.systemKey,
});

const toGrant = (r: { permissionId: string; scope: string }): PermissionGrant => ({
  permissionId: r.permissionId as PermissionId,
  scope: r.scope as AccessScope,
});

async function loadRoles(db: DbHandle): Promise<Role[]> {
  const [roleRows, grantRows] = await Promise.all([
    C.listRows(db, ro, { orderBy: [asc(ro.createdAt), asc(ro.id)] }),
    db
      .select({ roleId: rp.roleId, permissionId: rp.permissionId, scope: rp.scope })
      .from(rp)
      .orderBy(asc(rp.permissionId), asc(rp.scope)),
  ]);
  const byRole = Map.groupBy(grantRows, (r) => r.roleId);
  return roleRows.map((r) => ({
    ...toSummary(r),
    grants: (byRole.get(r.id) ?? []).map(toGrant),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

export async function getUserAccess(db: DbHandle, businessId: string) {
  const rows = await db
    .select({
      roleId: ro.id,
      name: ro.name,
      systemKey: ro.systemKey,
      permissionId: rp.permissionId,
      scope: rp.scope,
    })
    .from(ur)
    .innerJoin(ro, eq(ro.id, ur.roleId))
    .leftJoin(rp, eq(rp.roleId, ro.id))
    .where(eq(ur.businessId, businessId))
    .orderBy(asc(ro.createdAt), asc(ro.id));
  const roleMap = new Map<string, RoleSummary>();
  const grantMap = new Map<string, PermissionGrant>();
  for (const r of rows) {
    if (!roleMap.has(r.roleId))
      roleMap.set(r.roleId, { id: r.roleId, name: r.name, systemKey: r.systemKey ?? null });
    if (r.permissionId !== null && r.scope !== null) {
      const g = toGrant({ permissionId: r.permissionId, scope: r.scope });
      grantMap.set(`${g.permissionId}\u0000${g.scope}`, g);
    }
  }
  return { roles: [...roleMap.values()], grants: [...grantMap.values()] };
}

export async function getAgentRelation(db: DbHandle, agentId: string, businessId: string) {
  const [agent] = await db
    .select(
      C.pickCols(
        ag,
        'id',
        'isDefault',
        'ownerBusinessId',
        'visibility',
        'publishedVersion',
        'enabled',
        'archivedAt',
        'deletedAt',
      ),
    )
    .from(ag)
    .where(eq(ag.id, agentId))
    .limit(1);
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
  const inactive = isAgentInactive(agent);
  const organizationVisible =
    agent.visibility === 'organization' &&
    agent.publishedVersion !== null &&
    agent.enabled &&
    !inactive;
  const base = {
    exists: true,
    isDefault: agent.isDefault,
    ownerBusinessId: agent.ownerBusinessId,
    organizationVisible,
    inactive,
  };
  if (agent.ownerBusinessId === businessId) return { ...base, canUse: true, canMaintain: true };
  const [m] = await db
    .select({ canUse: am.canUse, canMaintain: am.canMaintain })
    .from(am)
    .where(and(eq(am.agentId, agentId), eq(am.businessId, businessId)))
    .limit(1);
  return { ...base, canUse: m?.canUse ?? false, canMaintain: m?.canMaintain ?? false };
}

export const roleExists = (db: DbHandle, roleId: string) =>
  C.existsWhere(db, ro, eq(ro.id, roleId));

export async function getRoleMatrix(db: DbHandle): Promise<RoleMatrix> {
  const [b] = await db
    .select({ revision: pb.rolesRevision })
    .from(pb)
    .where(eq(pb.id, BOOTSTRAP_ID))
    .limit(1);
  return { revision: b?.revision ?? 0, roles: await loadRoles(db) };
}

async function replaceGrants(tx: Transaction, roleId: string, grants: readonly PermissionGrant[]) {
  await tx.delete(rp).where(eq(rp.roleId, roleId));
  if (grants.length > 0)
    await tx
      .insert(rp)
      .values(grants.map((g) => ({ roleId, permissionId: g.permissionId, scope: g.scope })));
}

const activeAdminJoin = (db: DbHandle) =>
  db
    .select({ total: count() })
    .from(ur)
    .innerJoin(ro, eq(ro.id, ur.roleId))
    .innerJoin(au, eq(au.businessId, ur.businessId));

async function assertActiveAdminRemains(tx: Transaction) {
  if ((await C.countWhere(tx, au)) === 0) return;
  const [admins] = await activeAdminJoin(tx).where(
    and(eq(ro.systemKey, 'admin'), eq(au.disabled, false)),
  );
  if ((admins?.total ?? 0) === 0) fail('CONFLICT', '至少需要一个启用中的平台管理员');
}

async function assertCanRemoveActiveAdmin(tx: Transaction, businessId: string) {
  const [self] = await activeAdminJoin(tx).where(
    and(eq(ur.businessId, businessId), eq(ro.systemKey, 'admin'), eq(au.disabled, false)),
  );
  if ((self?.total ?? 0) === 0) return;
  const [others] = await activeAdminJoin(tx).where(
    and(eq(ro.systemKey, 'admin'), eq(au.disabled, false), ne(ur.businessId, businessId)),
  );
  if ((others?.total ?? 0) === 0) fail('CONFLICT', '至少需要一个启用中的平台管理员');
}

export async function assertRoleIdsExist(db: DbHandle, roleIds: readonly string[]) {
  const unique = [...new Set(roleIds)];
  if (unique.length === 0) return unique;
  const rows = await db.select({ id: ro.id }).from(ro).where(inArray(ro.id, unique));
  if (rows.length !== unique.length) fail('INVALID_INPUT', ROLE_IDS_MISSING_MESSAGE);
  return unique;
}

export function replaceRoleMatrix(db: DbHandle, input: RoleMatrixInput): Promise<RoleMatrix> {
  return db.transaction(async (tx) => {
    const revision = await lockAdminMutation(tx);
    if (input.expectedRevision !== revision)
      fail('CONFLICT', '角色矩阵已被其他修改更新，请刷新后重试');
    const existing = await loadRoles(tx);
    const byId = new Map(existing.map((r) => [r.id, r]));
    const names = new Set<string>();
    for (const r of input.roles) {
      if (names.has(r.name)) fail('INVALID_INPUT', `角色名称 ${r.name} 重复`);
      names.add(r.name);
      if (r.id !== undefined && !byId.has(r.id)) fail('INVALID_INPUT', `角色 ${r.id} 不存在`);
    }
    const admin = existing.find((r) => r.systemKey === 'admin');
    const keep = new Set([
      ...input.roles.flatMap((r) => (r.id ? [r.id] : [])),
      ...(admin ? [admin.id] : []),
    ]);
    for (const r of existing)
      if (!keep.has(r.id) && r.systemKey !== 'admin') await tx.delete(ro).where(eq(ro.id, r.id));

    const pending = input.roles.flatMap((r) => {
      const cur = r.id === undefined ? undefined : byId.get(r.id);
      return cur && cur.name !== r.name ? [cur] : [];
    });
    if (pending.length > 0) {
      const used = new Set([
        ...input.roles.map((r) => r.name),
        ...existing.filter((r) => keep.has(r.id)).map((r) => r.name),
      ]);
      for (const cur of pending) {
        let name = `__pending_${cur.id}`;
        for (let n = 1; used.has(name); n += 1) name = `__pending_${cur.id}_${n}`;
        used.add(name);
        await tx.update(ro).set({ name }).where(eq(ro.id, cur.id));
      }
    }
    const now = new Date();
    for (const r of input.roles) {
      const cur = r.id === undefined ? undefined : byId.get(r.id);
      if (cur?.systemKey === 'admin') {
        await tx.update(ro).set({ name: r.name, updatedAt: now }).where(eq(ro.id, cur.id));
        continue;
      }
      const msg = validateGrants(r.grants);
      if (msg) fail('INVALID_INPUT', msg);
      const id = cur ? cur.id : newId('role');
      if (cur) await tx.update(ro).set({ name: r.name, updatedAt: now }).where(eq(ro.id, id));
      else await tx.insert(ro).values({ id, name: r.name, createdAt: now, updatedAt: now });
      await replaceGrants(tx, id, r.grants);
    }
    await assertActiveAdminRemains(tx);
    await tx
      .update(pb)
      .set({ rolesRevision: revision + 1 })
      .where(eq(pb.id, BOOTSTRAP_ID));
    return { revision: revision + 1, roles: await loadRoles(tx) };
  });
}

export function setUserRoles(db: DbHandle, businessId: string, roleIds: string[]) {
  return db.transaction(async (tx) => {
    await lockAdminMutation(tx);
    const unique = await assertRoleIdsExist(tx, roleIds);
    const [admin] = await tx
      .select({ id: ro.id })
      .from(ro)
      .where(eq(ro.systemKey, 'admin'))
      .limit(1);
    if (admin && !unique.includes(admin.id)) await assertCanRemoveActiveAdmin(tx, businessId);
    await tx.delete(ur).where(eq(ur.businessId, businessId));
    if (unique.length > 0)
      await tx.insert(ur).values(unique.map((roleId) => ({ businessId, roleId })));
  });
}

// ── Agent members & transfer ──────────────────────────────────────────────────

const memberCols = {
  businessId: am.businessId,
  name: au.name,
  userId: au.id,
  disabled: au.disabled,
  canUse: am.canUse,
  canMaintain: am.canMaintain,
};
const toMember = (r: {
  businessId: string;
  name: string | null;
  userId: string | null;
  disabled: boolean | null;
  canUse: boolean;
  canMaintain: boolean;
}): AgentMember => ({
  businessId: r.businessId,
  name: r.name ?? r.businessId,
  accountActive: r.userId !== null && r.disabled === false,
  canUse: r.canUse,
  canMaintain: r.canMaintain,
});

export async function listAgentMembers(db: DbHandle, agentId: string) {
  return (
    await db
      .select(memberCols)
      .from(am)
      .leftJoin(au, eq(au.businessId, am.businessId))
      .where(eq(am.agentId, agentId))
      .orderBy(asc(am.businessId))
  ).map(toMember);
}

export function setAgentMember(
  db: DbHandle,
  agentId: string,
  i: { businessId: string; canUse: boolean; canMaintain: boolean },
) {
  return db.transaction(async (tx) => {
    if (!i.canUse && !i.canMaintain) fail('INVALID_INPUT', '至少授予使用或维护权限');
    if (!(await C.existsWhere(tx, ag, eq(ag.id, agentId)))) fail('NOT_FOUND', '专家不存在');
    if (!(await hasBusinessHistory(tx, i.businessId)))
      fail('INVALID_INPUT', '成员必须是已登记的业务身份');
    await tx
      .insert(am)
      .values({ agentId, ...i })
      .onConflictDoUpdate({
        target: [am.agentId, am.businessId],
        set: { canUse: i.canUse, canMaintain: i.canMaintain },
      });
    const [row] = await tx
      .select(memberCols)
      .from(am)
      .leftJoin(au, eq(au.businessId, am.businessId))
      .where(and(eq(am.agentId, agentId), eq(am.businessId, i.businessId)))
      .limit(1);
    if (!row) throw new AppError('NOT_FOUND', '成员不存在');
    return toMember(row);
  });
}

export const deleteAgentMember = (db: DbHandle, agentId: string, businessId: string) =>
  C.deleteWhere(db, am, eq(am.agentId, agentId), eq(am.businessId, businessId));

export const transferAgent = (db: DbHandle, agentId: string, ownerBusinessId: string) =>
  C.updateExists(db, ag, { ownerBusinessId, updatedAt: new Date() }, eq(ag.id, agentId));

// ── Business identities ───────────────────────────────────────────────────────

const identityIds = sql`
  select ${au.businessId} as business_id from ${au}
  union select ${ur.businessId} from ${ur}
  union select ${ag.createdBy} from ${ag}
  union select ${ag.ownerBusinessId} from ${ag}
  union select ${am.businessId} from ${am}
  union select ${S.conversations.createdBy} from ${S.conversations} where ${S.conversations.createdBy} is not null
  union select ${S.messages.senderBusinessId} from ${S.messages} where ${S.messages.senderBusinessId} is not null
  union select ${S.agentRuns.initiatedBy} from ${S.agentRuns} where ${S.agentRuns.initiatedBy} is not null
  union select ${S.agentSchedules.createdBy} from ${S.agentSchedules}
  union select ${S.agentSchedules.executeAsBusinessId} from ${S.agentSchedules}
  union select ${S.evalCases.createdBy} from ${S.evalCases}
  union select ${S.evalRuns.createdBy} from ${S.evalRuns}
  union select ${up.businessId} from ${up}
  union select ${S.memoryReviews.businessId} from ${S.memoryReviews}
  union select ${S.memoryChanges.businessId} from ${S.memoryChanges}
  union select ${S.knowledgeBases.ownerBusinessId} from ${S.knowledgeBases} where ${S.knowledgeBases.ownerBusinessId} is not null
  union select ${S.dataDomains.ownerBusinessId} from ${S.dataDomains} where ${S.dataDomains.ownerBusinessId} is not null
  union select ${S.skills.ownerBusinessId} from ${S.skills} where ${S.skills.ownerBusinessId} is not null
  union select ${S.servers.ownerBusinessId} from ${S.servers} where ${S.servers.ownerBusinessId} is not null
  union select ${S.plugins.ownerBusinessId} from ${S.plugins} where ${S.plugins.ownerBusinessId} is not null
  union select ${S.runtimeEnvironments.ownerBusinessId} from ${S.runtimeEnvironments} where ${S.runtimeEnvironments.ownerBusinessId} is not null
  union select ${rg.businessId} from ${rg} where ${rg.businessId} is not null
  union select ${S.departmentMembers.businessId} from ${S.departmentMembers} where ${S.departmentMembers.businessId} is not null
`;

const idSearchFilter = (q?: string) =>
  q
    ? sql`(ids.business_id ilike ${containsPattern(q)} or coalesce(u.name, '') ilike ${containsPattern(q)})`
    : undefined;

const sqlWhere = (conds: (SQL | undefined)[]) => {
  const a = conds.filter((c): c is SQL => c !== undefined);
  return a.length === 0 ? sql`` : sql`where ${sql.join(a, sql` and `)}`;
};

type IdentitySummary = { businessId: string; name: string; accountActive: boolean };

export async function hasBusinessHistory(db: DbHandle, businessId: string) {
  const [r] = await db.execute<{ exists: boolean }>(
    sql`select exists(select 1 from (${identityIds}) ids where ids.business_id = ${businessId}) as "exists"`,
  );
  return r?.exists === true;
}

export async function listIdentities(
  db: DbHandle,
  i: { q?: string; limit: number; offset: number },
) {
  const f = idSearchFilter(i.q);
  const [items, total] = await Promise.all([
    db.execute<IdentitySummary & Record<string, unknown>>(sql`
      select ids.business_id as "businessId", coalesce(u.name, ids.business_id) as name, (u.id is not null and u.disabled = false) as "accountActive"
      from (${identityIds}) ids left join ${au} u on u.business_id = ids.business_id ${sqlWhere([f])}
      order by ids.business_id asc limit ${i.limit} offset ${i.offset}
    `),
    db.execute<{ total: number }>(
      sql`select count(*)::int as total from (${identityIds}) ids left join ${au} u on u.business_id = ids.business_id ${sqlWhere([f])}`,
    ),
  ]);
  return { items: items as IdentitySummary[], total: total[0]?.total ?? 0 };
}

export async function listIdentityPage(
  db: DbHandle,
  i: { q?: string | undefined; cursor?: string | undefined; limit: number },
): Promise<CursorPage<IdentitySummary> | null> {
  const f = idSearchFilter(i.q);
  if (i.cursor?.includes('\u0000')) return null;
  if (i.cursor !== undefined) {
    const [anchor] = await db.execute<{ businessId: string }>(sql`
      select ids.business_id as "businessId" from (${identityIds}) ids left join ${au} u on u.business_id = ids.business_id
      ${sqlWhere([sql`ids.business_id = ${i.cursor}`, f])} limit 1
    `);
    if (!anchor) return null;
  }
  const rows = (await db.execute<IdentitySummary & Record<string, unknown>>(sql`
    select ids.business_id as "businessId", coalesce(u.name, ids.business_id) as name, (u.id is not null and u.disabled = false) as "accountActive"
    from (${identityIds}) ids left join ${au} u on u.business_id = ids.business_id
    ${sqlWhere([i.cursor !== undefined ? sql`ids.business_id > ${i.cursor}` : undefined, f])}
    order by ids.business_id asc limit ${i.limit + 1}
  `)) as IdentitySummary[];
  const items = rows.slice(0, i.limit);
  return { items, nextCursor: rows.length > i.limit ? (items.at(-1)?.businessId ?? null) : null };
}

// ── Accounts ──────────────────────────────────────────────────────────────────

async function rolesFor(db: DbHandle, businessIds: string[]) {
  if (businessIds.length === 0) return new Map<string, RoleSummary[]>();
  const rows = await db
    .select({ businessId: ur.businessId, id: ro.id, name: ro.name, systemKey: ro.systemKey })
    .from(ur)
    .innerJoin(ro, eq(ro.id, ur.roleId))
    .where(inArray(ur.businessId, businessIds))
    .orderBy(asc(ro.createdAt), asc(ro.id));
  const map = new Map<string, RoleSummary[]>();
  for (const r of rows) {
    const l = map.get(r.businessId);
    if (l) l.push(toSummary(r));
    else map.set(r.businessId, [toSummary(r)]);
  }
  return map;
}

const toAccount = (r: typeof au.$inferSelect, roleList: RoleSummary[]): Account => ({
  businessId: r.businessId,
  username: r.username ?? '',
  name: r.name,
  status: r.disabled ? 'disabled' : 'active',
  roles: roleList,
  createdAt: r.createdAt.toISOString(),
});

const getAccountRow = (db: DbHandle, businessId: string) =>
  C.getOne(db, au, eq(au.businessId, businessId));
const accountFromRow = async (db: DbHandle, row: typeof au.$inferSelect) =>
  toAccount(row, (await rolesFor(db, [row.businessId])).get(row.businessId) ?? []);

export const getAuthUserForPrincipal = async (db: DbHandle, businessId: string) =>
  C.first(
    await db
      .select(C.pickCols(au, 'id', 'businessId', 'username', 'name', 'disabled'))
      .from(au)
      .where(eq(au.businessId, businessId))
      .limit(1),
  );

export async function listAccounts(
  db: DbHandle,
  i: { q?: string; status?: Account['status']; roleId?: string; limit: number; offset: number },
) {
  const where = C.whereAnd(
    i.q
      ? or(
          ilikeContains(au.businessId, i.q),
          ilikeContains(au.username, i.q),
          ilikeContains(au.name, i.q),
        )
      : undefined,
    i.status !== undefined ? eq(au.disabled, i.status === 'disabled') : undefined,
    i.roleId !== undefined
      ? exists(
          db
            .select({ one: sql`1` })
            .from(ur)
            .where(and(eq(ur.businessId, au.businessId), eq(ur.roleId, i.roleId))),
        )
      : undefined,
  );
  const [rows, total] = await Promise.all([
    db.select().from(au).where(where).orderBy(asc(au.businessId)).limit(i.limit).offset(i.offset),
    C.countWhere(db, au, where),
  ]);
  const byBiz = await rolesFor(
    db,
    rows.map((r) => r.businessId),
  );
  return { items: rows.map((r) => toAccount(r, byBiz.get(r.businessId) ?? [])), total };
}

export async function getIdentity(db: DbHandle, businessId: string) {
  const r = await getAccountRow(db, businessId);
  if (r) return { businessId: r.businessId, name: r.name, accountActive: !r.disabled };
  return (await hasBusinessHistory(db, businessId))
    ? { businessId, name: businessId, accountActive: false }
    : null;
}

async function insertCredentialUser(
  tx: Transaction,
  i: { name: string; username: string; businessId: string; password: string },
) {
  const now = new Date();
  const id = crypto.randomUUID();
  await tx.insert(au).values({
    id,
    name: i.name,
    email: `${id}@agentport.invalid`,
    emailVerified: true,
    username: i.username,
    businessId: i.businessId,
    disabled: false,
    createdAt: now,
    updatedAt: now,
  });
  await tx.insert(aa).values({
    id: crypto.randomUUID(),
    accountId: id,
    providerId: 'credential',
    userId: id,
    password: i.password,
    createdAt: now,
    updatedAt: now,
  });
}

export function createAccount(
  db: DbHandle,
  i: {
    businessId: string;
    username: string;
    name: string;
    passwordHash: string;
    restore: boolean;
    roleIds?: string[];
  },
) {
  return db.transaction(async (tx) => {
    if (await getAccountRow(tx, i.businessId)) fail('CONFLICT', '该业务 ID 已有账户');
    if (await C.existsWhere(tx, au, eq(au.username, i.username))) fail('CONFLICT', '用户名已存在');
    const history = await hasBusinessHistory(tx, i.businessId);
    if (history && !i.restore)
      fail('CONFLICT', '该业务 ID 有历史记录，确认恢复原身份后才能重建账户');
    if (!history && i.restore) fail('CONFLICT', '该业务 ID 没有可恢复的历史记录');
    await insertCredentialUser(tx, {
      name: i.name,
      username: i.username,
      businessId: i.businessId,
      password: i.passwordHash,
    });
    if (i.roleIds !== undefined) {
      const unique = await assertRoleIdsExist(tx, i.roleIds);
      await tx.delete(ur).where(eq(ur.businessId, i.businessId));
      if (unique.length > 0)
        await tx.insert(ur).values(unique.map((roleId) => ({ businessId: i.businessId, roleId })));
    } else if (!history) {
      const [def] = await tx
        .select({ id: ro.id })
        .from(ro)
        .where(eq(ro.systemKey, 'user'))
        .limit(1);
      if (!def) fail('CONFLICT', '默认用户角色尚未初始化');
      await tx.insert(ur).values({ businessId: i.businessId, roleId: def.id });
    }
    const row = await getAccountRow(tx, i.businessId);
    if (!row) throw new AppError('INTERNAL_ERROR', 'account insert returned no row');
    return accountFromRow(tx, row);
  });
}

export async function updateAccount(
  db: DbHandle,
  businessId: string,
  i: { username?: string; name?: string },
) {
  const row = await getAccountRow(db, businessId);
  if (!row) return null;
  if (
    i.username !== undefined &&
    i.username !== row.username &&
    (await C.existsWhere(db, au, eq(au.username, i.username), ne(au.id, row.id)))
  )
    fail('CONFLICT', '用户名已存在');
  const updated = await C.updateById(db, au, row.id, C.patchFields(i, { updatedAt: new Date() }));
  return updated && accountFromRow(db, updated);
}

export const revokeAuthUserSessions = async (db: DbHandle, authUserId: string) => {
  await db.delete(asess).where(eq(asess.userId, authUserId));
};

export function setAccountStatus(db: DbHandle, businessId: string, status: Account['status']) {
  return db.transaction(async (tx) => {
    const disabling = status === 'disabled';
    if (disabling) await lockAdminMutation(tx);
    const row = await getAccountRow(tx, businessId);
    if (!row) return null;
    if (disabling && !row.disabled) await assertCanRemoveActiveAdmin(tx, businessId);
    const updated = await C.updateById(tx, au, row.id, {
      disabled: disabling,
      updatedAt: new Date(),
    });
    if (!updated) return null;
    if (disabling) await revokeAuthUserSessions(tx, row.id);
    return accountFromRow(tx, updated);
  });
}

export function resetPassword(db: DbHandle, businessId: string, passwordHash: string) {
  return db.transaction(async (tx) => {
    const row = await getAccountRow(tx, businessId);
    if (!row) return false;
    if (
      !(await C.updateExists(
        tx,
        aa,
        { password: passwordHash, updatedAt: new Date() },
        eq(aa.userId, row.id),
        eq(aa.providerId, 'credential'),
      ))
    )
      return false;
    await revokeAuthUserSessions(tx, row.id);
    return true;
  });
}

export function deleteAccount(db: DbHandle, businessId: string) {
  return db.transaction(async (tx) => {
    await lockAdminMutation(tx);
    const row = await getAccountRow(tx, businessId);
    if (!row) return false;
    if (!row.disabled) await assertCanRemoveActiveAdmin(tx, businessId);
    await tx
      .update(tok)
      .set({ revokedAt: new Date() })
      .where(and(eq(tok.ownerBusinessId, businessId), isNull(tok.revokedAt)));
    await tx.update(we).set({ enabled: false }).where(eq(we.ownerBusinessId, businessId));
    await tx.delete(au).where(eq(au.id, row.id));
    return true;
  });
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────

async function ensureAdminRolePermissions(tx: Transaction) {
  const [admin] = await tx.select({ id: ro.id }).from(ro).where(eq(ro.systemKey, 'admin')).limit(1);
  if (admin)
    await tx
      .insert(rp)
      .values(
        PERMISSIONS.map((p) => ({
          roleId: admin.id,
          permissionId: p.id,
          scope: 'platform' as const,
        })),
      )
      .onConflictDoNothing();
}

export const ensureDefaultAssistant = (db: Database, adminBusinessId: string) =>
  db.transaction(async (tx) => {
    await lockBootstrap(tx);
    await ensureDefaultAgent(tx, adminBusinessId);
    await ensureAdminRolePermissions(tx);
  });

export const ensureBootstrap = (
  db: Database,
  i: { adminUser: string; adminBusinessId: string; createPasswordHash: () => Promise<string> },
) =>
  db.transaction(async (tx) => {
    await lockBootstrap(tx);
    await ensureDefaultAgent(tx, i.adminBusinessId);
    await ensureAdminRolePermissions(tx);
    const [init] = await tx
      .select({ adminBusinessId: pb.adminBusinessId })
      .from(pb)
      .where(eq(pb.id, BOOTSTRAP_ID))
      .limit(1);
    if (init?.adminBusinessId != null) return;
    const [existingAdmin] = await tx
      .select({ businessId: au.businessId })
      .from(ur)
      .innerJoin(ro, eq(ro.id, ur.roleId))
      .innerJoin(au, eq(au.businessId, ur.businessId))
      .where(and(eq(ro.systemKey, 'admin'), eq(au.disabled, false)))
      .limit(1);
    const adminBusinessId = existingAdmin?.businessId ?? i.adminBusinessId;
    if (!existingAdmin) {
      const now = new Date();
      for (const r of DEFAULT_ROLES) {
        if (await C.existsWhere(tx, ro, eq(ro.systemKey, r.systemKey))) continue;
        const id = newId('role');
        await tx
          .insert(ro)
          .values({ id, name: r.name, systemKey: r.systemKey, createdAt: now, updatedAt: now });
        if (r.grants.length > 0)
          await tx
            .insert(rp)
            .values(
              r.grants.map((g) => ({ roleId: id, permissionId: g.permissionId, scope: g.scope })),
            );
      }
      const [admin] = await tx
        .select({ id: ro.id })
        .from(ro)
        .where(eq(ro.systemKey, 'admin'))
        .limit(1);
      if (!admin) throw new Error('default admin role seed failed');
      await insertCredentialUser(tx, {
        name: i.adminUser,
        username: i.adminUser,
        businessId: i.adminBusinessId,
        password: await i.createPasswordHash(),
      });
      await tx.insert(ur).values({ businessId: i.adminBusinessId, roleId: admin.id });
    }
    const initializedAt = new Date();
    await tx
      .insert(pb)
      .values({ id: BOOTSTRAP_ID, adminBusinessId, initializedAt })
      .onConflictDoUpdate({ target: pb.id, set: { adminBusinessId, initializedAt } });
  });

// ── User preferences ──────────────────────────────────────────────────────────

export const getUserPreference = (db: Database, businessId: string) =>
  C.getOne(db, up, eq(up.businessId, businessId));

export async function upsertUserPreferenceWithRevision(
  db: DbHandle,
  businessId: string,
  content: string,
  expectedRevision: number,
) {
  const updated = await C.updateOne(
    db,
    up,
    { content, revision: sql<number>`${up.revision} + 1`, updatedAt: new Date() },
    eq(up.businessId, businessId),
    eq(up.revision, expectedRevision),
  );
  if (updated || expectedRevision !== 0) return updated;
  return C.insertIgnore(db, up, { businessId, content, revision: 1, updatedAt: new Date() });
}
