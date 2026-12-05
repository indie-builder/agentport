import { z } from 'zod';
import { HTTP_URL_ONLY_MESSAGE, slugSchema, URL_CREDENTIALS_MESSAGE } from './base.js';
import { memoryPolicySchema } from './memory.js';
import { DEFAULT_JOB_RETENTION } from './run-stream.js';
import * as Z from './z.js';

const {
  T,
  TS,
  E,
  L,
  F,
  arr,
  b,
  du,
  en,
  lit,
  n,
  ne,
  obj,
  patchOf,
  posInt,
  rec,
  s,
  sa,
  sobj,
  tne,
  tr,
} = Z;
type Inf<T extends z.ZodType> = Z.Inf<T>;

export type { AgentResourceVersions, ResolvedRuntimeEnvironment } from './z.js';

export const permissionModeSchema = E('default,acceptEdits,plan,dontAsk');
export const BUILTIN_TOOLS = L(
  'Bash,Read,Write,Edit,Glob,Grep,NotebookEdit,WebFetch,WebSearch,Agent,TaskStop',
);
export const DEFAULT_DISALLOWED_TOOLS: readonly string[] = L(
  'Read,Write,Edit,Glob,Grep,NotebookEdit,WebFetch,WebSearch,Agent,TaskStop,ListAgents,SendMessage,EndConversation,Monitor,SendUserMessage',
);
export const SUB_AGENT_DUPLICATE_MESSAGE = '同一个智能体被重复选为子智能体，请去掉重复项';
export const SUB_AGENT_SELF_MESSAGE = '智能体不能把自己设为子智能体';
export const SUB_AGENT_MISSING_MESSAGE = '选中的子智能体已被删除，请刷新后重新选择';
export const SUB_AGENT_PLUGIN_BINDING_MESSAGE = '子智能体不能绑定插件；插件在会话级加载';
export const CONFIGURABLE_DISALLOWED_TOOLS: readonly string[] = L(
  'Agent,TaskStop,ListAgents,SendMessage',
);
export function disallowedToolsFor(input: {
  allowedTools: readonly string[];
  allowSubAgents: boolean;
  keepFileTools: boolean;
}): string[] {
  const cfg = new Set(CONFIGURABLE_DISALLOWED_TOOLS),
    allowed = new Set(input.allowedTools);
  return DEFAULT_DISALLOWED_TOOLS.filter((t) =>
    t === 'Read' || t === 'Write' || t === 'Edit'
      ? !input.keepFileTools
      : !cfg.has(t) ||
        (t === 'Agent' || t === 'TaskStop' ? !input.allowSubAgents : !allowed.has(t)),
  );
}

export const AGENT_ROLES = L(
  '通用助手,前端工程师,后端工程师,测试工程师,产品经理,数据分析师,UI 设计师,内容运营专员,DevOps 工程师,项目管理员,群聊答疑专员,运维工程师,数字分身',
);
const agentRoleSchema = tr
  .transform((role) => role || AGENT_ROLES[0])
  .pipe(en(AGENT_ROLES, { error: `请选择支持的角色：${AGENT_ROLES.join('、')}` }))
  .transform((role): string => role)
  .default(AGENT_ROLES[0]);
export const effortSchema = E('low,medium,high,xhigh,max');
export const uiFormatSchema = E('markdown,openui');
export const agentVisibilitySchema = E('private,organization');
export const agentLifecycleStatusSchema = E('active,archived,deleted');
export type AgentLifecycleStatus = Inf<typeof agentLifecycleStatusSchema>;
export const displayNameSchema = ne.max(128).refine((v) => !/[\r\n]/.test(v), '显示名不能包含换行');

export const agentInputSchema = T(
  'description:d:300,systemPrompt:s0,serverIds:sa0,skillIds:sa0,subAgentIds:sa0,allowedTools:sa0,disallowedTools:sa0,runtimeEnvironmentId:sn0,enabled:b1,permissionMode:e=default:default|acceptEdits|plan|dontAsk,uiFormat:e=markdown:markdown|openui,effort:e?:low|medium|high|xhigh|max,visibility:e=private:private|organization,monthlyBudgetUsd:nn0:0.01..,budgetAlertRatio:nd:0.001..1=0.8',
  {
    slug: slugSchema,
    name: displayNameSchema,
    role: agentRoleSchema,
    model: s.default('claude-sonnet-5-5'),
    pluginBindings: arr(T('pluginId,allowHooks:b0,allowMcp:b0')).default([]),
    maxTurns: posInt.default(20),
    maxBudgetUsd: n.positive().default(2),
    timeoutMs: posInt.default(600_000),
    tags: arr(tne.max(24)).max(10).default([]),
  },
);
export type AgentInput = Inf<typeof agentInputSchema>;
export type AgentPatch = Omit<Partial<AgentInput>, 'effort'> & {
  effort?: AgentInput['effort'] | null;
};
export const agentSchema = agentInputSchema
  .extend({ role: s.default('通用助手') })
  .and(
    T(
      'id,createdAt,updatedAt,createdBy,ownerBusinessId,parentId:sn,isDefault:b,publishedVersion:nno,publishedAt:sno,hasDraft:bo,archivedAt:sno,deletedAt:sno',
    ),
  );
