import type { HealthMetrics } from '@agentport/shared';
import { RedisClient, version } from 'bun';
import { sql } from 'drizzle-orm';
import type { Hono } from 'hono';
import type { Logger } from 'pino';
import { jobCounts } from '../queue/metrics.js';
import { getKnowledgeQueue, getQueue } from '../queue/producer.js';
import { type AppContext, type HttpEnv, requestContext } from './context.js';
import { access } from './middleware.js';

const CHECK_TIMEOUT_MS = 1_500;
const WAITING_TIMEOUT_MS = 1_000;
let redisClient: RedisClient | null = null;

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
  redisClient ??= new RedisClient(deps.config.REDIS_URL, { connectionTimeout: CHECK_TIMEOUT_MS });
  const client = redisClient;
  const started = Date.now();
  try {
    await withTimeout(() => client.ping(), 'redis ping timeout');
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
  const [queue, knowledgeQueue, redis, dbPing] = await Promise.all([
    attempt(deps.log, 'queue', () =>
      jobCounts(getQueue(), { waitingTimeoutMs: WAITING_TIMEOUT_MS }),
    ),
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
    db: {
      connected: dbPing !== null,
      pingMs: dbPing,
      maxConnections: deps.client.options.max ?? null,
    },
    redis,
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
    const ctx = requestContext(c);
    const [db, redis] = await Promise.all([
      ctx.db.execute(sql`select 1`).then(
        () => 'ok' as const,
        (err) => {
          ctx.log.error({ err }, 'readiness: db check failed');
          return 'error' as const;
        },
      ),
      pingRedis(ctx).then(
        () => 'ok' as const,
        (err) => {
          ctx.log.error({ err }, 'readiness: redis check failed');
          return 'error' as const;
        },
      ),
    ]);
    const ok = db === 'ok' && redis === 'ok';
    return c.json({ status: ok ? 'ok' : 'degraded', db, redis }, ok ? 200 : 503);
  });
}
