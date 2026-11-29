import { z } from 'zod';
import * as h from './schema-helpers.js';

const { offsetQuerySchema } = h;

export const ACCESS_SCOPES = [
  { id: 'own_data', label: '本人数据' },
  { id: 'authorized_resources', label: '被授权资源' },
  { id: 'authorized_agents', label: '被授权专家' },
  { id: 'maintained_agents', label: '维护专家' },
  { id: 'owned_agents', label: '负责专家' },
  { id: 'platform', label: '全平台' },
] as const;

export type AccessScope = (typeof ACCESS_SCOPES)[number]['id'];
const OP = ['own_data', 'platform'] as const;
const OAP = ['own_data', 'authorized_resources', 'platform'] as const;
const AMWP = ['authorized_agents', 'maintained_agents', 'owned_agents', 'platform'] as const;
const MWP = ['maintained_agents', 'owned_agents', 'platform'] as const;
const WP = ['owned_agents', 'platform'] as const;
const P = ['platform'] as const;
const RE = ['资源', '运行环境', '定义'] as const;
const REV = ['资源', '运行环境', '版本'] as const;

const CATALOG_ROWS = [
  ['overview.read', '查看概览', ['工作台', '概览'], OP],
  ['agents.read', '查看专家', ['专家', '基本'], AMWP],
  ['agents.use', '使用专家', ['专家', '基本'], AMWP],
  ['agents.create', '创建专家', ['专家', '创建'], OP],
  ['agents.config.read', '读取配置', ['专家', '配置'], MWP],
  ['agents.config.update', '修改配置', ['专家', '配置'], MWP, 'agents.config.read'],
  ['agents.rules.read', '读取规则', ['专家', '规则'], MWP],
  ['agents.rules.write', '修改规则', ['专家', '规则'], MWP, 'agents.rules.read'],
  ['agents.styles.read', '读取输出风格', ['专家', '输出风格'], MWP],
  ['agents.styles.write', '修改输出风格', ['专家', '输出风格'], MWP, 'agents.styles.read'],
  ['agents.workflows.read', '读取工作流', ['专家', '工作流'], MWP],
  ['agents.workflows.write', '修改工作流', ['专家', '工作流'], MWP, 'agents.workflows.read'],
  ['agents.hooks.read', '读取 Hooks', ['专家', 'Hooks'], MWP],
  ['agents.hooks.write', '修改 Hooks', ['专家', 'Hooks'], MWP, 'agents.hooks.read'],
  ['agents.files.read', '读取完整文件', ['专家', '完整文件'], MWP],
  ['agents.bindings.manage', '管理资源绑定', ['专家', '资源绑定'], MWP, 'agents.read'],
  ['agents.enable', '启停专家', ['专家', '生命周期'], MWP, 'agents.read'],
  ['agents.clone', '克隆专家', ['专家', '生命周期'], MWP],
  ['agents.import', '导入专家', ['专家', '生命周期'], MWP],
  ['agents.export', '导出专家', ['专家', '生命周期'], MWP],
  ['agents.memory.read', '读取专家记忆', ['专家', '记忆'], MWP],
  ['agents.memory.write', '修改专家记忆', ['专家', '记忆'], MWP, 'agents.memory.read'],
  ['agents.versions.read', '读取版本', ['专家', '版本'], MWP],
  ['agents.versions.restore', '恢复版本', ['专家', '版本'], MWP, 'agents.versions.read'],
  ['agents.publish', '发布专家', ['专家', '版本'], MWP, 'agents.versions.read'],
  ['agents.delete', '删除专家', ['专家', '管理'], WP, 'agents.read'],
  ['agents.members.manage', '管理成员', ['专家', '管理'], WP, 'agents.read'],
  ['agents.transfer', '转交专家', ['专家', '管理'], WP, 'agents.read'],
  ['conversations.read', '查看会话', ['对话', '会话'], OP],
  ['conversations.create', '新建会话', ['对话', '会话'], OP],
  ['conversations.update', '重命名会话', ['对话', '会话'], OP],
  ['conversations.delete', '删除会话', ['对话', '会话'], OP],
  ['conversations.share', '分享产物', ['对话', '会话'], OP],
  ['runs.read', '查看运行', ['执行', '运行'], OP],
  ['runs.approve', '批准工具', ['执行', '运行'], OP],
  ['runs.cancel', '停止运行', ['执行', '运行'], OP],
  ['runs.export', '导出运行', ['执行', '运行'], OP],
  ['runs.feedback', '验收与反馈', ['执行', '运行', '验收'], OP, 'runs.read'],
  ['runs.questions.answer', '回答问题', ['执行', '运行', '交互'], OP],
  ['personal_memory.read', '读取个人记忆', ['个人', '记忆'], OP],
  ['personal_memory.write', '修改个人记忆', ['个人', '记忆'], OP],
  ['personal_memory.review', '审核个人记忆', ['个人', '记忆'], OP],
  ['eval.read', '查看评估', ['评估', '用例与结果'], MWP],
  ['eval.manage', '管理评估用例', ['评估', '用例与结果'], MWP, 'eval.read'],
  ['eval.execute', '执行评估', ['评估', '用例与结果'], MWP, 'eval.read'],
  ['schedules.read', '查看定时任务', ['定时', '任务'], MWP],
  ['schedules.manage', '管理定时任务', ['定时', '任务'], MWP, 'schedules.read'],
  ['servers.read', '查看连接器', ['资源', '连接器', '定义'], OAP],
  ['servers.create', '新建连接器', ['资源', '连接器', '定义'], OP, 'servers.read'],
  ['servers.update', '修改连接器', ['资源', '连接器', '定义'], OAP, 'servers.read'],
  ['servers.delete', '删除连接器', ['资源', '连接器', '定义'], OAP, 'servers.read'],
  ['servers.import', '导入连接器', ['资源', '连接器', '定义'], OP, 'servers.read'],
  ['servers.test', '测试连接器', ['资源', '连接器', '定义'], OAP, 'servers.read'],
  ['servers.tokens.read', '查看服务令牌', ['资源', '连接器', '令牌'], OAP, 'servers.read'],
  ['servers.tokens.rotate', '轮换服务令牌', ['资源', '连接器', '令牌'], OAP, 'servers.tokens.read'],
  ['servers.tools.manage', '管理服务工具', ['资源', '连接器', '工具'], OAP, 'servers.read'],
  ['skills.read', '查看技能', ['资源', '技能', '定义'], OAP],
  ['skills.create', '新建技能', ['资源', '技能', '定义'], OP, 'skills.read'],
  ['skills.update', '修改技能', ['资源', '技能', '定义'], OAP, 'skills.read'],
  ['skills.delete', '删除技能', ['资源', '技能', '定义'], OAP, 'skills.read'],
  ['skills.import', '导入技能', ['资源', '技能', '定义'], OP, 'skills.read'],
  ['skills.files.read', '读取技能文件', ['资源', '技能', '文件'], OAP, 'skills.read'],
  ['skills.files.write', '修改技能文件', ['资源', '技能', '文件'], OAP, 'skills.files.read'],
  ['skills.review', '审核技能', ['资源', '技能', '审核'], P],
  ['plugins.read', '查看插件', ['资源', '插件', '包'], OAP],
  ['plugins.import', '导入插件', ['资源', '插件', '包'], OP, 'plugins.read'],
  ['plugins.install', '安装插件', ['资源', '插件', '包'], OP, 'plugins.read'],
  ['plugins.update', '修改插件', ['资源', '插件', '包'], OAP, 'plugins.read'],
  ['plugins.delete', '删除插件', ['资源', '插件', '包'], OAP, 'plugins.read'],
  ['plugins.export', '导出插件', ['资源', '插件', '包'], OAP, 'plugins.read'],
  ['knowledge.read', '查看知识库', ['知识库', '库与内容'], OAP],
  ['knowledge.create', '新建知识库', ['知识库', '库与内容'], OP, 'knowledge.read'],
  ['knowledge.update', '修改知识库', ['知识库', '库与内容'], OAP, 'knowledge.read'],
  ['knowledge.delete', '删除知识库', ['知识库', '库与内容'], OAP, 'knowledge.read'],
  ['knowledge.content.manage', '管理知识内容', ['知识库', '库与内容'], OAP, 'knowledge.read'],
  ['knowledge.execute', '执行检索与处理', ['知识库', '执行'], OAP, 'knowledge.read'],
  ['knowledge.publish', '发布知识 Wiki', ['知识库', '执行'], OAP, 'knowledge.read'],
  ['knowledge.sources.manage', '管理知识来源', ['知识库', '来源'], OAP, 'knowledge.read'],
  ['knowledge.models.manage', '管理模型端点', ['知识库', '模型'], P, 'knowledge.read'],
  ['knowledge.import', '导入知识库', ['知识库', '包'], OP, 'knowledge.read'],
  ['knowledge.export', '导出知识库', ['知识库', '包'], OAP, 'knowledge.read'],
  ['runtime_environments.read', '查看运行环境', RE, OAP],
  ['runtime_environments.create', '新建运行环境', RE, OP, 'runtime_environments.read'],
  ['runtime_environments.update', '修改运行环境', RE, OAP, 'runtime_environments.read'],
  ['runtime_environments.delete', '删除运行环境', RE, OAP, 'runtime_environments.read'],
  ['runtime_environments.build', '构建运行环境', REV, OAP, 'runtime_environments.read'],
  ['runtime_environments.publish', '发布运行环境', REV, OAP, 'runtime_environments.read'],
  ['data_domains.read', '查看数据域', ['资源', '数据域', '定义'], OAP],
  ['data_domains.create', '新建数据域', ['资源', '数据域', '定义'], OP, 'data_domains.read'],
  ['data_domains.update', '修改数据域', ['资源', '数据域', '定义'], OAP, 'data_domains.read'],
  ['data_domains.delete', '删除数据域', ['资源', '数据域', '定义'], OAP, 'data_domains.read'],
  ['data_domains.build', '构建数据域', ['资源', '数据域', '版本'], OAP, 'data_domains.read'],
  ['data_domains.publish', '发布数据域', ['资源', '数据域', '版本'], OAP, 'data_domains.read'],
  ['market.read', '查看市场', ['资源', '市场'], P],
  ['market.install', '安装市场资源', ['资源', '市场'], P, 'market.read'],
  ['governance.read', '查看治理', ['平台', '治理'], P],
  ['governance.manage', '管理治理', ['平台', '治理'], P, 'governance.read'],
  ['integrations.read', '查看集成', ['平台', '集成'], P],
  ['integrations.manage', '管理集成', ['平台', '集成'], P, 'integrations.read'],
  ['operations.read', '查看运维', ['平台', '运维'], P],
  ['operations.manage', '运维控制', ['平台', '运维'], P, 'operations.read'],
  ['models.read', '查看模型供应商', ['平台', '模型'], P],
  ['models.manage', '管理模型供应商', ['平台', '模型'], P, 'models.read'],
  ['security.read', '查看安全运营', ['平台', '安全'], P],
  ['security.manage', '管理安全运营', ['平台', '安全'], P, 'security.read'],
  ['audit.read', '查看审计', ['平台', '审计'], P],
  ['accounts.read', '查看账户', ['平台', '账户'], P],
  ['accounts.manage', '管理账户', ['平台', '账户'], P, 'accounts.read'],
  ['roles.read', '查看角色', ['平台', '角色'], P],
  ['roles.manage', '管理角色', ['平台', '角色'], P, 'roles.read'],
] as const satisfies readonly (readonly [
  string,
  string,
  readonly string[],
  readonly AccessScope[],
  string?,
])[];

