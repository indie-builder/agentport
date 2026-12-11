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
  outputContentSchema,
  outputPathSchema,
  pluginSchema,
  problemSchema,
  runDetailSchema,
  runListItemSchema,
  WEBHOOK_API_VERSION,
  WEBHOOK_SIGNATURE_HEADER,
  webhookEventEnvelopeSchema,
  type WebhookEventType,
  webhookEventTypeSchema,
} from '@agentport/shared';
import { isObjectSchema, type OpenAPI, toOpenAPIParameters, toOpenAPISchema } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod/zod4';
import { z } from 'zod';

import {
  agentImportQuerySchema,
  auditExportQuerySchema,
  PLUGIN_ZIP_MAX_BYTES,
  pluginImportQuerySchema,
  runExportQuerySchema,
} from './native-schemas.js';

const conv = new ZodToJsonSchemaConverter();
const oas = (s: z.ZodType) => toOpenAPISchema(conv.convert(s, { strategy: 'output' })[1]);
export const nativeOpenAPISchemas: Record<string, OpenAPI.SchemaObject> = {
  ChatEvent: oas(chatEventSchema),
  ChannelEvent: oas(channelEventSchema),
};
const ref = (name: string, s: z.ZodType): OpenAPI.ReferenceObject => {
  nativeOpenAPISchemas[name] = oas(s);
  return { $ref: `#/components/schemas/${name}` };
};
const prob: OpenAPI.ResponseObject = {
  description: 'Problem',
  content: { 'application/problem+json': { schema: ref('Problem', problemSchema) } },
};
const errs = (codes: number[]) => Object.fromEntries(codes.map((c) => [c, prob]));
const defErrs = errs([400, 401, 403, 404, 429, 500, 503]);
const bin: OpenAPI.SchemaObject = { type: 'string', format: 'binary' };
const strS = { type: 'string' as const };
const hdr = (s: OpenAPI.HeaderObject['schema'] = strS): OpenAPI.HeaderObject => ({ schema: s });
const attach = { 'Content-Disposition': hdr() };
const resp = (
  description: string,
  content: Record<string, OpenAPI.MediaTypeObject>,
  headers?: Record<string, OpenAPI.HeaderObject>,
): OpenAPI.ResponseObject => ({ description, ...(headers ? { headers } : {}), content });
const jResp = (n: string, s: z.ZodType, att = true, example?: unknown) =>
  resp(
    'JSON',
    { 'application/json': { schema: ref(n, s), ...(example === undefined ? {} : { example }) } },
    att ? attach : undefined,
  );
const jRaw = (schema: OpenAPI.SchemaObject) => resp('JSON', { 'application/json': { schema } });
const sse = (k: string) =>
  resp(
    `SSE (${k})`,
    { 'text/event-stream': { schema: strS } },
    {
      'Cache-Control': hdr({ type: 'string', enum: ['no-cache, no-transform'] }),
      'X-Accel-Buffering': hdr({ type: 'string', enum: ['no'] }),
    },
  );
const qOf = (shape: Record<string, z.ZodType>) => {
  const [, s] = conv.convert(z.object(shape), { strategy: 'input' });
  if (!isObjectSchema(s)) throw new Error('OpenAPI query schema must be an object');
  return toOpenAPIParameters(s, 'query');
};
const hp = (name: string, required = false, example?: string): OpenAPI.ParameterObject => ({
  name,
  in: 'header',
  required,
  schema: strS,
  ...(example === undefined ? {} : { example }),
});
const qp = (name: string, def: string, example: string): OpenAPI.ParameterObject => ({
  name,
  in: 'query',
  schema: { type: 'string', default: def, example },
});
const zipReq: OpenAPI.RequestBodyObject = {
  required: true,
  content: { 'application/zip': { schema: bin } },
};
const jReq = (n: string, s: z.ZodType, example?: unknown): OpenAPI.RequestBodyObject => ({
  required: true,
  content: { 'application/json': { schema: ref(n, s), ...(example === undefined ? {} : { example }) } },
});

const auditItem = auditItemSchema.extend({ detail: z.unknown().nullable() });
const strs = z.array(z.string());
const expAt = z.iso.datetime();
const int = z.number().int();
const cnt = int.nonnegative();
const num = z.number();
const s = z.string();
const accEx = {
  runId: 'run_01h2xcejqtf2nbrexx3vqjhp41',
  conversationId: 'conv_01h2xcejqtf2nbrexx3vqjhp41',
  status: 'queued',
  metadata: { orderId: 'ORD-20260601-8842' },
};
const inboundWebhookEx = {
  eventId: 'evt_20260601_0001',
  message: '订单 ORD-20260601-8842 支付回调超时，请核查对账状态',
  metadata: { orderId: 'ORD-20260601-8842' },
};
const accWh = resp(
  'Accepted',
  { 'application/json': { schema: ref('ExternalRunAccepted', externalRunAcceptedSchema), example: accEx } },
  {
    'X-Request-Id': hdr(),
    'Idempotency-Key': hdr(),
    'Idempotency-Replayed': hdr({ type: 'string', enum: ['true'] }),
  },
);
const qCounts = z
  .object({
    waiting: int,
    active: int,
    completed: int,
    failed: int,
    delayed: int,
    oldestWaitingMs: int.nullable(),
  })
  .nullable();
