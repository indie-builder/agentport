import { SQL } from 'bun';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sql';
import { PgJsonb } from 'drizzle-orm/pg-core';

import { schema } from './schema.js';

// Bun.SQL with `prepare: true` binds JS strings for jsonb OID as JSONB string scalars,
// double-encoding Drizzle's JSON.stringify output. Casting via text preserves exact JSONB values.
Object.defineProperty(PgJsonb.prototype, 'mapToDriverValue', {
  value: (value: unknown) => sql`${JSON.stringify(value)}::text::jsonb`,
  configurable: true,
  writable: true,
});

export type Database = ReturnType<typeof createDb>['db'];
export type DatabaseClient = SQL;
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
export type DbHandle = Database | Transaction;

const DEFAULT_STATEMENT_TIMEOUT = '15s';
const POOL_WAIT_TIMEOUT_MS = 5_000;

export interface CreateDbOptions {
  max?: number | undefined;
  prepare?: boolean | undefined;
  statementTimeout?: string | undefined;
  poolWaitTimeoutMs?: number | undefined;
}

type QueryValues = unknown[] | Record<string, unknown> | undefined;

export function isoDateParams(values: QueryValues): QueryValues {
  if (!Array.isArray(values) || !values.some((value) => value instanceof Date)) return values;
  return values.map((value) => (value instanceof Date ? value.toISOString() : value));
}

function isTransactionSql(client: SQL): client is Bun.TransactionSQL {
  return 'savepoint' in client && typeof client.savepoint === 'function';
}

function withIsoDateParams<T extends SQL>(client: T): T {
  const unsafe = client.unsafe.bind(client);
  client.unsafe = (text, values) => unsafe(text, isoDateParams(values));
  const begin = client.begin.bind(client);
  client.begin = ((
    first: string | ((tx: Bun.TransactionSQL) => unknown),
    second?: (tx: Bun.TransactionSQL) => unknown,
  ) => {
    if (typeof first === 'string') {
      return begin(first, (tx) => second?.(withIsoDateParams(tx)));
    }
    return begin((tx) => first(withIsoDateParams(tx)));
  }) as typeof client.begin;
  if (isTransactionSql(client)) {
    const savepoint = client.savepoint.bind(client);
    client.savepoint = ((
      first: string | ((sp: Bun.SavepointSQL) => unknown),
      second?: (sp: Bun.SavepointSQL) => unknown,
    ) => {
      if (typeof first === 'string') {
        return savepoint(first, (sp) => second?.(withIsoDateParams(sp)));
      }
      return savepoint((sp) => first(withIsoDateParams(sp)));
    }) as typeof client.savepoint;
  }
  return client;
}

export function createDb(connectionString: string, options?: CreateDbOptions) {
  const max = options?.max ?? 10;
  const prepare = options?.prepare ?? true;
  const statementTimeout = options?.statementTimeout ?? DEFAULT_STATEMENT_TIMEOUT;
  const poolWaitTimeoutMs = options?.poolWaitTimeoutMs ?? POOL_WAIT_TIMEOUT_MS;
  const client = new SQL(connectionString, {
    max,
    connectionTimeout: 5,
    prepare,
    connection: { statement_timeout: statementTimeout, client_connection_check_interval: '1s' },
  });
  const acquire = client.reserve.bind(client);
  client.reserve = (reserveOptions) => {
    const timeout = AbortSignal.timeout(poolWaitTimeoutMs);
    const signal = reserveOptions?.signal ? AbortSignal.any([reserveOptions.signal, timeout]) : timeout;
    return acquire({ signal }).then(
      (reserved) => withIsoDateParams(reserved),
      (err: unknown) => {
        if (timeout.aborted && !reserveOptions?.signal?.aborted) {
          throw new DOMException(`数据库连接池等待超时 (timeout): ${poolWaitTimeoutMs}ms`, 'TimeoutError');
        }
        throw err;
      },
    );
  };
  withIsoDateParams(client);
  const db = drizzle(client, { schema });
  return { db, client };
}
