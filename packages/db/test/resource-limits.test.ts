import { expect, it } from 'bun:test';
import { createDb } from '../src/client.js';

const url = (): string => process.env.DATABASE_URL ?? '';

it('configures default statement_timeout to 15s', async () => {
  const { client } = createDb(url());
  try {
    const rows = await client.unsafe<{ statement_timeout: string }[]>('show statement_timeout');
    expect(rows[0]?.statement_timeout).toBe('15s');
  } finally {
    await client.close();
  }
});

it('cancels slow SQL instead of holding a pool slot indefinitely', async () => {
  const { client } = createDb(url(), { statementTimeout: '300ms' });
  try {
    let error: unknown;
    try {
      await client.unsafe('select pg_sleep(2)');
    } catch (caught) {
      error = caught;
    }
    expect((error as { errno?: string } | undefined)?.errno).toBe('57014');
  } finally {
    await client.close();
  }
});

it('times out waiting for an exhausted connection pool', async () => {
  const { client } = createDb(url(), { max: 1, poolWaitTimeoutMs: 250 });
  const held = await client.reserve();
  try {
    let error: unknown;
    try {
      const extra = await client.reserve();
      extra.release();
    } catch (caught) {
      error = caught;
    }
    expect(String((error as Error | undefined)?.message)).toMatch(/timeout/i);
  } finally {
    held.release();
    await client.close();
  }
});
