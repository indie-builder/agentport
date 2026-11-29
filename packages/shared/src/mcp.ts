import { z } from 'zod';
import { HTTP_URL_ONLY_MESSAGE, URL_CREDENTIALS_MESSAGE } from './errors.js';
import * as h from './schema-helpers.js';

const { obj: o, strictObj: so, str: s, bool: b, num: n, int: i, reqStr: rs, nullStr: ns } = h;
const { optStr: os, arr: a, en, lit, jsonRecord: jr, sl0, sm0, strList: sl, sf, nsf, osf } = h;

export const RUNTIME_ENVIRONMENT_BUILDS_QUEUE = 'runtime-environment-builds';
export const RUNTIME_ENVIRONMENT_BUILD_CONCURRENCY = 1;
export const RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT = 64 * 1024;
export const DEFAULT_RUNTIME_ENVIRONMENT_NAME = '默认环境';
export const DEFAULT_RUNTIME_DOCKERFILE = `# syntax=docker/dockerfile:1
ARG RUNTIME_BASE_IMAGE=agentport/sandbox:dev
FROM \${RUNTIME_BASE_IMAGE}

USER root
# 在下面安装额外系统包；安装归档与缓存要及时清理。
# RUN apk add --no-cache <package> && rm -rf /var/cache/apk/*

USER node
WORKDIR /app
`;

export const runtimeEnvironmentVersionStatusSchema = en(['queued', 'building', 'ready', 'failed']);
export type RuntimeEnvironmentVersionStatus = z.infer<typeof runtimeEnvironmentVersionStatusSchema>;
export const runtimeEnvironmentInputSchema = o({
  name: h.trimmedStr(64),
  dockerfile: rs.max(200_000).default(DEFAULT_RUNTIME_DOCKERFILE),
});
export type RuntimeEnvironmentInput = z.infer<typeof runtimeEnvironmentInputSchema>;
export const runtimeEnvironmentPatchSchema = h.patchSchema(runtimeEnvironmentInputSchema);
export type RuntimeEnvironmentPatch = z.infer<typeof runtimeEnvironmentPatchSchema>;
export const runtimeEnvironmentSchema = o({
  ...h.entityMeta,
  ...sf('name dockerfile'),
  isDefault: b,
  onlineVersionId: ns,
});
export type RuntimeEnvironment = z.infer<typeof runtimeEnvironmentSchema>;
export const runtimeEnvironmentVersionSchema = o({
  ...sf('id environmentId dockerfile baseImageId buildLog createdAt'),
  ...nsf('imageTag imageId error startedAt finishedAt'),
  status: runtimeEnvironmentVersionStatusSchema,
  logTruncated: b,
});
export type RuntimeEnvironmentVersion = z.infer<typeof runtimeEnvironmentVersionSchema>;
export const runtimeEnvironmentVersionSummarySchema = runtimeEnvironmentVersionSchema.omit(
  h.keysMask('dockerfile buildLog'),
);
export type RuntimeEnvironmentVersionSummary = z.infer<
  typeof runtimeEnvironmentVersionSummarySchema
>;
export const runtimeBuildEnqueueOptions = (versionId: string) => h.jobEnqueueOptions(versionId);
export const runtimeEnvironmentBuildJobSchema = o({
  versionId: rs,
  autoPublishIfOnlineVersionId: rs.optional(),
});
export type RuntimeEnvironmentBuildJob = z.infer<typeof runtimeEnvironmentBuildJobSchema>;
export const runtimeEnvironmentOnlineVersionInputSchema = o({ versionId: rs });
export const resolvedRuntimeEnvironmentSchema = o(
  sf('environmentId environmentName versionId imageId'),
);
export type ResolvedRuntimeEnvironment = z.infer<typeof resolvedRuntimeEnvironmentSchema>;