export type Agent = Inf<typeof agentSchema>;
export const agentBudgetStatusSchema = T(
  'monthlyBudgetUsd:nn,budgetAlertRatio:n,periodStart,spentUsd:n,ratio:nn,state:e:unlimited|ok|alert|exceeded',
);
export type AgentBudgetStatus = Inf<typeof agentBudgetStatusSchema>;
export const agentSummarySchema = T(
  'id,name,description,enabled:b,isDefault:b,createdBy,ownerBusinessId,role:so,slug:so,parentId:sno,createdAt:so,serverIds:sao,skillIds:sao,model:so,maxBudgetUsd:no,timeoutMs:io,tags:sa0,archivedAt:sno,deletedAt:sno,isFavorite:b0,lastUsedAt:sno,uiFormat:e?:markdown|openui,visibility:e=private:private|organization',
);
export type AgentSummary = Inf<typeof agentSummarySchema>;
export const agentOptionsSchema = obj({
  servers: arr(T('id,name,kind')),
  skills: arr(T('id,slug,name,description')),
  plugins: arr(T('id,slug,name')),
  runtimeEnvironments: arr(T('id,name,hasOnlineVersion:b')),
});
export type AgentOptions = Inf<typeof agentOptionsSchema>;
export const agentDuplicateInputSchema = obj({
  slug: slugSchema,
  name: tr.pipe(displayNameSchema),
});
export type AgentDuplicateInput = Inf<typeof agentDuplicateInputSchema>;

const safeRelPath = ne
  .max(200)
  .regex(
    /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/,
    '路径必须是相对路径，且不能包含 .、.. 或空路径段',
  );
export const skillInputSchema = T(
  'description:ne:500,body:s0,license:so:200,compatibility:so:200,metadata:ro',
  { slug: slugSchema, name: displayNameSchema },
);
export type SkillInput = Inf<typeof skillInputSchema>;
export const skillStatusSchema = E('draft,pending,published,rejected');
export const skillSchema = skillInputSchema.and(
  T(
    'id,createdAt,updatedAt,sourceId:sn,submittedAt:sn0,reviewedAt:sn0,reviewedBy:sn0,reviewNote:sn0,status:e=published:draft|pending|published|rejected',
  ),
);
export type Skill = Inf<typeof skillSchema>;
export const skillWithAgentCountSchema = skillSchema.and(T('agentCount:ni'));
export type SkillWithAgentCount = Inf<typeof skillWithAgentCountSchema>;

export const AGENT_WORKFLOW_CONTENT_MAX = 131_072;
const agentOwnedTs = T('id,createdAt,updatedAt,agentId');
export const agentWorkflowInputSchema = T('description:d:2000,content:ne:131072', {
  slug: slugSchema,
  name: ne.max(200).refine((v) => !/[\r\n]/.test(v), '显示名不能包含换行'),
});
export const agentWorkflowSchema = agentWorkflowInputSchema.and(agentOwnedTs);
export type AgentWorkflow = Inf<typeof agentWorkflowSchema>;
export const AGENT_HOOK_FILE_LIMIT = 50;
export const agentHookFilePathSchema = safeRelPath;
export const agentHooksConfigSchema = z
  .record(ne.max(100), z.unknown())
  .nullable()
  .default(null)
  .refine(
    (c) => c === null || Z.utf8Bytes(JSON.stringify(c)) <= 65_536,
    'hooks 配置不能超过 65536 字节',
  );
