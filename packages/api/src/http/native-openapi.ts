import { auditItemSchema } from '@agentport/contract/audit';
import { evalCaseExportQuerySchema } from '@agentport/contract/eval';
import {
  AGENT_PACKAGE_MAX_BYTES,
  agentSchema,
  channelEventSchema,
  channelEventsQuerySchema,
  chatEventSchema,
  evalDatasetSchema,
  evalRunExportSchema,
  externalRunAcceptedSchema,
  inboundWebhookPayloadSchema,
  knowledgeFaqTransferDocumentSchema,
  liveWebhookEventSchema,
  outputContentSchema,
  outputPathSchema,
  pluginSchema,
  problemSchema,
  runDetailSchema,
  runListItemSchema,
  stagedAttachmentResponseSchema,
  userRealtimeEventSchema,
  WEBHOOK_SIGNATURE_HEADER,
  webhookEventEnvelopeSchema,
  webhookEventTypeSchema,
} from '@agentport/shared';
import type { OpenAPIV3_2 } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod';
import { z } from 'zod';

import {
  agentImportQuerySchema,
  auditExportQuerySchema,
  PLUGIN_ZIP_MAX_BYTES,
  pluginImportQuerySchema,
  runExportQuerySchema,
} from './native-schemas.js';

const conv = new ZodToJsonSchemaConverter();
const oas = (s: z.ZodType) => conv.convert(s, 'output')[0] as OpenAPIV3_2.SchemaObject;
export const nativeOpenAPISchemas: Record<string, OpenAPIV3_2.SchemaObject> = {
  ChatEvent: oas(chatEventSchema),
  ChannelEvent: oas(channelEventSchema),
  LiveWebhookEvent: oas(liveWebhookEventSchema),
  UserRealtimeEvent: oas(userRealtimeEventSchema),
};
const ref = (name: string, s: z.ZodType): OpenAPIV3_2.ReferenceObject => {
  nativeOpenAPISchemas[name] = oas(s);
  return { $ref: `#/components/schemas/${name}` };
};
const prob: OpenAPIV3_2.ResponseObject = {
  description: 'Problem',
  content: { 'application/problem+json': { schema: ref('Problem', problemSchema) } },
};
const errs = (codes: number[]) => Object.fromEntries(codes.map((c) => [c, prob]));
const defErrs = errs([400, 401, 403, 404, 429, 500, 503]);
const bin: OpenAPIV3_2.SchemaObject = { type: 'string', format: 'binary' };
const strS = { type: 'string' as const };
const hdr = (s: OpenAPIV3_2.HeaderObject['schema'] = strS): OpenAPIV3_2.HeaderObject => ({ schema: s });
const attach = { 'Content-Disposition': hdr() };
const resp = (
  description: string,
  content: Record<string, OpenAPIV3_2.MediaTypeObject>,
  headers?: Record<string, OpenAPIV3_2.HeaderObject>,
): OpenAPIV3_2.ResponseObject => ({ description, ...(headers ? { headers } : {}), content });
const jResp = (n: string, s: z.ZodType, att = true) =>
  resp('JSON', { 'application/json': { schema: ref(n, s) } }, att ? attach : undefined);
const jRaw = (schema: OpenAPIV3_2.SchemaObject) => resp('JSON', { 'application/json': { schema } });
const sse = (k: string) =>
  resp(
    `SSE (${k})`,
    { 'text/event-stream': { schema: strS } },
    {
      'Cache-Control': hdr({ type: 'string', enum: ['no-cache, no-transform'] }),
      'X-Accel-Buffering': hdr({ type: 'string', enum: ['no'] }),
    },
  );
const qOf = (shape: Record<string, z.ZodType>): OpenAPIV3_2.ParameterObject[] => {
  const [s] = conv.convert(z.object(shape), 'input');
  if (typeof s !== 'object' || s === null || s.type !== 'object' || !s.properties)
    throw new Error('OpenAPI query schema must be an object');
  const required = new Set(s.required ?? []);
  return Object.entries(s.properties).map(([name, schema]) => ({
    name,
    in: 'query',
    ...(required.has(name) ? { required: true } : {}),
    schema: schema as OpenAPIV3_2.SchemaObject,
  }));
};
const hp = (name: string, required = false): OpenAPIV3_2.ParameterObject => ({
  name,
  in: 'header',
  required,
  schema: strS,
});
const qp = (name: string, def: string): OpenAPIV3_2.ParameterObject => ({
  name,
  in: 'query',
  schema: { type: 'string', default: def },
});
const zipReq: OpenAPIV3_2.RequestBodyObject = { required: true, content: { 'application/zip': { schema: bin } } };
const jReq = (n: string, s: z.ZodType): OpenAPIV3_2.RequestBodyObject => ({
  required: true,
  content: { 'application/json': { schema: ref(n, s) } },
});

