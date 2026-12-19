import { AppError } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { type CursorPage, decodeBase64Url, encodeBase64Url, type ResourceAccessFilter } from '@agentport/shared';
import {
  and,
  type AnyColumn,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNull,
  lt,
  or,
  type SQL,
  sql,
  type SQLWrapper,
} from 'drizzle-orm';
import type { AnyPgColumn, AnyPgTable, IndexColumn, PgInsertValue, PgUpdateSetSource } from 'drizzle-orm/pg-core';

import type { DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';

export type { CursorPage };
export type KeysetTable = AnyPgTable & { id: AnyPgColumn };
export type LoadArgs = { where: SQL | undefined; limit: number };
export type CursorKind = 'timestamp' | 'text';
export type PatchOf<T> = { [K in keyof T]?: T[K] | undefined };

type RowOf<T extends AnyPgTable> = T['$inferSelect'];
type IdTable = KeysetTable & { $inferSelect: { id: string } };

// ── Pagination & Cursors ──

export function cursorValueSql(column: SQLWrapper): SQL<string>;
export function cursorValueSql<T extends string | null>(column: SQLWrapper): SQL<T>;
export function cursorValueSql(column: SQLWrapper): SQL<string | null> {
  return sql<string | null>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

const TS_CURSOR = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;

export function isCanonicalTimestamp(value: string): boolean {
  const m = TS_CURSOR.exec(value);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  if (y === 0) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  dt.setUTCFullYear(y);
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d &&
    dt.getUTCHours() === h &&
    dt.getUTCMinutes() === mi &&
    dt.getUTCSeconds() === s
  );
}

export const encodeJsonCursor = (payload: Record<string, string>) => encodeBase64Url(JSON.stringify(payload));

export function decodeJsonCursor(raw: string): Record<string, unknown> | null {
  const text = decodeBase64Url(raw);
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function decodeValueCursor(raw: string, kind: CursorKind): { v: string; id: string } | null {
  const p = decodeJsonCursor(raw);
  if (!p || typeof p.v !== 'string' || typeof p.id !== 'string' || !p.id) return null;
  if (p.v.includes('\u0000') || p.id.includes('\u0000') || (kind === 'timestamp' && !isCanonicalTimestamp(p.v)))
    return null;
  return { v: p.v, id: p.id };
}

export function keysetBound(table: KeysetTable, cursorId: string, column: AnyPgColumn, direction: 'asc' | 'desc'): SQL;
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
  const op = direction === 'asc' ? sql.raw('>') : sql.raw('<');
  return sql`(${column}, ${id}) ${op} (select cursor.${sql.identifier(column.name)}, cursor.${sql.identifier(id.name)} from ${table} cursor where cursor.${sql.identifier(id.name)} = ${cursorId})`;
}

export function paginate<T extends { id: string }>(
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

export async function keysetPage<T extends { id: string }>(
  db: DbHandle,
  options: {
    limit: number;
    cursor?: string | null | undefined;
    column?: AnyPgColumn;
    direction?: 'asc' | 'desc';
    where: (SQL | undefined)[];
    load: (args: LoadArgs) => Promise<T[]>;
    valueCursor?: (row: NoInfer<T>) => string;
    cursorKind?: CursorKind;
  } & ({ table: KeysetTable; id?: never } | { table: AnyPgTable; id: AnyPgColumn }),
): Promise<CursorPage<T> | null> {
  const { table, cursor, limit, load, direction = 'desc', valueCursor } = options;
  const filters = options.where.filter((c): c is SQL => c !== undefined);
  const id = options.id ?? (table as KeysetTable).id;
  if (cursor != null) {
    const col = options.column ?? (table as AnyPgTable & { createdAt: AnyPgColumn }).createdAt;
    const kind = options.cursorKind ?? 'text';
    const decoded = valueCursor
      ? decodeValueCursor(cursor, kind)
      : cursor.includes('\u0000')
        ? null
        : { v: '', id: cursor };
    if (!decoded) return null;
    const needCol = valueCursor === undefined && col !== id;
    const isTsTz = needCol && col.getSQLType() === 'timestamp with time zone';
    const [anchor] = await db
      .select(needCol ? { id, v: isTsTz ? cursorValueSql(col) : col } : { id })
      .from(table)
      .where(and(...filters, eq(id, decoded.id)))
      .limit(1);
    if (!anchor) return null;
    if (valueCursor === undefined && col === id) {
      filters.push(direction === 'asc' ? gt(id, cursor) : lt(id, cursor));
    } else {
      const anchorVal = valueCursor !== undefined ? decoded.v : (anchor as { id: unknown; v: unknown }).v;
      if (anchorVal === null || anchorVal === undefined) return { items: [], nextCursor: null };
      const op = direction === 'asc' ? sql.raw('>') : sql.raw('<');
      const val = (valueCursor !== undefined ? kind === 'timestamp' : isTsTz)
        ? sql`${anchorVal}::timestamptz`
        : sql`${anchorVal}`;
      filters.push(sql`(${col}, ${id}) ${op} (${val}, ${decoded.id})`);
    }
  }
  const cursorOf = valueCursor ? (r: T) => encodeJsonCursor({ v: valueCursor(r), id: r.id }) : undefined;
  return paginate(await load({ where: and(...filters), limit: limit + 1 }), limit, cursorOf);
}

export const orderPair = (col: AnyPgColumn, id: AnyPgColumn, dir: 'asc' | 'desc' = 'desc') =>
  dir === 'asc' ? [asc(col), asc(id)] : [desc(col), desc(id)];

export async function keysetValuePage<T extends { id: string; cursorValue: string }>(
  db: DbHandle,
  options: {
    table: KeysetTable;
    column: AnyPgColumn;
    direction?: 'asc' | 'desc';
    cursor?: string | null | undefined;
    limit: number;
    cursorKind?: CursorKind;
    where: (SQL | undefined)[];
    load: (args: LoadArgs) => Promise<T[]>;
  },
): Promise<CursorPage<Omit<T, 'cursorValue'>> | null> {
  const page = await keysetPage(db, {
    ...options,
    valueCursor: (r) => r.cursorValue,
    cursorKind: options.cursorKind ?? 'timestamp',
  });
  return page ? { items: page.items.map(({ cursorValue: _, ...item }) => item), nextCursor: page.nextCursor } : null;
}

export async function listValueKeyset<T extends IdTable>(
  db: DbHandle,
  table: T,
  opts: {
    column: AnyPgColumn;
    direction?: 'asc' | 'desc';
    cursor?: string | null | undefined;
    limit: number;
    cursorKind?: CursorKind;
    where?: (SQL | undefined)[];
  },
): Promise<CursorPage<RowOf<T>> | null> {
  const dir = opts.direction ?? 'desc';
  const kind = opts.cursorKind ?? 'timestamp';
  const order = orderPair(opts.column, table.id, dir);
  const cv = kind === 'timestamp' ? cursorValueSql(opts.column) : opts.column;
  const page = await keysetValuePage(db, {
    table,
    column: opts.column,
    direction: dir,
    cursor: opts.cursor,
    limit: opts.limit,
    cursorKind: kind,
    where: opts.where ?? [],
    load: async ({ where, limit }) => {
      const rows: object[] = await db
        .select({ ...getTableColumns(table), cursorValue: cv as SQL<string> })
        .from(table as AnyPgTable)
        .where(where)
        .orderBy(...order)
        .limit(limit);
      return rows as (RowOf<T> & { cursorValue: string })[];
    },
  });
  return page as CursorPage<RowOf<T>> | null;
}

// ── Generic CRUD Helpers ──

export const first = <T>(rows: T[]): T | null => rows[0] ?? null;

export function mustFirst<T>(rows: T[], label = 'row'): T {
  const row = rows[0];
  if (!row) throw new Error(`${label} returned no row`);
  return row;
}

export function whereAnd(...conds: (SQL | undefined)[]): SQL | undefined {
  const active = conds.filter((c): c is SQL => c !== undefined);
  return active.length > 0 ? and(...active) : undefined;
}

export const optEq = <T>(col: AnyPgColumn, val: T | undefined) => (val !== undefined ? eq(col, val) : undefined);

export const nullOrEq = <T>(col: AnyPgColumn, val: T | null) =>
  val === null ? isNull(col) : or(isNull(col), eq(col, val));

export function pickCols<T extends object, K extends keyof T>(t: T, ...keys: K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) out[k] = t[k];
  return out;
}

export function patchFields<T extends object, E extends object = Record<string, never>>(
  patch: T,
  extra?: E,
): Partial<T> & E {
  const out: Record<string, unknown> = { ...extra };
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) out[k] = v;
  return out as Partial<T> & E;
}

