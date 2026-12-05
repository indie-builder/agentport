import { z } from 'zod';
import { offsetQuerySchema } from './base.js';
import { arr, du, E, en, type Inf, L, obj, T, TS } from './z.js';

export function isValidBusinessId(value: string): boolean {
  const len = [...value].length;
  return len >= 1 && len <= 160 && !/\p{White_Space}/u.test(value) && !/\p{Cc}/u.test(value);
}
export const businessIdSchema = z
  .string({ error: '请输入业务 ID' })
  .refine(isValidBusinessId, '业务 ID 须为 1..160 个字符，且不能包含空白或控制字符');
export const ROLE_IDS_MISSING_MESSAGE = 'roleIds 必须引用存在的角色';

export const ACCESS_SCOPES = [
  { id: 'own_data', label: '本人数据' },
  { id: 'authorized_resources', label: '被授权资源' },
  { id: 'authorized_agents', label: '被授权专家' },
  { id: 'maintained_agents', label: '维护专家' },
  { id: 'owned_agents', label: '负责专家' },
  { id: 'platform', label: '全平台' },
] as const;
export type AccessScope = (typeof ACCESS_SCOPES)[number]['id'];
export const accessScopeSchema = en(ACCESS_SCOPES.map((x) => x.id));

const SCOPES = {
  OP: L('own_data,platform'),
  OAP: L('own_data,authorized_resources,platform'),
  AMWP: L('authorized_agents,maintained_agents,owned_agents,platform'),
  MWP: L('maintained_agents,owned_agents,platform'),
  WP: L('owned_agents,platform'),
  P: L('platform'),
} as const satisfies Record<string, readonly AccessScope[]>;
type ScopeKey = keyof typeof SCOPES;

