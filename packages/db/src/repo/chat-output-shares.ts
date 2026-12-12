import { and, desc, eq, exists, isNull } from 'drizzle-orm';

import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';

const { conversations: cv, outputShares: os } = S;
const osCrud = C.entityCrud(os);

export type OutputShareRow = typeof os.$inferSelect;

const activeShare = isNull(os.revokedAt);
const shareTriple = (c: string, r: string, p: string) => [eq(os.conversationId, c), eq(os.runId, r), eq(os.path, p)];

export const createOutputShare = (db: DbHandle, i: Omit<typeof os.$inferInsert, 'id' | 'revokedAt' | 'createdAt'>) =>
  osCrud.insert(db, { id: newId('outputShare'), ...i });
export const findActiveOutputShareById = (db: Database, id: string) => osCrud.get(db, id, activeShare);
export const findOutputShareByTriple = async (db: DbHandle, c: string, r: string, p: string) => {
  const where = [...shareTriple(c, r, p), activeShare];
  return C.first(await osCrud.list(db, { where, orderBy: [desc(os.createdAt)], limit: 1 }));
};
export const listOutputSharesByTriple = (db: Database, c: string, r: string, p: string) =>
  osCrud.list(db, { where: shareTriple(c, r, p), orderBy: C.orderPair(os.createdAt, os.id) });
export const revokeOutputShare = (db: Database, id: string) =>
  osCrud.update(db, id, { revokedAt: new Date() }, activeShare);

const shareCols = {
  ...C.pickCols(os, 'id', 'conversationId', 'runId', 'path', 'sha256', 'tokenEncrypted', 'createdAt'),
  conversationTitle: cv.title,
  agentId: cv.agentId,
};
export const listActiveOutputSharesOwnedBy = (
  db: Database,
  o: { businessId: string; cursor?: string; limit: number },
) => {
  const ownedCond = and(eq(cv.id, os.conversationId), eq(cv.createdBy, o.businessId));
  const owned = exists(db.select({ id: cv.id }).from(cv).where(ownedCond));
  return C.keysetPage(db, {
    table: os,
    cursor: o.cursor,
    limit: o.limit,
    where: [activeShare, owned],
    load: ({ where, limit }) =>
      db
        .select(shareCols)
        .from(os)
        .innerJoin(cv, eq(cv.id, os.conversationId))
        .where(where)
        .orderBy(...C.orderPair(os.createdAt, os.id))
        .limit(limit),
  });
};

export const outputShares = { create: createOutputShare, findByTriple: findOutputShareByTriple };