async function selectFirst<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  where: (SQL | undefined)[],
  lock?: 'update' | 'share',
): Promise<RowOf<T> | null> {
  const q = db
    .select()
    .from(table as AnyPgTable)
    .where(whereAnd(...where))
    .limit(1);
  return ((await (lock ? q.for(lock) : q))[0] as RowOf<T> | undefined) ?? null;
}

export const getOne = <T extends AnyPgTable>(db: DbHandle, table: T, ...where: (SQL | undefined)[]) =>
  selectFirst(db, table, where);
export const forUpd = <T extends AnyPgTable>(db: DbHandle, table: T, ...where: (SQL | undefined)[]) =>
  selectFirst(db, table, where, 'update');
export const forShare = <T extends AnyPgTable>(db: DbHandle, table: T, ...where: (SQL | undefined)[]) =>
  selectFirst(db, table, where, 'share');

export const getById = <T extends KeysetTable>(db: DbHandle, table: T, id: string, ...where: (SQL | undefined)[]) =>
  getOne(db, table, eq(table.id, id), ...where);

export async function val<C extends AnyPgColumn>(
  db: DbHandle,
  table: AnyPgTable,
  col: C,
  ...where: (SQL | undefined)[]
): Promise<C['_']['data'] | null> {
  const [row] = await db
    .select({ v: col })
    .from(table)
    .where(whereAnd(...where))
    .limit(1);
  return (row?.v as C['_']['data'] | undefined) ?? null;
}

