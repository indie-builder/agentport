import type { HealthMetrics } from '@agentport/shared';
import { RedisClient, version } from 'bun';
import { sql } from 'drizzle-orm';
import type { Hono } from 'hono';
import type { Logger } from 'pino';
import { getKnowledgeQueue, getQueue, jobCounts } from '../queue/producer.js';
import { type AppContext, type HttpEnv, requestContext } from './context.js';
import { access } from './middleware.js';

const CHECK_TIMEOUT_MS = 1_500;
let redisClient: RedisClient | null = null;

async function withTimeout<T>(ms: number, message: string, fn: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms).unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function attempt<T>(log: Logger, name: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await withTimeout(CHECK_TIMEOUT_MS, 'timeout', fn);
  } catch (err) {
    log.warn({ err }, `metrics: ${name} unavailable`);
    return null;
  }
}

async function pingRedis(deps: AppContext): Promise<number> {
  if (!redisClient)
    redisClient = new RedisClient(deps.config.REDIS_URL, { connectionTimeout: CHECK_TIMEOUT_MS });
  const client = redisClient;
  const started = Date.now();
  try {
    await withTimeout(CHECK_TIMEOUT_MS, 'redis ping timeout', () => client.ping());
    return Date.now() - started;
  } catch (err) {
    if (redisClient === client) {
      client.close();
      redisClient = null;
    }
    throw err;
  }
}

async function collectMetrics(deps: AppContext): Promise<HealthMetrics> {
  const [queue, knowledgeQueue, redisPing, dbPing] = await Promise.all([
    attempt(deps.log, 'queue', () => jobCounts(getQueue(), { waitingTimeoutMs: 1_000 })),
    attempt(deps.log, 'knowledge queue', () =>
      jobCounts(getKnowledgeQueue(), { waitingTimeoutMs: 1_000 }),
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
    db: {
      connected: dbPing !== null,
      pingMs: dbPing,
      maxConnections: deps.client.options.max ?? null,
    },
    redis: redisPing,
  };
}

export function closeHealth(): void {
  redisClient?.close();
  redisClient = null;
}

export function registerHealthHttp(app: Hono<HttpEnv>): void {
  app.get(
    '/health/metrics',
    access({ kind: 'permission', permissionId: 'operations.read' }),
    async (c) => c.json(await collectMetrics(requestContext(c))),
  );
  app.get('/health/live', access({ kind: 'public', reason: 'liveness probe' }), (c) =>
    c.json({ status: 'ok' }),
  );
  app.get('/health/ready', access({ kind: 'public', reason: 'readiness probe' }), async (c) => {
    const context = requestContext(c);
    const checks = { db: 'ok' as 'ok' | 'error', redis: 'ok' as 'ok' | 'error' };
    try {
      await context.db.execute(sql`select 1`);
    } catch (err) {
      context.log.error({ err }, 'readiness: db check failed');
      checks.db = 'error';
    }
    try {
      await pingRedis(context);
    } catch (err) {
      context.log.error({ err }, 'readiness: redis check failed');
      checks.redis = 'error';
    }
    const ok = checks.db === 'ok' && checks.redis === 'ok';
    return c.json({ status: ok ? 'ok' : 'degraded', ...checks }, ok ? 200 : 503);
  });
}