export const serverKindSchema = en(['stdio', 'http', 'generated', 'knowledge', 'data_domain']);
export type ServerKind = z.infer<typeof serverKindSchema>;
export const MCP_APPROVAL_WAIT_MS = 355_000;
export const MCP_APPROVAL_HOOK_TIMEOUT_SECONDS = 360;
export const mcpEndpointPath = (serverId: string) => `/mcp/${serverId}`;
export const toolApprovalPath = (serverId: string, runId: string, tool: string) =>
  `/tool-approvals/${encodeURIComponent(runId)}/${encodeURIComponent(serverId)}/${encodeURIComponent(tool)}`;

export const SECRET_MASK = '••••';
export const maskSecret = (value: string | null | undefined) => (value ? SECRET_MASK : '');
export function maskUrlCredentials(value: string) {
  const url = h.parseUrl(value);
  if (!url) return '[无效URL]';
  if (!h.hasEmbeddedCredentials(url)) return value;
  if (url.username) url.username = SECRET_MASK;
  if (url.password) url.password = SECRET_MASK;
  return url.toString();
}

const isStringMap = (value: unknown): value is Record<string, string> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Reflect.ownKeys(value).every((key) => {
    const d = typeof key === 'string' ? Object.getOwnPropertyDescriptor(value, key) : undefined;
    return Boolean(d?.enumerable && 'value' in d && typeof d.value === 'string');
  });
};
const mcpJsonArtifactHeaders = z.custom<Record<string, string>>(isStringMap);
const mcpJsonArtifactStdioEntrySchema = so({
  type: lit('stdio').optional(),
  command: s,
  args: sl.default([]),
  env: mcpJsonArtifactHeaders.default({}),
});
const mcpJsonArtifactHttpBase = {
  type: en(['http', 'streamable-http']),
  url: s,
  headers: mcpJsonArtifactHeaders.default({}),
};
export const mcpJsonArtifactEntrySchema = z.discriminatedUnion('type', [
  mcpJsonArtifactStdioEntrySchema,
  so(mcpJsonArtifactHttpBase),
]);
export type McpJsonArtifactEntry = z.infer<typeof mcpJsonArtifactEntrySchema> & {
  readonly _note?: never;
};
export const previewMcpJsonArtifactEntrySchema = z.discriminatedUnion('type', [
  mcpJsonArtifactStdioEntrySchema,
  so({ ...mcpJsonArtifactHttpBase, _note: os }),
]);
export type PreviewMcpJsonArtifactEntry = z.infer<typeof previewMcpJsonArtifactEntrySchema>;

export function previewMcpEntry(
  server: { kind: ServerKind; config: Record<string, unknown> },
  values: Record<string, string> = {},
): McpJsonArtifactEntry {
  const { config } = server;
  if (server.kind === 'stdio')
    return {
      command: typeof config.command === 'string' ? config.command : '',
      args: Array.isArray(config.args)
        ? config.args.filter((v): v is string => typeof v === 'string')
        : [],
      env: values,
    };
  if (server.kind === 'data_domain' || server.kind === 'knowledge')
    return { type: 'http' as const, url: '', headers: values };
  const url = server.kind === 'generated' ? config.baseUrl : config.url;
  return {
    type: 'http' as const,
    url: typeof url === 'string' ? maskUrlCredentials(url) : '',
    headers: values,
  };
}

/** 专家包里的知识库凭据占位：导出只写这个环境变量名，run token 与密钥都不进包。 */
export const knowledgeTokenEnv = (serverName: string) =>
  `KNOWLEDGE_${serverName.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_TOKEN`;
export const generatedMcpEntry = (
  input: { apiUrl: string; serverId: string; runId: string; runToken: string },
  headers: Record<string, string> = {},
) => ({
  type: 'http' as const,
  url: `${input.apiUrl.replace(/\/$/, '')}${mcpEndpointPath(input.serverId)}`,
  headers: {
    ...headers,
    Authorization: `Bearer ${input.runToken}`,
    'x-agentport-run-id': input.runId,
  },
});
export const knowledgeMcpEntry = (input: Parameters<typeof generatedMcpEntry>[0]) =>
  generatedMcpEntry(input);