const readyS = oas(
  z.object({
    status: z.enum(['ok', 'degraded']),
    db: z.enum(['ok', 'error']),
    redis: z.enum(['ok', 'error']),
  }),
);
const archive = resp('ZIP', { 'application/zip': { schema: bin } }, attach);
const dl = resp('File', { '*/*': { schema: bin } }, attach);
const md = resp('Markdown', { 'text/markdown': { schema: strS } }, attach);
const sseChat = sse('ChatEvent');
const sseChan = sse('ChannelEvent');

const RES: Record<string, OpenAPI.ResponseObject> = {
  dl,
  md,
  zip: archive,
  sseChat,
  sseChan,
  accWh,
  live: jRaw(oas(z.object({ status: z.literal('ok') }))),
  ready: jRaw(readyS),
  metrics: jRaw(
    oas(
      z.object({
        process: z.object({ uptimeSeconds: num, memoryRssBytes: num, bunVersion: s }),
        queue: qCounts,
        knowledgeQueue: qCounts,
        db: z.object({
          connected: z.boolean(),
          pingMs: num.nullable(),
          maxConnections: int.nullable(),
        }),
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
          z.object({
            format: z.literal('agentport/audit@1'),
            exportedAt: expAt,
            items: z.array(auditItem),
          }),
        ),
      },
      'application/x-ndjson': {
        schema: ref('AuditExportLine', auditItem.extend({ chainSeq: int, prevHash: s.nullable(), hash: s.nullable() })),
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
      counts: z.object({
        folders: cnt,
        tags: cnt,
        documents: cnt,
        versions: cnt,
        chunks: cnt,
        wikiPages: cnt,
      }),
    }),
    false,
  ),
  faq: resp(
    'FAQ',
    {
      'application/json': {
        schema: ref('KnowledgeFaqTransfer', knowledgeFaqTransferDocumentSchema),
      },
      'text/csv': { schema: strS },
    },
    attach,
  ),
  out: jResp('OutputContent', outputContentSchema, false),
  evalDs: jResp('EvalDataset', evalDatasetSchema),
  evalRun: jResp('EvalRunExport', evalRunExportSchema),
  runs: jResp(
    'RunExport',
    z.object({
      format: z.literal('agentport/runs@1'),
      exportedAt: expAt,
      items: z.array(runListItemSchema),
    }),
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
  sec?: OpenAPI.SecurityRequirementObject[];
  params?: OpenAPI.ParameterObject[];
  body?: OpenAPI.RequestBodyObject;
  code?: number;
  ex?: Record<number, OpenAPI.ResponseObject>;
  ec?: number[];
  root?: boolean;
};

const c409 = { ex: errs([409]) };
const sseHdr = { params: [hp('Last-Event-ID', false)] };
const zipEx = { body: zipReq, code: 201, ex: errs([409, 413, 415]) };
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
  exportKnowledgeFaqs: {
    params: [qp('format', 'json', 'csv'), qp('version', 'published', 'draft')],
    ex: errs([409, 413]),
  },
  conversationOutputContent: { ex: errs([413, 415]) },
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
  streamExternalRunEvents: {
    sec: [{ apiToken: [] }],
    params: [hp('Last-Event-ID', false)],
    ec: [400, 401, 403, 404, 429, 500, 503],
  },
  downloadExternalRunOutput: {
    sec: [{ apiToken: [] }],
    ec: [400, 401, 403, 404, 429, 500, 503],
  },
  receiveInboundWebhook: {
    sec: [],
    params: [
      hp(
        WEBHOOK_SIGNATURE_HEADER,
        true,
        't=1780300800,v1=3b8f9c2a1d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a',
      ),
      hp('Idempotency-Key', false, 'evt_20260601_0001'),
    ],
    body: jReq('InboundWebhookPayload', inboundWebhookPayloadSchema, inboundWebhookEx),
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
  'get|/chat/{runId}/events|chatRunEvents|sseChat||runs.read',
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
  'get|/v1/runs/{id}/events|streamExternalRunEvents|sseChat||apiToken runs.read (SSE)',
  'get|/v1/runs/{id}/outputs/download|downloadExternalRunOutput|dl|out|apiToken runs.read (download)',
  'post|/webhooks/inbound/{id}|receiveInboundWebhook|accWh||HMAC-SHA256 (Agentport-Signature)',
];

export const nativeOpenAPIPaths: OpenAPI.PathsObject = Object.fromEntries(
  SPECS.map((spec) => {
    const [m = 'get', p = '', id = '', rKey = '', qKey = '', desc = ''] = spec.split('|');
    const o = EXTRA[id] ?? {};
    const qShape = qKey ? QUERIES[qKey] : undefined;
    const parameters: OpenAPI.ParameterObject[] = [
      ...[...p.matchAll(/\{([^}]+)\}/g)].map(([, n]) => ({
        name: n ?? '',
        in: 'path',
        required: true,
        schema: { type: 'string' as const, minLength: 1 },
      })),
      ...(qShape ? qOf(qShape) : []),
      ...(o.params ?? []),
    ];
    const ok = RES[rKey];
    const op: OpenAPI.OperationObject = {
      operationId: id,
      ...(desc ? { description: desc } : {}),
      ...(o.sec !== undefined ? { security: o.sec } : o.root ? {} : { security: [{ sessionCookie: [] }] }),
      ...(parameters.length ? { parameters } : {}),
      ...(o.body ? { requestBody: o.body } : {}),
      responses: {
        ...(o.ec === undefined ? defErrs : errs(o.ec)),
        ...(ok ? { [o.code ?? 200]: ok } : {}),
        ...o.ex,
      },
    };
    return [p, { ...(o.root ? { servers: [{ url: '/' }] } : {}), [m]: op }];
  }),
);

