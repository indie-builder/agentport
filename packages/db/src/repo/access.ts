import { fail } from '@agentport/core';
import * as SH from '@agentport/shared';
import type { AnyColumn, SQL, SQLWrapper } from 'drizzle-orm';
import { and, asc, eq, exists, inArray, isNull, ne, or, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { ensureDefaultAgent, isAgentInactive } from './agents.js';
import * as C from './crud.js';
import { containsPattern, ilikeContains } from './like.js';

const { agentMembers: am, agents: ag, apiTokens: tok, authAccounts: aa, authSessions: asess, authUsers: au } = S;
const { platformBootstrap: pb, resourceGrants: rg, rolePermissions: rp, roles: ro, userPreferences: up } = S;
const { userRoles: ur, webhookEndpoints: we } = S;
const [roC, auC] = [C.entityCrud(ro), C.entityCrud(au)];
export const BOOTSTRAP_ID = 'initial';
export { resourceScopeWhere } from './crud.js';

// ── Resource grants & SQL access scopes ───────────────────────────────────────

export const getResourceGrant = async (db: DbHandle, kind: SH.ResourceKind, id: string, biz: string) =>
  C.first(
    await db
      .select({ canUse: rg.canUse, canManage: rg.canManage })
      .from(rg)
      .where(and(eq(rg.resourceKind, kind), eq(rg.resourceId, id), eq(rg.businessId, biz)))
      .limit(1),
  );

export const listResourceGrantIds = (
  db: DbHandle,
  kind: SH.ResourceKind,
  biz: string,
  level: SH.ResourceAccessLevel,
) => {
  const perm = level === 'manage' ? eq(rg.canManage, true) : sql`(${rg.canUse} or ${rg.canManage})`;
  return C.pluck(db, rg, rg.resourceId, { where: [eq(rg.resourceKind, kind), eq(rg.businessId, biz), perm] });
};

export const ownerScopeWhere = (col: AnyColumn, access: SH.AccessFilter): SQL | undefined =>
  access.scopes.includes('platform')
    ? undefined
    : access.scopes.includes('own_data')
      ? eq(col, access.businessId)
      : sql`false`;

export function maintainedAgentScopeWhere(access: SH.AccessFilter, agentIdCol: SQLWrapper) {
  if (access.scopes.includes('platform')) return undefined;
  const owned = sql`exists (select 1 from ${ag} a where a.id = ${agentIdCol} and a.owner_business_id = ${access.businessId})`;
  const v: SQL[] = [];
  if (access.scopes.includes('maintained_agents'))
    v.push(
      sql`(${owned} or exists (select 1 from ${am} m where m.agent_id = ${agentIdCol} and m.business_id = ${access.businessId} and m.can_maintain))`,
    );
  if (access.scopes.includes('owned_agents')) v.push(owned);
  return v.length === 0 ? sql`false` : sql`(${sql.join(v, sql` or `)})`;
}

// ── Roles, grants & admin invariants ──────────────────────────────────────────

export async function lockAdminMutation(tx: Transaction) {
  await C.insertIgnore(tx, pb, { id: BOOTSTRAP_ID });
  return (await C.forUpd(tx, pb, eq(pb.id, BOOTSTRAP_ID)))?.rolesRevision ?? 0;
}

const toSummary = ({ id, name, systemKey }: { id: string; name: string; systemKey: SH.RoleSummary['systemKey'] }) => ({
  id,
  name,
  systemKey,
});
const sysRoleId = (db: DbHandle, key: 'admin' | 'user') => C.val(db, ro, ro.id, eq(ro.systemKey, key));
const setRoles = (tx: Transaction, biz: string, roleIds: string[]) =>
  C.replaceChild(
    tx,
    ur,
    ur.businessId,
    biz,
    roleIds.map((roleId) => ({ businessId: biz, roleId })),
  );
const setGrants = (tx: Transaction, roleId: string, grants: readonly SH.PermissionGrant[]) =>
  C.replaceChild(
    tx,
    rp,
    rp.roleId,
    roleId,
    grants.map(({ permissionId, scope }) => ({ roleId, permissionId, scope })),
  );
const activeAdmins = (db: DbHandle, ...extra: SQL[]) =>
  db
    .select({ businessId: au.businessId })
    .from(ur)
    .innerJoin(ro, eq(ro.id, ur.roleId))
    .innerJoin(au, eq(au.businessId, ur.businessId))
    .where(and(eq(ro.systemKey, 'admin'), eq(au.disabled, false), ...extra));

async function loadRoles(db: DbHandle): Promise<SH.Role[]> {
  const [roleRows, grantRows] = await Promise.all([
    roC.list(db, { orderBy: C.orderPair(ro.createdAt, ro.id, 'asc') }),
    C.listRows(db, rp, { orderBy: [asc(rp.permissionId), asc(rp.scope)] }),
  ]);
  const byRole = Map.groupBy(grantRows, (r) => r.roleId);
  return roleRows.map((r) => ({
    ...toSummary(r),
    grants: (byRole.get(r.id) ?? []).map(({ permissionId, scope }) => ({
      permissionId: permissionId as SH.PermissionId,
      scope: scope as SH.AccessScope,
    })),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

export async function getUserAccess(db: DbHandle, businessId: string) {
  const rows = await db
    .select({ roleId: ro.id, name: ro.name, systemKey: ro.systemKey, permissionId: rp.permissionId, scope: rp.scope })
    .from(ur)
    .innerJoin(ro, eq(ro.id, ur.roleId))
    .leftJoin(rp, eq(rp.roleId, ro.id))
    .where(eq(ur.businessId, businessId))
    .orderBy(...C.orderPair(ro.createdAt, ro.id, 'asc'));
  const [roles, grants] = [new Map<string, SH.RoleSummary>(), new Map<string, SH.PermissionGrant>()];
  for (const r of rows) {
    if (!roles.has(r.roleId)) roles.set(r.roleId, { id: r.roleId, name: r.name, systemKey: r.systemKey ?? null });
    if (r.permissionId !== null && r.scope !== null)
      grants.set(`${r.permissionId}\u0000${r.scope}`, {
        permissionId: r.permissionId as SH.PermissionId,
        scope: r.scope as SH.AccessScope,
      });
  }
  return { roles: [...roles.values()], grants: [...grants.values()] };
}

const agRelCols = {
  ...C.pickCols(ag, 'id', 'isDefault', 'ownerBusinessId', 'visibility'),
  ...C.pickCols(ag, 'publishedVersion', 'enabled', 'archivedAt', 'deletedAt'),
};
const MISSING_REL = {
  exists: false,
  isDefault: false,
  ownerBusinessId: null as string | null,
  canUse: false,
  canMaintain: false,
  organizationVisible: false,
  inactive: false,
};

export async function getAgentRelation(db: DbHandle, agentId: string, biz: string) {
  const [a] = await db.select(agRelCols).from(ag).where(eq(ag.id, agentId)).limit(1);
  if (!a) return MISSING_REL;
  const [inactive, isOwner] = [isAgentInactive(a), a.ownerBusinessId === biz];
  const m = isOwner ? null : await C.getOne(db, am, eq(am.agentId, agentId), eq(am.businessId, biz));
  return {
    exists: true,
    isDefault: a.isDefault,
    ownerBusinessId: a.ownerBusinessId,
    organizationVisible: a.visibility === 'organization' && a.publishedVersion !== null && a.enabled && !inactive,
    inactive,
    canUse: isOwner || (m?.canUse ?? false),
    canMaintain: isOwner || (m?.canMaintain ?? false),
  };
}

export const roleExists = (db: DbHandle, roleId: string) => C.existsWhere(db, ro, eq(ro.id, roleId));
export const getRoleMatrix = async (db: DbHandle): Promise<SH.RoleMatrix> => ({
  revision: (await C.val(db, pb, pb.rolesRevision, eq(pb.id, BOOTSTRAP_ID))) ?? 0,
  roles: await loadRoles(db),
});

async function assertActiveAdmin(tx: Transaction, excludeBiz?: string) {
  const skip =
    excludeBiz === undefined
      ? !(await C.existsWhere(tx, au))
      : !(await activeAdmins(tx, eq(ur.businessId, excludeBiz)).limit(1)).length;
  if (skip) return;
  const extra = excludeBiz === undefined ? [] : [ne(ur.businessId, excludeBiz)];
  if (!(await activeAdmins(tx, ...extra).limit(1)).length) fail('CONFLICT', '至少需要一个启用中的平台管理员');
}

async function assertRoleIdsExist(db: DbHandle, roleIds: readonly string[]) {
  const unique = [...new Set(roleIds)];
  if (unique.length && (await C.countWhere(db, ro, inArray(ro.id, unique))) !== unique.length)
    fail('INVALID_INPUT', SH.ROLE_IDS_MISSING_MESSAGE);
  return unique;
}

export const replaceRoleMatrix = (db: DbHandle, input: SH.RoleMatrixInput): Promise<SH.RoleMatrix> =>
  db.transaction(async (tx) => {
    const rev = await lockAdminMutation(tx);
    if (input.expectedRevision !== rev) fail('CONFLICT', '角色矩阵已被其他修改更新，请刷新后重试');
    const existing = await loadRoles(tx);
    const [byId, names] = [new Map(existing.map((r) => [r.id, r])), new Set<string>()];
    for (const r of input.roles) {
      if (names.has(r.name)) fail('INVALID_INPUT', `角色名称 ${r.name} 重复`);
      names.add(r.name);
      if (r.id !== undefined && !byId.has(r.id)) fail('INVALID_INPUT', `角色 ${r.id} 不存在`);
    }
    const admin = existing.find((r) => r.systemKey === 'admin');
    const keep = new Set([...input.roles.flatMap((r) => (r.id ? [r.id] : [])), ...(admin ? [admin.id] : [])]);
    const delIds = existing.filter((r) => !keep.has(r.id) && r.systemKey !== 'admin').map((r) => r.id);
    if (delIds.length) await tx.delete(ro).where(inArray(ro.id, delIds));
    const pending = input.roles.flatMap((r) => {
      const cur = r.id ? byId.get(r.id) : undefined;
      return cur && cur.name !== r.name ? [cur] : [];
    });
    if (pending.length) {
      const used = new Set([...names, ...existing.filter((r) => keep.has(r.id)).map((r) => r.name)]);
      for (const cur of pending) {
        let name = `__pending_${cur.id}`;
        for (let n = 1; used.has(name); n += 1) name = `__pending_${cur.id}_${n}`;
        used.add(name);
        await roC.update(tx, cur.id, { name });
      }
    }
    const now = new Date();
    for (const r of input.roles) {
      const cur = r.id ? byId.get(r.id) : undefined;
      if (cur?.systemKey === 'admin') {
        await roC.update(tx, cur.id, { name: r.name, updatedAt: now });
        continue;
      }
      const msg = SH.validateGrants(r.grants);
      if (msg) fail('INVALID_INPUT', msg);
      const id = cur ? cur.id : newId('role');
      await (cur
        ? roC.update(tx, id, { name: r.name, updatedAt: now })
        : roC.insert(tx, { id, name: r.name, createdAt: now, updatedAt: now }));
      await setGrants(tx, id, r.grants);
    }
    await assertActiveAdmin(tx);
    await C.updateById(tx, pb, BOOTSTRAP_ID, { rolesRevision: rev + 1 });
    return { revision: rev + 1, roles: await loadRoles(tx) };
  });

export const setUserRoles = (db: DbHandle, biz: string, roleIds: string[]) =>
  db.transaction(async (tx) => {
    await lockAdminMutation(tx);
    const unique = await assertRoleIdsExist(tx, roleIds);
    const adminId = await sysRoleId(tx, 'admin');
    if (adminId && !unique.includes(adminId)) await assertActiveAdmin(tx, biz);
    await setRoles(tx, biz, unique);
  });

// ── Agent members & transfer ──────────────────────────────────────────────────

const selectMembers = async (db: DbHandle, ...where: SQL[]): Promise<SH.AgentMember[]> =>
  (
    await db
      .select({
        ...C.pickCols(am, 'businessId', 'canUse', 'canMaintain'),
        name: au.name,
        userId: au.id,
        disabled: au.disabled,
      })
      .from(am)
      .leftJoin(au, eq(au.businessId, am.businessId))
      .where(and(...where))
      .orderBy(asc(am.businessId))
  ).map(({ userId, disabled, ...r }) => ({
    ...r,
    name: r.name ?? r.businessId,
    accountActive: userId !== null && disabled === false,
  }));

export const listAgentMembers = (db: DbHandle, agentId: string) => selectMembers(db, eq(am.agentId, agentId));
export const deleteAgentMember = (db: DbHandle, agentId: string, biz: string) =>
  C.deleteWhere(db, am, eq(am.agentId, agentId), eq(am.businessId, biz));
export const transferAgent = (db: DbHandle, agentId: string, ownerBusinessId: string) =>
  C.updateExists(db, ag, { ownerBusinessId, updatedAt: new Date() }, eq(ag.id, agentId));

export const setAgentMember = (
  db: DbHandle,
  agentId: string,
  i: { businessId: string; canUse: boolean; canMaintain: boolean },
) =>
  db.transaction(async (tx) => {
    if (!i.canUse && !i.canMaintain) fail('INVALID_INPUT', '至少授予使用或维护权限');
    if (!(await C.existsWhere(tx, ag, eq(ag.id, agentId)))) fail('NOT_FOUND', '专家不存在');
    if (!(await hasBusinessHistory(tx, i.businessId))) fail('INVALID_INPUT', '成员必须是已登记的业务身份');
    const perms = { canUse: i.canUse, canMaintain: i.canMaintain };
    await C.upsertOne(tx, am, { agentId, ...i }, [am.agentId, am.businessId], perms);
    return (
      (await selectMembers(tx, eq(am.agentId, agentId), eq(am.businessId, i.businessId)))[0] ??
      fail('NOT_FOUND', '成员不存在')
    );
  });

// ── Business identities ───────────────────────────────────────────────────────

const uSql = (nn: boolean, ...cols: AnyColumn[]) =>
  cols.map((c) => sql`select ${c} from ${c.table}${nn ? sql` where ${c} is not null` : sql``}`);
const identityIds = sql.join(
  [
    sql`select ${au.businessId} as business_id from ${au}`,
    ...uSql(false, ur.businessId, ag.createdBy, ag.ownerBusinessId, am.businessId, up.businessId),
    ...uSql(false, S.agentSchedules.createdBy, S.agentSchedules.executeAsBusinessId, S.evalCases.createdBy),
    ...uSql(false, S.evalRuns.createdBy, S.memoryReviews.businessId, S.memoryChanges.businessId),
    ...uSql(true, S.conversations.createdBy, S.messages.senderBusinessId, S.agentRuns.initiatedBy, rg.businessId),
    ...uSql(true, S.departmentMembers.businessId, ...Object.values(C.resourceTables).map((t) => t.ownerBusinessId)),
  ],
  sql` union `,
);

type IdentitySummary = { businessId: string; name: string; accountActive: boolean };
const idFilter = (q?: string) =>
  q
    ? sql`(ids.business_id ilike ${containsPattern(q)} or coalesce(u.name, '') ilike ${containsPattern(q)})`
    : undefined;
const sqlWhere = (conds: (SQL | undefined)[]) => {
  const a = conds.filter((c): c is SQL => c !== undefined);
  return a.length ? sql`where ${sql.join(a, sql` and `)}` : sql``;
};
const idFromSql = sql`from (${identityIds}) ids left join ${au} u on u.business_id = ids.business_id`;
const idColsSql = sql`ids.business_id as "businessId", coalesce(u.name, ids.business_id) as name, (u.id is not null and u.disabled = false) as "accountActive"`;
const queryIds = async (db: DbHandle, conds: (SQL | undefined)[], tail: SQL) =>
  (await db.execute<IdentitySummary & Record<string, unknown>>(
    sql`select ${idColsSql} ${idFromSql} ${sqlWhere(conds)} ${tail}`,
  )) as IdentitySummary[];

const nonUserIdCols: ReadonlyArray<{ col: AnyColumn; nullable: boolean }> = [
  ...[ur.businessId, ag.ownerBusinessId, ag.createdBy, am.businessId, up.businessId].map((col) => ({
    col,
    nullable: false,
  })),
  ...[S.departmentMembers.businessId, rg.businessId, S.conversations.createdBy, S.agentRuns.initiatedBy].map((col) => ({
    col,
    nullable: true,
  })),
  ...[S.messages.senderBusinessId, ...Object.values(C.resourceTables).map((t) => t.ownerBusinessId)].map((col) => ({
    col,
    nullable: true,
  })),
  ...[
    S.memoryReviews.businessId,
    S.memoryChanges.businessId,
    S.agentSchedules.createdBy,
    S.agentSchedules.executeAsBusinessId,
    S.evalCases.createdBy,
    S.evalRuns.createdBy,
  ].map((col) => ({ col, nullable: false })),
];

async function findMissingOutsideUsers(db: DbHandle, ids: string[]) {
  const first = ids[0];
  if (first === undefined) return [];
  const list =
    ids.length === 1
      ? undefined
      : sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `,
        );
  const unionFound = sql.join(
    nonUserIdCols.map(({ col, nullable }) => {
      const match = list === undefined ? sql`${col} = ${first}` : sql`${col} in (${list})`;
      return sql`(select ${col} as id from ${col.table} where ${match}${nullable ? sql` and ${col} is not null` : sql``} group by ${col})`;
    }),
    sql` union all `,
  );
  const rows = await db.execute<{ id: string }>(unionFound);
  const have = new Set(rows.map((r) => r.id));
  return ids.filter((id) => !have.has(id));
}

export async function findMissingBusinessIds(db: DbHandle, ids: string[]) {
  const unique = [...new Set(ids)];
  const first = unique[0];
  if (first === undefined) return [];
  const inUsers = await db
    .select({ id: au.businessId })
    .from(au)
    .where(unique.length === 1 ? eq(au.businessId, first) : inArray(au.businessId, unique));
  const have = new Set(inUsers.map((r) => r.id));
  const remaining = unique.filter((id) => !have.has(id));
  if (!remaining.length) return [];
  return findMissingOutsideUsers(db, remaining);
}
export const hasBusinessHistory = async (db: DbHandle, biz: string) =>
  !(await findMissingBusinessIds(db, [biz])).length;

export async function listIdentities(db: DbHandle, i: { q?: string; limit: number; offset: number }) {
  const f = idFilter(i.q);
  const rows = await db.execute<
    { businessId: string | null; name: string | null; accountActive: boolean | null; total: number } & Record<
      string,
      unknown
    >
  >(sql`
    with filtered as materialized (
      select ${idColsSql} ${idFromSql} ${sqlWhere([f])}
    ),
    total_cnt as (select count(*)::int as total from filtered),
    page as (select * from filtered order by "businessId" asc limit ${i.limit} offset ${i.offset})
    select p."businessId", p.name, p."accountActive", t.total
    from total_cnt t
    left join page p on true
    order by p."businessId" asc
  `);
  const total = rows[0]?.total ?? 0;
  const items: IdentitySummary[] = [];
  for (const r of rows) {
    if (r.businessId !== null && r.name !== null && r.accountActive !== null)
      items.push({ businessId: r.businessId, name: r.name, accountActive: r.accountActive });
  }
  return { items, total };
}

export async function listIdentityPage(
  db: DbHandle,
  i: { q?: string | undefined; cursor?: string | undefined; limit: number },
): Promise<C.CursorPage<IdentitySummary> | null> {
  const f = idFilter(i.q);
  if (i.cursor?.includes('\u0000')) return null;
  if (i.cursor !== undefined) {
    const acct = await getAcct(db, i.cursor);
    if (!acct && (await findMissingOutsideUsers(db, [i.cursor])).length > 0) return null;
    if (i.q) {
      const [matched] = await db.execute<{ ok: boolean }>(
        sql`select (${i.cursor}::text ilike ${containsPattern(i.q)} or ${acct?.name ?? ''}::text ilike ${containsPattern(i.q)}) as ok`,
      );
      if (!matched?.ok) return null;
    }
  }
  const gtCur = i.cursor !== undefined ? sql`ids.business_id > ${i.cursor}` : undefined;
  const rows = await queryIds(db, [gtCur, f], sql`order by ids.business_id asc limit ${i.limit + 1}`);
  const items = rows.slice(0, i.limit);
  return { items, nextCursor: rows.length > i.limit ? (items.at(-1)?.businessId ?? null) : null };
}

// ── Accounts ──────────────────────────────────────────────────────────────────

async function rolesFor(db: DbHandle, bizIds: string[]) {
  if (!bizIds.length) return new Map<string, SH.RoleSummary[]>();
  const rows = await db
    .select({ businessId: ur.businessId, id: ro.id, name: ro.name, systemKey: ro.systemKey })
    .from(ur)
    .innerJoin(ro, eq(ro.id, ur.roleId))
    .where(inArray(ur.businessId, bizIds))
    .orderBy(...C.orderPair(ro.createdAt, ro.id, 'asc'));
  return new Map([...Map.groupBy(rows, (r) => r.businessId)].map(([k, v]) => [k, v.map(toSummary)]));
}

const toAccount = (r: typeof au.$inferSelect, roles: SH.RoleSummary[]): SH.Account => ({
  businessId: r.businessId,
  username: r.username ?? '',
  name: r.name,
  status: r.disabled ? 'disabled' : 'active',
  roles,
  createdAt: r.createdAt.toISOString(),
});
const getAcct = (db: DbHandle, biz: string) => C.getOne(db, au, eq(au.businessId, biz));
const acctFromRow = async (db: DbHandle, row: typeof au.$inferSelect) =>
  toAccount(row, (await rolesFor(db, [row.businessId])).get(row.businessId) ?? []);
export const getAuthUserForPrincipal = async (db: DbHandle, biz: string) => {
  const r = await getAcct(db, biz);
  return r && C.pickCols(r, 'id', 'businessId', 'username', 'name', 'disabled');
};

export async function listAccounts(
  db: DbHandle,
  i: { q?: string; status?: SH.Account['status']; roleId?: string; limit: number; offset: number },
) {
  const roleCond =
    i.roleId !== undefined
      ? exists(
          db
            .select({ one: sql`1` })
            .from(ur)
            .where(and(eq(ur.businessId, au.businessId), eq(ur.roleId, i.roleId))),
        )
      : undefined;
  const qCond = i.q
    ? or(ilikeContains(au.businessId, i.q), ilikeContains(au.username, i.q), ilikeContains(au.name, i.q))
    : undefined;
  const where = C.whereAnd(
    qCond,
    i.status !== undefined ? eq(au.disabled, i.status === 'disabled') : undefined,
    roleCond,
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

export async function getIdentity(db: DbHandle, biz: string) {
  const r = await getAcct(db, biz);
  if (r) return { businessId: r.businessId, name: r.name, accountActive: !r.disabled };
  return (await findMissingOutsideUsers(db, [biz])).length === 0
    ? { businessId: biz, name: biz, accountActive: false }
    : null;
}

async function insertCredUser(
  tx: Transaction,
  { password, ...u }: { name: string; username: string; businessId: string; password: string },
) {
  const [now, id] = [new Date(), crypto.randomUUID()];
  const ts = { createdAt: now, updatedAt: now };
  const row = await auC.insert(tx, {
    id,
    ...u,
    email: `${id}@agentport.invalid`,
    emailVerified: true,
    disabled: false,
    ...ts,
  });
  await tx
    .insert(aa)
    .values({ id: crypto.randomUUID(), accountId: id, providerId: 'credential', userId: id, password, ...ts });
  return row;
}

const throwAccountConflict = (err: unknown): never => {
  if (C.isPgConstraint(err, ['23505'], 'user_username_idx')) fail('CONFLICT', '用户名已存在');
  const dupBiz = C.isPgConstraint(err, ['23505'], 'user_business_id_idx');
  fail('CONFLICT', dupBiz ? '该业务 ID 已有账户' : '业务 ID 或用户名已存在');
};

export const createAccount = (
  db: DbHandle,
  i: { businessId: string; username: string; name: string; passwordHash: string; restore: boolean; roleIds?: string[] },
) =>
  C.rethrowUnique(
    () =>
      db.transaction(async (tx) => {
        const { businessId, username, name, passwordHash: password, restore, roleIds } = i;
        if (await getAcct(tx, businessId)) fail('CONFLICT', '该业务 ID 已有账户');
        if (await C.existsWhere(tx, au, eq(au.username, username))) fail('CONFLICT', '用户名已存在');
        const history = await hasBusinessHistory(tx, businessId);
        if (history !== restore)
          fail(
            'CONFLICT',
            history ? '该业务 ID 有历史记录，确认恢复原身份后才能重建账户' : '该业务 ID 没有可恢复的历史记录',
          );
        const row = await insertCredUser(tx, { name, username, businessId, password });
        if (roleIds !== undefined) await setRoles(tx, businessId, await assertRoleIdsExist(tx, roleIds));
        else if (!history) {
          const defId = (await sysRoleId(tx, 'user')) ?? fail('CONFLICT', '默认用户角色尚未初始化');
          await tx.insert(ur).values({ businessId, roleId: defId });
        }
        return acctFromRow(tx, row);
      }),
    throwAccountConflict,
  );

export async function updateAccount(db: DbHandle, biz: string, i: { username?: string; name?: string }) {
  const row = await getAcct(db, biz);
  if (!row) return null;
  if (
    i.username !== undefined &&
    i.username !== row.username &&
    (await C.existsWhere(db, au, eq(au.username, i.username), ne(au.id, row.id)))
  )
    fail('CONFLICT', '用户名已存在');
  const updated = await C.rethrowUnique(
    () => auC.update(db, row.id, C.patchFields(i, { updatedAt: new Date() })),
    throwAccountConflict,
  );
  return updated && acctFromRow(db, updated);
}

export const revokeAuthUserSessions = async (db: DbHandle, authUserId: string) => {
  await db.delete(asess).where(eq(asess.userId, authUserId));
};

export const setAccountStatus = (db: DbHandle, biz: string, status: SH.Account['status']) =>
  db.transaction(async (tx) => {
    const disabling = status === 'disabled';
    if (disabling) await lockAdminMutation(tx);
    const row = await getAcct(tx, biz);
    if (!row) return null;
    if (disabling && !row.disabled) await assertActiveAdmin(tx, biz);
    const updated = await auC.update(tx, row.id, { disabled: disabling, updatedAt: new Date() });
    if (!updated) return null;
    if (disabling) await revokeAuthUserSessions(tx, row.id);
    return acctFromRow(tx, updated);
  });

export const resetPassword = (db: DbHandle, biz: string, password: string) =>
  db.transaction(async (tx) => {
    const row = await getAcct(tx, biz);
    const set = { password, updatedAt: new Date() };
    if (!row || !(await C.updateExists(tx, aa, set, eq(aa.userId, row.id), eq(aa.providerId, 'credential'))))
      return false;
    await revokeAuthUserSessions(tx, row.id);
    return true;
  });

export const deleteAccount = (db: DbHandle, biz: string) =>
  db.transaction(async (tx) => {
    await lockAdminMutation(tx);
    const row = await getAcct(tx, biz);
    if (!row) return false;
    if (!row.disabled) await assertActiveAdmin(tx, biz);
    await tx
      .update(tok)
      .set({ revokedAt: new Date() })
      .where(and(eq(tok.ownerBusinessId, biz), isNull(tok.revokedAt)));
    await tx.update(we).set({ enabled: false }).where(eq(we.ownerBusinessId, biz));
    await auC.del(tx, row.id);
    return true;
  });

// ── Bootstrap ─────────────────────────────────────────────────────────────────

async function initBootstrap(tx: Transaction, adminBiz: string) {
  await C.lockBootstrap(tx);
  await ensureDefaultAgent(tx, adminBiz);
  const adminId = await sysRoleId(tx, 'admin');
  if (adminId)
    await tx
      .insert(rp)
      .values(SH.PERMISSIONS.map((p) => ({ roleId: adminId, permissionId: p.id, scope: 'platform' as const })))
      .onConflictDoNothing();
}

export const ensureDefaultAssistant = (db: Database, adminBiz: string) =>
  db.transaction((tx) => initBootstrap(tx, adminBiz));

export const ensureBootstrap = (
  db: Database,
  i: { adminUser: string; adminBusinessId: string; createPasswordHash: () => Promise<string> },
) =>
  db.transaction(async (tx) => {
    await initBootstrap(tx, i.adminBusinessId);
    if ((await C.val(tx, pb, pb.adminBusinessId, eq(pb.id, BOOTSTRAP_ID))) != null) return;
    const [existing] = await activeAdmins(tx).limit(1);
    const adminBusinessId = existing?.businessId ?? i.adminBusinessId;
    if (!existing) {
      const now = new Date();
      for (const r of SH.DEFAULT_ROLES) {
        if (await C.existsWhere(tx, ro, eq(ro.systemKey, r.systemKey))) continue;
        const id = newId('role');
        await tx.insert(ro).values({ id, name: r.name, systemKey: r.systemKey, createdAt: now, updatedAt: now });
        if (r.grants.length) await tx.insert(rp).values(r.grants.map((g) => ({ roleId: id, ...g })));
      }
      const adminId = await sysRoleId(tx, 'admin');
      if (!adminId) throw new Error('default admin role seed failed');
      const password = await i.createPasswordHash();
      await insertCredUser(tx, { name: i.adminUser, username: i.adminUser, businessId: i.adminBusinessId, password });
      await tx.insert(ur).values({ businessId: i.adminBusinessId, roleId: adminId });
    }
    const val = { adminBusinessId, initializedAt: new Date() };
    await C.upsertOne(tx, pb, { id: BOOTSTRAP_ID, ...val }, pb.id, val);
  });

// ── User preferences ──────────────────────────────────────────────────────────

export const getUserPreference = (db: Database, biz: string) => C.getOne(db, up, eq(up.businessId, biz));

export async function upsertUserPreferenceWithRevision(
  db: DbHandle,
  businessId: string,
  content: string,
  expectedRev: number,
) {
  const set = { content, revision: sql<number>`${up.revision} + 1`, updatedAt: new Date() };
  const updated = await C.updateOne(db, up, set, eq(up.businessId, businessId), eq(up.revision, expectedRev));
  if (updated || expectedRev !== 0) return updated;
  return C.insertIgnore(db, up, { businessId, content, revision: 1, updatedAt: new Date() });
}