const CATALOG_SPEC =
  'overview.read|查看概览|工作台/概览|OP;agents.read|查看专家|专家/基本|AMWP;agents.use|使用专家|专家/基本|AMWP;agents.create|创建专家|专家/创建|OP;agents.config.read|读取配置|专家/配置|MWP;agents.config.update|修改配置|专家/配置|MWP|agents.config.read;agents.rules.read|读取规则|专家/规则|MWP;agents.rules.write|修改规则|专家/规则|MWP|agents.rules.read;agents.styles.read|读取输出风格|专家/输出风格|MWP;agents.styles.write|修改输出风格|专家/输出风格|MWP|agents.styles.read;agents.workflows.read|读取工作流|专家/工作流|MWP;agents.workflows.write|修改工作流|专家/工作流|MWP|agents.workflows.read;agents.hooks.read|读取 Hooks|专家/Hooks|MWP;agents.hooks.write|修改 Hooks|专家/Hooks|MWP|agents.hooks.read;agents.files.read|读取完整文件|专家/完整文件|MWP;agents.bindings.manage|管理资源绑定|专家/资源绑定|MWP|agents.read;agents.enable|启停专家|专家/生命周期|MWP|agents.read;agents.clone|克隆专家|专家/生命周期|MWP;agents.import|导入专家|专家/生命周期|MWP;agents.export|导出专家|专家/生命周期|MWP;agents.memory.read|读取专家记忆|专家/记忆|MWP;agents.memory.write|修改专家记忆|专家/记忆|MWP|agents.memory.read;agents.versions.read|读取版本|专家/版本|MWP;agents.versions.restore|恢复版本|专家/版本|MWP|agents.versions.read;agents.publish|发布专家|专家/版本|MWP|agents.versions.read;agents.delete|删除专家|专家/管理|WP|agents.read;agents.members.manage|管理成员|专家/管理|WP|agents.read;agents.transfer|转交专家|专家/管理|WP|agents.read;conversations.read|查看会话|对话/会话|OP;conversations.create|新建会话|对话/会话|OP;conversations.update|重命名会话|对话/会话|OP;conversations.delete|删除会话|对话/会话|OP;conversations.share|分享产物|对话/会话|OP;runs.read|查看运行|执行/运行|OP;runs.approve|批准工具|执行/运行|OP;runs.cancel|停止运行|执行/运行|OP;runs.export|导出运行|执行/运行|OP;runs.feedback|验收与反馈|执行/运行/验收|OP|runs.read;runs.questions.answer|回答问题|执行/运行/交互|OP;personal_memory.read|读取个人记忆|个人/记忆|OP;personal_memory.write|修改个人记忆|个人/记忆|OP;personal_memory.review|审核个人记忆|个人/记忆|OP;eval.read|查看评估|评估/用例与结果|MWP;eval.manage|管理评估用例|评估/用例与结果|MWP|eval.read;eval.execute|执行评估|评估/用例与结果|MWP|eval.read;schedules.read|查看定时任务|定时/任务|MWP;schedules.manage|管理定时任务|定时/任务|MWP|schedules.read;servers.read|查看连接器|资源/连接器/定义|OAP;servers.create|新建连接器|资源/连接器/定义|OP|servers.read;servers.update|修改连接器|资源/连接器/定义|OAP|servers.read;servers.delete|删除连接器|资源/连接器/定义|OAP|servers.read;servers.import|导入连接器|资源/连接器/定义|OP|servers.read;servers.test|测试连接器|资源/连接器/定义|OAP|servers.read;servers.tokens.read|查看服务令牌|资源/连接器/令牌|OAP|servers.read;servers.tokens.rotate|轮换服务令牌|资源/连接器/令牌|OAP|servers.tokens.read;servers.tools.manage|管理服务工具|资源/连接器/工具|OAP|servers.read;skills.read|查看技能|资源/技能/定义|OAP;skills.create|新建技能|资源/技能/定义|OP|skills.read;skills.update|修改技能|资源/技能/定义|OAP|skills.read;skills.delete|删除技能|资源/技能/定义|OAP|skills.read;skills.import|导入技能|资源/技能/定义|OP|skills.read;skills.files.read|读取技能文件|资源/技能/文件|OAP|skills.read;skills.files.write|修改技能文件|资源/技能/文件|OAP|skills.files.read;skills.review|审核技能|资源/技能/审核|P;plugins.read|查看插件|资源/插件/包|OAP;plugins.import|导入插件|资源/插件/包|OP|plugins.read;plugins.install|安装插件|资源/插件/包|OP|plugins.read;plugins.update|修改插件|资源/插件/包|OAP|plugins.read;plugins.delete|删除插件|资源/插件/包|OAP|plugins.read;plugins.export|导出插件|资源/插件/包|OAP|plugins.read;knowledge.read|查看知识库|知识库/库与内容|OAP;knowledge.create|新建知识库|知识库/库与内容|OP|knowledge.read;knowledge.update|修改知识库|知识库/库与内容|OAP|knowledge.read;knowledge.delete|删除知识库|知识库/库与内容|OAP|knowledge.read;knowledge.content.manage|管理知识内容|知识库/库与内容|OAP|knowledge.read;knowledge.execute|执行检索与处理|知识库/执行|OAP|knowledge.read;knowledge.publish|发布知识 Wiki|知识库/执行|OAP|knowledge.read;knowledge.sources.manage|管理知识来源|知识库/来源|OAP|knowledge.read;knowledge.models.manage|管理模型端点|知识库/模型|P|knowledge.read;knowledge.import|导入知识库|知识库/包|OP|knowledge.read;knowledge.export|导出知识库|知识库/包|OAP|knowledge.read;runtime_environments.read|查看运行环境|资源/运行环境/定义|OAP;runtime_environments.create|新建运行环境|资源/运行环境/定义|OP|runtime_environments.read;runtime_environments.update|修改运行环境|资源/运行环境/定义|OAP|runtime_environments.read;runtime_environments.delete|删除运行环境|资源/运行环境/定义|OAP|runtime_environments.read;runtime_environments.build|构建运行环境|资源/运行环境/版本|OAP|runtime_environments.read;runtime_environments.publish|发布运行环境|资源/运行环境/版本|OAP|runtime_environments.read;data_domains.read|查看数据域|资源/数据域/定义|OAP;data_domains.create|新建数据域|资源/数据域/定义|OP|data_domains.read;data_domains.update|修改数据域|资源/数据域/定义|OAP|data_domains.read;data_domains.delete|删除数据域|资源/数据域/定义|OAP|data_domains.read;data_domains.build|构建数据域|资源/数据域/版本|OAP|data_domains.read;data_domains.publish|发布数据域|资源/数据域/版本|OAP|data_domains.read;market.read|查看市场|资源/市场|P;market.install|安装市场资源|资源/市场|P|market.read;governance.read|查看治理|平台/治理|P;governance.manage|管理治理|平台/治理|P|governance.read;integrations.read|查看集成|平台/集成|P;integrations.manage|管理集成|平台/集成|P|integrations.read;operations.read|查看运维|平台/运维|P;operations.manage|运维控制|平台/运维|P|operations.read;models.read|查看模型供应商|平台/模型|P;models.manage|管理模型供应商|平台/模型|P|models.read;security.read|查看安全运营|平台/安全|P;security.manage|管理安全运营|平台/安全|P|security.read;audit.read|查看审计|平台/审计|P;accounts.read|查看账户|平台/账户|P;accounts.manage|管理账户|平台/账户|P|accounts.read;roles.read|查看角色|平台/角色|P;roles.manage|管理角色|平台/角色|P|roles.read' as const;