const auditItem = auditItemSchema.extend({ detail: z.unknown().nullable() });
const [strs, expAt, int, num, s] = [z.array(z.string()), z.iso.datetime(), z.number().int(), z.number(), z.string()];
const cnt = int.nonnegative();
const qCounts = z
  .object({ waiting: int, active: int, completed: int, failed: int, delayed: int, oldestWaitingMs: int.nullable() })
  .nullable();
const readyS = oas(
  z.object({ status: z.enum(['ok', 'degraded']), db: z.enum(['ok', 'error']), redis: z.enum(['ok', 'error']) }),
);
const archive = resp('ZIP', { 'application/zip': { schema: bin } }, attach);

const RES: Record<string, OpenAPIV3_2.ResponseObject> = {
  dl: resp('File', { '*/*': { schema: bin } }, attach),
  md: resp('Markdown', { 'text/markdown': { schema: strS } }, attach),
  zip: archive,
  sseChat: sse('ChatEvent'),
  sseChan: sse('ChannelEvent'),
  sseLive: sse('LiveWebhookEvent'),
  sseUser: sse('UserRealtimeEvent'),
  attStage: jResp('StagedAttachment', stagedAttachmentResponseSchema, false),
  accWh: resp(
    'Accepted',
    { 'application/json': { schema: ref('ExternalRunAccepted', externalRunAcceptedSchema) } },
    {
      'X-Request-Id': hdr(),
      'Idempotency-Key': hdr(),
      'Idempotency-Replayed': hdr({ type: 'string', enum: ['true'] }),
    },
  ),
  live: jRaw(oas(z.object({ status: z.literal('ok') }))),
  ready: jRaw(readyS),
  metrics: jRaw(
    oas(
      z.object({
        process: z.object({ uptimeSeconds: num, memoryRssBytes: num, bunVersion: s }),
        queue: qCounts,
        knowledgeQueue: qCounts,
        db: z.object({ connected: z.boolean(), pingMs: num.nullable(), maxConnections: int.nullable() }),
        redis: z.object({ pingMs: num }).nullable(),
      }),
    ),
  ),
  audit: resp(
    'Audit',
    {
      'application/json': {
        schema: ref(
          'AuditExport',
          z.object({ format: z.literal('agentport/audit@1'), exportedAt: expAt, items: z.array(auditItem) }),
        ),
      },
      'application/x-ndjson': {
        schema: ref('AuditExportLine', auditItem.extend({ chainSeq: int, prevHash: s.nullable(), hash: s })),
      },
    },
    { ...attach, 'X-Next-After-Seq': hdr() },
  ),
  img: resp(
    'Image',
    { 'image/*': { schema: bin }, 'application/octet-stream': { schema: bin } },
    { 'Cache-Control': hdr({ type: 'string', enum: ['private'] }) },
  ),
  kbMd: resp('Markdown', { 'text/markdown': { schema: strS } }, { 'X-Knowledge-Document-Status': hdr() }),
  kbImp: jResp(
    'KnowledgePackageImport',
    z.object({
      baseId: s,
      serverId: s,
      counts: z.object({ folders: cnt, tags: cnt, documents: cnt, versions: cnt, chunks: cnt, wikiPages: cnt }),
    }),
    false,
  ),
  faq: resp(
    'FAQ',
    {
      'application/json': { schema: ref('KnowledgeFaqTransfer', knowledgeFaqTransferDocumentSchema) },
      'text/csv': { schema: strS },
    },
    attach,
  ),
  out: jResp('OutputContent', outputContentSchema, false),
  evalDs: jResp('EvalDataset', evalDatasetSchema),
  evalRun: jResp('EvalRunExport', evalRunExportSchema),
  runs: jResp(
    'RunExport',
    z.object({ format: z.literal('agentport/runs@1'), exportedAt: expAt, items: z.array(runListItemSchema) }),
  ),
  traj: jResp(
    'RunTrajectory',
    runDetailSchema.extend({ format: z.literal('agentport/run-trajectory@1'), exportedAt: expAt }),
  ),
  plugImp: jResp('PluginZipImport', z.object({ plugin: pluginSchema, warnings: strs }), false),
  agentImp: jResp(
    'AgentZipImport',
    z.object({
      agent: agentSchema,
      createdServers: strs,
      reusedServers: strs,
      createdSkills: strs,
      createdSubAgents: strs,
      warnings: strs,
    }),
    false,
  ),
  agentExp: { ...archive, headers: { ...attach, 'X-Package-Warnings': hdr() } },
};

const QUERIES: Record<string, Record<string, z.ZodType>> = {
  audit: auditExportQuerySchema.shape,
  out: { path: outputPathSchema },
  eval: evalCaseExportQuerySchema.shape,
  chan: channelEventsQuerySchema.shape,
  runs: runExportQuerySchema.shape,
  plug: pluginImportQuerySchema.shape,
  agent: agentImportQuerySchema.shape,
};

