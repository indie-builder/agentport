import { AppError, fail } from '@agentport/core';
import type { Account, RoleSummary } from '@agentport/shared';
import { and, asc, eq, exists, inArray, isNull, ne, or, type SQL, sql } from 'drizzle-orm';
import type { DbHandle, Transaction } from '../client.js';
import {
  apiTokens,
  authAccounts,
  authSessions,
  authUsers,
  roles,
  userRoles,
  webhookEndpoints,
} from '../schema.js';
import {
  assertCanRemoveActiveAdmin,
  assertRoleIdsExist,
  hasBusinessHistory,
  identityIds,
  lockAdminMutation,
  toSummary,
} from './access.js';
import {
  countWhere,
  defined,
  existsWhere,
  getOneWhere,
  mapGroupBy,
  pickOne,
  pickVal,
  replaceChildren,
  touchPatch,
  updateAny,
  updateById,
  whereAll,
} from './crud.js';
import { containsPattern, ilikeContains } from './like.js';
import type { CursorPage } from './pagination.js';

export { hasBusinessHistory };
export interface IdentitySummary {
  businessId: string;
  name: string;
  accountActive: boolean;
}

const searchFilter = (q: string | undefined) =>
  q === undefined || q === ''
    ? undefined
    : sql`(ids.business_id ilike ${containsPattern(q)} or coalesce(u.name, '') ilike ${containsPattern(q)})`;

function whereClause(conditions: (SQL | undefined)[]) {
  const where = whereAll(...conditions);
  return where === undefined ? sql`` : sql`where ${where}`;
}

export async function listIdentities(
  db: DbHandle,
  input: { q?: string; limit: number; offset: number },
) {
  const where = whereClause([searchFilter(input.q)]);
  const [page, total] = await Promise.all([
    db.execute<IdentitySummary & Record<string, unknown>>(sql`
      select ids.business_id as "businessId", coalesce(u.name, ids.business_id) as name, (u.id is not null and u.disabled = false) as "accountActive"
      from (${identityIds}) ids left join ${authUsers} u on u.business_id = ids.business_id
      ${where} order by ids.business_id asc limit ${input.limit} offset ${input.offset}
    `),
    db.execute<{ total: number }>(
      sql`select count(*)::int as total from (${identityIds}) ids left join ${authUsers} u on u.business_id = ids.business_id ${where}`,
    ),
  ]);
  return { items: page as IdentitySummary[], total: total[0]?.total ?? 0 };
}

export async function listIdentityPage(
  db: DbHandle,
  input: { q?: string | undefined; cursor?: string | undefined; limit: number },
): Promise<CursorPage<IdentitySummary> | null> {
  const filter = searchFilter(input.q);
  if (input.cursor?.includes('\u0000')) return null;
  if (input.cursor !== undefined) {
    const [anchor] = await db.execute<{ businessId: string }>(sql`
      select ids.business_id as "businessId" from (${identityIds}) ids left join ${authUsers} u on u.business_id = ids.business_id
      ${whereClause([sql`ids.business_id = ${input.cursor}`, filter])} limit 1
    `);
    if (!anchor) return null;
  }
  const rows = (await db.execute<IdentitySummary & Record<string, unknown>>(sql`
    select ids.business_id as "businessId", coalesce(u.name, ids.business_id) as name, (u.id is not null and u.disabled = false) as "accountActive"
    from (${identityIds}) ids left join ${authUsers} u on u.business_id = ids.business_id
    ${whereClause([input.cursor === undefined ? undefined : sql`ids.business_id > ${input.cursor}`, filter])}
    order by ids.business_id asc limit ${input.limit + 1}
  `)) as IdentitySummary[];
  const items = rows.slice(0, input.limit);
  return {
    items,
    nextCursor: rows.length > input.limit ? (items.at(-1)?.businessId ?? null) : null,
  };
}

type AccountRow = typeof authUsers.$inferSelect;

async function rolesFor(db: DbHandle, businessIds: string[]) {
  if (businessIds.length === 0) return new Map<string, RoleSummary[]>();
  const rows = await db
    .select({
      businessId: userRoles.businessId,
      id: roles.id,
      name: roles.name,
      systemKey: roles.systemKey,
    })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(inArray(userRoles.businessId, businessIds))
    .orderBy(asc(roles.createdAt), asc(roles.id));
  return new Map(
    [...mapGroupBy(rows, (row) => row.businessId).entries()].map(([id, list]) => [
      id,
      list.map(toSummary),
    ]),
  );
}

const toAccount = (row: AccountRow, userRoleList: RoleSummary[]): Account => ({
  businessId: row.businessId,
  username: row.username ?? '',
  name: row.name,
  status: row.disabled ? 'disabled' : 'active',
  roles: userRoleList,
  createdAt: row.createdAt.toISOString(),
});

const getAccountRow = (db: DbHandle, businessId: string) =>
  getOneWhere(db, authUsers, eq(authUsers.businessId, businessId));

export const getAuthUserForPrincipal = (db: DbHandle, businessId: string) => {
  const { id, username, name, disabled } = authUsers;
  return pickOne(
    db,
    authUsers,
    { id, businessId: authUsers.businessId, username, name, disabled },
    eq(authUsers.businessId, businessId),
  );
};

const accountFromRow = async (db: DbHandle, row: AccountRow) =>
  toAccount(row, (await rolesFor(db, [row.businessId])).get(row.businessId) ?? []);