type ExtractPermIds<
  S extends string,
  Acc extends string = never,
> = S extends `${infer Line};${infer Rest}`
  ? ExtractPermIds<Rest, Acc | (Line extends `${infer Id}|${string}` ? Id : never)>
  : Acc | (S extends `${infer Id}|${string}` ? Id : never);
export type PermissionId = ExtractPermIds<typeof CATALOG_SPEC>;
export type PermissionDefinition = {
  id: PermissionId;
  label: string;
  treePath: readonly string[];
  scopes: readonly AccessScope[];
};

const readDeps = new Map<PermissionId, PermissionId>();
export const PERMISSIONS: readonly PermissionDefinition[] = CATALOG_SPEC.split(';').map((line) => {
  const [id, label, path, sk, dep] = line.split('|') as [
    PermissionId,
    string,
    string,
    ScopeKey,
    PermissionId?,
  ];
  if (dep) readDeps.set(id, dep);
  return { id, label, treePath: path.split('/'), scopes: SCOPES[sk] };
});
export const PERMISSION_IDS = PERMISSIONS.map((p) => p.id) as [PermissionId, ...PermissionId[]];
const permById = new Map<string, PermissionDefinition>(PERMISSIONS.map((p) => [p.id, p]));
const EXPORT_DEPS = L(
  'agents.config.read,agents.rules.read,agents.styles.read,agents.workflows.read,agents.memory.read',
);
export function grantDependencies(permissionId: PermissionId): readonly PermissionId[] {
  if (permissionId === 'agents.files.read' || permissionId === 'agents.export') return EXPORT_DEPS;
  const dep = readDeps.get(permissionId);
  return dep ? [dep] : [];
}
const SCOPE_COV: Record<AccessScope, readonly AccessScope[]> = {
  own_data: ['own_data'],
  authorized_resources: ['authorized_resources'],
  authorized_agents: ['authorized_agents', 'owned_agents'],
  maintained_agents: ['maintained_agents', 'owned_agents'],
  owned_agents: ['owned_agents'],
  platform: ACCESS_SCOPES.map((x) => x.id),
};

export type PermissionGrant = { permissionId: PermissionId; scope: AccessScope };
export type AccessFilter = { businessId: string; scopes: AccessScope[] };
export const serviceIdSchema = E('system,mcp');
export type ServiceId = Inf<typeof serviceIdSchema>;
export const runSubjectKindSchema = E('user,service');
export type RunSubjectKind = Inf<typeof runSubjectKindSchema>;
export type ExecutionSubject =
  | { kind: 'user'; businessId: string }
  | { kind: 'service'; serviceId: ServiceId };
