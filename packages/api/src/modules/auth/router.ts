import { authContract } from '@agentport/contract/auth';
import { ACCOUNT_NOT_FOUND_MESSAGE, fail } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import { ACCESS_SCOPES, PERMISSIONS, ROLE_IDS_MISSING_MESSAGE } from '@agentport/shared';
import { APIError } from 'better-auth/api';
import { eq } from 'drizzle-orm';
import { generateCookie } from 'hono/cookie';

import { invalidateUserAccessCache, requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import * as E from '../../http/errors.js';
import { routerFor } from '../../http/orpc.js';
import { invalidateChannelUserAccess } from '../channels/helpers.js';
import { invalidateSessionCache } from './better-auth.js';
import { defaultPasswordCrypto } from './password.js';
import { forwardSetCookie, normalizeSession, principalOf, readSession } from './session.js';

const [os, acc, audit] = [routerFor(authContract), repo.access, domainAudit('auth')];
const ROLE_REF = { code: 'INVALID_INPUT', message: ROLE_IDS_MISSING_MESSAGE } as const;

function rethrowAuth(err: unknown): never {
  if (err instanceof APIError) {
    const fresh = err.body?.code === 'SESSION_NOT_FRESH';
    if (err.statusCode === 403) fail('FORBIDDEN', fresh ? '请重新登录后管理登录会话' : E.FORBIDDEN_MESSAGE);
    if (err.statusCode === 401) fail('UNAUTHORIZED', E.NOT_LOGGED_IN_MESSAGE);
    if (err.statusCode === 400) fail('INVALID_INPUT', E.INVALID_REQUEST_MESSAGE);
  }
  throw err;
}
async function reqSession(c: Ctx) {
  const req = { headers: c.request.headers, query: { disableRefresh: true, disableCookieCache: true } };
  return normalizeSession(await c.auth.api.getSession(req)) ?? fail('UNAUTHORIZED', E.NOT_LOGGED_IN_MESSAGE);
}
async function activeSessions(c: Ctx) {
  const curId = (await reqSession(c)).session.id;
  const list = await c.auth.api.listSessions({ headers: c.request.headers }).catch(rethrowAuth);
  return { curId, items: list.filter((s) => s.expiresAt.getTime() > Date.now()) };
}
const mustAcc = <T>(v: T | null | undefined): T => v ?? fail('NOT_FOUND', ACCOUNT_NOT_FOUND_MESSAGE);
const ok404 = (ok: boolean) => (ok ? { ok: true as const } : fail('NOT_FOUND', ACCOUNT_NOT_FOUND_MESSAGE));
const withCfl = <T>(fn: () => Promise<T>) =>
  fn().catch((e) => E.rethrowConflict(e, '业务 ID 或用户名已存在', ROLE_REF));
const hashPw = (c: Ctx, pw: string) => (c.passwordCrypto ?? defaultPasswordCrypto).hash(pw);

export const authRouter = os.router({
  me: os.me.handler(async ({ context: c }) => {
    const s = await readSession(c);
    if (!s || s.user.disabled) return { authenticated: false };
    const p = await principalOf(c, s.user);
    const user = { businessId: p.businessId, username: p.username, name: p.name };
    return { authenticated: true, user, roles: p.roles, grants: p.grants };
  }),
  getInviteInfo: os.getInviteInfo.handler(async ({ input: { params }, context: c }) => {
    const settings = await repo.governance.getSystemSettings(c.db);
    if (!settings.inviteRegisterEnabled) {
      return { valid: false, label: null, roleName: null, remainingUses: null, expiresAt: null };
    }
    const invite = await repo.inviteLinks.findActiveInviteByCode(c.db, params.code);
    if (!invite) {
      return { valid: false, label: null, roleName: null, remainingUses: null, expiresAt: null };
    }
    return {
      valid: true,
      label: invite.label,
      roleName: invite.roleName ?? null,
      remainingUses: invite.maxUses === null ? null : Math.max(0, invite.maxUses - invite.usedCount),
      expiresAt: invite.expiresAt?.toISOString() ?? null,
    };
  }),
  registerByInvite: os.registerByInvite.handler(async ({ input: { body }, context: c }) => {
    const settings = await repo.governance.getSystemSettings(c.db);
    if (!settings.inviteRegisterEnabled) {
      fail('FORBIDDEN', '平台当前未开启邀请链接自助注册');
    }
    const passwordHash = await hashPw(c, body.password);
    const businessId = `usr_${crypto.getRandomValues(new Uint8Array(12)).toBase64({ alphabet: 'base64url', omitPadding: true })}`;
    const result = await withCfl(() =>
      c.db.transaction(async (tx) => {
        const invite = await repo.inviteLinks.consumeInviteAtomic(tx, body.code);
        if (!invite) fail('CONFLICT', '邀请链接无效、已过期、已撤销或已达使用上限');
        const created = await acc.createAccount(tx, {
          businessId,
          username: body.username,
          name: body.name,
          passwordHash,
          restore: false,
          roleIds: [invite.roleId],
        });
        if (invite.departmentId !== null) {
          const dm = schema.departmentMembers;
          const existing = await tx
            .select({ businessId: dm.businessId, isManager: dm.isManager })
            .from(dm)
            .where(eq(dm.departmentId, invite.departmentId));
          await repo.governance.setDepartmentMembers(tx, invite.departmentId, {
            members: [...existing, { businessId, isManager: false }],
          });
        }
        await repo.audit.writeAuditInTx(tx, {
          actor: businessId,
          actorKind: 'user',
          action: 'auth.invite.registered',
          target: businessId,
          input: {
            inviteId: invite.id,
            username: created.username,
            roleId: invite.roleId,
            departmentId: invite.departmentId,
          },
          status: 'ok',
          requestId: c.requestId,
        });
        return { userId: created.businessId, username: created.username };
      }),
    );
    invalidateUserAccessCache(c.db, result.userId);
    return result;
  }),
  changePassword: os.changePassword.handler(async ({ input: { body: b }, context: c }) => {
    const p = requireUser(c);
    try {
      const body = { currentPassword: b.currentPassword, newPassword: b.newPassword, revokeOtherSessions: false };
      await c.auth.api.changePassword({ body, headers: c.request.headers });
    } catch (err) {
      if (err instanceof APIError && err.statusCode === 400) fail('INVALID_INPUT', '当前密码不正确');
      if (err instanceof APIError && err.statusCode === 401) fail('UNAUTHORIZED', E.NOT_LOGGED_IN_MESSAGE);
      throw err;
    }
    await acc.revokeAuthUserSessions(c.db, p.authUserId);
    invalidateSessionCache({ userId: p.authUserId, businessId: p.businessId });
    const { sessionToken, sessionData } = (await c.auth.$context).authCookies;
    for (const cookie of sessionData ? [sessionToken, sessionData] : [sessionToken]) {
      const { domain, ...opts } = cookie.attributes;
      const dom = domain !== undefined ? { domain } : {};
      c.responseHeaders.append('set-cookie', generateCookie(cookie.name, '', { ...opts, ...dom, maxAge: 0 }));
    }
    const a1 = { actor: p.businessId, action: 'auth.password.changed', status: 'ok' as const };
    await repo.audit.writeAudit(c.db, c.log, { ...a1, requestId: c.requestId });
    return { ok: true };
  }),
  profile: os.profile.handler(async ({ input: { body: b }, context: c }) => {
    const p = requireUser(c);
    const o = { body: { name: b.name }, headers: c.request.headers, returnHeaders: true as const };
    forwardSetCookie((await c.auth.api.updateUser(o).catch(rethrowAuth)).headers, c);
    invalidateSessionCache({ userId: p.authUserId, businessId: p.businessId });
    const { user } = await reqSession(c);
    await audit(c, 'profile.updated', p.businessId);
    return { businessId: user.businessId, username: user.username ?? '', name: user.name };
  }),
  sessions: os.sessions.handler(async ({ context: c }) => {
    c.responseHeaders.set('cache-control', 'no-store');
    const { curId, items } = await activeSessions(c);
    const cmp = (a: (typeof items)[number], b: (typeof items)[number]) =>
      b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id);
    const mapS = ({ token: _t, ...s }: (typeof items)[number]) => ({
      ...s,
      ipAddress: s.ipAddress ?? null,
      userAgent: s.userAgent ?? null,
      current: s.id === curId,
    });
    return { items: items.sort(cmp).map(mapS) };
  }),
  revokeSession: os.revokeSession.handler(async ({ input: { params: p }, context: c }) => {
    requireUser(c);
    const { curId, items } = await activeSessions(c);
    const tgt = items.find((s) => s.id === p.id) ?? fail('NOT_FOUND', '会话不存在');
    if (tgt.id === curId) fail('CONFLICT', '不能撤销当前登录会话');
    const o = { body: { token: tgt.token }, headers: c.request.headers, returnHeaders: true as const };
    forwardSetCookie((await c.auth.api.revokeSession(o).catch(rethrowAuth)).headers, c);
    invalidateSessionCache({ sessionId: tgt.id });
    await audit(c, 'session.revoked', tgt.id);
  }),
  accounts: {
    list: os.accounts.list.handler(({ input: { query: q }, context: c }) => {
      const f = {
        ...(q.q !== undefined && { q: q.q }),
        ...(q.status !== undefined && { status: q.status }),
        ...(q.roleId !== undefined && { roleId: q.roleId }),
      };
      return acc.listAccounts(c.db, { limit: q.limit, offset: q.offset, ...f });
    }),
    create: os.accounts.create.handler(({ input: { body: b }, context: c }) =>
      withCfl(async () => {
        const { businessId, username, name, roleIds } = b;
        const base = {
          businessId,
          username,
          name,
          passwordHash: await hashPw(c, b.password),
          restore: b.restore ?? false,
        };
        const created = await acc.createAccount(c.db, { ...base, ...(roleIds !== undefined && { roleIds }) });
        invalidateUserAccessCache(c.db, businessId);
        return created;
      }),
    ),
    status: os.accounts.status.handler(async ({ input: i, context: c }) => {
      const updated = mustAcc(await acc.setAccountStatus(c.db, i.params.businessId, i.body.status));
      invalidateSessionCache({ businessId: i.params.businessId });
      invalidateUserAccessCache(c.db, i.params.businessId);
      invalidateChannelUserAccess(i.params.businessId);
      return updated;
    }),
    update: os.accounts.update.handler(async ({ input: { params: p, body: b }, context: c }) => {
      const u = b.username !== undefined ? { username: b.username } : {};
      const n = b.name !== undefined ? { name: b.name } : {};
      const updated = mustAcc(await acc.updateAccount(c.db, p.businessId, { ...u, ...n }));
      invalidateSessionCache({ businessId: p.businessId });
      return updated;
    }),
    password: os.accounts.password.handler(async ({ input: i, context: c }) => {
      const res = ok404(await acc.resetPassword(c.db, i.params.businessId, await hashPw(c, i.body.password)));
      invalidateSessionCache({ businessId: i.params.businessId });
      return res;
    }),
    delete: os.accounts.delete.handler(async ({ input: i, context: c }) => {
      const res = ok404(await acc.deleteAccount(c.db, i.params.businessId));
      invalidateSessionCache({ businessId: i.params.businessId });
      invalidateUserAccessCache(c.db, i.params.businessId);
      invalidateChannelUserAccess(i.params.businessId);
      return res;
    }),
    roles: os.accounts.roles.handler(async ({ input: i, context: c }) => {
      if (!(await acc.hasBusinessHistory(c.db, i.params.businessId))) fail('NOT_FOUND', '账户或历史业务身份不存在');
      await acc.setUserRoles(c.db, i.params.businessId, i.body.roleIds);
      invalidateUserAccessCache(c.db, i.params.businessId);
      return { ok: true };
    }),
  },
  roles: {
    list: os.roles.list.handler(({ context: c }) => acc.getRoleMatrix(c.db)),
    replace: os.roles.replace.handler(async ({ input: { body: b }, context: c }) => {
      const roles = b.roles.map(({ name, grants, id }) => ({ name, grants, ...(id && { id }) }));
      const matrix = await withCfl(() => acc.replaceRoleMatrix(c.db, { expectedRevision: b.expectedRevision, roles }));
      invalidateUserAccessCache(c.db, undefined, matrix.revision);
      return matrix;
    }),
  },
  permissions: os.permissions.handler(() => ({
    permissions: PERMISSIONS.map((p) => ({ ...p, treePath: [...p.treePath], scopes: [...p.scopes] })),
    scopes: ACCESS_SCOPES.map((s) => ({ ...s })),
  })),
});