export async function pluck<C extends AnyPgColumn>(
  db: DbHandle,
  table: AnyPgTable,
  col: C,
  opts?: { where?: (SQL | undefined)[]; orderBy?: (SQL | AnyPgColumn)[]; limit?: number },
): Promise<C['_']['data'][]> {
  const base = db
    .select({ v: col })
    .from(table)
    .where(whereAnd(...(opts?.where ?? [])));
  const ordered = opts?.orderBy?.length ? base.orderBy(...opts.orderBy) : base;
  const rows = opts?.limit !== undefined ? await ordered.limit(opts.limit) : await ordered;
  return rows.map((r) => r.v as C['_']['data']);
}

async function byIdMap<T extends IdTable>(db: DbHandle, table: T, ids: string[]): Promise<Map<string, RowOf<T>>> {
  if (ids.length === 0) return new Map();
  const rows = await listRows(db, table, { where: [inArray(table.id, ids)] });
  return new Map(rows.map((r) => [r.id, r]));
}

export async function listRows<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  opts?: { where?: (SQL | undefined)[]; orderBy?: (SQL | AnyPgColumn)[]; limit?: number },
): Promise<RowOf<T>[]> {
  const base = db
    .select()
    .from(table as AnyPgTable)
    .where(whereAnd(...(opts?.where ?? [])));
  const ordered = opts?.orderBy?.length ? base.orderBy(...opts.orderBy) : base;
  return (opts?.limit !== undefined ? await ordered.limit(opts.limit) : await ordered) as RowOf<T>[];
}

export function listKeyset<T extends IdTable>(
  db: DbHandle,
  table: T,
  opts: {
    where?: (SQL | undefined)[];
    column?: AnyPgColumn;
    direction?: 'asc' | 'desc';
    cursor?: string | null | undefined;
    limit: number;
    valueCursor?: (row: RowOf<T>) => string;
    cursorKind?: CursorKind;
  },
): Promise<CursorPage<RowOf<T>> | null> {
  const dir = opts.direction ?? 'desc';
  const col = opts.column ?? ('createdAt' in table ? (table.createdAt as AnyPgColumn) : undefined);
  if (!col) throw new Error('listKeyset requires opts.column or table.createdAt');
  const order = orderPair(col, table.id, dir);
  return keysetPage<RowOf<T>>(db, {
    table,
    column: col,
    direction: dir,
    cursor: opts.cursor,
    limit: opts.limit,
    where: opts.where ?? [],
    ...(opts.valueCursor ? { valueCursor: opts.valueCursor } : {}),
    ...(opts.cursorKind ? { cursorKind: opts.cursorKind } : {}),
    load: ({ where, limit }) => listRows(db, table, { where: [where], orderBy: order, limit }),
  });
}

