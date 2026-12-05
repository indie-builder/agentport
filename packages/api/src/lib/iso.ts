export type IsoDates<T> = {
  [K in keyof T]: T[K] extends Date ? string : T[K] extends Date | null ? string | null : T[K];
};

export function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function isoDates<T extends object, E extends object>(
  row: T,
  extra: E,
): Omit<IsoDates<T>, keyof E> & E;
export function isoDates<T extends object>(row: T): IsoDates<T>;
export function isoDates(
  row: Record<string, unknown>,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Date ? v.toISOString() : v;
  return extra ? { ...out, ...extra } : out;
}

export function pickIso<T extends object, K extends keyof T, E extends object>(
  row: T,
  keys: readonly K[],
  extra: E,
): Omit<IsoDates<Pick<T, K>>, keyof E> & E;
export function pickIso<T extends object, K extends keyof T>(
  row: T,
  keys: readonly K[],
): IsoDates<Pick<T, K>>;
export function pickIso(
  row: Record<string, unknown>,
  keys: readonly string[],
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const v = row[k];
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return extra ? { ...out, ...extra } : out;
}

export function omitIso<T extends object, K extends keyof T, E extends object>(
  row: T,
  keys: readonly K[],
  extra: E,
): Omit<IsoDates<Omit<T, K>>, keyof E> & E;
export function omitIso<T extends object, K extends keyof T>(
  row: T,
  keys: readonly K[],
): IsoDates<Omit<T, K>>;
export function omitIso(
  row: Record<string, unknown>,
  keys: readonly string[],
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const skip = new Set(keys);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (!skip.has(k)) out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return extra ? { ...out, ...extra } : out;
}
