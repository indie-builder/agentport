import { and, eq, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import { userPreferences } from '../schema.js';
import { firstOrNull, getOneWhere } from './crud.js';

export type UserPreferenceRow = typeof userPreferences.$inferSelect;

export function get(db: Database, businessId: string): Promise<UserPreferenceRow | null> {
  return getOneWhere(db, userPreferences, eq(userPreferences.businessId, businessId));
}

export async function upsertWithRevision(
  db: DbHandle,
  businessId: string,
  content: string,
  expectedRevision: number,
): Promise<UserPreferenceRow | null> {
  const updated = firstOrNull(
    await db
      .update(userPreferences)
      .set({
        content,
        revision: sql<number>`${userPreferences.revision} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(userPreferences.businessId, businessId),
          eq(userPreferences.revision, expectedRevision),
        ),
      )
      .returning(),
  );
  if (updated) return updated;
  if (expectedRevision !== 0) return null;

  return firstOrNull(
    await db
      .insert(userPreferences)
      .values({ businessId, content, revision: 1, updatedAt: new Date() })
      .onConflictDoNothing()
      .returning(),
  );
}
