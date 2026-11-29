import { isRecord } from '@agentport/core/record';
import type { CursorPage } from '@agentport/shared';
import { and, asc, Column, desc, eq, gt, lt, type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import type { AnyPgColumn, AnyPgTable, SelectedFields } from 'drizzle-orm/pg-core';
import type { SelectResultFields } from 'drizzle-orm/query-builders/select.types';
import type { DbHandle } from '../client.js';

export type { CursorPage };

export type KeysetTable = AnyPgTable & { id: AnyPgColumn };

type CursorKind = 'timestamp' | 'text';

export interface KeysetOrderKey {
  expr: AnyPgColumn | SQL;
  direction: 'asc' | 'desc';
  nullable?: boolean | undefined;
  timestamp?: boolean | undefined;
}

export function cursorValueSql(column: SQLWrapper): SQL<string>;
export function cursorValueSql<T extends string | null>(column: SQLWrapper): SQL<T>;
export function cursorValueSql(column: SQLWrapper): SQL<string | null> {
  return sql<string | null>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

const TIMESTAMP_CURSOR = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;

export function isCanonicalTimestamp(value: string): boolean {
  const m = TIMESTAMP_CURSOR.exec(value);
  if (m === null) return false;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (y === 0) return false;
  const date = new Date(0);
  date.setUTCFullYear(y, mo - 1, d);
  date.setUTCHours(h, mi, s, 0);
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d &&
    date.getUTCHours() === h &&
    date.getUTCMinutes() === mi &&
    date.getUTCSeconds() === s
  );
}

export function encodeJsonCursor(payload: Record<string, string>): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeJsonCursor(raw: string): Record<string, unknown> | null {
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  if (Buffer.from(text, 'utf8').toString('base64url') !== raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return isRecord(parsed) ? parsed : null;
}

function encodeValueCursor(value: string | null, id: string): string {
  return Buffer.from(JSON.stringify({ v: value, id }), 'utf8').toString('base64url');
}

function decodeValueCursor(
  raw: string,
  kind: CursorKind,
  nullable: boolean,
): { v: string | null; id: string } | null {
  const parsed = decodeJsonCursor(raw);
  if (parsed === null) return null;
  const { v, id } = parsed;
  if (typeof id !== 'string' || id === '' || id.includes('\u0000')) return null;
  if (v === null) return nullable ? { v: null, id } : null;
  if (typeof v !== 'string' || v.includes('\u0000')) return null;
  if (!nullable && v === '') return null;
  if (kind === 'timestamp' && !isCanonicalTimestamp(v)) return null;
  return { v, id };
}

function isTimestampExpr(key: KeysetOrderKey): boolean {
  if (key.timestamp !== undefined) return key.timestamp;
  return (
    key.expr instanceof Column &&
    (key.expr.columnType === 'PgTimestamp' || key.expr.columnType === 'PgTimestampString')
  );
}

async function resolveSortKeysBound(
  db: DbHandle,
  table: AnyPgTable,
  id: AnyPgColumn,
  cursorId: string,
  direction: 'asc' | 'desc',
  filters: SQL[],
  sortKeys: readonly KeysetOrderKey[],
): Promise<SQL | null> {
  const selection: Record<string, AnyPgColumn | SQL> = { id };
  for (let i = 0; i < sortKeys.length; i += 1) {
    const key = sortKeys[i];
    if (!key) continue;
    selection[`k${i}`] = isTimestampExpr(key) ? cursorValueSql<string | null>(key.expr) : key.expr;
  }
  const [anchor] = await db
    .select(selection)
    .from(table)
    .where(and(...filters, eq(id, cursorId)))
    .limit(1);
  if (!anchor) return null;

  let bound: SQL = direction === 'asc' ? gt(id, cursorId) : lt(id, cursorId);
  for (let i = sortKeys.length - 1; i >= 0; i -= 1) {
    const key = sortKeys[i];
    if (!key) continue;
    const rawVal = anchor[`k${i}`];
    if (rawVal === undefined) return null;
    if (rawVal === null) {
      bound = sql`(${key.expr} is null and (${bound}))`;
      continue;
    }
    const val = isTimestampExpr(key) ? sql`${String(rawVal)}::timestamptz` : sql`${rawVal}`;
    const op = key.direction === 'asc' ? sql.raw('>') : sql.raw('<');
    bound = key.nullable
      ? sql`(${key.expr} is null or ${key.expr} ${op} ${val} or (${key.expr} = ${val} and (${bound})))`
      : sql`(${key.expr} ${op} ${val} or (${key.expr} = ${val} and (${bound})))`;
  }
  return bound;
}

export function keysetBound(
  table: KeysetTable,
  cursorId: string,
  column: AnyPgColumn,
  direction: 'asc' | 'desc',
): SQL;
export function keysetBound(
  table: AnyPgTable,
  cursorId: string,
  column: AnyPgColumn,
  direction: 'asc' | 'desc',
  id: AnyPgColumn,
): SQL;
export function keysetBound(
  table: AnyPgTable,
  cursorId: string,
  column: AnyPgColumn,
  direction: 'asc' | 'desc',
  id = (table as KeysetTable).id,
): SQL {
  if (column === id) return direction === 'asc' ? gt(id, cursorId) : lt(id, cursorId);
  const operator = direction === 'asc' ? sql.raw('>') : sql.raw('<');
  return sql`(${column}, ${id}) ${operator} (
    select cursor.${sql.identifier(column.name)}, cursor.${sql.identifier(id.name)} from ${table} cursor
    where cursor.${sql.identifier(id.name)} = ${cursorId}
  )`;
}

function paginate<T extends { id: string }>(
  rows: T[],
  limit: number,
  cursorOf?: (row: T) => string,
): CursorPage<T> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > limit && last !== undefined ? (cursorOf?.(last) ?? last.id) : null,
  };
}

