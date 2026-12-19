import { and, eq, getTableColumns, isNull, type SQL, sql } from 'drizzle-orm';

import type { DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';

const { departments: dep, inviteLinks: il, roles: ro } = S;
const ilCols = { ...getTableColumns(il), roleName: ro.name, departmentName: dep.name };

export type InviteLinkRow = typeof il.$inferSelect & {
  roleName: string | null;
  departmentName: string | null;
};
export type InviteLinkCreate = Pick<
  typeof il.$inferInsert,
  'code' | 'label' | 'roleId' | 'departmentId' | 'maxUses' | 'expiresAt' | 'createdBy'
>;

const ilQuery = (db: DbHandle, where: SQL | undefined, limit: number) =>
  db
    .select(ilCols)
    .from(il)
    .leftJoin(ro, eq(ro.id, il.roleId))
    .leftJoin(dep, eq(dep.id, il.departmentId))
    .where(where)
    .orderBy(...C.orderPair(il.createdAt, il.id))
    .limit(limit);

const activeInviteConds = (code: string) => [
  eq(il.code, code),
  isNull(il.revokedAt),
  sql`(${il.expiresAt} is null or ${il.expiresAt} > now())`,
  sql`(${il.maxUses} is null or ${il.usedCount} < ${il.maxUses})`,
];

export const listInviteLinks = (db: DbHandle, i: { cursor?: string; limit: number }) =>
  C.keysetPage<InviteLinkRow>(db, {
    table: il,
    cursor: i.cursor,
    limit: i.limit,
    where: [],
    load: ({ where, limit }) => ilQuery(db, where, limit),
  });

export const createInviteLink = async (db: DbHandle, i: InviteLinkCreate): Promise<InviteLinkRow> => {
  const id = newId('inviteLink');
  await db.insert(il).values({ id, ...i });
  return C.mustFirst(await ilQuery(db, eq(il.id, id), 1));
};

export const revokeInviteLink = async (db: DbHandle, id: string): Promise<InviteLinkRow | null> => {
  const updated = await C.updateById(db, il, id, { revokedAt: new Date() }, isNull(il.revokedAt));
  if (!updated) return null;
  return C.first(await ilQuery(db, eq(il.id, id), 1));
};

export const findActiveInviteByCode = async (db: DbHandle, code: string): Promise<InviteLinkRow | null> =>
  C.first(await ilQuery(db, and(...activeInviteConds(code)), 1));

export const consumeInviteAtomic = async (db: DbHandle, code: string) =>
  C.first(
    await db
      .update(il)
      .set({ usedCount: sql`${il.usedCount} + 1` })
      .where(and(...activeInviteConds(code)))
      .returning(),
  );