type Extra = {
  sec?: OpenAPIV3_2.SecurityRequirementObject[];
  params?: OpenAPIV3_2.ParameterObject[];
  body?: OpenAPIV3_2.RequestBodyObject;
  code?: number;
  ex?: Record<number, OpenAPIV3_2.ResponseObject>;
  ec?: number[];
  root?: boolean;
};

const c409 = { ex: errs([409]) };
const sseHdr = { params: [hp('Last-Event-ID')] };
const zipEx = { body: zipReq, code: 201, ex: errs([409, 413, 415]) };
const apiTok = [{ apiToken: [] }];
const EXTRA: Record<string, Extra> = {
  healthLive: { root: true, ec: [] },
  healthReady: { root: true, ec: [], ex: { 503: jRaw(readyS) } },
  healthMetrics: { root: true, sec: [{ sessionCookie: [] }], ec: [] },
  exportAudit: c409,
  exportKnowledgePackage: c409,
  downloadKnowledgeDocuments: {
    body: jReq(
      'KnowledgeDocumentsDownloadInput',
      z.object({ documentIds: z.array(z.string().min(1).max(128)).min(1).max(200) }),
    ),
    ex: errs([413]),
  },
  importKnowledgePackage: zipEx,
  exportKnowledgeFaqs: { params: [qp('format', 'json'), qp('version', 'published')], ex: errs([409, 413]) },
  conversationOutputContent: { ex: errs([413, 415]) },
  uploadChatAttachment: {
    body: {
      required: true,
      content: {
        'multipart/form-data': {
          schema: { type: 'object', required: ['file'], properties: { file: bin } },
        },
      },
    },
    code: 201,
    ex: errs([413, 415]),
  },
  chatRunEvents: sseHdr,
  downloadPublicOutputShare: { sec: [{ shareToken: [] }], ec: [404, 429, 500] },
  exportEvalCases: c409,
  exportEvalRun: c409,
  channelEvents: sseHdr,
  channelRunEvents: sseHdr,
  exportRuns: c409,
  importPluginZip: zipEx,
  importAgentZip: zipEx,
  exportAgentZip: c409,
  downloadAgentMemory: c409,
  streamLiveWebhookEvents: {
    sec: apiTok,
    params: [
      hp('Last-Event-ID'),
      {
        name: 'events',
        in: 'query',
        description: `逗号分隔的事件类型过滤，可选值：${webhookEventTypeSchema.options.join(', ')}`,
        schema: strS,
      },
    ],
    ec: [400, 401, 403, 429, 500, 503],
  },
  streamExternalRunEvents: { sec: apiTok, ...sseHdr, ec: [400, 401, 403, 404, 429, 500, 503] },
  downloadExternalRunOutput: { sec: apiTok, ec: [400, 401, 403, 404, 429, 500, 503] },
  receiveInboundWebhook: {
    sec: [],
    params: [hp(WEBHOOK_SIGNATURE_HEADER, true), hp('Idempotency-Key')],
    body: jReq('InboundWebhookPayload', inboundWebhookPayloadSchema),
    code: 202,
    ec: [400, 401, 403, 404, 409, 413, 422, 429, 500, 503],
  },
};