export type PermissionId = (typeof CATALOG_ROWS)[number][0];
export type PermissionDefinition = {
  id: PermissionId;
  label: string;
  treePath: readonly string[];
  scopes: readonly AccessScope[];
};
export const PERMISSIONS: readonly PermissionDefinition[] = CATALOG_ROWS.map(
  ([id, label, treePath, scopes]) => ({ id, label, treePath, scopes }),
);
export const PERMISSION_IDS = CATALOG_ROWS.map(([id]) => id) as [PermissionId, ...PermissionId[]];
export const permissionById = new Map<string, PermissionDefinition>(
  PERMISSIONS.map((p) => [p.id, p]),
);
export const READ_DEPENDENCIES: Partial<Record<PermissionId, PermissionId>> = Object.fromEntries(
  CATALOG_ROWS.flatMap((r) => (r[4] ? [[r[0], r[4]]] : [])),
);
export type PermissionGrant = { permissionId: PermissionId; scope: AccessScope };

const grantsWithScope = (ids: readonly PermissionId[], scope: AccessScope): PermissionGrant[] =>
  ids.map((permissionId) => ({ permissionId, scope }));
const grantsForScope = (scope: AccessScope): PermissionGrant[] =>
  PERMISSIONS.filter((p) => p.scopes.includes(scope)).map((p) => ({ permissionId: p.id, scope }));