export const insertOne = async <T extends AnyPgTable>(db: DbHandle, table: T, values: PgInsertValue<T>) =>
  mustFirst((await db.insert(table).values(values).returning()) as RowOf<T>[]);

export async function insertBatched<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  rows: PgInsertValue<T>[],
  size = 500,
) {
  for (let i = 0; i < rows.length; i += size) await db.insert(table).values(rows.slice(i, i + size));
}

export async function insertIgnore<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  values: PgInsertValue<T>,
  target?: IndexColumn | IndexColumn[],
): Promise<RowOf<T> | null> {
  const q = db.insert(table).values(values);
  return (
    ((await (target ? q.onConflictDoNothing({ target }) : q.onConflictDoNothing()).returning())[0] as
      RowOf<T> | undefined) ?? null
  );
}

export const upsertOne = async <T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  values: PgInsertValue<T>,
  target: IndexColumn | IndexColumn[],
  set: PgUpdateSetSource<T>,
) => mustFirst((await db.insert(table).values(values).onConflictDoUpdate({ target, set }).returning()) as RowOf<T>[]);

export async function replaceChild<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  fkCol: AnyPgColumn,
  parentId: string,
  rows: PgInsertValue<T>[],
) {
  await db.delete(table).where(eq(fkCol, parentId));
  if (rows.length > 0) await db.insert(table).values(rows);
}

export const updateOne = async <T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  set: PgUpdateSetSource<T>,
  ...where: (SQL | undefined)[]
): Promise<RowOf<T> | null> =>
  ((
    await db
      .update(table)
      .set(set)
      .where(whereAnd(...where))
      .returning()
  )[0] as RowOf<T> | undefined) ?? null;

export async function updateFresh<T extends IdTable & { updatedAt: AnyPgColumn }>(
  db: DbHandle,
  table: T,
  id: string,
  patch: PgUpdateSetSource<T>,
  expectedUpdatedAt: Date | undefined,
  staleMessage: string,
): Promise<RowOf<T> | null> {
  const row = await updateById(
    db,
    table,
    id,
    { ...patch, updatedAt: touchUpdatedAt(table.updatedAt) } as PgUpdateSetSource<T>,
    expectedUpdatedAt !== undefined ? notStale(table.updatedAt, expectedUpdatedAt) : undefined,
  );
  if (!row && expectedUpdatedAt !== undefined && (await getById(db, table, id))) {
    throw new AppError('CONFLICT_STALE', staleMessage);
  }
  return row;
}

export const updateById = <T extends KeysetTable>(
  db: DbHandle,
  table: T,
  id: string,
  set: PgUpdateSetSource<T>,
  ...where: (SQL | undefined)[]
) => updateOne(db, table, set, eq(table.id, id), ...where);

export const updateCount = async <T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  set: PgUpdateSetSource<T>,
  ...where: (SQL | undefined)[]
) =>
  execCount(
    await db
      .update(table)
      .set(set)
      .where(whereAnd(...where)),
  );

export const updateExists = async <T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  set: PgUpdateSetSource<T>,
  ...where: (SQL | undefined)[]
) => (await updateCount(db, table, set, ...where)) > 0;

export const deleteOne = async <T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  ...where: (SQL | undefined)[]
): Promise<RowOf<T> | null> =>
  ((
    await db
      .delete(table)
      .where(whereAnd(...where))
      .returning()
  )[0] as RowOf<T> | undefined) ?? null;

export const deleteWhere = async <T extends AnyPgTable>(db: DbHandle, table: T, ...where: (SQL | undefined)[]) =>
  execCount(await db.delete(table).where(whereAnd(...where))) > 0;