export const agentHookFileInputSchema = TS('content:d:200000,executable:b0', {
  path: agentHookFilePathSchema,
});
export const agentHookFileSchema = agentHookFileInputSchema.and(agentOwnedTs);
export type AgentHookFile = Inf<typeof agentHookFileSchema>;
export const agentHooksSettingsInputSchema = TS('enabled:b', { config: agentHooksConfigSchema });
export const agentHooksSchema = T('enabled:b,config:rn', { files: arr(agentHookFileSchema) });
export type AgentHooks = Inf<typeof agentHooksSchema>;

export function findSkillResourcePathConflict(
  paths: readonly string[],
): { path: string; conflictingPath: string } | undefined {
  const seen = new Map<string, string>([['skill.md', 'SKILL.md']]);
  for (const path of paths) {
    const folded = path.toLowerCase();
    for (const [k, orig] of seen) {
      if (folded === k || folded.startsWith(`${k}/`) || k.startsWith(`${folded}/`))
        return { path, conflictingPath: orig };
    }
    seen.set(folded, path);
  }
  return undefined;
}
export const skillFileInputSchema = T('content:d:200000', {
  path: safeRelPath.refine(
    (p) => findSkillResourcePathConflict([p]) === undefined,
    '资源路径不能占用 SKILL.md',
  ),
});
export const skillFileSchema = skillFileInputSchema.and(T('id,createdAt'));
export type SkillFile = Inf<typeof skillFileSchema>;
export const ruleInputSchema = T('content:d:100000,globs:d:1000', { slug: slugSchema });
export const ruleSchema = ruleInputSchema.and(agentOwnedTs);
export type Rule = Inf<typeof ruleSchema>;
export const outputStyleInputSchema = T(
  'description:d:500,keepCodingInstructions:b0,body:d:50000',
  { slug: slugSchema },
);
export const outputStyleSchema = outputStyleInputSchema.and(
  T('id,createdAt,updatedAt,agentId,isSelected:b'),
);
export type OutputStyle = Inf<typeof outputStyleSchema>;

export const marketViewSchema = E('all-time,trending,hot');
export type MarketView = Inf<typeof marketViewSchema>;
export const marketSkillSchema = T('id:ne,source:ne,slug:ne,name:ne,installs:ni');
export type MarketSkill = Inf<typeof marketSkillSchema>;
export const marketInstallInputSchema = obj({
  id: s.regex(
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9._-]*$/,
    '市场技能 id 必须是 owner/repo/skill',
  ),
});
export type MarketInstallInput = Inf<typeof marketInstallInputSchema>;

const slugContent = arr(T('slug,content')).default([]);
const execFiles = arr(T('path,content,executable:b')).default([]);
export const workspaceFilesSchema = T(
  'mcpJson,claudeMd,agentMd,settingsJson,selectedOutputStyle:sn0',
  {
    skills: arr(T('slug,content', { files: arr(T('path,content')).default([]) })).default([]),
    ...F('subAgents,workflows,rules,outputStyles', slugContent),
    hookFiles: execFiles,
    plugins: arr(obj({ slug: s, files: execFiles })).default([]),
  },
);
export type WorkspaceFiles = Inf<typeof workspaceFilesSchema>;

export const PLUGIN_ZIP_MAX_BYTES = 4_194_304;
export const PLUGIN_FILE_MAX_CODE_UNITS = 200_000;
export const pluginFilePathSchema = ne
  .max(300)
  .regex(
    /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._\-/]+$/,
    '路径必须是相对路径，且不能包含 .. 或绝对路径',
  )
  .refine(
    (p) => p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..'),
    '插件路径不能包含空段、. 或 ..',
  );
export const pluginFileInputSchema = T('content:d:200000,executable:b0', {
  path: pluginFilePathSchema,
});
export type PluginFileInput = Inf<typeof pluginFileInputSchema>;
const capSchema = T('skills:sa0,agents:sa0,hasHooks:b0,mcpServers:sa0');
export const pluginInputSchema = T('name:ne:128,description:d:500,version:d:64', {
  slug: slugSchema,
  runtimeName: slugSchema.optional(),
  capabilities: capSchema.default(capSchema.parse({})),
  files: arr(pluginFileInputSchema).default([]),
});
export type PluginInput = Inf<typeof pluginInputSchema>;
export const pluginSchema = pluginInputSchema.and(
  T('id,createdAt,updatedAt,runtimeName,sourceId:sn'),
);
export type Plugin = Inf<typeof pluginSchema>;
export const pluginWithAgentCountSchema = pluginSchema.and(T('agentCount:ni'));
export type PluginWithAgentCount = Inf<typeof pluginWithAgentCountSchema>;