const OWN_IDS = (
  'conversations.read conversations.create conversations.update conversations.delete conversations.share ' +
  'runs.read runs.approve runs.cancel runs.questions.answer runs.export runs.feedback ' +
  'personal_memory.read personal_memory.write personal_memory.review'
).split(' ') as readonly PermissionId[];
const U_GRANTS: PermissionGrant[] = [
  { permissionId: 'overview.read', scope: 'own_data' },
  ...grantsWithScope(['agents.read', 'agents.use'], 'authorized_agents'),
  ...grantsWithScope(OWN_IDS, 'own_data'),
];

export type ServiceId = 'system' | 'mcp';
export type SystemKey = 'admin' | 'user' | 'owner' | 'maintainer';
export type RoleSummary = { id: string; name: string; systemKey: SystemKey | null };
export type ResourceKind =
  | 'knowledge_base'
  | 'data_domain'
  | 'skill'
  | 'server'
  | 'plugin'
  | 'runtime_environment';

export const DEFAULT_ROLES: readonly {
  systemKey: SystemKey;
  name: string;
  grants: readonly PermissionGrant[];
}[] = [
  { systemKey: 'admin', name: '平台管理员', grants: grantsWithScope(PERMISSION_IDS, 'platform') },
  { systemKey: 'user', name: '用户', grants: U_GRANTS },
  {
    systemKey: 'owner',
    name: '负责人',
    grants: [
      ...U_GRANTS,
      { permissionId: 'agents.create', scope: 'own_data' },
      ...grantsForScope('owned_agents'),
    ],
  },
  {
    systemKey: 'maintainer',
    name: '维护人员',
    grants: [...U_GRANTS, ...grantsForScope('maintained_agents')],
  },
];

