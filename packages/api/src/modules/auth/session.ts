import { fail } from '@agentport/core';
import { repo } from '@agentport/db';

import { principalOf } from '../../http/access.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { ACCOUNT_DISABLED_MESSAGE, NOT_LOGGED_IN_MESSAGE } from '../../http/errors.js';
import { invalidateSessionCache } from './better-auth.js';

export { principalOf };

type NormalizedAuthUser = {
  id: string;
  name: string;
  username?: string | null | undefined;
  businessId: string;
  disabled: boolean;
};

export function normalizeAuthUser(v: unknown): NormalizedAuthUser | null {
  if (typeof v !== 'object' || v === null) return null;
  const u = v as { id?: unknown; name?: unknown; username?: unknown; businessId?: unknown; disabled?: unknown };
  if (
    typeof u.id !== 'string' ||
    typeof u.name !== 'string' ||
    typeof u.businessId !== 'string' ||
    (u.username !== undefined && u.username !== null && typeof u.username !== 'string') ||
    (u.disabled !== undefined && typeof u.disabled !== 'boolean')
  ) {
    return null;
  }
  return {
    id: u.id,
    name: u.name,
    username: u.username,
    businessId: u.businessId,
    disabled: u.disabled ?? false,
  };
}

export function normalizeSession(v: unknown): { session: { id: string }; user: NormalizedAuthUser } | null {
  if (typeof v !== 'object' || v === null) return null;
  const { session, user } = v as { session?: unknown; user?: unknown };
  if (typeof session !== 'object' || session === null) return null;
  const sid = (session as { id?: unknown }).id;
  if (typeof sid !== 'string') return null;
  const normalizedUser = normalizeAuthUser(user);
  return normalizedUser ? { session: { id: sid }, user: normalizedUser } : null;
}
export const forwardSetCookie = (headers: Headers, ctx: Ctx) => {
  for (const c of headers.getSetCookie()) ctx.responseHeaders.append('set-cookie', c);
};
export async function readSession(ctx: Ctx) {
  const req = { headers: ctx.request.headers, returnHeaders: true as const };
  const { response, headers } = await ctx.auth.api.getSession(req);
  forwardSetCookie(headers, ctx);
  return normalizeSession(response);
}
export async function authenticate(c: Ctx): Promise<void> {
  if (c.principal !== null) return;
  const sess = (await readSession(c)) ?? fail('UNAUTHORIZED', NOT_LOGGED_IN_MESSAGE);
  if (sess.user.disabled) {
    await repo.access.revokeAuthUserSessions(c.db, sess.user.id);
    invalidateSessionCache({ userId: sess.user.id, businessId: sess.user.businessId });
    fail('UNAUTHORIZED', ACCOUNT_DISABLED_MESSAGE);
  }
  c.principal = await principalOf(c, sess.user);
}