export const systemKeySchema = E('admin,user,owner,maintainer');
export type SystemKey = Inf<typeof systemKeySchema>;
const roleSummarySchema = T('id,name,systemKey:e!:admin|user|owner|maintainer');
export type RoleSummary = Inf<typeof roleSummarySchema>;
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
export const resourceKindSchema = E(
  'knowledge_base,data_domain,skill,server,plugin,runtime_environment',
);
export type ResourceKind = Inf<typeof resourceKindSchema>;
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
type AgentRelation = {
  exists: boolean;
  isDefault: boolean;
  ownerBusinessId: string | null;
  canUse: boolean;
  canMaintain: boolean;
  organizationVisible?: boolean;
  inactive?: boolean;
};
export function agentScopeAllows(
  scope: AccessScope,
  rel: AgentRelation,
  businessId: string,
): boolean {
  if (!rel.exists) return false;
  const owner = rel.ownerBusinessId === businessId;
  if (scope === 'platform') return true;
  if (scope === 'authorized_agents')
    return !rel.inactive && (owner || rel.canUse || rel.organizationVisible === true);
  return scope === 'maintained_agents'
    ? owner || rel.canMaintain
    : scope === 'owned_agents' && owner;
}
export function agentPermissionAllows(
  grants: readonly PermissionGrant[],
  permissionId: PermissionId,
  rel: AgentRelation,
  businessId: string,
): boolean {
  if (!rel.exists || (rel.inactive && permissionId === 'agents.use')) return false;
  if (rel.isDefault) return permissionId === 'agents.read' || permissionId === 'agents.use';
  return grants.some(
    (g) => g.permissionId === permissionId && agentScopeAllows(g.scope, rel, businessId),
  );
}
export function validateGrants(grants: readonly PermissionGrant[]): string | null {
  const seen = new Set<string>(),
    byPerm = new Map<PermissionId, Set<AccessScope>>();
  for (const g of grants) {
    const def = permById.get(g.permissionId);
    if (!def) return `未知权限 ${g.permissionId}`;
    if (!def.scopes.includes(g.scope)) return `${g.permissionId} 不支持范围 ${g.scope}`;
    const key = `${g.permissionId}\u0000${g.scope}`;
    if (seen.has(key)) return `${g.permissionId} 的范围 ${g.scope} 重复`;
    seen.add(key);
    (byPerm.get(g.permissionId) ?? byPerm.set(g.permissionId, new Set()).get(g.permissionId))?.add(
      g.scope,
    );
  }
  for (const g of grants) {
    for (const dep of grantDependencies(g.permissionId)) {
      const scopes = byPerm.get(dep);
      if (!scopes) return `${g.permissionId} 需要同时授权 ${dep}`;
      if (![...scopes].some((sc) => SCOPE_COV[sc]?.includes(g.scope)))
        return `${g.permissionId} 的范围 ${g.scope} 需要 ${dep} 覆盖同一范围`;
    }
  }
  return null;
}

export const permissionIdSchema = en(PERMISSION_IDS);
const permissionGrantSchema = obj({ permissionId: permissionIdSchema, scope: accessScopeSchema })
  .strict()
  .superRefine((g, ctx) => {
    if (!(permById.get(g.permissionId)?.scopes ?? []).includes(g.scope))
      ctx.addIssue({ code: 'custom', message: `${g.permissionId} 不支持范围 ${g.scope}` });
  });
