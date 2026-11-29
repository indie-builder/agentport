import { and, type Column, eq, type GetColumnData, type SQL, type SQLWrapper } from 'drizzle-orm';

export type DefinedFields<T extends Record<string, unknown>> = {
  [K in keyof T]?: Exclude<T[K], undefined>;
};

export function whereAll(...conditions: (SQL | false | null | undefined)[]): SQL | undefined {
  const active = conditions.filter((condition): condition is SQL => Boolean(condition));
  return active.length === 0 ? undefined : and(...active);
}

export function eqIf<TColumn extends Column>(
  column: TColumn,
  value: GetColumnData<TColumn, 'raw'> | SQLWrapper | undefined,
): SQL | undefined {
  return value === undefined ? undefined : eq(column, value);
}

export function when<T>(condition: unknown, build: () => T): T | undefined {
  return condition ? build() : undefined;
}

export function defined<V, R>(value: V | undefined, build: (value: V) => R): R | undefined {
  return value === undefined ? undefined : build(value);
}

export function definedPatch<T extends Record<string, unknown>>(patch: T): DefinedFields<T> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) result[key] = value;
  }
  return result as DefinedFields<T>;
}
