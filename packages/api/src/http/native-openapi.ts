import { evalCaseExportQuerySchema } from '@agentport/contract/eval';
import * as S from '@agentport/shared';
import { isObjectSchema, type OpenAPI, toOpenAPIParameters, toOpenAPISchema } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod/zod4';
import { z } from 'zod';
import * as NS from './native-schemas.js';

const conv = new ZodToJsonSchemaConverter();
const toSchema = (s: z.ZodType) => toOpenAPISchema(conv.convert(s, { strategy: 'output' })[1]);
export const nativeOpenAPISchemas: Record<string, OpenAPI.SchemaObject> = {
  ChatEvent: toSchema(S.chatEventSchema),
  ChannelEvent: toSchema(S.channelEventSchema),
};
const ref = (name: string, s: z.ZodType) => {
  nativeOpenAPISchemas[name] = toSchema(s);
  return { $ref: `#/components/schemas/${name}` };
};
type PathItem = NonNullable<OpenAPI.PathsObject[string]>;
type Resps = NonNullable<NonNullable<PathItem['get']>['responses']>;
type Resp = Exclude<Resps[string], OpenAPI.ReferenceObject>;
type ReqBody = NonNullable<NonNullable<PathItem['post']>['requestBody']>;
type Hdrs = NonNullable<Resp['headers']>;
type Param = OpenAPI.ParameterObject;

const problem: Resp = {
  description: 'Problem，包含 code、message、status、requestId、retryable。',
  content: { 'application/json': { schema: ref('Problem', S.problemSchema) } },
};
const session = [{ sessionCookie: [] }];
const binary = { type: 'string', format: 'binary' } as const;
const str = { type: 'string' } as const;
const attHdr: Hdrs = {
  'Content-Disposition': {
    description: '附件文件名，可能包含 RFC 5987 UTF-8 filename*。',
    schema: str,
  },
};
const errMap = (...codes: number[]): Resps => Object.fromEntries(codes.map((c) => [c, problem]));
const stdErr = errMap(400, 401, 403, 404, 429, 500, 503);
const resp = (
  description: string,
  content: NonNullable<Resp['content']>,
  headers?: Hdrs,
): Resp => ({ description, ...(headers ? { headers } : {}), content });
const binaryResp = (
  d: string,
  types: string[],
  h: Hdrs | undefined = attHdr,
  schema: { type: 'string'; format?: string } = binary,
) => resp(d, Object.fromEntries(types.map((t) => [t, { schema }])), h);
const jsonResp = (d: string, name: string, s: z.ZodType, h?: Hdrs) =>
  resp(d, { 'application/json': { schema: ref(name, s) } }, h);
const archive = binaryResp('ZIP 附件。', ['application/zip']);
const download = binaryResp('原始文件附件；Content-Type 取决于存储文件的 MIME。', ['*/*']);
const markdown = binaryResp('UTF-8 Markdown 附件。', ['text/markdown'], attHdr, str);
const jsonAtt = (name: string, s: z.ZodType) => jsonResp('JSON 附件。', name, s, attHdr);
const hdr = (name: string, required: boolean, description: string): Param => ({
  name,
  in: 'header',
  required,
  description,
  schema: str,
});
const qParam = (name: string, def: string, example: string): Param => ({
  name,
  in: 'query',
  schema: { type: 'string', default: def, example },
});
const query = (shape: Record<string, z.ZodType>): Param[] => {
  const [, s] = conv.convert(z.object(shape), { strategy: 'input' });
  if (!isObjectSchema(s)) throw new Error('OpenAPI query schema must be an object');
  return toOpenAPIParameters(s, 'query');
};
const sseResp = (s: z.ZodType, ids = false) =>
  resp(
    `SSE 文本流，发送 data 行、保活注释和连接起始的 retry: 3000，不设置 event 字段。${ids ? '消息帧以消息序号作为 SSE id。' : '不设置 id 字段。'}data 为 JSON 事件，结构见 ${s === S.channelEventSchema ? '#/components/schemas/ChannelEvent' : '#/components/schemas/ChatEvent'}。`,
    {
      'text/event-stream': {
        schema: { type: 'string', description: '标准 SSE 帧，data 行是 JSON 字符串。' },
      },
    },
    {
      'Cache-Control': { schema: { type: 'string', enum: ['no-cache, no-transform'] } },
      'X-Accel-Buffering': { schema: { type: 'string', enum: ['no'] } },
    },
  );