export function entityCrud<T extends IdTable>(table: T) {
  return {
    get: (db: DbHandle, id: string, ...where: (SQL | undefined)[]) => getById(db, table, id, ...where),
    lock: (tx: Transaction, id: string, ...where: (SQL | undefined)[]) => forUpd(tx, table, eq(table.id, id), ...where),
    share: (tx: Transaction, id: string, ...where: (SQL | undefined)[]) =>
      forShare(tx, table, eq(table.id, id), ...where),
    del: (db: DbHandle, id: string, ...where: (SQL | undefined)[]) => deleteById(db, table, id, ...where),
    update: (db: DbHandle, id: string, set: PgUpdateSetSource<T>, ...where: (SQL | undefined)[]) =>
      updateById(db, table, id, set, ...where),
    insert: (db: DbHandle, values: PgInsertValue<T>) => insertOne(db, table, values),
    byIds: (db: DbHandle, ids: string[]) => byIdMap(db, table, ids),
    list: (db: DbHandle, opts?: { where?: (SQL | undefined)[]; orderBy?: (SQL | AnyPgColumn)[]; limit?: number }) =>
      listRows(db, table, opts),
    page: (db: DbHandle, opts: Parameters<typeof listKeyset<T>>[2]) => listKeyset(db, table, opts),
  };
}

export function childCrud<T extends IdTable>(table: T, fkCol: AnyPgColumn, defaultOrder?: (SQL | AnyPgColumn)[]) {
  return {
    ...entityCrud(table),
    listByParent: (db: DbHandle, parentId: string, ...where: (SQL | undefined)[]) =>
      listRows(db, table, {
        where: [eq(fkCol, parentId), ...where],
        ...(defaultOrder ? { orderBy: defaultOrder } : {}),
      }),
    getByParent: (db: DbHandle, parentId: string, id: string, ...where: (SQL | undefined)[]) =>
      getOne(db, table, eq(table.id, id), eq(fkCol, parentId), ...where),
    delByParent: (db: DbHandle, parentId: string, id: string, ...where: (SQL | undefined)[]) =>
      deleteWhere(db, table, eq(table.id, id), eq(fkCol, parentId), ...where),
    countByParent: (db: DbHandle, parentId: string, ...where: (SQL | undefined)[]) =>
      countWhere(db, table, eq(fkCol, parentId), ...where),
    replace: (db: DbHandle, parentId: string, rows: PgInsertValue<T>[]) =>
      replaceChild(db, table, fkCol, parentId, rows),
    group: <K extends keyof RowOf<T>>(db: DbHandle, parentIds: string[], key: K) =>
      groupByCol(db, table, fkCol, parentIds, key, defaultOrder),
  };
}

export const deleteById = <T extends KeysetTable>(db: DbHandle, table: T, id: string, ...where: (SQL | undefined)[]) =>
  deleteWhere(db, table, eq(table.id, id), ...where);

export const countWhere = async (db: DbHandle, table: AnyPgTable, ...where: (SQL | undefined)[]) =>
  Number(
    (
      await db
        .select({ total: count() })
        .from(table)
        .where(whereAnd(...where))
    )[0]?.total ?? 0,
  );

export const existsWhere = async (db: DbHandle, table: AnyPgTable, ...where: (SQL | undefined)[]) =>
  (
    await db
      .select({ one: sql<number>`1` })
      .from(table)
      .where(whereAnd(...where))
      .limit(1)
  ).length > 0;

export async function groupByCol<T extends AnyPgTable, K extends keyof RowOf<T>>(
  db: DbHandle,
  table: T,
  col: AnyPgColumn,
  ids: string[],
  key: K,
  orderBy?: (SQL | AnyPgColumn)[],
): Promise<Map<string, RowOf<T>[]>> {
  if (ids.length === 0) return new Map();
  const rows = await listRows(db, table, {
    where: [inArray(col, ids)],
    ...(orderBy ? { orderBy } : {}),
  });
  return Map.groupBy(rows, (row) => String(row[key]));
}

export async function rethrowUnique<T>(fn: () => Promise<T>, onUnique: (err: unknown) => never): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isPgCode(err, '23505')) onUnique(err);
    throw err;
  }
}

function hasPgCause(err: unknown, match: (cause: object) => boolean): boolean {
  let cause: unknown = err;
  for (let depth = 0; depth < 5 && typeof cause === 'object' && cause !== null; depth += 1) {
    if (match(cause)) return true;
    cause = 'cause' in cause ? cause.cause : undefined;
  }
  return false;
}

