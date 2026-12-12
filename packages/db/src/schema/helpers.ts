import { type AnyColumn, type SQL, sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  type ExtraConfigColumn,
  index,
  integer,
  jsonb,
  numeric,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

type Split<T extends string> = T extends `${infer H} ${infer R}` ? H | Split<R> : T;
type Opts<T extends string = string> = readonly T[] | { readonly options: readonly T[] };
type IdxCol = Partial<ExtraConfigColumn> | SQL;
type OnDel = 'cascade' | 'set null' | 'restrict';

const toSnake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const toOpts = <T extends string>(o: Opts<T>): readonly T[] => ('options' in o ? o.options : o);
const mapCols =
  <R>(fn: (n: string) => R) =>
  <const K extends string>(keys: K) =>
    Object.fromEntries(keys.split(' ').map((k) => [k, fn(toSnake(k))])) as Record<Split<K>, R>;
const asCols = (c: IdxCol | [IdxCol, ...IdxCol[]]): [IdxCol, ...IdxCol[]] => (Array.isArray(c) ? c : [c]);

export const idPk = () => text('id').primaryKey();
export const txt = (n: string) => text(n).notNull();
export const txtDef = (n: string, d = '') => text(n).notNull().default(d);
export const boolDef = (n: string, d = false) => boolean(n).notNull().default(d);
export const intReq = (n: string) => integer(n).notNull();
export const intDef = (n: string, d = 0) => integer(n).notNull().default(d);
export const bigIntDef = (n: string, d = 0) => bigint(n, { mode: 'number' }).notNull().default(d);
export const num = (n: string, precision: number, scale: number) => numeric(n, { precision, scale });
export const numDef = (n: string, precision: number, scale: number, d: string) =>
  numeric(n, { precision, scale }).notNull().default(d);
export const ts = (n: string) => timestamp(n, { withTimezone: true });
export const tsNow = (n: string) => ts(n).notNull().defaultNow();
export const createdAtCol = () => ({ createdAt: tsNow('created_at') });
export const timestamps = () => ({ createdAt: tsNow('created_at'), updatedAt: tsNow('updated_at') });
export const ownerCols = () => ({ ownerBusinessId: text('owner_business_id') });
export const ownerColsReq = () => ({ ownerBusinessId: txt('owner_business_id') });
export const fk = (n: string, ref: () => AnyPgColumn, onDelete: OnDel = 'cascade') =>
  text(n).notNull().references(ref, { onDelete });
export const fkNull = (n: string, ref: () => AnyPgColumn, onDelete: OnDel = 'set null') =>
  text(n).references(ref, { onDelete });
export const enumCol = <T extends string>(n: string, o: Opts<T>) => text(n, { enum: toOpts(o) as [T, ...T[]] });
export const enumReq = <T extends string>(n: string, o: Opts<T>) => enumCol(n, o).notNull();
export const enumDef = <T extends string>(n: string, o: Opts<T>, d: NoInfer<T>) => enumCol(n, o).notNull().default(d);
export const jsonCol = <T>(n: string) => jsonb(n).$type<T>();
export const jsonReq = <T>(n: string) => jsonb(n).$type<T>().notNull();
export const jsonArr = <T = string>(n: string) => jsonb(n).$type<T[]>().notNull().default([]);
export const jsonObj = <T extends Record<string, unknown> = Record<string, unknown>>(n: string) =>
  jsonb(n)
    .$type<T>()
    .notNull()
    .default({} as T);

export const txts = mapCols(txt);
export const nTxts = mapCols((n) => text(n));
export const txtDefs = mapCols((n) => txtDef(n));
export const boolDefs = mapCols((n) => boolDef(n));
export const nInts = mapCols((n) => integer(n));
export const intDefs = mapCols((n) => intDef(n));
export const tsCols = mapCols(ts);

export const nn = (col: AnyColumn) => sql`${col} is not null`;
export const sqlList = (o: Opts) =>
  sql.raw(
    toOpts(o)
      .map((v) => `'${v}'`)
      .join(', '),
  );
export const inCheck = (n: string, col: AnyColumn, o: Opts) => check(n, sql`${col} in (${sqlList(o)})`);
export const nullInCheck = (n: string, col: AnyColumn, o: Opts) =>
  check(n, sql`${col} is null or ${col} in (${sqlList(o)})`);
export const ratioCheck = (n: string, col: AnyColumn) => check(n, sql`${col} >= 0 and ${col} <= 1`);
export const jsonStrArrCheck = (n: string, col: AnyColumn) =>
  check(n, sql`jsonb_typeof(${col}) = 'array' and not jsonb_path_exists(${col}, '$[*] ? (@.type() != "string")')`);
export const idx = (n: string, c: IdxCol | [IdxCol, ...IdxCol[]], w?: SQL) => {
  const i = index(n).on(...asCols(c));
  return w ? i.where(w) : i;
};
export const uidx = (n: string, c: IdxCol | [IdxCol, ...IdxCol[]], w?: SQL) => {
  const i = uniqueIndex(n).on(...asCols(c));
  return w ? i.where(w) : i;
};
