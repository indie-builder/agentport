import { and, desc, eq, exists, isNull, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import { conversations, outputShares } from '../schema.js';
import { firstOrNull, getOneWhere, insertOne } from './crud.js';
import { keysetPage } from './pagination.js';

export type OutputShareRow = typeof outputShares.$inferSelect;

export interface CreateOutputShareInput {
  conversationId: string;
  runId: string;
  path: string;
  sha256: string;
  tokenHash: string;
  tokenEncrypted: string;
}

export interface PersonalOutputShareRow {
  id: string;
  conversationId: string;
  runId: string;
  path: string;
  sha256: string;
  tokenEncrypted: string;
  createdAt: Date;
  conversationTitle: string;
  agentId: string;
}

export interface PersonalOutputSharePage {
  items: PersonalOutputShareRow[];
  nextCursor: string | null;
}

const active = isNull(outputShares.revokedAt);
const ownedBy = (businessId: string): SQL => eq(conversations.createdBy, businessId);

export async function create(db: DbHandle, input: CreateOutputShareInput): Promise<OutputShareRow> {
  return insertOne(
    await db
      .insert(outputShares)
      .values({ id: newId('outputShare'), ...input })
      .returning(),
    'output share',
  );
}

export function findActiveById(db: Database, id: string): Promise<OutputShareRow | null> {
  return getOneWhere(db, outputShares, and(eq(outputShares.id, id), active));
}

export async function findByTriple(
  db: DbHandle,
  conversationId: string,
  runId: string,
  path: string,
): Promise<OutputShareRow | null> {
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

export async function listByTriple(
  db: Database,
  conversationId: string,
  runId: string,
  path: string,
): Promise<OutputShareRow[]> {
  return db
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
}

export async function revoke(db: Database, id: string): Promise<OutputShareRow | null> {
  return firstOrNull(
    await db
      .update(outputShares)
      .set({ revokedAt: new Date() })
      .where(and(eq(outputShares.id, id), active))
      .returning(),
  );
}

export async function listActiveOwnedBy(
  db: Database,
  options: { businessId: string; cursor?: string; limit: number },
): Promise<PersonalOutputSharePage | null> {
  const owner = db
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.id, outputShares.conversationId), ownedBy(options.businessId)));
  return keysetPage(db, {
    table: outputShares,
    cursor: options.cursor,
    limit: options.limit,
    where: [active, exists(owner)],
    load: ({ where, limit }) =>
      db
        .select({
          id: outputShares.id,
          conversationId: outputShares.conversationId,
          runId: outputShares.runId,
          path: outputShares.path,
          sha256: outputShares.sha256,
          tokenEncrypted: outputShares.tokenEncrypted,
          createdAt: outputShares.createdAt,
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

export async function findOwnedById(
  db: Database,
  businessId: string,
  id: string,
): Promise<{
  id: string;
  conversationId: string;
  runId: string;
  path: string;
  revokedAt: Date | null;
} | null> {
  return firstOrNull(
    await db
      .select({
        id: outputShares.id,
        conversationId: outputShares.conversationId,
        runId: outputShares.runId,
        path: outputShares.path,
        revokedAt: outputShares.revokedAt,
      })
      .from(outputShares)
      .innerJoin(conversations, eq(conversations.id, outputShares.conversationId))
      .where(and(eq(outputShares.id, id), ownedBy(businessId)))
      .limit(1),
  );
}

export async function revokeOwned(
  db: Database,
  businessId: string,
  id: string,
): Promise<OutputShareRow | null> {
  return firstOrNull(
    await db
      .update(outputShares)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(outputShares.id, id),
          active,
          sql`exists (
            select 1 from ${conversations}
            where ${conversations.id} = ${outputShares.conversationId}
              and ${conversations.createdBy} = ${businessId}
          )`,
        ),
      )
      .returning(),
  );
}
