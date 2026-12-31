import { getRouteMeta } from '@agentport/contract/access';
import { authNativeContract, loginBodySchema } from '@agentport/contract/auth';
import { fail, sha256Hex } from '@agentport/core';
import { repo } from '@agentport/db';
import type { Hono } from 'hono';

import { requireUser } from '../../http/access.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import type { HttpEnv, RequestContext as Ctx } from '../../http/context.js';
import { ACCOUNT_DISABLED_MESSAGE, NOT_LOGGED_IN_MESSAGE, SERVICE_UNAVAILABLE_MESSAGE } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { requireTrustedOrigin } from '../../http/origin.js';
import { invalidateSessionCache } from './better-auth.js';
import { forwardSetCookie, normalizeAuthUser, normalizeSession, principalOf, readSession } from './session.js';

type AuthAud = { actor: string; actorKind?: 'anonymous' | 'user'; status: 'ok' | 'denied'; input?: unknown };
const audAuth = (c: Ctx, action: string, o: AuthAud) =>
  repo.audit.writeAudit(c.db, c.log, { ...o, action, requestId: c.requestId });

export function registerAuthRoutes(app: Hono<HttpEnv>, bootstrap: () => Promise<void>): void {
  const loginMeta = getRouteMeta(authNativeContract.login);
  const [loginA, logoutA, bootstrapA] = [
    loginMeta?.access,
    getRouteMeta(authNativeContract.logout)?.access,
    getRouteMeta(authNativeContract.bootstrap)?.access,
  ];
  if (!loginA || !logoutA || !bootstrapA) throw new Error('native auth contract is missing access metadata');

  app.get('/api/bootstrap', async (c) => {
    const ctx = c.get('context');
    ctx.responseHeaders.set('cache-control', 'private, no-store');
    let principal: ReturnType<typeof requireUser>;
    let unreadNotificationCount: number;
    try {
      if (ctx.principal !== null) {
        principal = requireUser(ctx);
        unreadNotificationCount = await repo.notifications.unreadCount(ctx.db, principal.businessId);
      } else {
        const sess = (await readSession(ctx)) ?? fail('UNAUTHORIZED', NOT_LOGGED_IN_MESSAGE);
        if (sess.user.disabled) {
          await repo.access.revokeAuthUserSessions(ctx.db, sess.user.id);
          invalidateSessionCache({ userId: sess.user.id, businessId: sess.user.businessId });
          fail('UNAUTHORIZED', ACCOUNT_DISABLED_MESSAGE);
        }
        [principal, unreadNotificationCount] = await Promise.all([
          principalOf(ctx, sess.user),
          repo.notifications.unreadCount(ctx.db, sess.user.businessId),
        ]);
        ctx.principal = principal;
      }
    } catch (error) {
      await ctx.limitGlobal();
      throw error;
    }
    await ctx.limitGlobal();
    return c.json(
      {
        user: {
          businessId: principal.businessId,
          username: principal.username,
          name: principal.name,
        },
        roles: principal.roles,
        grants: principal.grants,
        permissions: [...new Set(principal.grants.map((g) => g.permissionId))],
        unreadNotificationCount,
      },
      200,
      { 'cache-control': 'private, no-store' },
    );
  });

  app.post(
    '/api/auth/login',
    requestBodyLimit(1_048_576),
    access(loginA, loginMeta?.rateLimit !== undefined ? { max: loginMeta.rateLimit, bucket: 'auth.login' } : undefined),
    async (c) => {
      const ctx = c.get('context');
      requireTrustedOrigin(ctx);
      const ct = ctx.request.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
      if (!/^application\/(?:[\w.+-]+\+)?json$/i.test(ct))
        fail('UNSUPPORTED_MEDIA_TYPE', '不支持的 Content-Type，请使用 application/json');
      const { username, password } = loginBodySchema.parse(
        await c.req.json().catch((cause) => fail('INVALID_INPUT', '请求体不是合法 JSON', { cause })),
      );
      await bootstrap();
      const res = await ctx.auth.api.signInUsername({
        body: { username, password },
        headers: ctx.request.headers,
        asResponse: true,
      });
      const h = { usernameHash: sha256Hex(username) };
      const denied: AuthAud = { actor: 'anonymous', actorKind: 'anonymous', status: 'denied', input: { username } };
      if (!res.ok) {
        ctx.log.warn(h, 'login failed');
        await audAuth(ctx, 'auth.login.failed', denied);
        if (res.status >= 400 && res.status < 500) fail('UNAUTHORIZED', '用户名或密码错误');
        fail('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { retryable: true });
      }
      const payload = (await res.json().catch(() => null)) as { user?: unknown } | null;
      const user = normalizeAuthUser(payload?.user);
      if (!user || res.headers.getSetCookie().length === 0) {
        fail('INTERNAL_ERROR', 'better-auth sign-in did not persist a session');
      }
      if (user.disabled) {
        await repo.access.revokeAuthUserSessions(ctx.db, user.id);
        invalidateSessionCache({ userId: user.id, businessId: user.businessId });
        await audAuth(ctx, 'auth.login.failed', denied);
        fail('UNAUTHORIZED', ACCOUNT_DISABLED_MESSAGE);
      }
      forwardSetCookie(res.headers, ctx);
      await audAuth(ctx, 'auth.login.succeeded', { actor: user.businessId, status: 'ok' });
      return c.json({ ok: true });
    },
  );

  app.post('/api/auth/logout', access(logoutA), async (c) => {
    const ctx = c.get('context');
    requireTrustedOrigin(ctx);
    const { headers } = ctx.request;
    const sess = normalizeSession(await ctx.auth.api.getSession({ headers, query: { disableRefresh: true } }));
    const res = await ctx.auth.api.signOut({ headers, asResponse: true });
    if (!res.ok) fail('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { retryable: true });
    if (sess) invalidateSessionCache({ sessionId: sess.session.id });
    forwardSetCookie(res.headers, ctx);
    await audAuth(ctx, 'auth.logout', {
      actor: sess?.user.businessId ?? 'anonymous',
      actorKind: sess ? 'user' : 'anonymous',
      status: 'ok',
    });
    return c.json({ ok: true });
  });
}