const webhookEventRef = ref('WebhookEvent', webhookEventEnvelopeSchema);
const webhookExamples: Record<WebhookEventType, Record<string, unknown>> = {
  'run.completed': {
    runId: 'run_01h2xcejqtf2nbrexx3vqjhp41',
    agentId: 'agt_01h2xcejqtf2nbrexx3vqjhp41',
    conversationId: 'conv_01h2xcejqtf2nbrexx3vqjhp41',
    status: 'succeeded',
    error: null,
    metadata: { orderId: 'ORD-20260601-8842' },
  },
  'run.failed': {
    runId: 'run_01h2xcejqtf2nbrexx3vqjhp41',
    agentId: 'agt_01h2xcejqtf2nbrexx3vqjhp41',
    conversationId: 'conv_01h2xcejqtf2nbrexx3vqjhp41',
    status: 'failed',
    error: '上游模型请求失败',
    metadata: {},
  },
  'run.cancelled': {
    runId: 'run_01h2xcejqtf2nbrexx3vqjhp41',
    agentId: 'agt_01h2xcejqtf2nbrexx3vqjhp41',
    conversationId: 'conv_01h2xcejqtf2nbrexx3vqjhp41',
    status: 'cancelled',
    error: null,
    metadata: {},
  },
  'run.timeout': {
    runId: 'run_01h2xcejqtf2nbrexx3vqjhp41',
    agentId: 'agt_01h2xcejqtf2nbrexx3vqjhp41',
    conversationId: 'conv_01h2xcejqtf2nbrexx3vqjhp41',
    status: 'timeout',
    error: '运行超时',
    metadata: {},
  },
  'approval.requested': {
    runId: 'run_01h2xcejqtf2nbrexx3vqjhp41',
    approvalId: 'apr_01h2xcejqtf2nbrexx3vqjhp41',
    serverId: 'srv_01h2xcejqtf2nbrexx3vqjhp41',
    serverName: 'ERP Connector',
    toolName: 'refund_order',
    channelId: null,
    matchedRuleIds: ['tap_01h2xcejqtf2nbrexx3vqjhp41'],
    expiresAt: '2026-06-01T08:15:00.000Z',
  },
  'budget.alert': {
    kind: 'agent',
    scopeId: 'agt_01h2xcejqtf2nbrexx3vqjhp41',
    name: '客服巡检专家',
    used: 85.5,
    limit: 100,
    metric: 'cost_usd_month',
    tier: 'alert',
  },
  'webhook.test': {
    endpointId: 'whe_01h2xcejqtf2nbrexx3vqjhp41',
    message: 'Agentport webhook test event',
  },
};

export const externalWebhookOpenAPI: Record<string, OpenAPI.PathItemObject> = Object.fromEntries(
  webhookEventTypeSchema.options.map((eventType) => [
    eventType,
    {
      post: {
        operationId: `webhook.${eventType}`,
        summary: `Outbound webhook: ${eventType}`,
        parameters: [
          hp(
            WEBHOOK_SIGNATURE_HEADER,
            true,
            't=1780300800,v1=3b8f9c2a1d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a',
          ),
          hp('X-Agentport-Event', true, eventType),
          hp('X-Agentport-Delivery', true, 'whd_01h2xcejqtf2nbrexx3vqjhp41'),
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: webhookEventRef,
              example: {
                id: 'evt_01h2xcejqtf2nbrexx3vqjhp41',
                object: 'event',
                type: eventType,
                apiVersion: WEBHOOK_API_VERSION,
                createdAt: '2026-06-01T08:00:08.000Z',
                data: webhookExamples[eventType],
              },
            },
          },
        },
        responses: {
          200: { description: '接收方确认成功接收（任意 2xx 状态码均视为投递成功）' },
        },
      },
    } satisfies OpenAPI.PathItemObject,
  ]),
);