export const NATIVE_PLUGINS_QUEUE = 'native-plugins';
export const NATIVE_PLUGIN_TIMEOUT_MS = 120_000;
export const NATIVE_PLUGIN_WAIT_TIMEOUT_MS = NATIVE_PLUGIN_TIMEOUT_MS + 30_000;
const githubRepoRe = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CTRL_POINTS = new Set([0x7f, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]);
const hasWsOrCtrl = (v: string) =>
  [...v].some((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return c <= 0x20 || (c >= 0x2000 && c <= 0x200a) || CTRL_POINTS.has(c);
  });
const nativeMarketplaceSchema = ne
  .max(500)
  .refine((v) => !hasWsOrCtrl(v), '市场来源不能包含空白或控制字符')
  .refine((v) => !v.startsWith('-'), '市场来源不能以 - 开头')
  .refine((v) => {
    if (githubRepoRe.test(v)) return true;
    if (!/^https:\/\//i.test(v)) return false;
    const u = Z.parseUrl(v);
    return u !== null && u.hostname !== '' && !Z.hasEmbeddedCredentials(u);
  }, '市场来源只接受 GitHub owner/repo 或 https URL');
const nativeNameSchema = ne
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, '插件名只允许小写字母、数字和 -');
const nativeIdSchema = s
  .min(3)
  .max(200)
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*@[A-Za-z0-9][A-Za-z0-9._-]*$/,
    '插件标识必须形如 name@marketplace',
  );
export const nativeInstalledPluginSchema = T('version:d:64', { pluginId: nativeIdSchema });
export type NativeInstalledPlugin = Inf<typeof nativeInstalledPluginSchema>;
export const nativePluginActionSchema = du('action', [
  T('action:l:list'),
  T('action:l:install', { marketplace: nativeMarketplaceSchema, plugin: nativeNameSchema }),
  T('action:l:read', { pluginId: nativeIdSchema }),
]);
export type NativePluginAction = Inf<typeof nativePluginActionSchema>;

export const AGENT_PACKAGE_SIDECAR = 'agentport.json';
export const AGENT_PACKAGE_SIDECAR_VERSION = 1;
export const AGENT_PACKAGE_MAX_BYTES = 1_048_576;
export const AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES = 4_194_304;
export const AGENT_PACKAGE_MAX_ENTRIES = 6_000;
export const AGENT_PACKAGE_PATHS = {
  claudeMd: 'CLAUDE.md',
  mcpJson: '.mcp.json',
  settings: '.claude/settings.json',
  agentsDir: '.claude/agents/',
  skillsDir: '.claude/skills/',
  workflowsDir: '.claude/workflows/',
  rulesDir: '.claude/rules/',
  outputStylesDir: '.claude/output-styles/',
  hooksDir: '.claude/hooks/',
  sidecar: AGENT_PACKAGE_SIDECAR,
} as const;
export const AGENT_PACKAGE_LIMITS = {
  subAgents: 20,
  resources: 100,
  rules: 50,
  outputStyles: 20,
  skillFiles: 50,
  workflows: 50,
  hookFiles: 50,
  servers: 100,
  tools: 2_000,
} as const;

export const nativePluginOutputSchema = z.union([
  T('ok:lb:true', { installed: arr(nativeInstalledPluginSchema) }),
  T('ok:lb:true', {
    plugin: nativeInstalledPluginSchema,
    files: arr(pluginFileInputSchema)
      .max(AGENT_PACKAGE_MAX_ENTRIES, `插件文件数超过 ${AGENT_PACKAGE_MAX_ENTRIES} 个`)
      .superRefine((files, ctx) => {
        if (
          files.reduce((sum, f) => sum + Z.utf8Bytes(f.content), 0) >
          AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES
        )
          ctx.addIssue({
            code: 'custom',
            message: `插件文件总大小超过 ${AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES} 字节`,
          });
      }),
  }),
  T('ok:lb:false,error:ne'),
]);
export type NativePluginOutput = Inf<typeof nativePluginOutputSchema>;
export const nativePluginInstallInputSchema = obj({
  marketplace: nativeMarketplaceSchema,
  plugin: nativeNameSchema,
  slug: slugSchema.optional(),
});
export type NativePluginInstallInput = Inf<typeof nativePluginInstallInputSchema>;
export const nativePluginImportInputSchema = obj({
  pluginId: nativeIdSchema,
  slug: slugSchema.optional(),
});
export type NativePluginImportInput = Inf<typeof nativePluginImportInputSchema>;

