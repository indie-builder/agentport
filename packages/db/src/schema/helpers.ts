import { type AnyColumn, sql } from 'drizzle-orm';
import { type AnyPgColumn, check, jsonb, text, timestamp } from 'drizzle-orm/pg-core';

export const idPk = () => text('id').primaryKey();
export const ts = (name: string) => timestamp(name, { withTimezone: true });
export const tsNow = (name: string) => ts(name).notNull().defaultNow();
export const createdAtCol = () => ({ createdAt: tsNow('created_at') });
export const timestamps = () => ({
  createdAt: tsNow('created_at'),
  updatedAt: tsNow('updated_at'),
});
export const ownerCols = () => ({ ownerBusinessId: text('owner_business_id') });
export const fk = (
  name: string,
  ref: () => AnyPgColumn,
  onDelete: 'cascade' | 'set null' | 'restrict' = 'cascade',
) => text(name).notNull().references(ref, { onDelete });
export const fkNull = (
  name: string,
  ref: () => AnyPgColumn,
  onDelete: 'cascade' | 'set null' | 'restrict' = 'set null',
) => text(name).references(ref, { onDelete });
export const enumCol = <T extends string>(name: string, opts: readonly T[]) =>
  text(name, { enum: opts as [T, ...T[]] });
export const sqlList = (opts: readonly string[]) => sql.raw(opts.map((o) => `'${o}'`).join(', '));
export const inCheck = (name: string, col: AnyColumn, opts: readonly string[]) =>
  check(name, sql`${col} in (${sqlList(opts)})`);
export const nullInCheck = (name: string, col: AnyColumn, opts: readonly string[]) =>
  check(name, sql`${col} is null or ${col} in (${sqlList(opts)})`);
export const jsonArr = <T = string>(name: string) => jsonb(name).$type<T[]>().notNull().default([]);
export const jsonObj = <T extends Record<string, unknown> = Record<string, unknown>>(
  name: string,
) =>
  jsonb(name)
    .$type<T>()
    .notNull()
    .default({} as T);
