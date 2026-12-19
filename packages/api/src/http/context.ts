import type { Logger } from '@agentport/core/logger';
import type { createDb, Database } from '@agentport/db';
import type { Principal } from '@agentport/shared';
import type { Context } from 'hono';
import type { z } from 'zod';

import type { Config } from '../config.js';
import type { AuthService, PasswordCrypto } from './auth.js';

export type AppContext = {
  db: Database;
  client: ReturnType<typeof createDb>['client'];
  config: Config;
  log: Logger;
  auth: AuthService;
  authenticate: (context: RequestContext) => Promise<void>;
  passwordCrypto?: PasswordCrypto | undefined;
};

export type NativeHttpDependencies = { timeout: (request: Request, seconds: number) => void };

export type RequestContext = AppContext & {
  principal: Principal | null;
  apiTokenId?: string;
  requestId: string;
  request: Request;
  responseHeaders: Headers;
  remoteAddress: string;
  startedAt: number;
  route?: string;
  limit: (max: number, bucket: string) => Promise<void>;
  limitGlobal: (routeLimit?: { max: number; bucket: string }) => Promise<void>;
};

export type HttpEnv = {
  Bindings: { remoteAddress?: string };
  Variables: {
    context: RequestContext;
    bodyLimitApplied?: boolean;
    requestFailed?: boolean;
    globalRateLimited?: boolean;
  };
};
export type HttpContext = Context<HttpEnv>;

export const requestContext = (context: HttpContext): RequestContext => context.get('context');
export const parseRequest = <S extends z.ZodTypeAny>(c: HttpContext, schema: S): z.infer<S> =>
  schema.parse({ params: c.req.param(), query: c.req.query() });
export const actorOf = (context: RequestContext): string =>
  context.principal === null
    ? 'anonymous'
    : context.principal.kind === 'user'
      ? context.principal.businessId
      : context.principal.serviceId;