export const serverKindSchema = E('stdio,http,generated,knowledge,data_domain');
export type ServerKind = Inf<typeof serverKindSchema>;
export const MCP_APPROVAL_WAIT_MS = 355_000;
export const MCP_APPROVAL_HOOK_TIMEOUT_SECONDS = 360;
export const mcpEndpointPath = (serverId: string): string => `/mcp/${serverId}`;
export const toolApprovalPath = (serverId: string, runId: string, tool: string): string =>
  `/tool-approvals/${encodeURIComponent(runId)}/${encodeURIComponent(serverId)}/${encodeURIComponent(tool)}`;
export const SECRET_MASK = '••••';
export const maskSecret = (value: string | null | undefined): string => (value ? SECRET_MASK : '');
export function maskUrlCredentials(value: string): string {
  const url = Z.parseUrl(value);
  if (!url) return '[无效URL]';
  if (!Z.hasEmbeddedCredentials(url)) return value;
  if (url.username) url.username = SECRET_MASK;
  if (url.password) url.password = SECRET_MASK;
  return url.toString();
}
const isStringMap = (v: unknown): v is Record<string, string> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return (
    (proto === Object.prototype || proto === null) &&
    Reflect.ownKeys(v).every((k) => {
      if (typeof k !== 'string') return false;
      const d = Object.getOwnPropertyDescriptor(v, k);
      return Boolean(d?.enumerable && 'value' in d && typeof d.value === 'string');
    })
  );
};
const mcpHeaders = z.custom<Record<string, string>>(isStringMap);
const mcpArtStdio = sobj({
  type: lit('stdio').optional(),
  command: s,
  args: sa.default([]),
  env: mcpHeaders.default({}),
});
const mcpArtHttp = { type: E('http,streamable-http'), url: s, headers: mcpHeaders.default({}) };
const mcpArtSchema = du('type', [mcpArtStdio, sobj(mcpArtHttp)]);
export type McpJsonArtifactEntry = Inf<typeof mcpArtSchema> & { readonly _note?: never };
const previewMcpArtSchema = du('type', [mcpArtStdio, sobj({ ...mcpArtHttp, _note: s.optional() })]);
export type PreviewMcpJsonArtifactEntry = Inf<typeof previewMcpArtSchema>;

export function previewMcpEntry(
  server: { kind: ServerKind; config: Record<string, unknown> },
  values: Record<string, string> = {},
): McpJsonArtifactEntry {
  const c = server.config;
  if (server.kind === 'stdio')
    return {
      command: typeof c.command === 'string' ? c.command : '',
      args: Array.isArray(c.args) ? c.args.filter((v): v is string => typeof v === 'string') : [],
      env: values,
    };
  const url =
    server.kind === 'data_domain' || server.kind === 'knowledge'
      ? ''
      : server.kind === 'generated'
        ? c.baseUrl
        : c.url;
  return {
    type: 'http',
    url: typeof url === 'string' && url ? maskUrlCredentials(url) : '',
    headers: values,
  };
}
export const knowledgeTokenEnv = (serverName: string): string =>
  `KNOWLEDGE_${serverName.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_TOKEN`;
export const knowledgeMcpEntry = (input: {
  apiUrl: string;
  serverId: string;
  runId: string;
  runToken: string;
}) => ({
  type: 'http' as const,
  url: `${input.apiUrl.replace(/\/$/, '')}${mcpEndpointPath(input.serverId)}`,
  headers: { Authorization: `Bearer ${input.runToken}`, 'x-agentport-run-id': input.runId },
});
export const generatedMcpEntry = (
  input: Parameters<typeof knowledgeMcpEntry>[0],
  headers: Record<string, string> = {},
) => ({
  ...knowledgeMcpEntry(input),
  headers: { ...headers, ...knowledgeMcpEntry(input).headers },
});

