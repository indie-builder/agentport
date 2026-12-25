import { createServiceLogger, logEvent, requestScopedLogger } from '@agentport/core/logger';
import { createDb, type Database, type DatabaseClient } from '@agentport/db';
import { SESSION_CLEANUP_TIMEOUT_MS } from '@agentport/shared';
import { Hono } from 'hono';
import { requestId } from 'hono/request-id';
import { matchedRoutes, routePath } from 'hono/route';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

import { type Config, resolveRuntimeFlags } from './config.js';
import type { AppContext, HttpEnv, RequestContext } from './http/context.js';
import { AppError, errorProblem } from './http/errors.js';
import { registerHealthHttp } from './http/health.js';
import { createSecurity } from './http/security.js';
import { createAuth } from './modules/auth/better-auth.js';
import { ensureBootstrap, ensureDefaultAssistant } from './modules/auth/bootstrap.js';
import { defaultPasswordCrypto, type PasswordCrypto } from './modules/auth/password.js';
import { authenticate } from './modules/auth/session.js';
import { closeJobWaiters } from './queue/job-wait.js';
import { configureQueueProducer } from './queue/producer.js';
import { closeScheduleQueue, configureScheduleLogger } from './queue/schedule.js';
import { closeSharedRedis } from './redis/client.js';
import { registerRoutes } from './routes/index.js';
import type { AppRuntime } from './types.js';

const { version }: { version: string } = await Bun.file(new URL('../../../package.json', import.meta.url)).json();

export function extractClientIp(req: Pick<Request, 'headers'>, trustProxy: boolean, directIp = 'unknown'): string {
  if (!trustProxy) return directIp;
  const forwarded = req.headers.get('x-forwarded-for');
  if (!forwarded) return directIp;
  const last = forwarded
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .at(-1);
  return last ?? directIp;
}

export const shouldLogRequest = (path: string): boolean =>
  path.startsWith('/api/') || path === '/mcp' || path.startsWith('/mcp/') || path.startsWith('/tool-approvals/');

export async function buildApp(
  config: Config,
  options: {
    timeout?: ((request: Request, seconds: number) => void) | undefined;
    sessionCleanupTimeoutMs?: number | undefined;
    db?: Database | undefined;
    client?: DatabaseClient | undefined;
    passwordCrypto?: PasswordCrypto | undefined;
  } = {},
): Promise<AppRuntime> {
  const sessionCleanupTimeoutMs = options.sessionCleanupTimeoutMs ?? SESSION_CLEANUP_TIMEOUT_MS;
  const passwordCrypto = options.passwordCrypto ?? defaultPasswordCrypto;
  const log = createServiceLogger({
    service: 'api',
    env: config.NODE_ENV,
    version,
    level: config.LOG_LEVEL,
    pretty: config.NODE_ENV === 'development',
  });
  configureQueueProducer(config.REDIS_URL, log);
  configureScheduleLogger(log);
  const ownsDb = options.db === undefined;
  const { db, client } = options.db
    ? { db: options.db, client: options.client ?? options.db.$client }
    : createDb(config.DATABASE_URL, { max: config.DB_POOL_MAX });
  const app = new Hono<HttpEnv>();
  const { trustProxy } = resolveRuntimeFlags(config);
  const context: AppContext = {
    db,
    client,
    config,
    log,
    auth: createAuth(config, db, passwordCrypto),
    authenticate,
    passwordCrypto,
  };
  const security = createSecurity(context);
  let closing: Promise<void> | undefined;
  const runtime: AppRuntime = {
    ...context,
    app,
    close: () => {
      closing ??= (async () => {
        closeSharedRedis();
        await Promise.allSettled([security.close(), closeScheduleQueue(), closeJobWaiters()]);
        if (ownsDb) await client.close();
      })();
      return closing;
    },
  };

  app.use('*', requestId({ generator: () => `req_${crypto.randomUUID().replaceAll('-', '')}` }));
  app.use('*', async (c, next) => {
    const id = c.get('requestId');
    const fallback = c.env?.remoteAddress ?? 'unknown';
    const remoteAddress = extractClientIp(c.req.raw, trustProxy, fallback);
    let scopedLog: AppContext['log'] | undefined;
    const req: RequestContext = {
      ...context,
      get log() {
        return (scopedLog ??= requestScopedLogger(log, id));
      },
      principal: null,
      requestId: id,
      request: c.req.raw,
      responseHeaders: new Headers(),
      remoteAddress,
      startedAt: performance.now(),
      limit: (max, bucket) => security.limit(c, max, bucket),
      limitGlobal: (routeLimit) => security.limitGlobal(c, routeLimit),
    };
    c.set('context', req);
    await next();
    if (
      c.req.path.startsWith('/api/') &&
      c.res.status >= 400 &&
      c.res.headers.get('content-type')?.includes('application/json')
    ) {
      c.header('content-type', 'application/problem+json; charset=utf-8');
    }
    req.responseHeaders.forEach((v, k) => {
      if (k !== 'set-cookie') c.header(k, v);
    });
    for (const cookie of req.responseHeaders.getSetCookie()) c.header('set-cookie', cookie, { append: true });
    if (shouldLogRequest(c.req.path) && c.get('requestFailed') !== true) {
      const responseTime = Math.round(performance.now() - req.startedAt);
      const details = {
        route:
          req.route ??
          matchedRoutes(c).findLast((r) => r.path !== '/*' && r.path !== '/api/*')?.path ??
          routePath(c, -1),
        statusCode: c.res.status,
        responseTime,
      };
      logEvent(req.log, 'request completed', details);
      if (responseTime > 2_000 && !c.res.headers.get('content-type')?.includes('text/event-stream'))
        logEvent(req.log, 'slow request', details, 'warn');
    }
  });
  app.onError((error, c) => {
    c.set('requestFailed', true);
    const req = c.get('context');
    const body = errorProblem(req.requestId, error);
    logEvent(
      req.log,
      'request failed',
      {
        route: req.route ?? routePath(c),
        statusCode: body.status,
        responseTime: Math.round(performance.now() - req.startedAt),
        code: body.code,
      },
      body.status >= 500 ? 'error' : 'warn',
      body.status === 401 ? undefined : { err: error },
    );
    return c.body(JSON.stringify(body), body.status as ContentfulStatusCode, {
      'content-type': 'application/problem+json; charset=utf-8',
    });
  });
  app.notFound((c) => {
    const body = errorProblem(
      c.get('context').requestId,
      new AppError('NOT_FOUND', `Route ${c.req.method} ${c.req.path} not found`),
    );
    return c.body(JSON.stringify(body), 404, {
      'content-type': 'application/problem+json; charset=utf-8',
    });
  });
  for (const mw of security.middleware) app.use('*', mw);
  registerHealthHttp(app);
  let bootstrapRun: Promise<void> | undefined;
  const bootstrap = () => {
    bootstrapRun ??= ensureBootstrap(db, config, passwordCrypto).catch((error) => {
      bootstrapRun = undefined;
      throw error;
    });
    return bootstrapRun;
  };
  registerRoutes(app, context, { timeout: (r, s) => options.timeout?.(r, s) }, bootstrap, {
    sessionCleanupTimeoutMs,
  });
  await ensureDefaultAssistant(db).catch((err) => log.warn({ err }, 'default assistant seed failed'));
  await bootstrap().catch((err) => log.warn({ err }, 'admin bootstrap failed'));
  return runtime;
}
