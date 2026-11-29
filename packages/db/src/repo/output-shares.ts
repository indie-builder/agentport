import { and, desc, eq, exists, isNull, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import { conversations, outputShares } from '../schema.js';
import { firstOrNull, getOneWhere, insertNew, updateOne } from './crud.js';
import { keysetPage } from './pagination.js';

export type OutputShareRow = typeof outputShares.$inferSelect;
const active = isNull(outputShares.revokedAt);

export const create = (
  db: DbHandle,
  input: {
    conversationId: string;
    runId: string;
    path: string;
    sha256: string;
    tokenHash: string;
    tokenEncrypted: string;
  },
) => insertNew(db, outputShares, 'outputShare', input);

export const findActiveById = (db: Database, id: string) =>
  getOneWhere(db, outputShares, and(eq(outputShares.id, id), active));

export async function findByTriple(
  db: DbHandle,
  conversationId: string,
  runId: string,
  path: string,
) {
  return firstOrNull(
    await db
      .select()
      .from(outputShares)
      .where(
        and(
          eq(outputShares.conversationId, conversationId),
          eq(outputShares.runId, runId),
          eq(outputShares.path, path),
          active,
        ),
      )
      .orderBy(desc(outputShares.createdAt))
      .limit(1),
  );
}

export const listByTriple = (db: Database, conversationId: string, runId: string, path: string) =>
  db
    .select()
    .from(outputShares)
    .where(
      and(
        eq(outputShares.conversationId, conversationId),
        eq(outputShares.runId, runId),
        eq(outputShares.path, path),
      ),
    )
    .orderBy(desc(outputShares.createdAt), desc(outputShares.id));

export const revoke = (db: Database, id: string) =>
  updateOne(db, outputShares, and(eq(outputShares.id, id), active), { revokedAt: new Date() });

export function listActiveOwnedBy(
  db: Database,
  options: { businessId: string; cursor?: string; limit: number },
) {
  const owner = db
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        eq(conversations.id, outputShares.conversationId),
        eq(conversations.createdBy, options.businessId),
      ),
    );
  const { id, conversationId, runId, path, sha256, tokenEncrypted, createdAt } = outputShares;
  return keysetPage(db, {
    table: outputShares,
    cursor: options.cursor,
    limit: options.limit,
    where: [active, exists(owner)],
    load: ({ where, limit }) =>
      db
        .select({
          id,
          conversationId,
          runId,
          path,
          sha256,
          tokenEncrypted,
          createdAt,
          conversationTitle: conversations.title,
          agentId: conversations.agentId,
        })
        .from(outputShares)
        .innerJoin(conversations, eq(conversations.id, outputShares.conversationId))
        .where(where)
        .orderBy(desc(outputShares.createdAt), desc(outputShares.id))
        .limit(limit),
  });
}

export async function findOwnedById(db: Database, businessId: string, id: string) {
  const { conversationId, runId, path, revokedAt } = outputShares;
  return firstOrNull(
    await db
      .select({ id: outputShares.id, conversationId, runId, path, revokedAt })
      .from(outputShares)
      .innerJoin(conversations, eq(conversations.id, outputShares.conversationId))
      .where(and(eq(outputShares.id, id), eq(conversations.createdBy, businessId)))
      .limit(1),
  );
}

export const revokeOwned = (db: Database, businessId: string, id: string) =>
  updateOne(
    db,
    outputShares,
    and(
      eq(outputShares.id, id),
      active,
      sql`exists (select 1 from ${conversations} where ${conversations.id} = ${outputShares.conversationId} and ${conversations.createdBy} = ${businessId})`,
    ),
    { revokedAt: new Date() },
  );
