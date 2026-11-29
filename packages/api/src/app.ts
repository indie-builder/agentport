import { createServiceLogger, logEvent, requestScopedLogger } from '@agentport/core/logger';
import { createDb } from '@agentport/db';
import { SESSION_CLEANUP_TIMEOUT_MS } from '@agentport/shared';
import { Hono } from 'hono';
import { requestId } from 'hono/request-id';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { type Config, resolveRuntimeFlags } from './config.js';
import type { AppContext, HttpEnv, RequestContext } from './http/context.js';
import { AppError, errorProblem } from './http/errors.js';
import { closeHealth, registerHealthHttp } from './http/health.js';
import { createSecurity } from './http/security.js';
import { createAuth } from './modules/auth/better-auth.js';
import { ensureBootstrap, ensureDefaultAssistant } from './modules/auth/bootstrap.js';
import { authenticate } from './modules/auth/session.js';
import { configureQueueProducer } from './queue/producer.js';
import { closeScheduleQueue, configureScheduleLogger } from './queue/schedule.js';
import { registerRoutes } from './routes/index.js';
import type { AppRuntime } from './types.js';

const { version }: { version: string } = await Bun.file(
  new URL('../../../package.json', import.meta.url),
).json();

export async function buildApp(
  config: Config,
  options: {
    timeout?: ((request: Request, seconds: number) => void) | undefined;
    sessionCleanupTimeoutMs?: number | undefined;
  } = {},
): Promise<AppRuntime> {
  const sessionCleanupTimeoutMs = options.sessionCleanupTimeoutMs ?? SESSION_CLEANUP_TIMEOUT_MS;
  const log = createServiceLogger({
    service: 'api',
    env: config.NODE_ENV,
    version,
    level: config.LOG_LEVEL,
    pretty: config.NODE_ENV === 'development',
  });
  configureQueueProducer(config.REDIS_URL, log);
  configureScheduleLogger(log);
  const { db, client } = createDb(config.DATABASE_URL, { max: config.DB_POOL_MAX });
  const app = new Hono<HttpEnv>();
  const runtimeFlags = resolveRuntimeFlags(config);
  const context: AppContext = {
    db,
    client,
    config,
    log,
    auth: createAuth(config, db),
    authenticate,
  };
  const security = createSecurity(context);
  let closing: Promise<void> | undefined;
  const runtime: AppRuntime = {
    ...context,
    app,
    close: () => {
      closing ??= (async () => {
        closeHealth();
        try {
          await security.close();
        } finally {
          try {
            await closeScheduleQueue();
          } finally {
            await client.close();
          }
        }
      })();
      return closing;
    },
  };

  app.use('*', requestId());
  app.use('*', async (c, next) => {
    const id = c.get('requestId');
    const remoteAddress = runtimeFlags.trustProxy
      ? (c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
        c.env?.remoteAddress ??
        'unknown')
      : (c.env?.remoteAddress ?? 'unknown');
    const request: RequestContext = {
      ...context,
      log: requestScopedLogger(log, id),
      principal: null,
      requestId: id,
      request: c.req.raw,
      responseHeaders: new Headers(),
      remoteAddress,
      startedAt: performance.now(),
      limit: (max, bucket) => security.limit(c, max, bucket),
    };
    c.set('context', request);
    await next();
    request.responseHeaders.forEach((value, key) => {
      if (key !== 'set-cookie') c.header(key, value);
    });
    for (const cookie of request.responseHeaders.getSetCookie())
      c.header('set-cookie', cookie, { append: true });
    if (c.req.path.startsWith('/api/') && c.get('requestFailed') !== true) {
      const responseTime = Math.round(performance.now() - request.startedAt);
      const details = {
        route: request.route ?? c.req.routePath,
        statusCode: c.res.status,
        responseTime,
      };
      logEvent(request.log, 'request completed', details);
      if (responseTime > 2_000 && !c.res.headers.get('content-type')?.includes('text/event-stream'))
        logEvent(request.log, 'slow request', details, 'warn');
    }
  });
  app.onError((error, c) => {
    c.set('requestFailed', true);
    const context = c.get('context');
    const body = errorProblem(context.requestId, error);
    logEvent(
      context.log,
      'request failed',
      {
        route: context.route ?? c.req.routePath,
        statusCode: body.status,
        responseTime: Math.round(performance.now() - context.startedAt),
        code: body.code,
      },
      body.status >= 500 ? 'error' : 'warn',
      body.status === 401 ? undefined : { err: error },
    );
    return c.json(body, body.status as ContentfulStatusCode);
  });
  app.notFound((c) =>
    Response.json(
      errorProblem(
        c.get('context').requestId,
        new AppError('NOT_FOUND', `Route ${c.req.method} ${c.req.path} not found`),
      ),
      { status: 404 },
    ),
  );
  for (const middleware of security.middleware) app.use('*', middleware);
  app.use('/api/*', security.apiLimit);
  registerHealthHttp(app);
  let bootstrapRun: Promise<void> | undefined;
  const bootstrap = (): Promise<void> => {
    bootstrapRun ??= ensureBootstrap(db, config).catch((error) => {
      bootstrapRun = undefined;
      throw error;
    });
    return bootstrapRun;
  };
  registerRoutes(
    app,
    context,
    {
      timeout: (request, seconds) => options.timeout?.(request, seconds),
    },
    bootstrap,
    { sessionCleanupTimeoutMs },
  );
  try {
    await ensureDefaultAssistant(db);
  } catch (err) {
    log.warn({ err }, 'default assistant seed failed');
  }
  try {
    await bootstrap();
  } catch (err) {
    log.warn({ err }, 'admin bootstrap failed');
  }
  return runtime;
}