// Format: "method|path|operationId|resKey|queryKey|desc"
const SPECS = [
  'get|/health/live|healthLive|live||',
  'get|/health/ready|healthReady|ready||',
  'get|/health/metrics|healthMetrics|metrics||operations.read',
  'get|/audit/export|exportAudit|audit|audit|audit.read',
  'get|/knowledge/versions/{versionId}/images/{name}|knowledgeVersionImage|img||knowledge.read',
  'get|/knowledge/versions/{versionId}/content|knowledgeVersionOriginal|dl||knowledge.read',
  'get|/knowledge/versions/{versionId}/markdown|knowledgeVersionMarkdown|kbMd||knowledge.read',
  'get|/knowledge/bases/{id}/export|exportKnowledgePackage|zip||knowledge.export',
  'post|/knowledge/bases/{id}/documents/download|downloadKnowledgeDocuments|zip||knowledge.read',
  'post|/knowledge/bases/import|importKnowledgePackage|kbImp||knowledge.import',
  'get|/knowledge/bases/{id}/faqs/export|exportKnowledgeFaqs|faq||knowledge.export',
  'get|/conversations/{id}/outputs/{runId}/content|conversationOutputContent|out|out|conversations.read',
  'get|/conversations/{id}/outputs/{runId}/download|downloadConversationOutput|dl|out|conversations.read',
  'post|/chat/attachments|uploadChatAttachment|attStage||conversations.create',
  'get|/chat/{runId}/events|chatRunEvents|sseChat||runs.read',
  'get|/events/stream|streamUserEvents|sseUser||authenticated (SSE)',
  'get|/conversations/{id}/attachments/{attachmentId}/download|downloadConversationAttachment|dl||conversations.read',
  'get|/public/output-shares/{id}/download|downloadPublicOutputShare|dl||shareToken',
  'get|/eval/cases/export|exportEvalCases|evalDs|eval|eval.read',
  'get|/eval/runs/{id}/export|exportEvalRun|evalRun||eval.read',
  'get|/channels/{id}/events|channelEvents|sseChan|chan|',
  'get|/channels/{id}/runs/{runId}/events|channelRunEvents|sseChat||',
  'get|/channels/{id}/runs/{runId}/outputs/download|downloadChannelRunOutput|dl|out|',
  'get|/channels/{id}/messages/{messageId}/attachments/{attachmentId}/download|downloadChannelAttachment|dl||',
  'get|/me/memory/download|downloadPersonalMemory|md||personal_memory.read',
  'get|/runs/export|exportRuns|runs|runs|runs.export',
  'get|/runs/{id}/export|exportRunTrajectory|traj||runs.export',
  'get|/skills/{id}/file|downloadSkillFile|md||skills.read',
  `post|/plugins/import|importPluginZip|plugImp|plug|plugins.import (${PLUGIN_ZIP_MAX_BYTES / 1048576} MiB)`,
  'get|/plugins/{id}/export|exportPluginZip|zip||plugins.export',
  `post|/agents/import|importAgentZip|agentImp|agent|agents.import (${AGENT_PACKAGE_MAX_BYTES / 1048576} MiB)`,
  'get|/agents/{id}/export|exportAgentZip|agentExp||agents.export',
  'get|/agents/{id}/subagents/{childId}/file|downloadSubagentFile|md||agents.files.read',
  'get|/agents/{id}/memory/download|downloadAgentMemory|zip||agents.memory.read',
  'get|/v1/events/stream|streamLiveWebhookEvents|sseLive||apiToken runs.read (SSE)',
  'get|/v1/runs/{id}/events|streamExternalRunEvents|sseChat||apiToken runs.read (SSE)',
  'get|/v1/runs/{id}/outputs/download|downloadExternalRunOutput|dl|out|apiToken runs.read (download)',
  'post|/webhooks/inbound/{id}|receiveInboundWebhook|accWh||HMAC-SHA256 (Agentport-Signature)',
];

export const nativeOpenAPIPaths: OpenAPIV3_2.PathsObject = Object.fromEntries(
  SPECS.map((spec) => {
    const [m = 'get', p = '', id = '', rKey = '', qKey = '', desc = ''] = spec.split('|');
    const o = EXTRA[id] ?? {};
    const qShape = qKey ? QUERIES[qKey] : undefined;
    const parameters: OpenAPIV3_2.ParameterObject[] = [
      ...[...p.matchAll(/\{([^}]+)\}/g)].map(([, n]) => ({
        name: n ?? '',
        in: 'path' as const,
        required: true,
        schema: { type: 'string' as const, minLength: 1 },
      })),
      ...(qShape ? qOf(qShape) : []),
      ...(o.params ?? []),
    ];
    const ok = RES[rKey];
    const op: OpenAPIV3_2.OperationObject = {
      operationId: id,
      ...(desc ? { description: desc } : {}),
      ...(o.sec !== undefined ? { security: o.sec } : o.root ? {} : { security: [{ sessionCookie: [] }] }),
      ...(parameters.length ? { parameters } : {}),
      ...(o.body ? { requestBody: o.body } : {}),
      responses: { ...(o.ec === undefined ? defErrs : errs(o.ec)), ...(ok ? { [o.code ?? 200]: ok } : {}), ...o.ex },
    };
    return [p, { ...(o.root ? { servers: [{ url: '/' }] } : {}), [m]: op }];
  }),
);

const webhookEventRef = ref('WebhookEvent', webhookEventEnvelopeSchema);
export const externalWebhookOpenAPI: Record<string, OpenAPIV3_2.PathItemObject> = Object.fromEntries(
  webhookEventTypeSchema.options.map((eventType) => [
    eventType,
    {
      post: {
        operationId: `webhook.${eventType}`,
        summary: `Outbound webhook: ${eventType}`,
        parameters: [
          hp(WEBHOOK_SIGNATURE_HEADER, true),
          hp('X-Agentport-Event', true),
          hp('X-Agentport-Delivery', true),
        ],
        requestBody: { required: true, content: { 'application/json': { schema: webhookEventRef } } },
        responses: { 200: { description: '接收方确认成功接收（任意 2xx 状态码均视为投递成功）' } },
      },
    } satisfies OpenAPIV3_2.PathItemObject,
  ]),
);