const baseServer = { name: h.slugSchema, description: s.max(500).default('') };
export const stdioServerSchema = o({
  ...baseServer,
  kind: lit('stdio'),
  command: rs,
  args: sl0,
  env: sm0,
});

export const httpUrlSchema = z
  .url()
  .refine((value) => /^https?:\/\//i.test(value), HTTP_URL_ONLY_MESSAGE)
  .refine((value) => {
    return h.hasNoUrlCredentials(value);
  }, URL_CREDENTIALS_MESSAGE);

/** 入口即拒绝 `${...}`：SDK 可能展开模板，导入的配置不能把展开时机留到运行时。 */
const mcpJsonPlainString = s.refine((v) => !v.includes('${'), '不支持模板占位符');
const mcpJsonStdioEntrySchema = so({
  type: lit('stdio'),
  command: mcpJsonPlainString.min(1),
  args: a(mcpJsonPlainString).default([]),
  env: z.record(mcpJsonPlainString, mcpJsonPlainString).default({}),
});
const mcpJsonHttpEntrySchema = so({
  type: en(['http', 'streamable-http']),
  url: httpUrlSchema.refine((v) => !v.includes('${'), '不支持模板占位符'),
  headers: z.record(mcpJsonPlainString, mcpJsonPlainString).default({}),
});
export const mcpJsonEntrySchema = z.preprocess(
  (v) =>
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    (v as { type?: unknown }).type === undefined
      ? { ...v, type: 'stdio' as const }
      : v,
  z.discriminatedUnion('type', [mcpJsonStdioEntrySchema, mcpJsonHttpEntrySchema]),
);

export const httpServerSchema = o({
  ...baseServer,
  kind: lit('http'),
  url: httpUrlSchema,
  headers: sm0,
});
export const generatedServerSchema = o({
  ...baseServer,
  kind: lit('generated'),
  baseUrl: httpUrlSchema,
  headers: sm0,
});
export const knowledgeServerSchema = o({
  kind: lit('knowledge'),
  name: h.slugSchema,
  description: s.default(''),
  config: o({ knowledgeBaseId: s }),
});
export const dataDomainServerSchema = o({
  kind: lit('data_domain'),
  name: h.slugSchema,
  description: s.default(''),
  config: o({ dataDomainId: s }),
});
export const serverInputSchema = z.discriminatedUnion('kind', [
  stdioServerSchema,
  httpServerSchema,
  generatedServerSchema,
]);
export type ServerInput = z.infer<typeof serverInputSchema>;

const serverIdFields = {
  id: s,
  ...h.timestamps,
  lastTestedAt: h.nos,
  lastTestOk: b.nullable().optional(),
  lastToolCount: i.nullable().optional(),
  lastTestRuntimeEnvironment: resolvedRuntimeEnvironmentSchema.nullable().optional(),
};
const maskedHttpUrlSchema = z
  .url({ protocol: /^https?$/ })
  .refine((v) => maskUrlCredentials(v) === v, 'URL凭证必须脱敏');
export const serverSchema = z.discriminatedUnion('kind', [
  stdioServerSchema.extend(serverIdFields),
  httpServerSchema.extend({ ...serverIdFields, url: maskedHttpUrlSchema }),
  generatedServerSchema.extend({ ...serverIdFields, baseUrl: maskedHttpUrlSchema }),
  knowledgeServerSchema.extend(serverIdFields),
  dataDomainServerSchema.extend(serverIdFields),
]);
export type Server = z.infer<typeof serverSchema>;

export const apiToolParamsInSchema = en(['query', 'body']);
export type ApiToolParamsIn = z.infer<typeof apiToolParamsInSchema>;
export const apiToolApprovalModeSchema = en(['allow', 'ask', 'deny']);
export type ApiToolApprovalMode = z.infer<typeof apiToolApprovalModeSchema>;
export const apiToolInputSchema = o({
  name: h.slugSchema,
  description: s.max(1000).default(''),
  method: h.httpMethodSchema.default('GET'),
  pathTemplate: rs,
  inputSchema: jr.default({ type: 'object', properties: {} }),
  outputSchema: jr.nullable().optional(),
  paramsIn: apiToolParamsInSchema.default('query'),
  approvalMode: apiToolApprovalModeSchema.default('allow'),
});
export type ApiToolInput = z.infer<typeof apiToolInputSchema>;
export const apiToolSchema = apiToolInputSchema.extend({
  ...sf('id serverId createdAt'),
  enabled: b,
});
export type ApiTool = z.infer<typeof apiToolSchema>;

export const toolApprovalResponseSchema = o({
  status: en(['pending', 'approved', 'denied', 'expired', 'cancelled']),
  approvalId: ns,
  expiresAt: h.isoTimestamp.nullable(),
});
export const mcpToolSummarySchema = o({
  name: s,
  ...osf('title description'),
  inputSchema: jr.optional(),
  outputSchema: jr.optional(),
});
export type McpToolSummary = z.infer<typeof mcpToolSummarySchema>;
export const serverTestResultSchema = o({
  ok: b,
  serverInfo: o(sf('name version')).optional(),
  tools: a(mcpToolSummarySchema).default([]),
  error: os,
  runtimeEnvironment: resolvedRuntimeEnvironmentSchema.optional(),
  durationMs: n,
});
export type ServerTestResult = z.infer<typeof serverTestResultSchema>;

export const connectorCatalogItemSchema = o({
  ...sf('slug name description sourceUrl reviewedAt'),
  kind: en(['http', 'stdio']),
  ...osf('url command'),
  args: sl.optional(),
  envKeys: sl.optional(),
});
export type ConnectorCatalogItem = z.infer<typeof connectorCatalogItemSchema>;
export const connectorCatalogSchema = a(connectorCatalogItemSchema);

export const SANDBOX_PROBES_QUEUE = 'sandbox-probes';
export const SANDBOX_PROBE_CONNECT_TIMEOUT_MS = 5_000;
export const SANDBOX_PROBE_STARTUP_TIMEOUT_MS = 10_000;
export const SANDBOX_PROBE_WAIT_TIMEOUT_MS =
  SANDBOX_PROBE_STARTUP_TIMEOUT_MS + SANDBOX_PROBE_CONNECT_TIMEOUT_MS * 2 + 5_000;
export const SANDBOX_PROBE_STDERR_MAX_BYTES = 8 * 1024;
export const sandboxProbeJobSchema = o({
  serverId: rs,
  runtimeEnvironmentId: rs.nullable().optional(),
});
export type SandboxProbeJob = z.infer<typeof sandboxProbeJobSchema>;
export const sandboxProbeTaskSchema = o({ kind: lit('stdio'), command: rs, args: sl0, env: sm0 });
export const sandboxProbeOutputSchema = serverTestResultSchema.pick(
  h.keysMask('ok serverInfo tools error'),
);
export type SandboxProbeOutput = z.infer<typeof sandboxProbeOutputSchema>;

const MAX_TOOLS = 1000;
const MAX_TOOLS_BYTES = 1_048_576;
export function limitToolCatalog(tools: ReadonlyArray<McpToolSummary>): McpToolSummary[] {
  const catalog = tools.map((t) => ({
    name: t.name,
    ...(t.title !== undefined && { title: t.title }),
    ...(t.description !== undefined && { description: t.description }),
    ...(t.inputSchema !== undefined && { inputSchema: t.inputSchema }),
    ...(t.outputSchema !== undefined && { outputSchema: t.outputSchema }),
  }));
  if (catalog.length > MAX_TOOLS)
    throw new Error(`工具目录过大（${catalog.length} 个工具，上限 ${MAX_TOOLS}），已拒绝返回`);
  if (h.utf8Bytes(JSON.stringify(catalog)) > MAX_TOOLS_BYTES)
    throw new Error(`工具目录超过 ${MAX_TOOLS_BYTES} 字节上限，已拒绝返回`);
  return catalog;
}
