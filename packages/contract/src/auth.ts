import * as s from '@agentport/shared';
import { z } from 'zod';
import { authed, get, okOutput, post, pub, put, reqId, scope } from './base.js';

export const loginBodySchema = z.object({
  username: z
    .string({ error: '请输入用户名' })
    .min(1, '请输入用户名')
    .max(128, '用户名不能超过 128 个字符'),
  password: z
    .string({ error: '请输入密码' })
    .min(1, '请输入密码')
    .max(128, '密码不能超过 128 个字符'),
});

const accountParams = z.object({ businessId: s.businessIdSchema });
const accountListQuerySchema = s.listQuerySchema.extend({
  status: s.accountStatusSchema.optional(),
  roleId: reqId.optional(),
});

export const authNativeContract = {
  login: post('/auth/login', pub('login'), okOutput, { rateLimit: 10, body: loginBodySchema }),
  logout: post('/auth/logout', pub('logout'), okOutput),
};

const me = scope({ prefix: '/me' }).access(authed);
const accounts = scope({ prefix: '/accounts' });
const accountItem = accounts.with({ prefix: '/{businessId}', params: accountParams });
const manageAcc = accountItem.access('accounts.manage');
const manageAccC = accountItem.with({ errors: ['CONFLICT'] }).access('accounts.manage');

export const authContract = {
  me: get('/auth/me', pub('auth status'), s.authMeSchema),
  changePassword: post('/auth/change-password', authed, okOutput, {
    body: s.changeOwnPasswordSchema,
  }),
  profile: me.patch('/profile', s.personalProfileSchema, {
    body: s.updatePersonalProfileInputSchema,
  }),
  sessions: me.get('/sessions', s.personalSessionListSchema),
  revokeSession: me.delVoid('/sessions/{id}', {
    errors: ['CONFLICT'],
    params: z.object({ id: z.string().min(1).max(200) }),
  }),
  accounts: {
    list: accounts.get('', 'accounts.read', s.offsetPageSchema(s.accountSchema), {
      query: accountListQuerySchema,
    }),
    create: accounts.created('', 'accounts.manage', s.accountSchema, {
      errors: ['CONFLICT'],
      body: s.accountCreateSchema,
    }),
    status: manageAccC.patch('/status', s.accountSchema, {
      body: z.object({ status: s.accountStatusSchema }).strict(),
    }),
    update: manageAccC.patch('', s.accountSchema, { body: s.accountUpdateSchema }),
    password: manageAcc.post('/password', okOutput, { body: s.accountPasswordSchema }),
    delete: manageAccC.del('', okOutput),
    roles: accountItem.put('/roles', 'roles.manage', okOutput, {
      errors: ['CONFLICT'],
      body: s.accountRolesSchema,
    }),
  },
  roles: {
    list: get('/roles', 'roles.read', s.roleMatrixSchema),
    replace: put('/roles', 'roles.manage', s.roleMatrixSchema, {
      errors: ['CONFLICT'],
      body: s.roleMatrixInputSchema,
    }),
  },
  permissions: get(
    '/permissions',
    'roles.read',
    z.object({
      permissions: z.array(
        z.object({
          id: s.permissionIdSchema,
          label: z.string(),
          treePath: z.array(z.string()),
          scopes: z.array(s.accessScopeSchema),
        }),
      ),
      scopes: z.array(z.object({ id: s.accessScopeSchema, label: z.string() })),
    }),
  ),
};