const permissionGrantsSchema = arr(permissionGrantSchema).superRefine((grants, ctx) => {
  const msg = validateGrants(grants);
  if (msg) ctx.addIssue({ code: 'custom', message: msg });
});
const roleSchema = roleSummarySchema.extend({
  grants: arr(permissionGrantSchema),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Role = Inf<typeof roleSchema>;
export const roleMatrixSchema = T('revision:i', { roles: arr(roleSchema) });
export type RoleMatrix = Inf<typeof roleMatrixSchema>;

const reqStr = (label: string) =>
  z
    .string({ error: `请输入${label}` })
    .min(1, `请输入${label}`)
    .max(128, `${label}不能超过 128 个字符`);
export const usernameSchema = reqStr('用户名');
export const accountNameSchema = reqStr('姓名');
export const passwordSchema = z
  .string({ error: '请输入密码' })
  .min(8, '密码至少 8 个字符')
  .max(128, '密码不能超过 128 个字符');
export const roleMatrixInputSchema = TS('expectedRevision:ni', {
  roles: arr(TS('id:neo', { name: reqStr('角色名称'), grants: permissionGrantsSchema })).max(100),
}).superRefine((input, ctx) => {
  const ids = new Set<string>(),
    names = new Set<string>();
  for (const r of input.roles) {
    if (r.id !== undefined) {
      if (ids.has(r.id)) ctx.addIssue({ code: 'custom', message: `角色 ${r.id} 重复` });
      ids.add(r.id);
    }
    if (names.has(r.name)) ctx.addIssue({ code: 'custom', message: `角色名称 ${r.name} 重复` });
    names.add(r.name);
  }
});
export type RoleMatrixInput = Inf<typeof roleMatrixInputSchema>;

export const accountCreateSchema = TS('roleIds:neao,restore:bo', {
  businessId: businessIdSchema,
  username: usernameSchema,
  name: accountNameSchema,
  password: passwordSchema,
});
export const accountUpdateSchema = obj({
  username: usernameSchema.optional(),
  name: accountNameSchema.optional(),
})
  .strict()
  .refine((v) => v.username !== undefined || v.name !== undefined, { message: '至少修改一项' });
export const accountPasswordSchema = obj({ password: passwordSchema }).strict();
export const accountRolesSchema = TS('roleIds:nea');
export const accountStatusSchema = E('active,disabled');
export const accountSchema = T('businessId,username,name,createdAt:iso,status:e:active|disabled', {
  roles: arr(roleSummarySchema),
});
export type Account = Inf<typeof accountSchema>;
export const agentMemberSchema = T('businessId,name,accountActive:b,canUse:b,canMaintain:b');
export type AgentMember = Inf<typeof agentMemberSchema>;
export const changeOwnPasswordSchema = TS('currentPassword:ne', { newPassword: passwordSchema });
export const agentMemberInputSchema = TS('canUse:b,canMaintain:b').refine(
  (v) => v.canUse || v.canMaintain,
  { message: '至少授予使用或维护权限' },
);
export const listQuerySchema = offsetQuerySchema().extend({ q: z.string().max(128).optional() });
export const updatePersonalProfileInputSchema = obj({ name: accountNameSchema })
  .strict()
  .refine((v) => v.name.trim().length > 0, { message: '姓名不能只包含空白字符', path: ['name'] });
export const personalProfileSchema = T('businessId,username,name');
export type PersonalProfile = Inf<typeof personalProfileSchema>;
export const authMeSchema = du('authenticated', [
  T('authenticated:lb:false'),
  T('authenticated:lb:true', {
    user: personalProfileSchema,
    roles: arr(roleSummarySchema),
    grants: arr(permissionGrantSchema),
  }),
]);
export type AuthMe = Inf<typeof authMeSchema>;

const withScope = (ids: readonly PermissionId[], scope: AccessScope): PermissionGrant[] =>
  ids.map((permissionId) => ({ permissionId, scope }));
const U_GRANTS: PermissionGrant[] = [
  { permissionId: 'overview.read', scope: 'own_data' },
  ...withScope(['agents.read', 'agents.use'], 'authorized_agents'),
  ...withScope(
    L(
      'conversations.read,conversations.create,conversations.update,conversations.delete,conversations.share,runs.read,runs.approve,runs.cancel,runs.questions.answer,runs.export,runs.feedback,personal_memory.read,personal_memory.write,personal_memory.review',
    ),
    'own_data',
  ),
];
const MAINT_IDS = PERMISSIONS.filter((p) => p.scopes.includes('maintained_agents')).map(
  (p) => p.id,
);
const OWNER_ONLY_IDS = PERMISSIONS.filter(
  (p) => p.scopes.includes('owned_agents') && !p.scopes.includes('maintained_agents'),
).map((p) => p.id);
export const DEFAULT_ROLES: readonly {
  systemKey: NonNullable<RoleSummary['systemKey']>;
  name: string;
  grants: readonly PermissionGrant[];
}[] = [
  { systemKey: 'admin', name: '平台管理员', grants: withScope(PERMISSION_IDS, 'platform') },
  { systemKey: 'user', name: '用户', grants: U_GRANTS },
  {
    systemKey: 'owner',
    name: '负责人',
    grants: [
      ...U_GRANTS,
      { permissionId: 'agents.create', scope: 'own_data' },
      ...withScope(MAINT_IDS, 'owned_agents'),
      ...withScope(OWNER_ONLY_IDS, 'owned_agents'),
    ],
  },
  {
    systemKey: 'maintainer',
    name: '维护人员',
    grants: [...U_GRANTS, ...withScope(MAINT_IDS, 'maintained_agents')],
  },
];
