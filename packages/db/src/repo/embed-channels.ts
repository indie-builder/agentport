import type * as SH from '@agentport/shared';
import { eq, getTableColumns, type SQL } from 'drizzle-orm';

import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { ownerScopeWhere } from './access.js';
import * as C from './crud.js';

const { agents: ag, embedChannels: ec } = S;
const ecCols = { ...getTableColumns(ec), agentName: ag.name };

export type EmbedChannelRow = typeof ec.$inferSelect & { agentName: string | null };
export type EmbedChannelCreate = Pick<
  typeof ec.$inferInsert,
  | 'agentId'
  | 'name'
  | 'publicToken'
  | 'createdBy'
  | 'enabled'
  | 'allowedOrigins'
  | 'welcomeMessage'
  | 'theme'
  | 'rateLimitPerMinute'
  | 'rateLimitPerDay'
>;
export type EmbedChannelPatch = C.PatchOf<
  Pick<
    typeof ec.$inferInsert,
    'name' | 'enabled' | 'allowedOrigins' | 'welcomeMessage' | 'theme' | 'rateLimitPerMinute' | 'rateLimitPerDay'
  >
>;

const ecQuery = (db: DbHandle, where: SQL | undefined, limit: number) =>
  db
    .select(ecCols)
    .from(ec)
    .leftJoin(ag, eq(ag.id, ec.agentId))
    .where(where)
    .orderBy(...C.orderPair(ec.createdAt, ec.id))
    .limit(limit);

const scopeCond = (access?: SH.AccessFilter) => (access ? ownerScopeWhere(ec.createdBy, access) : undefined);

export const listEmbedChannels = (
  db: DbHandle,
  i: { agentId?: string; access?: SH.AccessFilter; cursor?: string; limit: number },
) =>
  C.keysetPage<EmbedChannelRow>(db, {
    table: ec,
    cursor: i.cursor,
    limit: i.limit,
    where: [C.optEq(ec.agentId, i.agentId), scopeCond(i.access)],
    load: ({ where, limit }) => ecQuery(db, where, limit),
  });

export const getEmbedChannel = async (db: DbHandle, id: string, access?: SH.AccessFilter) =>
  C.first(await ecQuery(db, C.whereAnd(eq(ec.id, id), scopeCond(access)), 1));

export const findEmbedChannelByPublicToken = async (db: DbHandle, publicToken: string) =>
  C.first(await ecQuery(db, eq(ec.publicToken, publicToken), 1));

export const createEmbedChannel = async (db: Database, i: EmbedChannelCreate): Promise<EmbedChannelRow> => {
  const id = newId('embedChannel');
  await db.insert(ec).values({ id, ...i });
  return C.mustFirst(await ecQuery(db, eq(ec.id, id), 1));
};

export const updateEmbedChannel = async (
  db: DbHandle,
  id: string,
  patch: EmbedChannelPatch,
  access?: SH.AccessFilter,
): Promise<EmbedChannelRow | null> => {
  const updated = await C.updateById(db, ec, id, C.patchFields(patch, { updatedAt: new Date() }), scopeCond(access));
  if (!updated) return null;
  return C.first(await ecQuery(db, eq(ec.id, id), 1));
};

export const rotateEmbedChannelToken = async (
  db: DbHandle,
  id: string,
  publicToken: string,
  access?: SH.AccessFilter,
): Promise<EmbedChannelRow | null> => {
  const updated = await C.updateById(db, ec, id, { publicToken, updatedAt: new Date() }, scopeCond(access));
  if (!updated) return null;
  return C.first(await ecQuery(db, eq(ec.id, id), 1));
};

export const deleteEmbedChannel = (db: DbHandle, id: string, access?: SH.AccessFilter) =>
  C.deleteWhere(db, ec, ...[eq(ec.id, id), scopeCond(access)].filter((c): c is SQL => c !== undefined));