export async function listAccounts(
  db: DbHandle,
  input: { q?: string; status?: Account['status']; roleId?: string; limit: number; offset: number },
) {
  const where = whereAll(
    input.q
      ? or(
          ilikeContains(authUsers.businessId, input.q),
          ilikeContains(authUsers.username, input.q),
          ilikeContains(authUsers.name, input.q),
        )
      : undefined,
    defined(input.status, (status) => eq(authUsers.disabled, status === 'disabled')),
    defined(input.roleId, (roleId) =>
      exists(
        db
          .select({ one: sql`1` })
          .from(userRoles)
          .where(and(eq(userRoles.businessId, authUsers.businessId), eq(userRoles.roleId, roleId))),
      ),
    ),
  );
  const [rows, total] = await Promise.all([
    db
      .select()
      .from(authUsers)
      .where(where)
      .orderBy(asc(authUsers.businessId))
      .limit(input.limit)
      .offset(input.offset),
    countWhere(db, authUsers, where),
  ]);
  const rolesByBusiness = await rolesFor(
    db,
    rows.map((r) => r.businessId),
  );
  return { items: rows.map((r) => toAccount(r, rolesByBusiness.get(r.businessId) ?? [])), total };
}

export async function getIdentity(
  db: DbHandle,
  businessId: string,
): Promise<IdentitySummary | null> {
  const row = await pickOne(
    db,
    authUsers,
    { businessId: authUsers.businessId, name: authUsers.name, disabled: authUsers.disabled },
    eq(authUsers.businessId, businessId),
  );
  if (row) return { businessId: row.businessId, name: row.name, accountActive: !row.disabled };
  return (await hasBusinessHistory(db, businessId))
    ? { businessId, name: businessId, accountActive: false }
    : null;
}

async function assignRoles(tx: Transaction, businessId: string, roleIds: readonly string[]) {
  const unique = await assertRoleIdsExist(tx, roleIds);
  await replaceChildren(
    tx,
    userRoles,
    userRoles.businessId,
    businessId,
    unique.map((roleId) => ({ businessId, roleId })),
  );
}

export function createAccount(
  db: DbHandle,
  input: {
    businessId: string;
    username: string;
    name: string;
    passwordHash: string;
    restore: boolean;
    roleIds?: string[];
  },
) {
  return db.transaction(async (tx) => {
    if (await getAccountRow(tx, input.businessId)) fail('CONFLICT', '该业务 ID 已有账户');
    if (await existsWhere(tx, authUsers, eq(authUsers.username, input.username)))
      fail('CONFLICT', '用户名已存在');
    const history = await hasBusinessHistory(tx, input.businessId);
    if (history && !input.restore)
      fail('CONFLICT', '该业务 ID 有历史记录，确认恢复原身份后才能重建账户');
    if (!history && input.restore) fail('CONFLICT', '该业务 ID 没有可恢复的历史记录');
    const now = new Date();
    const userId = crypto.randomUUID();
    await tx.insert(authUsers).values({
      id: userId,
      name: input.name,
      email: `${userId}@agentport.invalid`,
      emailVerified: true,
      username: input.username,
      businessId: input.businessId,
      disabled: false,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(authAccounts).values({
      id: crypto.randomUUID(),
      accountId: userId,
      providerId: 'credential',
      userId,
      password: input.passwordHash,
      createdAt: now,
      updatedAt: now,
    });
    if (input.roleIds !== undefined) {
      await assignRoles(tx, input.businessId, input.roleIds);
    } else if (!history) {
      const defaultRoleId = await pickVal(tx, roles, roles.id, eq(roles.systemKey, 'user'));
      if (defaultRoleId === null) fail('CONFLICT', '默认用户角色尚未初始化');
      await tx.insert(userRoles).values({ businessId: input.businessId, roleId: defaultRoleId });
    }
    const row = await getAccountRow(tx, input.businessId);
    if (!row) throw new AppError('INTERNAL_ERROR', 'account insert returned no row');
    return accountFromRow(tx, row);
  });
}

export async function updateAccount(
  db: DbHandle,
  businessId: string,
  input: { username?: string; name?: string },
) {
  const row = await getAccountRow(db, businessId);
  if (!row) return null;
  if (
    input.username !== undefined &&
    input.username !== row.username &&
    (await existsWhere(
      db,
      authUsers,
      and(eq(authUsers.username, input.username), ne(authUsers.id, row.id)),
    ))
  ) {
    fail('CONFLICT', '用户名已存在');
  }
  const updated = await updateById(
    db,
    authUsers,
    row.id,
    touchPatch({ username: input.username, name: input.name }),
  );
  return updated === null ? null : accountFromRow(db, updated);
}

export async function revokeAuthUserSessions(db: DbHandle, authUserId: string) {
  await db.delete(authSessions).where(eq(authSessions.userId, authUserId));
}

export function setAccountStatus(db: DbHandle, businessId: string, status: Account['status']) {
  return db.transaction(async (tx) => {
    const disabling = status === 'disabled';
    if (disabling) await lockAdminMutation(tx);
    const row = await getAccountRow(tx, businessId);
    if (!row) return null;
    if (disabling && !row.disabled) await assertCanRemoveActiveAdmin(tx, businessId);
    const updated = await updateById(tx, authUsers, row.id, {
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
    const ok = await updateAny(
      tx,
      authAccounts,
      and(eq(authAccounts.userId, row.id), eq(authAccounts.providerId, 'credential')),
      { password: passwordHash, updatedAt: new Date() },
    );
    if (!ok) return false;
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
      .update(apiTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiTokens.ownerBusinessId, businessId), isNull(apiTokens.revokedAt)));
    await tx
      .update(webhookEndpoints)
      .set({ enabled: false })
      .where(eq(webhookEndpoints.ownerBusinessId, businessId));
    await tx.delete(authUsers).where(eq(authUsers.id, row.id));
    return true;
  });
}
