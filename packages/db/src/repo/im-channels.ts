import type * as SH from '@agentport/shared';
import { and, eq, getTableColumns, type SQL } from 'drizzle-orm';

import type { DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { ownerScopeWhere } from './access.js';
import * as C from './crud.js';

const { agents: ag, imChannelBindings: imb, imChannels: imc } = S;
const imcCols = { ...getTableColumns(imc), agentName: ag.name };

export type ImChannelRow = typeof imc.$inferSelect & { agentName: string | null };
export type ImChannelBindingRow = typeof imb.$inferSelect;
export type ImChannelCreate = Pick<
  typeof imc.$inferInsert,
  | 'agentId'
  | 'platform'
  | 'name'
  | 'enabled'
  | 'sessionMode'
  | 'config'
  | 'encryptedSecrets'
  | 'welcomeMessage'
  | 'createdBy'
>;
export type ImChannelPatch = C.PatchOf<
  Pick<typeof imc.$inferInsert, 'name' | 'enabled' | 'sessionMode' | 'config' | 'encryptedSecrets' | 'welcomeMessage'>
>;

const imcQuery = (db: DbHandle, where: SQL | undefined, limit: number) =>
  db
    .select(imcCols)
    .from(imc)
    .leftJoin(ag, eq(ag.id, imc.agentId))
    .where(where)
    .orderBy(...C.orderPair(imc.createdAt, imc.id))
    .limit(limit);

const scopeCond = (access?: SH.AccessFilter) => (access ? ownerScopeWhere(imc.createdBy, access) : undefined);

export const listImChannels = (
  db: DbHandle,
  i: { agentId?: string; platform?: SH.ImPlatform; access?: SH.AccessFilter; cursor?: string; limit: number },
) =>
  C.keysetPage<ImChannelRow>(db, {
    table: imc,
    cursor: i.cursor,
    limit: i.limit,
    where: [C.optEq(imc.agentId, i.agentId), C.optEq(imc.platform, i.platform), scopeCond(i.access)],
    load: ({ where, limit }) => imcQuery(db, where, limit),
  });

export const getImChannel = async (db: DbHandle, id: string, access?: SH.AccessFilter) =>
  C.first(await imcQuery(db, C.whereAnd(eq(imc.id, id), scopeCond(access)), 1));

export const getImChannelInternal = async (db: DbHandle, id: string) => C.first(await imcQuery(db, eq(imc.id, id), 1));

export const createImChannel = async (db: DbHandle, i: ImChannelCreate): Promise<ImChannelRow> => {
  const id = newId('imChannel');
  await db.insert(imc).values({ id, ...i });
  return C.mustFirst(await imcQuery(db, eq(imc.id, id), 1));
};

export const updateImChannel = async (
  db: DbHandle,
  id: string,
  patch: ImChannelPatch,
  access?: SH.AccessFilter,
): Promise<ImChannelRow | null> => {
  const updated = await C.updateById(db, imc, id, C.patchFields(patch, { updatedAt: new Date() }), scopeCond(access));
  if (!updated) return null;
  return C.first(await imcQuery(db, eq(imc.id, id), 1));
};

export const deleteImChannel = (db: DbHandle, id: string, access?: SH.AccessFilter) =>
  C.deleteWhere(db, imc, ...[eq(imc.id, id), scopeCond(access)].filter((c): c is SQL => c !== undefined));

export const findImBinding = (db: DbHandle, channelId: string, externalSessionKey: string) =>
  C.getOne(db, imb, eq(imb.channelId, channelId), eq(imb.externalSessionKey, externalSessionKey));

export const upsertImBinding = (
  db: DbHandle,
  i: { channelId: string; externalSessionKey: string; conversationId: string },
): Promise<ImChannelBindingRow> => {
  const now = new Date();
  return C.upsertOne(
    db,
    imb,
    { id: newId('imChannelBinding'), ...i, updatedAt: now },
    [imb.channelId, imb.externalSessionKey],
    { conversationId: i.conversationId, updatedAt: now },
  );
};

export const deleteImBinding = (db: DbHandle, channelId: string, externalSessionKey: string) =>
  C.deleteWhere(db, imb, and(eq(imb.channelId, channelId), eq(imb.externalSessionKey, externalSessionKey)));