export const isPgCode = (err: unknown, code: string) => hasPgCause(err, (c) => 'errno' in c && c.errno === code);

export const isFkViolation = (err: unknown) => isPgCode(err, '23503') || isPgCode(err, '23001');

export const textArrayParam = (values: readonly string[]): SQL =>
  sql`${sql.param(Bun.sql.array([...values], 'TEXT'))}::text[]`;

export const isPgConstraint = (err: unknown, codes: string[], constraint: string) =>
  hasPgCause(
    err,
    (c) => 'errno' in c && 'constraint' in c && codes.some((k) => c.errno === k) && c.constraint === constraint,
  );

export const touchUpdatedAt = (column: AnyColumn) =>
  sql`greatest(now(), date_trunc('milliseconds', ${column}) + interval '1 millisecond')`;

export const notStale = (column: AnyColumn, expected: Date) =>
  sql`date_trunc('milliseconds', ${column}) = date_trunc('milliseconds', ${expected}::timestamptz)`;

export function logTailFields(options: {
  tailColumn: AnyColumn;
  truncatedColumn: AnyColumn;
  chunk: string;
  sourceTruncated?: boolean | undefined;
  limitBytes?: number | undefined;
}): { tail: SQL; truncated: SQL } {
  const limit = options.limitBytes ?? 64 * 1024;
  const joined = sql`${options.tailColumn} || ${options.chunk}`;
  const slice = sql`substring(convert_to(${joined}, 'UTF8') from greatest(1, octet_length(convert_to(${joined}, 'UTF8')) - ${limit} + 1))`;
  return {
    tail: sql`(select convert_from(substring(tail.bytes from case
      when octet_length(tail.bytes) = 0 then 1
      when get_byte(tail.bytes, 0) < 128 or get_byte(tail.bytes, 0) >= 192 then 1
      when octet_length(tail.bytes) <= 1 then 2
      when get_byte(tail.bytes, 1) < 128 or get_byte(tail.bytes, 1) >= 192 then 2
      when octet_length(tail.bytes) <= 2 then 3
      when get_byte(tail.bytes, 2) < 128 or get_byte(tail.bytes, 2) >= 192 then 3
      else 4
    end), 'UTF8') from (select ${slice} as bytes) tail)`,
    truncated: sql`${options.truncatedColumn} or ${options.sourceTruncated ?? false} or octet_length(${joined}) > ${limit}`,
  };
}

// ── Shared Locks & Cross-Domain Primitives ──

export const AGENT_BINDINGS_LOCK_KEY = 'agentport.subagent-bindings';

const lockXact = async (tx: Transaction, key: string) => {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
};

