import { authContract } from '@agentport/contract/auth';
import { ACCOUNT_NOT_FOUND_MESSAGE, AppError } from '@agentport/core';
import { repo } from '@agentport/db';
import {
  ACCESS_SCOPES,
  PERMISSIONS,
  type PersonalSession,
  ROLE_IDS_MISSING_MESSAGE,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import { APIError } from 'better-auth/api';
import { hashPassword } from 'better-auth/crypto';
import { auditOk, requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import {
  FORBIDDEN_MESSAGE,
  INVALID_REQUEST_MESSAGE,
  NOT_LOGGED_IN_MESSAGE,
  rethrowConflict,
} from '../../http/errors.js';
import { serializeDates } from '../../http/route-helpers.js';
import {
  clearAuthCookie,
  forwardSetCookie,
  normalizeSession,
  principalOf,
  readSession,
  revokeUserSessions,
} from './session.js';

const os = implement(authContract).$context<RequestContext>();
const accountConflict = '业务 ID 或用户名已存在';
const accountRoleRef = { code: 'INVALID_INPUT', message: ROLE_IDS_MISSING_MESSAGE } as const;

function rethrowAuthError(error: unknown): never {
  if (error instanceof APIError) {
    if (error.statusCode === 403) {
      throw new AppError(
        'FORBIDDEN',
        error.body?.code === 'SESSION_NOT_FRESH' ? '请重新登录后管理登录会话' : FORBIDDEN_MESSAGE,
      );
    }
    if (error.statusCode === 401) throw new AppError('UNAUTHORIZED', NOT_LOGGED_IN_MESSAGE);
    if (error.statusCode === 400) throw new AppError('INVALID_INPUT', INVALID_REQUEST_MESSAGE);
  }
  throw error;
}

async function currentSessionId(context: RequestContext): Promise<string> {
  const session = normalizeSession(
    await context.auth.api.getSession({
      headers: context.request.headers,
      query: { disableRefresh: true },
    }),
  );
  if (session === null) throw new AppError('UNAUTHORIZED', NOT_LOGGED_IN_MESSAGE);
  return session.session.id;
}

export const authRouter = os.router({
  me: os.me.handler(async ({ context }) => {
    const session = await readSession(context);
    if (session === null || session.user.disabled) return { authenticated: false };
    const principal = await principalOf(context, session.user);
    return {
      authenticated: true,
      user: {
        businessId: principal.businessId,
        username: principal.username,
        name: principal.name,
      },
      roles: principal.roles,
      grants: principal.grants,
    };
  }),
  changePassword: os.changePassword.handler(async ({ input, context }) => {
    const principal = requireUser(context);
    try {
      await context.auth.api.changePassword({
        body: {
          currentPassword: input.body.currentPassword,
          newPassword: input.body.newPassword,
          revokeOtherSessions: false,
        },
        headers: context.request.headers,
      });
    } catch (error) {
      if (error instanceof APIError) {
        if (error.statusCode === 400) throw new AppError('INVALID_INPUT', '当前密码不正确');
        if (error.statusCode === 401) throw new AppError('UNAUTHORIZED', NOT_LOGGED_IN_MESSAGE);
      }
      throw error;
    }
    await revokeUserSessions(context, principal.authUserId);
    await clearAuthCookie(context);
    await auditOk(context, 'auth.password.changed', undefined, undefined, {
      actor: principal.businessId,
    });
    return { ok: true };
  }),
  profile: os.profile.handler(async ({ input, context }) => {
    const principal = requireUser(context);
    const updated = await context.auth.api
      .updateUser({
        body: { name: input.body.name },
        headers: context.request.headers,
        returnHeaders: true,
      })
      .catch(rethrowAuthError);
    forwardSetCookie(updated.headers, context);
    const session = normalizeSession(
      await context.auth.api.getSession({
        headers: context.request.headers,
        query: { disableRefresh: true },
      }),
    );
    if (session === null) throw new AppError('UNAUTHORIZED', NOT_LOGGED_IN_MESSAGE);
    const profile = {
      businessId: session.user.businessId,
      username: session.user.username ?? '',
      name: session.user.name,
    };
    await auditOk(context, 'auth.profile.updated', principal.businessId, undefined, {
      actor: principal.businessId,
    });
    return profile;
  }),
  sessions: os.sessions.handler(async ({ context }) => {
    context.responseHeaders.set('cache-control', 'no-store');
    const currentId = await currentSessionId(context);
    const sessions = await context.auth.api
      .listSessions({ headers: context.request.headers })
      .catch(rethrowAuthError);
    const now = Date.now();
    return {
      items: sessions
        .filter((s) => s.expiresAt.getTime() > now)
        .map(
          (s): PersonalSession =>
            serializeDates({
              id: s.id,
              createdAt: s.createdAt,
              updatedAt: s.updatedAt,
              expiresAt: s.expiresAt,
              ipAddress: s.ipAddress ?? null,
              userAgent: s.userAgent ?? null,
              current: s.id === currentId,
            }),
        )
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)),
    };
  }),
  revokeSession: os.revokeSession.handler(async ({ input, context }) => {
    const principal = requireUser(context);
    const currentId = await currentSessionId(context);
    const sessions = await context.auth.api
      .listSessions({ headers: context.request.headers })
      .catch(rethrowAuthError);
    const target = sessions.find(
      (s) => s.id === input.params.id && s.expiresAt.getTime() > Date.now(),
    );
    if (!target) throw new AppError('NOT_FOUND', '会话不存在');
    if (target.id === currentId) throw new AppError('CONFLICT', '不能撤销当前登录会话');
    const revoked = await context.auth.api
      .revokeSession({
        body: { token: target.token },
        headers: context.request.headers,
        returnHeaders: true,
      })
      .catch(rethrowAuthError);
    forwardSetCookie(revoked.headers, context);
    await auditOk(context, 'auth.session.revoked', target.id, undefined, {
      actor: principal.businessId,
    });
  }),
  accounts: {
    list: os.accounts.list.handler(({ input: { query: q }, context }) =>
      repo.accounts.listAccounts(context.db, {
        limit: q.limit,
        offset: q.offset,
        ...(q.q === undefined ? {} : { q: q.q }),
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.roleId === undefined ? {} : { roleId: q.roleId }),
      }),
    ),
    create: os.accounts.create.handler(async ({ input: { body }, context }) => {
      try {
        return await repo.accounts.createAccount(context.db, {
          businessId: body.businessId,
          username: body.username,
          name: body.name,
          passwordHash: await hashPassword(body.password),
          restore: body.restore ?? false,
          ...(body.roleIds === undefined ? {} : { roleIds: body.roleIds }),
        });
      } catch (error) {
        rethrowConflict(error, accountConflict, accountRoleRef);
      }
    }),
    status: os.accounts.status.handler(async ({ input, context }) => {
      const account = await repo.accounts.setAccountStatus(
        context.db,
        input.params.businessId,
        input.body.status,
      );
      return (
        account ??
        (() => {
          throw new AppError('NOT_FOUND', ACCOUNT_NOT_FOUND_MESSAGE);
        })()
      );
    }),
    update: os.accounts.update.handler(async ({ input, context }) => {
      const account = await repo.accounts.updateAccount(context.db, input.params.businessId, {
        ...(input.body.username === undefined ? {} : { username: input.body.username }),
        ...(input.body.name === undefined ? {} : { name: input.body.name }),
      });
      return (
        account ??
        (() => {
          throw new AppError('NOT_FOUND', ACCOUNT_NOT_FOUND_MESSAGE);
        })()
      );
    }),
    password: os.accounts.password.handler(async ({ input, context }) => {
      if (
        !(await repo.accounts.resetPassword(
          context.db,
          input.params.businessId,
          await hashPassword(input.body.password),
        ))
      ) {
        throw new AppError('NOT_FOUND', ACCOUNT_NOT_FOUND_MESSAGE);
      }
      return { ok: true };
    }),
    delete: os.accounts.delete.handler(async ({ input, context }) => {
      if (!(await repo.accounts.deleteAccount(context.db, input.params.businessId))) {
        throw new AppError('NOT_FOUND', ACCOUNT_NOT_FOUND_MESSAGE);
      }
      return { ok: true };
    }),
    roles: os.accounts.roles.handler(async ({ input, context }) => {
      if (!(await repo.accounts.hasBusinessHistory(context.db, input.params.businessId))) {
        throw new AppError('NOT_FOUND', '账户或历史业务身份不存在');
      }
      await repo.access.setUserRoles(context.db, input.params.businessId, input.body.roleIds);
      return { ok: true };
    }),
  },
  roles: {
    list: os.roles.list.handler(({ context }) => repo.access.getRoleMatrix(context.db)),
    replace: os.roles.replace.handler(async ({ input: { body }, context }) => {
      try {
        return await repo.access.replaceRoleMatrix(context.db, {
          expectedRevision: body.expectedRevision,
          roles: body.roles.map((r) => ({
            name: r.name,
            grants: r.grants,
            ...(r.id === undefined ? {} : { id: r.id }),
          })),
        });
      } catch (error) {
        rethrowConflict(error, accountConflict, accountRoleRef);
      }
    }),
  },
  permissions: os.permissions.handler(() => ({
    permissions: PERMISSIONS.map((p) => ({
      ...p,
      treePath: [...p.treePath],
      scopes: [...p.scopes],
    })),
    scopes: ACCESS_SCOPES.map((s) => ({ ...s })),
  })),
});
