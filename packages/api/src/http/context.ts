import type { createDb, Database } from '@agentport/db';
import type { Principal } from '@agentport/shared';
import type { Context } from 'hono';
import type { generateCookie } from 'hono/cookie';
import type { Logger } from 'pino';
import type { z } from 'zod';
import type { Config } from '../config.js';

export const AUTH_COOKIE = 'agentport_token';

type HonoCookieAttributes = NonNullable<Parameters<typeof generateCookie>[2]>;
type CookieAttributes = Omit<HonoCookieAttributes, 'domain'> & { domain?: string | undefined };

export interface AuthService {
  $context: Promise<{
    authCookies: { sessionToken: { name: string; attributes: CookieAttributes } };
  }>;
  api: {
    getSession: {
      (input: {
        headers: Headers;
        query?: { disableRefresh?: boolean };
        returnHeaders: true;
      }): Promise<{ response: unknown; headers: Headers }>;
      (input: {
        headers: Headers;
        query?: { disableRefresh?: boolean };
        returnHeaders?: false;
      }): Promise<unknown>;
    };
    signInUsername(input: {
      body: { username: string; password: string };
      headers: Headers;
      asResponse: true;
    }): Promise<Response>;
    signOut(input: { headers: Headers; asResponse: true }): Promise<Response>;
    changePassword(input: {
      body: { currentPassword: string; newPassword: string; revokeOtherSessions: boolean };
      headers: Headers;
    }): Promise<unknown>;
    updateUser(input: {
      body: { name: string };
      headers: Headers;
      returnHeaders: true;
    }): Promise<{ headers: Headers }>;
    listSessions(input: { headers: Headers }): Promise<
      Array<{
        id: string;
        token: string;
        createdAt: Date;
        updatedAt: Date;
        expiresAt: Date;
        ipAddress?: string | null | undefined;
        userAgent?: string | null | undefined;
      }>
    >;
    revokeSession(input: {
      body: { token: string };
      headers: Headers;
      returnHeaders: true;
    }): Promise<{ headers: Headers }>;
  };
}

export type AppContext = {
  db: Database;
  client: ReturnType<typeof createDb>['client'];
  config: Config;
  log: Logger;
  auth: AuthService;
  authenticate: (context: RequestContext) => Promise<void>;
};

export type NativeHttpDependencies = { timeout: (request: Request, seconds: number) => void };

export type RequestContext = AppContext & {
  principal: Principal | null;
  requestId: string;
  request: Request;
  responseHeaders: Headers;
  remoteAddress: string;
  startedAt: number;
  route?: string;
  limit: (max: number, bucket: string) => Promise<void>;
};

export type HttpEnv = {
  Bindings: { remoteAddress?: string };
  Variables: { context: RequestContext; bodyLimitApplied?: boolean; requestFailed?: boolean };
};
export type HttpContext = Context<HttpEnv>;

export const requestContext = (context: HttpContext): RequestContext => context.get('context');

export const parseRequest = <S extends z.ZodTypeAny>(c: HttpContext, schema: S): z.infer<S> =>
  schema.parse({ params: c.req.param(), query: c.req.query() });

export function actorOf(context: RequestContext): string {
  const { principal } = context;
  if (principal === null) return 'anonymous';
  return principal.kind === 'user' ? principal.businessId : principal.serviceId;
}
