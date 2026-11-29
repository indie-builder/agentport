import { AppError, fail } from '@agentport/core';
import type { Account, RoleSummary } from '@agentport/shared';
import { and, asc, count, eq, exists, inArray, isNull, ne, or, sql } from 'drizzle-orm';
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
  lockAdminMutation,
  toSummary,
} from './access.js';
import { existsWhere, firstOrNull, getOneWhere, mapGroupBy, replaceChildren } from './crud.js';
import { hasBusinessHistory, listIdentities, listIdentityPage } from './identities.js';
import { ilikeContains } from './like.js';
import { defined, definedPatch, whereAll } from './query-helpers.js';

export { hasBusinessHistory, listIdentities, listIdentityPage };

type AccountRow = typeof authUsers.$inferSelect;

async function rolesFor(db: DbHandle, businessIds: string[]): Promise<Map<string, RoleSummary[]>> {
  if (businessIds.length === 0) return new Map();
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
  const grouped = mapGroupBy(rows, (row) => row.businessId);
  return new Map([...grouped.entries()].map(([id, list]) => [id, list.map(toSummary)]));
}

function toAccount(row: AccountRow, userRoleList: RoleSummary[]): Account {
  return {
    businessId: row.businessId,
    username: row.username ?? '',
    name: row.name,
    status: row.disabled ? 'disabled' : 'active',
    roles: userRoleList,
    createdAt: row.createdAt.toISOString(),
  };
}

function getAccountRow(db: DbHandle, businessId: string): Promise<AccountRow | null> {
  return getOneWhere(db, authUsers, eq(authUsers.businessId, businessId));
}

export async function getAuthUserForPrincipal(
  db: DbHandle,
  businessId: string,
): Promise<{
  id: string;
  businessId: string;
  username: string | null;
  name: string;
  disabled: boolean;
} | null> {
  const rows = await db
    .select({
      id: authUsers.id,
      businessId: authUsers.businessId,
      username: authUsers.username,
      name: authUsers.name,
      disabled: authUsers.disabled,
    })
    .from(authUsers)
    .where(eq(authUsers.businessId, businessId))
    .limit(1);
  return firstOrNull(rows);
}

async function accountFromRow(db: DbHandle, row: AccountRow): Promise<Account> {
  const rolesByBusiness = await rolesFor(db, [row.businessId]);
  return toAccount(row, rolesByBusiness.get(row.businessId) ?? []);
}

export async function listAccounts(
  db: DbHandle,
  input: {
    q?: string;
    status?: Account['status'];
    roleId?: string;
    limit: number;
    offset: number;
  },
): Promise<{ items: Account[]; total: number }> {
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
    db.select({ total: count() }).from(authUsers).where(where),
  ]);
  const rolesByBusiness = await rolesFor(
    db,
    rows.map((row) => row.businessId),
  );
  return {
    items: rows.map((row) => toAccount(row, rolesByBusiness.get(row.businessId) ?? [])),
    total: total[0]?.total ?? 0,
  };
}

export async function getIdentity(
  db: DbHandle,
  businessId: string,
): Promise<{ businessId: string; name: string; accountActive: boolean } | null> {
  const [row] = await db
    .select({
      businessId: authUsers.businessId,
      name: authUsers.name,
      disabled: authUsers.disabled,
    })
    .from(authUsers)
    .where(eq(authUsers.businessId, businessId))
    .limit(1);
  if (row) return { businessId: row.businessId, name: row.name, accountActive: !row.disabled };
  if (!(await hasBusinessHistory(db, businessId))) return null;
  return { businessId, name: businessId, accountActive: false };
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

export async function createAccount(
  db: DbHandle,
  input: {
    businessId: string;
    username: string;
    name: string;
    passwordHash: string;
    restore: boolean;
    roleIds?: string[];
  },
): Promise<Account> {
  return db.transaction(async (tx) => {
    if (await getAccountRow(tx, input.businessId)) fail('CONFLICT', '该业务 ID 已有账户');
    if (await existsWhere(tx, authUsers, eq(authUsers.username, input.username))) {
      fail('CONFLICT', '用户名已存在');
    }

    const history = await hasBusinessHistory(tx, input.businessId);
    if (history && !input.restore) {
      fail('CONFLICT', '该业务 ID 有历史记录，确认恢复原身份后才能重建账户');
    }
    if (!history && input.restore) {
      fail('CONFLICT', '该业务 ID 没有可恢复的历史记录');
    }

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
      const [defaultRole] = await tx
        .select({ id: roles.id })
        .from(roles)
        .where(eq(roles.systemKey, 'user'))
        .limit(1);
      if (!defaultRole) fail('CONFLICT', '默认用户角色尚未初始化');
      await tx.insert(userRoles).values({ businessId: input.businessId, roleId: defaultRole.id });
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
): Promise<Account | null> {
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
  const rows = await db
    .update(authUsers)
    .set({ ...definedPatch({ username: input.username, name: input.name }), updatedAt: new Date() })
    .where(eq(authUsers.id, row.id))
    .returning();
  const updated = firstOrNull(rows);
  return updated === null ? null : accountFromRow(db, updated);
}

export async function revokeAuthUserSessions(db: DbHandle, authUserId: string): Promise<void> {
  await db.delete(authSessions).where(eq(authSessions.userId, authUserId));
}

export async function setAccountStatus(
  db: DbHandle,
  businessId: string,
  status: Account['status'],
): Promise<Account | null> {
  return db.transaction(async (tx) => {
    const disabling = status === 'disabled';
    if (disabling) await lockAdminMutation(tx);
    const row = await getAccountRow(tx, businessId);
    if (!row) return null;
    if (disabling && !row.disabled) {
      await assertCanRemoveActiveAdmin(tx, businessId);
    }
    const rows = await tx
      .update(authUsers)
      .set({ disabled: disabling, updatedAt: new Date() })
      .where(eq(authUsers.id, row.id))
      .returning();
    const updated = firstOrNull(rows);
    if (!updated) return null;
    if (disabling) await revokeAuthUserSessions(tx, row.id);
    return accountFromRow(tx, updated);
  });
}

export async function resetPassword(
  db: DbHandle,
  businessId: string,
  passwordHash: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const row = await getAccountRow(tx, businessId);
    if (!row) return false;
    const updated = await tx
      .update(authAccounts)
      .set({ password: passwordHash, updatedAt: new Date() })
      .where(and(eq(authAccounts.userId, row.id), eq(authAccounts.providerId, 'credential')))
      .returning({ id: authAccounts.id });
    if (updated.length === 0) return false;
    await revokeAuthUserSessions(tx, row.id);
    return true;
  });
}

export async function deleteAccount(db: DbHandle, businessId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockAdminMutation(tx);
    const row = await getAccountRow(tx, businessId);
    if (!row) return false;
    if (!row.disabled) {
      await assertCanRemoveActiveAdmin(tx, businessId);
    }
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