export const httpUrlSchema = z
  .url()
  .refine((v) => /^https?:\/\//i.test(v), HTTP_URL_ONLY_MESSAGE)
  .refine((v) => {
    const u = Z.parseUrl(v);
    return u !== null && !Z.hasEmbeddedCredentials(u);
  }, URL_CREDENTIALS_MESSAGE);
const plainStr = s.refine((v) => !v.includes('${'), '不支持模板占位符');
export const mcpJsonEntrySchema = z.preprocess(
  (v) =>
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    (v as { type?: unknown }).type === undefined
      ? { ...v, type: 'stdio' as const }
      : v,
  du('type', [
    sobj({
      type: lit('stdio'),
      command: plainStr.min(1),
      args: arr(plainStr).default([]),
      env: z.record(plainStr, plainStr).default({}),
    }),
    sobj({
      type: E('http,streamable-http'),
      url: httpUrlSchema.refine((v) => !v.includes('${'), '不支持模板占位符'),
      headers: z.record(plainStr, plainStr).default({}),
    }),
  ]),
);
export const stdioServerSchema = T('description:d:500,kind:l:stdio,command:ne,args:sa0,env:sr0', {
  name: slugSchema,
});
export const httpServerSchema = T('description:d:500,kind:l:http,headers:sr0', {
  name: slugSchema,
  url: httpUrlSchema,
});
export const generatedServerSchema = T('description:d:500,kind:l:generated,headers:sr0', {
  name: slugSchema,
  baseUrl: httpUrlSchema,
});
export const serverInputSchema = du('kind', [
  stdioServerSchema,
  httpServerSchema,
  generatedServerSchema,
]);
export type ServerInput = Inf<typeof serverInputSchema>;
const serverIdFields = T(
  'id,createdAt,updatedAt,lastTestedAt:sno,lastTestOk:bno,lastToolCount:ino',
  {
    lastTestRuntimeEnvironment: Z.resolvedRuntimeEnvironmentSchema.nullable().optional(),
  },
).shape;
const maskedHttpUrl = z
  .url({ protocol: /^https?$/ })
  .refine((v) => maskUrlCredentials(v) === v, 'URL凭证必须脱敏');
export const serverSchema = du('kind', [
  stdioServerSchema.extend(serverIdFields),
  httpServerSchema.extend({ ...serverIdFields, url: maskedHttpUrl }),
  generatedServerSchema.extend({ ...serverIdFields, baseUrl: maskedHttpUrl }),
  T('kind:l:knowledge,description:s0', {
    name: slugSchema,
    config: T('knowledgeBaseId'),
    ...serverIdFields,
  }),
  T('kind:l:data_domain,description:s0', {
    name: slugSchema,
    config: T('dataDomainId'),
    ...serverIdFields,
  }),
]);
export type Server = Inf<typeof serverSchema>;

export const apiToolParamsInSchema = E('query,body');
export type ApiToolParamsIn = Inf<typeof apiToolParamsInSchema>;
export const apiToolApprovalModeSchema = E('allow,ask,deny');
export type ApiToolApprovalMode = Inf<typeof apiToolApprovalModeSchema>;
export const apiToolInputSchema = T(
  'description:d:1000,method:e=GET:GET|POST|PUT|PATCH|DELETE,pathTemplate:ne,outputSchema:rno,paramsIn:e=query:query|body,approvalMode:e=allow:allow|ask|deny',
  {
    name: slugSchema,
    inputSchema: rec().default({ type: 'object', properties: {} }),
  },
);
export type ApiToolInput = Inf<typeof apiToolInputSchema>;
export const apiToolSchema = apiToolInputSchema.and(T('id,serverId,enabled:b,createdAt'));
export type ApiTool = Inf<typeof apiToolSchema>;
export const toolApprovalResponseSchema = T(
  'status:e:pending|approved|denied|expired|cancelled,approvalId:sn,expiresAt:ison',
);
export const serverTestResultSchema = T('ok:b,error:so,durationMs:n', {
  serverInfo: T('name,version').optional(),
  tools: arr(Z.mcpToolSummarySchema).default([]),
  runtimeEnvironment: Z.resolvedRuntimeEnvironmentSchema.optional(),
});
export type ServerTestResult = Inf<typeof serverTestResultSchema>;

const agentDefServerSchema = T('id,name,kind,config:r,secretsEncrypted:sno,updatedAt', {
  tools: arr(apiToolSchema).optional(),
});
export type AgentDefinitionServer = Inf<typeof agentDefServerSchema>;
export const agentDefinitionSchema = obj({
  agent: agentSchema,
  rules: arr(ruleSchema),
  outputStyles: arr(outputStyleSchema),
  workflows: arr(agentWorkflowSchema),
  hooks: agentHooksSchema,
  memoryPolicy: memoryPolicySchema,
  resources: obj({
    servers: arr(agentDefServerSchema),
    skills: arr(skillSchema.and(obj({ files: arr(T('path,content')) }))),
    plugins: arr(pluginSchema),
    subAgents: arr(Z.agentResourceVersionSchema.extend({ publishedVersion: n.nullable() })),
    runtimeEnvironment: Z.agentResourceVersionsSchema.shape.runtimeEnvironment,
  }),
});
export type AgentDefinition = Inf<typeof agentDefinitionSchema>;

const packageServerSchema = du('kind', [
  TS('description:d:500,secretKeys:sa0,kind:l:stdio,command:ne,args:sa0', { name: slugSchema }),
  TS('description:d:500,secretKeys:sa0,kind:l:http', { name: slugSchema, url: httpUrlSchema }),
  TS('description:d:500,secretKeys:sa0,kind:l:generated', {
    name: slugSchema,
    baseUrl: httpUrlSchema,
    tools: arr(apiToolInputSchema.extend({ enabled: b.default(true) }).strict())
      .max(AGENT_PACKAGE_LIMITS.tools)
      .optional(),
  }).superRefine((entry, ctx) => {
    const seen = new Set<string>();
    for (const [idx, tool] of (entry.tools ?? []).entries()) {
      if (seen.has(tool.name))
        ctx.addIssue({
          code: 'custom',
          path: ['tools', idx, 'name'],
          message: `「${entry.name}」的工具名称「${tool.name}」重复`,
        });
      seen.add(tool.name);
    }
  }),
]);
const packageSubAgentSchema = TS(
  'enabled:b1,allowedTools:sa0,disallowedTools:sa0,permissionMode:e=default:default|acceptEdits|plan|dontAsk',
  {
    slug: slugSchema,
    maxBudgetUsd: n.positive().default(2),
    timeoutMs: posInt.default(600_000),
    rules: arr(ruleInputSchema.strict()).max(AGENT_PACKAGE_LIMITS.rules).default([]),
    outputStyles: arr(outputStyleInputSchema.extend({ isSelected: b.default(false) }).strict())
      .max(AGENT_PACKAGE_LIMITS.outputStyles)
      .default([]),
  },
);
const sidecarAgentFields = agentInputSchema.pick({
  permissionMode: true,
  uiFormat: true,
  maxTurns: true,
  maxBudgetUsd: true,
  monthlyBudgetUsd: true,
  budgetAlertRatio: true,
  timeoutMs: true,
  effort: true,
  enabled: true,
  allowedTools: true,
  disallowedTools: true,
}).shape;
export const agentPackageSidecarSchema = TS('version:ln:1', {
  agent: TS('description:d:300,runtimeEnvironmentName:tneo:64', {
    slug: slugSchema,
    name: displayNameSchema,
    role: agentRoleSchema,
    model: ne.default('claude-sonnet-5-5'),
    ...sidecarAgentFields,
    ...F('serverNames,skillSlugs', arr(slugSchema).default([])),
  }),
  servers: arr(packageServerSchema).max(AGENT_PACKAGE_LIMITS.servers).default([]),
  subAgents: arr(packageSubAgentSchema).max(AGENT_PACKAGE_LIMITS.subAgents).default([]),
});
export type AgentPackageSidecar = Inf<typeof agentPackageSidecarSchema>;
export type PackageServer = Inf<typeof packageServerSchema>;
export type PackageSubAgent = Inf<typeof packageSubAgentSchema>;

export const providerErrorKindSchema = E(
  'network,timeout,rate_limit,auth,upstream,content_blocked',
);
export type ProviderErrorKind = Inf<typeof providerErrorKindSchema>;
export const providerErrorKindForStatus = (status: number): ProviderErrorKind =>
  status === 401 || status === 403
    ? 'auth'
    : status === 429
      ? 'rate_limit'
      : status === 408
        ? 'timeout'
        : 'upstream';
export const PROVIDER_TIMEOUT_MESSAGE = '请求超时';
export const PROVIDER_NETWORK_MESSAGE = '网络错误';
export const modelProviderProtocolSchema = lit('anthropic');
export const modelProviderUsageSchema = T(
  'providerId,requests:i,inputTokens:n,outputTokens:n,costUsd:n,budgetUsd:nn,budgetRatio:nn',
);
export type ModelProviderUsage = Inf<typeof modelProviderUsageSchema>;
export const modelProviderSchema = T(
  'id,createdAt,updatedAt,name,baseUrl,models:sa,priority:i,enabled:b,monthlyBudgetUsd:nn,alertRatio:n,hasCredential:b,lastError:sn,lastErrorAt:sn,lastSuccessAt:sn,protocol:l:anthropic',
  {
    health: T('state:e:unknown|healthy|unhealthy,checkedAt:sn,message:sn,latencyMs:nin'),
    usage: modelProviderUsageSchema.omit({ providerId: true, budgetUsd: true, budgetRatio: true }),
  },
);
export type ModelProvider = Inf<typeof modelProviderSchema>;
export const modelProviderCreateSchema = T(
  'name:ne:120,baseUrl:url,enabled:b1,priority:id:0..10000=100,monthlyBudgetUsd:nn0:0..,alertRatio:nd:0..1=0.8',
  {
    protocol: modelProviderProtocolSchema.default('anthropic'),
    credential: ne.max(4096).regex(/^[\x21-\x7E]+$/, '凭证只能包含可见 ASCII 字符'),
    models: arr(ne).min(1).max(50),
  },
);
export type ModelProviderCreate = Inf<typeof modelProviderCreateSchema>;
export const modelProviderUpdateSchema = patchOf(modelProviderCreateSchema);
export type ModelProviderUpdate = Inf<typeof modelProviderUpdateSchema>;
export const modelProviderTestResultSchema = T('ok:b,message,models:sa,latencyMs:nin');
export type ModelProviderTestResult = Inf<typeof modelProviderTestResultSchema>;

export const RUNTIME_ENVIRONMENT_BUILDS_QUEUE = 'runtime-environment-builds';
export const RUNTIME_ENVIRONMENT_BUILD_CONCURRENCY = 1;
export const RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT = 64 * 1024;
export const DEFAULT_RUNTIME_ENVIRONMENT_NAME = '默认环境';
export const DEFAULT_RUNTIME_DOCKERFILE = `# syntax=docker/dockerfile:1\nARG RUNTIME_BASE_IMAGE=agentport/sandbox:dev\nFROM \${RUNTIME_BASE_IMAGE}\n\nUSER root\n# 在下面安装额外系统包；安装归档与缓存要及时清理。\n# RUN apk add --no-cache <package> && rm -rf /var/cache/apk/*\n\nUSER node\nWORKDIR /app\n`;
export const runtimeEnvironmentVersionStatusSchema = E('queued,building,ready,failed');
export type RuntimeEnvironmentVersionStatus = Inf<typeof runtimeEnvironmentVersionStatusSchema>;
export const runtimeEnvironmentInputSchema = T('name:tne:64', {
  dockerfile: ne.max(200_000).default(DEFAULT_RUNTIME_DOCKERFILE),
});
export type RuntimeEnvironmentInput = Inf<typeof runtimeEnvironmentInputSchema>;
export const runtimeEnvironmentPatchSchema = patchOf(runtimeEnvironmentInputSchema);
export type RuntimeEnvironmentPatch = Inf<typeof runtimeEnvironmentPatchSchema>;
export const runtimeEnvironmentSchema = T(
  'id,createdAt,updatedAt,name,dockerfile,isDefault:b,onlineVersionId:sn',
);
export type RuntimeEnvironment = Inf<typeof runtimeEnvironmentSchema>;
export const runtimeEnvironmentVersionSchema = T(
  'id,environmentId,dockerfile,baseImageId,imageTag:sn,imageId:sn,buildLog,logTruncated:b,error:sn,startedAt:sn,finishedAt:sn,createdAt,status:e:queued|building|ready|failed',
);
export type RuntimeEnvironmentVersion = Inf<typeof runtimeEnvironmentVersionSchema>;
export const runtimeEnvironmentVersionSummarySchema = runtimeEnvironmentVersionSchema.omit({
  dockerfile: true,
  buildLog: true,
});
export type RuntimeEnvironmentVersionSummary = Inf<typeof runtimeEnvironmentVersionSummarySchema>;
export const runtimeBuildEnqueueOptions = (versionId: string) => ({
  jobId: versionId,
  attempts: 1,
  ...DEFAULT_JOB_RETENTION,
});
export type RuntimeEnvironmentBuildJob = {
  versionId: string;
  autoPublishIfOnlineVersionId?: string;
};
export const runtimeEnvironmentOnlineVersionInputSchema = T('versionId:ne');
const connectorCatalogItemSchema = T(
  'slug,name,description,kind:e:http|stdio,url:so,command:so,args:sao,envKeys:sao,sourceUrl,reviewedAt',
);
export type ConnectorCatalogItem = Inf<typeof connectorCatalogItemSchema>;
export const connectorCatalogSchema = arr(connectorCatalogItemSchema);
