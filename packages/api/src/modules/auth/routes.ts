import { authNativeContract, loginBodySchema } from '@agentport/contract/auth';
import { fail, sha256Hex } from '@agentport/core';
import { repo } from '@agentport/db';
import type { Hono } from 'hono';

import { requestBodyLimit } from '../../http/body-limit.js';
import type { HttpEnv, RequestContext as Ctx } from '../../http/context.js';
import { ACCOUNT_DISABLED_MESSAGE, SERVICE_UNAVAILABLE_MESSAGE } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { requireTrustedOrigin } from '../../http/origin.js';
import { invalidateSessionCache } from './better-auth.js';
import { forwardSetCookie, normalizeSession } from './session.js';

type AuthAud = { actor: string; actorKind?: 'anonymous' | 'user'; status: 'ok' | 'denied'; input?: unknown };
const audAuth = (c: Ctx, action: string, o: AuthAud) =>
  repo.audit.writeAudit(c.db, c.log, { ...o, action, requestId: c.requestId });
async function sessFromRes(c: Ctx, h: Headers) {
  const cookie = h
    .getSetCookie()
    .map((x) => x.split(';')[0])
    .filter(Boolean)
    .join('; ');
  if (!cookie) return null;
  return normalizeSession(
    await c.auth.api.getSession({ headers: new Headers({ cookie }), query: { disableRefresh: true } }),
  );
}

export function registerAuthRoutes(app: Hono<HttpEnv>, bootstrap: () => Promise<void>): void {
  const [loginA, logoutA] = [
    authNativeContract.login['~orpc'].meta.access,
    authNativeContract.logout['~orpc'].meta.access,
  ];
  if (!loginA || !logoutA) throw new Error('native auth contract is missing access metadata');

  app.post(
    '/api/auth/login',
    requestBodyLimit(1_048_576),
    access(
      loginA,
      authNativeContract.login['~orpc'].meta.rateLimit !== undefined
        ? { max: authNativeContract.login['~orpc'].meta.rateLimit, bucket: 'auth.login' }
        : undefined,
    ),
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
      const signIn = () =>
        ctx.auth.api.signInUsername({ body: { username, password }, headers: ctx.request.headers, asResponse: true });
      let res = await signIn();
      let sess = res.ok ? await sessFromRes(ctx, res.headers) : null;
      const h = { usernameHash: sha256Hex(username) };
      if (res.ok && !sess) {
        ctx.log.warn(h, 'login session missing after sign-in, retrying once');
        res = await signIn();
        if (res.ok) sess = await sessFromRes(ctx, res.headers);
      }
      const denied: AuthAud = { actor: 'anonymous', actorKind: 'anonymous', status: 'denied', input: { username } };
      if (!res.ok) {
        ctx.log.warn(h, 'login failed');
        await audAuth(ctx, 'auth.login.failed', denied);
        if (res.status >= 400 && res.status < 500) fail('UNAUTHORIZED', '用户名或密码错误');
        fail('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { retryable: true });
      }
      if (!sess) fail('INTERNAL_ERROR', 'better-auth sign-in did not persist a session');
      if (sess.user.disabled) {
        await repo.access.revokeAuthUserSessions(ctx.db, sess.user.id);
        invalidateSessionCache({ userId: sess.user.id, businessId: sess.user.businessId });
        await audAuth(ctx, 'auth.login.failed', denied);
        fail('UNAUTHORIZED', ACCOUNT_DISABLED_MESSAGE);
      }
      forwardSetCookie(res.headers, ctx);
      await audAuth(ctx, 'auth.login.succeeded', { actor: sess.user.businessId, status: 'ok' });
      return c.json({ ok: true });
    },
  );

  app.post('/api/auth/logout', access(logoutA), async (c) => {
    const ctx = c.get('context');
    requireTrustedOrigin(ctx);
    const { headers } = ctx.request;
    const sess = normalizeSession(await ctx.auth.api.getSession({ headers }));
    const res = await ctx.auth.api.signOut({ headers, asResponse: true });
    if (!res.ok) fail('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { retryable: true });
    invalidateSessionCache({ sessionId: sess?.session.id });
    if (await ctx.auth.api.getSession({ headers, query: { disableCookieCache: true } }))
      fail('INTERNAL_ERROR', 'better-auth session revocation failed');
    forwardSetCookie(res.headers, ctx);
    await audAuth(ctx, 'auth.logout', {
      actor: sess?.user.businessId ?? 'anonymous',
      actorKind: sess ? 'user' : 'anonymous',
      status: 'ok',
    });
    return c.json({ ok: true });
  });
}