const zipReq: ReqBody = {
  required: true,
  description: '原始 ZIP 字节，使用 application/zip，不使用 multipart/form-data。',
  content: { 'application/zip': { schema: binary } },
};
const sigHdr = ['X-Agentport', 'Signature'].join('-');
const acc = jsonResp(
  '已受理。replayed=true 表示同一幂等键命中原请求。',
  'ExternalRunAccepted',
  S.externalRunAcceptedSchema,
);
const acceptedResps: Resps = {
  202: { ...acc, description: '已新建并受理。' },
  200: { ...acc, description: '幂等重放，返回原 run。' },
};

type Opts = {
  p?: string;
  q?: Record<string, z.ZodType>;
  params?: Param[];
  sec?: Array<Record<string, string[]>>;
  e?: number[];
  resp?: Resps;
};
const op = (method: 'get' | 'post', id: string, desc: string, o: Opts, extra: object): PathItem => {
  const p = o.p
    ? o.p.split(',').map(
        (name): Param => ({
          name,
          in: 'path',
          required: true,
          schema: { type: 'string', minLength: 1 },
        }),
      )
    : [];
  const parameters = [...p, ...(o.q ? query(o.q) : []), ...(o.params ?? [])];
  return {
    [method]: {
      operationId: id,
      description: desc,
      security: o.sec ?? session,
      ...(parameters.length ? { parameters } : {}),
      ...extra,
    },
  };
};
const nativeGet = (id: string, d: string, ok: Resp, opt: string | Opts = {}) => {
  const o = typeof opt === 'string' ? { p: opt } : opt;
  return op('get', id, d, o, {
    responses: { 200: ok, ...(o.resp ?? { ...stdErr, ...errMap(...(o.e ?? [])) }) },
  });
};
const nativePost = (id: string, d: string, requestBody: ReqBody, responses: Resps, o: Opts = {}) =>
  op('post', id, d, o, { requestBody, responses });
const nativeZipExport = (id: string, d: string, e?: number[], h?: Hdrs) =>
  nativeGet(id, d, h ? { ...archive, headers: { ...attHdr, ...h } } : archive, {
    p: 'id',
    ...(e ? { e } : {}),
  });
const nativeZipImport = (
  id: string,
  d: string,
  ok: string,
  name: string,
  s: z.ZodType,
  q?: Record<string, z.ZodType>,
) =>
  nativePost(
    id,
    d,
    zipReq,
    { ...stdErr, 201: jsonResp(ok, name, s), ...errMap(409, 413, 415) },
    q ? { q } : {},
  );
const nativeSse = (
  id: string,
  d: string,
  s: z.ZodType,
  p: string,
  q?: Record<string, z.ZodType>,
  ids = false,
) => nativeGet(id, d, sseResp(s, ids), { p, ...(q ? { q } : {}) });
const jsonReq = (name: string, s: z.ZodType): ReqBody => ({
  required: true,
  content: { 'application/json': { schema: ref(name, s) } },
});