export const lockXactShared = async (tx: Transaction, key: string) => {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`);
};

export const lockAgentBindings = (tx: Transaction) => lockXact(tx, AGENT_BINDINGS_LOCK_KEY);
export const lockConcurrentRuns = (tx: Transaction, ownerBusinessId: string) =>
  lockXact(tx, `concurrent_runs:${ownerBusinessId}`);
export const lockAuditChain = (tx: Transaction) => lockXact(tx, 'agentport.audit-chain');
export const lockBootstrap = (tx: Transaction) => lockXact(tx, 'agentport:bootstrap');
export const lockDefaultRuntimeEnvironment = (tx: Transaction) => lockXact(tx, 'agentport.runtime-environment-default');
export const lockKnowledgeSyncSource = (tx: Transaction, sourceId: string) =>
  lockXact(tx, `agentport.knowledge-sync:${sourceId}`);
export const lockPolicyApproval = (tx: Transaction, requestedBy: string, payloadHash: string, destination: string) =>
  lockXact(tx, `agentport.policy-approval:${JSON.stringify([requestedBy, payloadHash, destination])}`);

export async function lockAgentTree(tx: Transaction, agentId: string, subAgentIds?: string[]) {
  const children =
    subAgentIds?.length === 0
      ? []
      : await pluck(tx, S.agents, S.agents.id, {
          where: [
            subAgentIds === undefined ? eq(S.agents.parentId, agentId) : inArray(S.agents.id, subAgentIds),
            eq(S.agents.enabled, true),
          ],
          orderBy: [asc(S.agents.id)],
        });
  const keys = [...new Set([agentId, ...children])].sort().map((id) => `agent:${id}`);
  if (keys.length === 1 && keys[0] !== undefined) {
    await lockXactShared(tx, keys[0]);
  } else if (keys.length > 1) {
    await tx.execute(
      sql`select pg_advisory_xact_lock_shared(hashtextextended(k, 0)) from unnest(${textArrayParam(keys)}) as k`,
    );
  }
}

export async function lockRunResources(tx: Transaction, agentId: string, subAgentIds?: string[]) {
  await lockXactShared(tx, AGENT_BINDINGS_LOCK_KEY);
  await lockAgentTree(tx, agentId, subAgentIds);
}

export const resourceTables = {
  knowledge_base: S.knowledgeBases,
  data_domain: S.dataDomains,
  skill: S.skills,
  server: S.servers,
  plugin: S.plugins,
  runtime_environment: S.runtimeEnvironments,
};

export const getRunChannelAccess = async (
  db: DbHandle,
  i: { channelId: string; agentId: string; conversationId: string; businessId: string },
) =>
  first(
    await db
      .select({
        role: S.channelMembers.role,
        archivedAt: S.channels.archivedAt,
        bindingStatus: S.channelAgentBindings.status,
        conversationChannelId: S.conversations.channelId,
        conversationAgentId: S.conversations.agentId,
      })
      .from(S.channelAgentBindings)
      .innerJoin(S.conversations, eq(S.conversations.id, i.conversationId))
      .innerJoin(S.channels, eq(S.channels.id, i.channelId))
      .leftJoin(
        S.channelMembers,
        and(eq(S.channelMembers.channelId, i.channelId), eq(S.channelMembers.businessId, i.businessId)),
      )
      .where(
        and(
          eq(S.channelAgentBindings.channelId, i.channelId),
          eq(S.channelAgentBindings.agentId, i.agentId),
          eq(S.channelAgentBindings.conversationId, i.conversationId),
        ),
      )
      .limit(1),
  );

export const markChannelWakeEnqueued = (db: DbHandle, i: { id: string; claimedAt: Date }) =>
  updateExists(
    db,
    S.channelWakes,
    { status: 'enqueued', updatedAt: new Date() },
    eq(S.channelWakes.id, i.id),
    eq(S.channelWakes.status, 'dispatching'),
    eq(S.channelWakes.claimedAt, i.claimedAt),
  );

export function resourceScopeWhere(access: ResourceAccessFilter, idCol: SQLWrapper, ownerCol: SQLWrapper) {
  if (access.platform) return undefined;
  const v: SQL[] = [];
  if (access.own) v.push(sql`${ownerCol} = ${access.businessId}`);
  if (access.grantedIds.length > 0) v.push(inArray(idCol, [...access.grantedIds]));
  return v.length === 0 ? sql`false` : sql`(${sql.join(v, sql` or `)})`;
}

export async function createNotification(
  db: DbHandle,
  input: Omit<typeof S.notifications.$inferInsert, 'id' | 'readAt' | 'createdAt'>,
) {
  await db
    .insert(S.notifications)
    .values({ id: newId('notification'), ...input })
    .onConflictDoNothing();
}

export const PRUNE_BATCH = 1000;

export const execCount = (res: unknown) => Number((res as { count?: number } | null | undefined)?.count ?? 0);

export async function pruneInBatches(step: (limit: number) => Promise<number>, limit = PRUNE_BATCH): Promise<number> {
  let total = 0;
  while (true) {
    const n = await step(limit);
    total += n;
    if (n < limit) return total;
  }
}

export async function listAlertRecipientBusinessIds(db: DbHandle) {
  return (
    await db
      .selectDistinct({ businessId: S.authUsers.businessId })
      .from(S.authUsers)
      .innerJoin(S.userRoles, eq(S.userRoles.businessId, S.authUsers.businessId))
      .innerJoin(S.roles, eq(S.roles.id, S.userRoles.roleId))
      .where(and(eq(S.roles.systemKey, 'admin'), eq(S.authUsers.disabled, false)))
  ).map((r) => r.businessId);
}