export const isValidBusinessId = (v: string) => {
  const chars = [...v];
  return (
    chars.length >= 1 && chars.length <= 160 && !/\p{White_Space}/u.test(v) && !/\p{Cc}/u.test(v)
  );
};

export type AccessFilter = { businessId: string; scopes: AccessScope[] };
export type ExecutionSubject =
  | { kind: 'user'; businessId: string }
  | { kind: 'service'; serviceId: ServiceId };
export type Principal =
  | {
      kind: 'user';
      authUserId: string;
      businessId: string;
      username: string;
      name: string;
      roles: RoleSummary[];
      grants: PermissionGrant[];
    }
  | { kind: 'service'; serviceId: ServiceId };
export type ResourceAccessLevel = 'read' | 'manage';
export type ResourceAccessFilter = {
  businessId: string;
  platform: boolean;
  own: boolean;
  grantedIds: readonly string[];
};
export type AccessResource = {
  objectId?: string;
  agentId?: string;
  createdBy?: string | null;
  privateContent?: boolean;
  resource?: { kind: ResourceKind; ownerBusinessId: string | null; level: ResourceAccessLevel };
};
export type AgentAccess = { agentId: string; permissionIds: PermissionId[] };
export type AgentRelation = {
  exists: boolean;
  isDefault: boolean;
  ownerBusinessId: string | null;
  canUse: boolean;
  canMaintain: boolean;
  organizationVisible?: boolean;
  inactive?: boolean;
};

const EXPORT_DEPENDENCIES =
  'agents.config.read agents.rules.read agents.styles.read agents.workflows.read agents.memory.read'.split(
    ' ',
  ) as PermissionId[];
