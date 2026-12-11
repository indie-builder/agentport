export type IsoDates<T> = {
  [K in keyof T]: T[K] extends Date ? string : T[K] extends Date | null ? string | null : T[K];
};

const normVal = (v: unknown) => (v instanceof Date ? v.toISOString() : v);

export const toIso = (value: Date | string | null): string | null =>
  value === null ? null : value instanceof Date ? value.toISOString() : new Date(value).toISOString();

export function isoDates<T extends object, E extends object>(row: T, extra: E): Omit<IsoDates<T>, keyof E> & E;
export function isoDates<T extends object>(row: T): IsoDates<T>;
export function isoDates(row: Record<string, unknown>, extra?: Record<string, unknown>): Record<string, unknown> {
  const out = Object.fromEntries(Object.entries(row).map(([k, v]) => [k, normVal(v)]));
  return extra ? { ...out, ...extra } : out;
}

export function pickIso<T extends object, K extends keyof T, E extends object>(
  row: T,
  keys: readonly K[],
  extra: E,
): Omit<IsoDates<Pick<T, K>>, keyof E> & E;
export function pickIso<T extends object, K extends keyof T>(row: T, keys: readonly K[]): IsoDates<Pick<T, K>>;
export function pickIso(
  row: Record<string, unknown>,
  keys: readonly string[],
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const out = Object.fromEntries(keys.map((k) => [k, normVal(row[k])]));
  return extra ? { ...out, ...extra } : out;
}

export function omitIso<T extends object, K extends keyof T, E extends object>(
  row: T,
  keys: readonly K[],
  extra: E,
): Omit<IsoDates<Omit<T, K>>, keyof E> & E;
export function omitIso<T extends object, K extends keyof T>(row: T, keys: readonly K[]): IsoDates<Omit<T, K>>;
export function omitIso(
  row: Record<string, unknown>,
  keys: readonly string[],
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const skip = new Set(keys);
  const out = Object.fromEntries(Object.entries(row).flatMap(([k, v]) => (skip.has(k) ? [] : [[k, normVal(v)]])));
  return extra ? { ...out, ...extra } : out;
}
