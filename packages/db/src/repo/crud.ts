import { AppError, CONFIG_STALE_MESSAGE } from '@agentport/core';
import { and, eq, type SQL, sql } from 'drizzle-orm';
import type { PgColumn, PgInsertValue, PgTable, PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { DbHandle } from '../client.js';
import { notStale, touchUpdatedAt } from './freshness.js';

export function firstOrNull<T>(rows: readonly T[]): T | null {
  return rows[0] ?? null;
}

export function firstOrThrow<T>(rows: readonly T[], label: string): T {
  const row = rows[0];
  if (row === undefined) throw new Error(`${label} returned no row`);
  return row;
}

export function insertOne<T>(rows: readonly T[], label: string): T {
  return firstOrThrow(rows, `${label} insert`);
}

export async function getOneWhere<TTable extends PgTable>(
  db: DbHandle,
  table: TTable,
  where: SQL | undefined,
): Promise<TTable['$inferSelect'] | null> {
  const pgTable: PgTable = table;
  const rows = await db.select().from(pgTable).where(where).limit(1);
  return firstOrNull(rows as TTable['$inferSelect'][]);
}

export function getById<TTable extends PgTable & { id: PgColumn }>(
  db: DbHandle,
  table: TTable,
  id: string,
): Promise<TTable['$inferSelect'] | null> {
  return getOneWhere(db, table, eq(table.id, id));
}

export async function deleteWhere(db: DbHandle, table: PgTable, where: SQL | undefined) {
  const rows = await db.delete(table).where(where).returning({ one: sql<number>`1` });
  return rows.length > 0;
}

export function deleteById<TTable extends PgTable & { id: PgColumn }>(
  db: DbHandle,
  table: TTable,
  id: string,
) {
  return deleteWhere(db, table, eq(table.id, id));
}

export async function existsWhere(db: DbHandle, table: PgTable, where: SQL | undefined) {
  const [row] = await db.select({ one: sql<number>`1` }).from(table).where(where).limit(1);
  return row !== undefined;
}

export interface StaleUpdateOptions<TTable extends PgTable & { updatedAt: PgColumn }> {
  where: SQL | undefined;
  set: PgUpdateSetSource<TTable>;
  expectedUpdatedAt?: Date | undefined;
  staleMessage?: string | undefined;
}

export async function updateWithStaleCheck<TTable extends PgTable & { updatedAt: PgColumn }>(
  db: DbHandle,
  table: TTable,
  options: StaleUpdateOptions<TTable>,
): Promise<TTable['$inferSelect'] | null> {
  const { where, set, expectedUpdatedAt, staleMessage = CONFIG_STALE_MESSAGE } = options;
  const condition =
    expectedUpdatedAt === undefined
      ? where
      : and(where, notStale(table.updatedAt, expectedUpdatedAt));
  const rows = await db
    .update(table)
    .set({ ...set, updatedAt: touchUpdatedAt(table.updatedAt) } as PgUpdateSetSource<TTable>)
    .where(condition)
    .returning();
  const row = (rows as TTable['$inferSelect'][])[0];
  if (row !== undefined) return row;
  if (expectedUpdatedAt !== undefined && (await existsWhere(db, table, where))) {
    throw new AppError('CONFLICT_STALE', staleMessage);
  }
  return null;
}

export function mapGroupBy<T, K>(items: Iterable<T>, keyOf: (item: T) => K): Map<K, T[]> {
  return Map.groupBy(items, keyOf);
}

export function indexBy<T, K>(items: Iterable<T>, keyOf: (item: T) => K): Map<K, T> {
  const map = new Map<K, T>();
  for (const item of items) map.set(keyOf(item), item);
  return map;
}

export async function replaceChildren<TTable extends PgTable>(
  db: DbHandle,
  table: TTable,
  fkColumn: PgColumn,
  parentId: string,
  rows: readonly PgInsertValue<TTable>[],
): Promise<void> {
  await db.delete(table).where(eq(fkColumn, parentId));
  if (rows.length > 0) await db.insert(table).values([...rows]);
}

export function replaceAgentChildren<TTable extends PgTable & { agentId: PgColumn }>(
  db: DbHandle,
  table: TTable,
  agentId: string,
  rows: readonly PgInsertValue<TTable>[],
): Promise<void> {
  return replaceChildren(db, table, table.agentId, agentId, rows);
}