export function grantDependencies(permissionId: PermissionId): readonly PermissionId[] {
  if (permissionId === 'agents.files.read' || permissionId === 'agents.export')
    return EXPORT_DEPENDENCIES;
  const read = READ_DEPENDENCIES[permissionId];
  return read ? [read] : [];
}

const SCOPE_COVERAGE: Record<AccessScope, readonly AccessScope[]> = {
  own_data: ['own_data'],
  authorized_resources: ['authorized_resources'],
  authorized_agents: ['authorized_agents', 'owned_agents'],
  maintained_agents: ['maintained_agents', 'owned_agents'],
  owned_agents: ['owned_agents'],
  platform: ACCESS_SCOPES.map((scope) => scope.id),
};
export const scopeCovers = (candidate: AccessScope, required: AccessScope) =>
  SCOPE_COVERAGE[candidate]?.includes(required) ?? false;

export function agentScopeAllows(
  scope: AccessScope,
  relation: AgentRelation,
  businessId: string,
): boolean {
  if (!relation.exists) return false;
  const owner = relation.ownerBusinessId === businessId;
  if (scope === 'platform') return true;
  if (scope === 'authorized_agents')
    return (
      !relation.inactive && (owner || relation.canUse || relation.organizationVisible === true)
    );
  if (scope === 'maintained_agents') return owner || relation.canMaintain;
  return scope === 'owned_agents' ? owner : false;
}

export const agentPermissionAllows = (
  grants: readonly PermissionGrant[],
  permissionId: PermissionId,
  relation: AgentRelation,
  businessId: string,
) =>
  !relation.exists || (relation.inactive && permissionId === 'agents.use')
    ? false
    : relation.isDefault
      ? permissionId === 'agents.read' || permissionId === 'agents.use'
      : grants.some(
          (g) => g.permissionId === permissionId && agentScopeAllows(g.scope, relation, businessId),
        );

export function validateGrants(grants: readonly PermissionGrant[]): string | null {
  const seen = new Set<string>();
  const scopesByPermission = new Map<PermissionId, Set<AccessScope>>();
  for (const grant of grants) {
    const def = permissionById.get(grant.permissionId);
    if (!def) return `未知权限 ${grant.permissionId}`;
    if (!def.scopes.includes(grant.scope)) return `${grant.permissionId} 不支持范围 ${grant.scope}`;
    const key = `${grant.permissionId}\u0000${grant.scope}`;
    if (seen.has(key)) return `${grant.permissionId} 的范围 ${grant.scope} 重复`;
    seen.add(key);
    const scopes = scopesByPermission.get(grant.permissionId);
    if (scopes) scopes.add(grant.scope);
    else scopesByPermission.set(grant.permissionId, new Set([grant.scope]));
  }
  for (const grant of grants) {
    for (const dep of grantDependencies(grant.permissionId)) {
      const scopes = scopesByPermission.get(dep);
      if (!scopes) return `${grant.permissionId} 需要同时授权 ${dep}`;
      if (![...scopes].some((sc) => scopeCovers(sc, grant.scope)))
        return `${grant.permissionId} 的范围 ${grant.scope} 需要 ${dep} 覆盖同一范围`;
    }
  }
  return null;
}

const { obj: o, strictObj: so, str: s, bool: b, int: i, reqStr: rs, arr: a, en, sf, bf } = h;
export const businessIdSchema = z
  .string({ error: '请输入业务 ID' })
  .refine(isValidBusinessId, '业务 ID 须为 1..160 个字符，且不能包含空白或控制字符');
export const ROLE_IDS_MISSING_MESSAGE = 'roleIds 必须引用存在的角色';
export const accessScopeSchema = en(ACCESS_SCOPES.map((sc) => sc.id));
export const serviceIdSchema = en(['system', 'mcp']) satisfies z.ZodType<ServiceId>;
export const runSubjectKindSchema = en(['user', 'service']);
export type RunSubjectKind = z.infer<typeof runSubjectKindSchema>;
export const systemKeySchema = en([
  'admin',
  'user',
  'owner',
  'maintainer',
]) satisfies z.ZodType<SystemKey>;
export const roleSummarySchema = o({
  ...sf('id name'),
  systemKey: systemKeySchema.nullable(),
}) satisfies z.ZodType<RoleSummary>;
const resourceKinds = [
  'knowledge_base',
  'data_domain',
  'skill',
  'server',
  'plugin',
  'runtime_environment',
] as const;
export const resourceKindSchema = en(resourceKinds) satisfies z.ZodType<ResourceKind>;
export const permissionIdSchema = en(PERMISSION_IDS);

