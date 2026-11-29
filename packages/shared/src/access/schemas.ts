import { z } from 'zod';
import { offsetQuerySchema } from '../pagination.js';
import { int, reqStr } from '../schema-helpers.js';
import {
  ACCESS_SCOPES,
  PERMISSION_IDS,
  permissionById,
  type ResourceKind,
  type RoleSummary,
  type ServiceId,
  type SystemKey,
} from './catalog.js';
import { isValidBusinessId, validateGrants } from './logic.js';

export const businessIdSchema = z
  .string({ error: '请输入业务 ID' })
  .refine(isValidBusinessId, '业务 ID 须为 1..160 个字符，且不能包含空白或控制字符');

export const ROLE_IDS_MISSING_MESSAGE = 'roleIds 必须引用存在的角色';

export const accessScopeSchema = z.enum(ACCESS_SCOPES.map((scope) => scope.id));
export const serviceIdSchema = z.enum(['system', 'mcp']) satisfies z.ZodType<ServiceId>;

export const runSubjectKindSchema = z.enum(['user', 'service']);
export type RunSubjectKind = z.infer<typeof runSubjectKindSchema>;

export const systemKeySchema = z.enum([
  'admin',
  'user',
  'owner',
  'maintainer',
]) satisfies z.ZodType<SystemKey>;

export const roleSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  systemKey: systemKeySchema.nullable(),
}) satisfies z.ZodType<RoleSummary>;

export const resourceKindSchema = z.enum([
  'knowledge_base',
  'data_domain',
  'skill',
  'server',
  'plugin',
  'runtime_environment',
]) satisfies z.ZodType<ResourceKind>;

export const permissionIdSchema = z.enum(PERMISSION_IDS);

export const permissionGrantSchema = z
  .strictObject({ permissionId: permissionIdSchema, scope: accessScopeSchema })
  .superRefine((grant, ctx) => {
    const scopes = permissionById.get(grant.permissionId)?.scopes ?? [];
    if (!scopes.includes(grant.scope)) {
      ctx.addIssue({
        code: 'custom',
        message: `${grant.permissionId} 不支持范围 ${grant.scope}`,
      });
    }
  });

const permissionGrantsSchema = z.array(permissionGrantSchema).superRefine((grants, ctx) => {
  const message = validateGrants(grants);
  if (message) ctx.addIssue({ code: 'custom', message });
});

const roleSchema = roleSummarySchema.extend({
  grants: z.array(permissionGrantSchema),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Role = z.infer<typeof roleSchema>;

export const roleMatrixSchema = z.object({ revision: int, roles: z.array(roleSchema) });
export type RoleMatrix = z.infer<typeof roleMatrixSchema>;

const labelField = (emptyMsg: string, maxMsg: string) =>
  z.string({ error: emptyMsg }).min(1, emptyMsg).max(128, maxMsg);

const roleNameSchema = labelField('请输入角色名称', '角色名称不能超过 128 个字符');

export const roleMatrixInputSchema = z
  .strictObject({
    expectedRevision: int.min(0),
    roles: z
      .array(
        z.strictObject({
          id: reqStr.optional(),
          name: roleNameSchema,
          grants: permissionGrantsSchema,
        }),
      )
      .max(100),
  })
  .superRefine((input, ctx) => {
    const ids = new Set<string>();
    const names = new Set<string>();
    for (const role of input.roles) {
      if (role.id !== undefined) {
        if (ids.has(role.id)) ctx.addIssue({ code: 'custom', message: `角色 ${role.id} 重复` });
        ids.add(role.id);
      }
      if (names.has(role.name)) {
        ctx.addIssue({ code: 'custom', message: `角色名称 ${role.name} 重复` });
      }
      names.add(role.name);
    }
  });
export type RoleMatrixInput = z.infer<typeof roleMatrixInputSchema>;

export const usernameSchema = labelField('请输入用户名', '用户名不能超过 128 个字符');
export const accountNameSchema = labelField('请输入姓名', '姓名不能超过 128 个字符');

// Better Auth 1.7.14 emailAndPassword 的最小长度为 8、最大 128。
export const passwordSchema = z
  .string({ error: '请输入密码' })
  .min(8, '密码至少 8 个字符')
  .max(128, '密码不能超过 128 个字符');

export const accountCreateSchema = z.strictObject({
  businessId: businessIdSchema,
  username: usernameSchema,
  name: accountNameSchema,
  password: passwordSchema,
  roleIds: z.array(reqStr).optional(),
  restore: z.boolean().optional(),
});

export const accountUpdateSchema = z
  .strictObject({ username: usernameSchema.optional(), name: accountNameSchema.optional() })
  .refine((input) => input.username !== undefined || input.name !== undefined, {
    message: '至少修改一项',
  });

export const accountPasswordSchema = z.strictObject({ password: passwordSchema });
export const accountRolesSchema = z.strictObject({ roleIds: z.array(reqStr) });
export const accountStatusSchema = z.enum(['active', 'disabled']);

export const accountSchema = z.object({
  businessId: z.string(),
  username: z.string(),
  name: z.string(),
  status: accountStatusSchema,
  roles: z.array(roleSummarySchema),
  createdAt: z.iso.datetime(),
});
export type Account = z.infer<typeof accountSchema>;

export const agentMemberSchema = z.object({
  businessId: z.string(),
  name: z.string(),
  accountActive: z.boolean(),
  canUse: z.boolean(),
  canMaintain: z.boolean(),
});
export type AgentMember = z.infer<typeof agentMemberSchema>;

export const changeOwnPasswordSchema = z.strictObject({
  currentPassword: reqStr,
  newPassword: passwordSchema,
});

export const agentMemberInputSchema = z
  .strictObject({ canUse: z.boolean(), canMaintain: z.boolean() })
  .refine((input) => input.canUse || input.canMaintain, {
    message: '至少授予使用或维护权限',
  });

export const listQuerySchema = offsetQuerySchema().extend({
  q: z.string().max(128).optional(),
});