function stripCursorField<T extends { id: string }>(
  page: CursorPage<T>,
): CursorPage<Omit<T, 'cursorValue'>> {
  return {
    items: page.items.map((item) => {
      const { cursorValue: _cursorValue, ...rest } = item as T & { cursorValue?: unknown };
      return rest as Omit<T, 'cursorValue'>;
    }),
    nextCursor: page.nextCursor,
  };
}

type TableOrId = { table: KeysetTable; id?: never } | { table: AnyPgTable; id: AnyPgColumn };

interface KeysetPageCommon<T extends { id: string }> {
  limit: number;
  cursor?: string | null | undefined;
  column?: AnyPgColumn | undefined;
  direction?: 'asc' | 'desc' | undefined;
  nullable?: boolean | undefined;
  sortKeys?: readonly KeysetOrderKey[] | undefined;
  where: (SQL | undefined)[];
  load: (args: { where: SQL | undefined; limit: number }) => Promise<T[]>;
  valueCursor?: ((row: NoInfer<T>) => string | null) | undefined;
  cursorKind?: CursorKind | undefined;
  formatCursor?: ((row: NoInfer<T>) => string) | undefined;
}

export async function keysetPage<T extends { id: string }>(
  db: DbHandle,
  options: KeysetPageCommon<T> & TableOrId & { stripCursorValue: true },
): Promise<CursorPage<Omit<T, 'cursorValue'>> | null>;
export async function keysetPage<T extends { id: string }>(
  db: DbHandle,
  options: KeysetPageCommon<T> & TableOrId & { stripCursorValue?: false | undefined },
): Promise<CursorPage<T> | null>;
export async function keysetPage<T extends { id: string }>(
  db: DbHandle,
  options: KeysetPageCommon<T> & TableOrId & { stripCursorValue?: boolean | undefined },
): Promise<CursorPage<T> | CursorPage<Omit<T, 'cursorValue'>> | null> {
  const {
    table,
    cursor,
    limit,
    load,
    direction = 'desc',
    nullable = false,
    sortKeys,
    cursorKind,
    formatCursor,
    stripCursorValue = false,
  } = options;
  const valueCursor =
    options.valueCursor ??
    (stripCursorValue && cursorKind !== undefined
      ? (row: T) => (row as { cursorValue?: string | null }).cursorValue ?? null
      : undefined);
  const filters = options.where.filter((condition) => condition !== undefined);
  const id = options.id ?? (table as KeysetTable).id;

  if (cursor != null) {
    if (valueCursor !== undefined) {
      const kind = cursorKind ?? 'text';
      const decoded = decodeValueCursor(cursor, kind, nullable);
      if (decoded === null) return null;
      const [anchor] = await db
        .select({ id })
        .from(table)
        .where(and(...filters, eq(id, decoded.id)))
        .limit(1);
      if (!anchor) return null;
      const column = options.column ?? (table as AnyPgTable & { createdAt: AnyPgColumn }).createdAt;
      const operator = direction === 'asc' ? sql.raw('>') : sql.raw('<');
      if (decoded.v === null) {
        filters.push(sql`(${column} is null and ${id} ${operator} ${decoded.id})`);
      } else {
        const value = kind === 'timestamp' ? sql`${decoded.v}::timestamptz` : sql`${decoded.v}`;
        filters.push(
          nullable
            ? sql`(${column} is null or (${column}, ${id}) ${operator} (${value}, ${decoded.id}))`
            : sql`(${column}, ${id}) ${operator} (${value}, ${decoded.id})`,
        );
      }
    } else if (sortKeys !== undefined && sortKeys.length > 0) {
      if (cursor.includes('\u0000')) return null;
      const bound = await resolveSortKeysBound(db, table, id, cursor, direction, filters, sortKeys);
      if (bound === null) return null;
      filters.push(bound);
    } else {
      if (cursor.includes('\u0000')) return null;
      const column = options.column ?? (table as AnyPgTable & { createdAt: AnyPgColumn }).createdAt;
      const [anchor] = await db
        .select({ id })
        .from(table)
        .where(and(...filters, eq(id, cursor)))
        .limit(1);
      if (!anchor) return null;
      filters.push(keysetBound(table, cursor, column, direction, id));
    }
  }

  const cursorOf =
    formatCursor ??
    (valueCursor === undefined
      ? undefined
      : (row: T) => encodeValueCursor(valueCursor(row), row.id));
  const page = paginate(await load({ where: and(...filters), limit: limit + 1 }), limit, cursorOf);
  return stripCursorValue ? stripCursorField(page) : page;
}