export const permissionGrantSchema = so({
  permissionId: permissionIdSchema,
  scope: accessScopeSchema,
}).superRefine((g, ctx) => {
  if (!(permissionById.get(g.permissionId)?.scopes ?? []).includes(g.scope))
    ctx.addIssue({ code: 'custom', message: `${g.permissionId} 不支持范围 ${g.scope}` });
});
const permissionGrantsSchema = a(permissionGrantSchema).superRefine((grants, ctx) => {
  const message = validateGrants(grants);
  if (message) ctx.addIssue({ code: 'custom', message });
});
const roleSchema = roleSummarySchema.extend({
  grants: a(permissionGrantSchema),
  ...h.tsf('createdAt updatedAt'),
});
export type Role = z.infer<typeof roleSchema>;
export const roleMatrixSchema = o({ revision: i, roles: a(roleSchema) });
export type RoleMatrix = z.infer<typeof roleMatrixSchema>;

const labelField = (emptyMsg: string, maxMsg: string) =>
  z.string({ error: emptyMsg }).min(1, emptyMsg).max(128, maxMsg);
const roleNameSchema = labelField('请输入角色名称', '角色名称不能超过 128 个字符');
export const roleMatrixInputSchema = so({
  expectedRevision: i.min(0),
  roles: a(so({ id: rs.optional(), name: roleNameSchema, grants: permissionGrantsSchema })).max(
    100,
  ),
}).superRefine((input, ctx) => {
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const role of input.roles) {
    if (role.id !== undefined) {
      if (ids.has(role.id)) ctx.addIssue({ code: 'custom', message: `角色 ${role.id} 重复` });
      ids.add(role.id);
    }
    if (names.has(role.name))
      ctx.addIssue({ code: 'custom', message: `角色名称 ${role.name} 重复` });
    names.add(role.name);
  }
});
export type RoleMatrixInput = z.infer<typeof roleMatrixInputSchema>;

export const usernameSchema = labelField('请输入用户名', '用户名不能超过 128 个字符');
export const accountNameSchema = labelField('请输入姓名', '姓名不能超过 128 个字符');
// Better Auth 1.7.14 emailAndPassword 的最小长度为 8、最大 128。
export const passwordSchema = labelField('请输入密码', '密码不能超过 128 个字符').min(
  8,
  '密码至少 8 个字符',
);
export const accountCreateSchema = so({
  businessId: businessIdSchema,
  username: usernameSchema,
  name: accountNameSchema,
  password: passwordSchema,
  roleIds: a(rs).optional(),
  restore: b.optional(),
});
export const accountUpdateSchema = so({
  username: usernameSchema.optional(),
  name: accountNameSchema.optional(),
}).refine((v) => v.username !== undefined || v.name !== undefined, { message: '至少修改一项' });
export const accountPasswordSchema = so({ password: passwordSchema });
export const accountRolesSchema = so({ roleIds: a(rs) });
export const accountStatusSchema = en(['active', 'disabled']);
export const accountSchema = o({
  ...sf('businessId username name'),
  status: accountStatusSchema,
  roles: a(roleSummarySchema),
  createdAt: h.isoTimestamp,
});
export type Account = z.infer<typeof accountSchema>;
export const agentMemberSchema = o({
  ...sf('businessId name'),
  ...bf('accountActive canUse canMaintain'),
});
export type AgentMember = z.infer<typeof agentMemberSchema>;
export const changeOwnPasswordSchema = so({ currentPassword: rs, newPassword: passwordSchema });
export const agentMemberInputSchema = so(bf('canUse canMaintain')).refine(
  (v) => v.canUse || v.canMaintain,
  {
    message: '至少授予使用或维护权限',
  },
);
export const listQuerySchema = offsetQuerySchema().extend({ q: s.max(128).optional() });
