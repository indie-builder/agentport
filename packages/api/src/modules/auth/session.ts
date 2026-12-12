import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import { z } from 'zod';

import { principalOf } from '../../http/access.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { ACCOUNT_DISABLED_MESSAGE, NOT_LOGGED_IN_MESSAGE } from '../../http/errors.js';
import { invalidateSessionCache } from './better-auth.js';

export { principalOf };

const s = z.string();
const disabled = z.boolean().optional().default(false);
const userS = z.object({ id: s, name: s, username: s.nullish(), businessId: s, disabled });
const sessS = z.object({ session: z.object({ id: s }), user: userS });
export const normalizeSession = (v: unknown) => {
  const r = sessS.safeParse(v);
  return r.success ? r.data : null;
};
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