export const nativeOpenAPIPaths: OpenAPI.PathsObject = {
  '/audit/export': nativeGet(
    'exportAudit',
    '需要 audit.read。可用 actor、actorKind、since（created_at 下限）与 before（created_at 上限）组合过滤。format=ndjson 返回 application/x-ndjson，每行一个事件，按 chain_seq 升序，含 chainSeq/prevHash/hash，用 afterSeq 游标分页（响应头 x-next-after-seq），空页表示结束；format=json（默认）返回审计快照，最多 limit 条，超限返回 409。每条记录的 detailType 为 jsonb_typeof(detail)，detail 保留原始 JSONB 值，供离线复算区分类型。',
    resp(
      'JSON 审计快照，或 NDJSON 行分隔的链式事件。',
      {
        'application/json': { schema: ref('AuditExport', NS.auditExportSchema) },
        'application/x-ndjson': { schema: ref('AuditExportLine', NS.auditExportLineSchema) },
      },
      { ...attHdr, 'X-Next-After-Seq': { schema: str } },
    ),
    { q: NS.auditExportQuerySchema.shape, e: [409] },
  ),
  '/knowledge/versions/{versionId}/images/{name}': nativeGet(
    'knowledgeVersionImage',
    '需要 knowledge.read。图片名必须属于此版本。',
    binaryResp(
      '图片原始字节，MIME 使用 image/*，不合法的记录回落 application/octet-stream。',
      ['image/*', 'application/octet-stream'],
      { 'Cache-Control': { schema: { type: 'string', enum: ['private'] } } },
    ),
    'versionId,name',
  ),
  '/knowledge/versions/{versionId}/content': nativeGet(
    'knowledgeVersionOriginal',
    '需要 knowledge.read。MIME 为存储的原件类型。',
    download,
    'versionId',
  ),
  '/knowledge/versions/{versionId}/markdown': nativeGet(
    'knowledgeVersionMarkdown',
    '需要 knowledge.read。返回已解析正文。',
    binaryResp(
      'UTF-8 Markdown 正文。',
      ['text/markdown'],
      { 'X-Knowledge-Document-Status': { description: '文档当前状态。', schema: str } },
      str,
    ),
    'versionId',
  ),
  '/knowledge/bases/{id}/export': nativeZipExport(
    'exportKnowledgePackage',
    '需要 knowledge.export 及知识库对象范围。',
    [409],
  ),
  '/knowledge/bases/import': nativeZipImport(
    'importKnowledgePackage',
    '需要 knowledge.import 和可信 Origin。原始 ZIP 最大 64 MiB，创建新知识库。',
    '知识库及内置连接器已创建。',
    'KnowledgePackageImport',
    NS.kbPackageImportSchema,
  ),
  '/knowledge/bases/{id}/faqs/export': nativeGet(
    'exportKnowledgeFaqs',
    '需要 knowledge.export 及知识库对象范围。format=csv 选择 CSV，其余值使用 JSON；version=draft 选择草稿，其余值使用已发布版本。最多 500 条。',
    resp(
      'FAQ 附件，JSON 与 CSV 均可原样导回。',
      {
        'application/json': {
          schema: ref('KnowledgeFaqTransfer', S.knowledgeFaqTransferDocumentSchema),
        },
        'text/csv': {
          schema: { type: 'string', description: '固定七列，字段与 FAQ 导入格式一致。' },
        },
      },
      attHdr,
    ),
    {
      p: 'id',
      params: [qParam('format', 'json', 'csv'), qParam('version', 'published', 'draft')],
      e: [409, 413],
    },
  ),
  '/conversations/{id}/outputs/{runId}/content': nativeGet(
    'conversationOutputContent',
    '需要 conversations.read 及会话私人正文范围。预览限 1 MiB，只支持 UTF-8 text/*、application/json、image/svg+xml。',
    jsonResp('成果元数据及文本正文。', 'OutputContent', S.outputContentSchema),
    { p: 'id,runId', q: { path: S.outputPathSchema }, e: [413, 415] },
  ),
  '/conversations/{id}/outputs/{runId}/download': nativeGet(
    'downloadConversationOutput',
    '需要 conversations.read 及会话私人正文范围。返回成果原件。',
    download,
    { p: 'id,runId', q: { path: S.outputPathSchema } },
  ),
  '/chat/{runId}/events': nativeSse(
    'chatRunEvents',
    '需要 runs.read 及运行私人正文范围。重连从保留的事件流起点回放，不消费 Last-Event-ID。终态或 run_unavailable 后关闭连接。',
    S.chatEventSchema,
    'runId',
  ),
  '/conversations/{id}/attachments/{attachmentId}/download': nativeGet(
    'downloadConversationAttachment',
    '需要 conversations.read 及会话私人正文范围。附件必须属于此会话。',
    download,
    'id,attachmentId',
  ),
  '/public/output-shares/{id}/download': nativeGet(
    'downloadPublicOutputShare',
    '使用分享链接的 token 作为 Authorization: Bearer，独立于登录会话。token 缺失、错误、已撤销或文件变化均返回 404。URL 片段不会发送到服务端。',
    download,
    { p: 'id', sec: [{ shareToken: [] }], resp: errMap(404, 429, 500) },
  ),
  '/eval/cases/export': nativeGet(
    'exportEvalCases',
    '需要 eval.read 及智能体对象范围。最多 500 条和 1 MiB。',
    jsonAtt('EvalDataset', S.evalDatasetSchema),
    { q: evalCaseExportQuerySchema.shape, e: [409] },
  ),
  '/eval/runs/{id}/export': nativeGet(
    'exportEvalRun',
    '需要 eval.read 及智能体对象范围。运行中返回 409 EVAL_RUN_IN_PROGRESS；最多 500 条结果和 1 MiB。',
    jsonAtt('EvalRunExport', S.evalRunExportSchema),
    { p: 'id', e: [409] },
  ),
  '/channels/{id}/events': nativeSse(
    'channelEvents',
    '需要登录及频道读取范围。after 为已收到的消息序号，默认 0；大于当前序号返回 400。重连同时消费 Last-Event-ID（消息序号）与 after，取较大者作为游标。失去读取权限时发送 error 并关闭连接。',
    S.channelEventSchema,
    'id',
    S.channelEventsQuerySchema.shape,
    true,
  ),
  '/channels/{id}/runs/{runId}/events': nativeSse(
    'channelRunEvents',
    '需要登录且为频道成员，运行必须属于此频道。重连从保留的事件流起点回放，不消费 Last-Event-ID；失去成员资格时发送 run_unavailable 并关闭连接。',
    S.chatEventSchema,
    'id,runId',
  ),
  '/channels/{id}/runs/{runId}/outputs/download': nativeGet(
    'downloadChannelRunOutput',
    '需要登录且为频道成员，运行必须属于此频道。返回成果原件。',
    download,
    { p: 'id,runId', q: { path: S.outputPathSchema } },
  ),
  '/me/memory/download': nativeGet(
    'downloadPersonalMemory',
    '需要 personal_memory.read，仅下载当前用户的个人记忆。',
    markdown,
  ),
  '/runs/export': nativeGet(
    'exportRuns',
    '需要 runs.export，按当前账号对象范围筛选。超过 limit 返回 409，请先缩小筛选范围。',
    jsonAtt('RunExport', NS.runExportDocSchema),
    { q: NS.runExportQuerySchema.shape, e: [409] },
  ),
  '/runs/{id}/export': nativeGet(
    'exportRunTrajectory',
    '需要 runs.export；导出单次运行轨迹（run 元数据、steps、会话归属）为 agentport/run-trajectory@1。',
    jsonAtt('RunTrajectory', NS.runTrajectorySchema),
    'id',
  ),
  '/skills/{id}/file': nativeGet(
    'downloadSkillFile',
    '需要 skills.read，下载官方 SKILL.md 文件。',
    markdown,
    'id',
  ),
  '/plugins/import': nativeZipImport(
    'importPluginZip',
    `需要 plugins.import 和可信 Origin。原始 ZIP 最大 ${NS.PLUGIN_ZIP_MAX_BYTES / 1024 / 1024} MiB。`,
    '插件已创建。',
    'PluginZipImport',
    NS.pluginZipImportSchema,
    NS.pluginImportQuerySchema.shape,
  ),
  '/plugins/{id}/export': nativeZipExport('exportPluginZip', '需要 plugins.export。'),
  '/import/agents': nativeZipImport(
    'importAgentZip',
    `需要 agents.import、agents.create 和可信 Origin。新建连接器或技能还需 servers.create、skills.create；指定运行环境需 runtime_environments.read。原始 ZIP 最大 ${S.AGENT_PACKAGE_MAX_BYTES / 1024 / 1024} MiB。`,
    '智能体及关联资源已导入。',
    'AgentZipImport',
    NS.agentZipImportSchema,
    NS.agentImportQuerySchema.shape,
  ),
  '/export/agents/{id}': nativeZipExport(
    'exportAgentZip',
    '需要 agents.export、agents.files.read、agents.config.read、agents.rules.read、agents.styles.read、agents.memory.read 及对应智能体对象范围。',
    [409],
    {
      'X-Package-Warnings': {
        description: 'encodeURIComponent 编码的 JSON 警告数组。',
        schema: str,
      },
    },
  ),
  '/agents/{id}/subagents/{childId}/file': nativeGet(
    'downloadSubagentFile',
    '需要 agents.files.read、agents.config.read 及父智能体对象范围。childId 必须是此父智能体的子智能体。',
    markdown,
    'id,childId',
  ),
  '/agents/{id}/memory/download': nativeZipExport(
    'downloadAgentMemory',
    '需要 agents.memory.read 及智能体对象范围。空目录返回 404，超出包大小或文件数上限返回 409。',
    [409],
  ),
  '/v1/runs': nativePost(
    'submitExternalRun',
    '使用应用级 API token（Authorization: Bearer，scope runs.create），独立于登录会话。可选 Idempotency-Key（1–200 字符）：同一键同一请求体重放返回原 run，不同请求体返回 409。入队失败返回 503，可携同一幂等键重试。请求体最大 1 MiB。',
    jsonReq('ExternalRunInput', S.externalRunInputSchema),
    { ...acceptedResps, ...errMap(400, 401, 403, 409, 413, 503) },
    {
      sec: [{ apiToken: [] }],
      params: [hdr('Idempotency-Key', false, '1–200 字符；同一键重试返回原 run。')],
    },
  ),
  '/v1/runs/{id}': nativeGet(
    'getExternalRun',
    '使用应用级 API token（scope runs.read），独立于登录会话。仅允许 token 所有者本人发起且非频道的 run；其他情况按不存在返回 404。',
    jsonResp('外部触发的 run 状态与计量。', 'ExternalRunStatus', S.externalRunStatusSchema),
    { p: 'id', sec: [{ apiToken: [] }], resp: errMap(400, 401, 403, 404, 429, 500) },
  ),
  '/webhooks/inbound/{id}': nativePost(
    'receiveInboundWebhook',
    `入站 webhook 使用 HMAC-SHA256 签名认证，不使用会话或 API token：${sigHdr} 为 sha256=<hex>，覆盖 \`<X-Agentport-Timestamp>.<原始请求体>\`。以请求体 eventId 幂等；另带 X-Idempotency-Key 时必须与 eventId 一致。入队失败返回 503，可携同一 eventId 重试。请求体最大 1 MiB。`,
    jsonReq('InboundWebhookPayload', S.inboundWebhookPayloadSchema),
    { ...acceptedResps, ...errMap(400, 401, 404, 409, 413, 500) },
    {
      p: 'id',
      sec: [],
      params: [
        hdr('X-Agentport-Timestamp', true, '毫秒时间戳，参与签名。'),
        hdr(sigHdr, true, 'HMAC-SHA256，格式 sha256=<hex>。'),
        hdr('X-Idempotency-Key', false, '可选；提供时必须与请求体 eventId 一致。'),
      ],
    },
  ),
};
