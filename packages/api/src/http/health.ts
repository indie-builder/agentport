import type { Logger } from '@agentport/core/logger';
import type { HealthMetrics } from '@agentport/shared';
import { version } from 'bun';
import { sql } from 'drizzle-orm';
import type { Hono } from 'hono';

import { jobCounts } from '../queue/metrics.js';
import { createLazyRedis, getKnowledgeQueue, getQueue } from '../queue/producer.js';
import { type AppContext, type HttpEnv, requestContext } from './context.js';
import { access } from './middleware.js';

const CHECK_TIMEOUT_MS = 1_500;
const WAITING_TIMEOUT_MS = 1_000;
const healthRedis = createLazyRedis({ connectionTimeout: CHECK_TIMEOUT_MS });

async function withTimeout<T>(fn: () => Promise<T>, msg: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(msg)), CHECK_TIMEOUT_MS).unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const attempt = <T>(log: Logger, name: string, fn: () => Promise<T>): Promise<T | null> =>
  withTimeout(fn, 'timeout').catch((err) => {
    log.warn({ err }, `metrics: ${name} unavailable`);
    return null;
  });

async function pingRedis(deps: AppContext): Promise<number> {
  const client = await healthRedis.get(deps.config.REDIS_URL);
  const started = Date.now();
  try {
    await withTimeout(() => client.ping(), 'redis ping timeout');
    return Date.now() - started;
  } catch (err) {
    healthRedis.drop(deps.config.REDIS_URL, client);
    throw err;
  }
}

async function collectMetrics(deps: AppContext): Promise<HealthMetrics> {
  const [queue, knowledgeQueue, redis, dbPing] = await Promise.all([
    attempt(deps.log, 'queue', () => jobCounts(getQueue(), { waitingTimeoutMs: WAITING_TIMEOUT_MS })),
    attempt(deps.log, 'knowledge queue', () =>
      jobCounts(getKnowledgeQueue(), { waitingTimeoutMs: WAITING_TIMEOUT_MS }),
    ),
    attempt(deps.log, 'redis', async () => ({ pingMs: await pingRedis(deps) })),
    attempt(deps.log, 'postgres', async () => {
      const started = performance.now();
      await deps.client`select 1`;
      return Math.round(performance.now() - started);
    }),
  ]);
  return {
    process: {
      uptimeSeconds: Math.round(process.uptime()),
      memoryRssBytes: process.memoryUsage().rss,
      bunVersion: version,
    },
    queue,
    knowledgeQueue,
    db: { connected: dbPing !== null, pingMs: dbPing, maxConnections: deps.client.options.max ?? null },
    redis,
  };
}

export const closeHealth = () => healthRedis.close();

export function registerHealthHttp(app: Hono<HttpEnv>): void {
  app.get('/health/metrics', access({ kind: 'permission', permissionId: 'operations.read' }), async (c) =>
    c.json(await collectMetrics(requestContext(c))),
  );
  app.get('/health/live', access({ kind: 'public', reason: 'liveness probe' }), (c) => c.json({ status: 'ok' }));
  app.get('/health/ready', access({ kind: 'public', reason: 'readiness probe' }), async (c) => {
    const ctx = requestContext(c);
    const probe = (name: string, p: Promise<unknown>) =>
      p.then(
        () => 'ok' as const,
        (err) => {
          ctx.log.error({ err }, `readiness: ${name} check failed`);
          return 'error' as const;
        },
      );
    const [db, redis] = await Promise.all([probe('db', ctx.db.execute(sql`select 1`)), probe('redis', pingRedis(ctx))]);
    const ok = db === 'ok' && redis === 'ok';
    return c.json({ status: ok ? 'ok' : 'degraded', db, redis }, ok ? 200 : 503);
  });
}