function keyOrderExpr(expr: AnyPgColumn | SQL, direction: 'asc' | 'desc', nullable?: boolean): SQL {
  if (nullable) return sql`${expr} ${sql.raw(direction)} nulls last`;
  return direction === 'asc' ? asc(expr) : desc(expr);
}

interface KeysetQueryBaseOptions<TTable extends AnyPgTable> {
  table: TTable;
  cursor?: string | null | undefined;
  limit: number;
  column?: AnyPgColumn | undefined;
  direction?: 'asc' | 'desc' | undefined;
  nullable?: boolean | undefined;
  sortKeys?: readonly KeysetOrderKey[] | undefined;
  where: (SQL | undefined)[];
  cursorKind?: CursorKind | undefined;
  stripCursorValue?: boolean | undefined;
}

type QueryRow = { id: string; [key: string]: unknown };

export function keysetQueryPage<TTable extends KeysetTable>(
  db: DbHandle,
  options: KeysetQueryBaseOptions<TTable> & { columns?: undefined; id?: never },
): Promise<CursorPage<TTable['$inferSelect']> | null>;
export function keysetQueryPage<TTable extends AnyPgTable, TSelection extends SelectedFields>(
  db: DbHandle,
  options: KeysetQueryBaseOptions<TTable> & {
    columns: TSelection;
    id?: AnyPgColumn | undefined;
    stripCursorValue: true;
  },
): Promise<CursorPage<Omit<SelectResultFields<TSelection> & { id: string }, 'cursorValue'>> | null>;
export function keysetQueryPage<TTable extends AnyPgTable, TSelection extends SelectedFields>(
  db: DbHandle,
  options: KeysetQueryBaseOptions<TTable> & {
    columns: TSelection;
    id?: AnyPgColumn | undefined;
    stripCursorValue?: false | undefined;
  },
): Promise<CursorPage<SelectResultFields<TSelection> & { id: string }> | null>;
export function keysetQueryPage<TTable extends AnyPgTable, TSelection extends SelectedFields>(
  db: DbHandle,
  options: KeysetQueryBaseOptions<TTable> & {
    columns?: TSelection | undefined;
    id?: AnyPgColumn | undefined;
  },
): Promise<CursorPage<QueryRow> | CursorPage<Omit<QueryRow, 'cursorValue'>> | null> {
  const table: AnyPgTable = options.table;
  const direction = options.direction ?? 'desc';
  const id = options.id ?? (table as KeysetTable).id;
  const idOrder = direction === 'asc' ? asc(id) : desc(id);
  const orderBy =
    options.sortKeys !== undefined && options.sortKeys.length > 0
      ? [...options.sortKeys.map((k) => keyOrderExpr(k.expr, k.direction, k.nullable)), idOrder]
      : (() => {
          const column =
            options.column ?? (table as AnyPgTable & { createdAt: AnyPgColumn }).createdAt;
          return column === id
            ? [idOrder]
            : [keyOrderExpr(column, direction, options.nullable), idOrder];
        })();

  const load = async ({ where, limit }: { where: SQL | undefined; limit: number }) => {
    const rows = await (options.columns === undefined
      ? db
          .select()
          .from(table)
          .where(where)
          .orderBy(...orderBy)
          .limit(limit)
      : db
          .select(options.columns as SelectedFields)
          .from(table)
          .where(where)
          .orderBy(...orderBy)
          .limit(limit));
    return rows as QueryRow[];
  };

  const shared = {
    table,
    id,
    cursor: options.cursor,
    limit: options.limit,
    column: options.column,
    direction,
    nullable: options.nullable,
    sortKeys: options.sortKeys,
    where: options.where,
    cursorKind: options.cursorKind,
    load,
  };
  return options.stripCursorValue
    ? keysetPage(db, { ...shared, stripCursorValue: true })
    : keysetPage(db, { ...shared, stripCursorValue: false });
}
