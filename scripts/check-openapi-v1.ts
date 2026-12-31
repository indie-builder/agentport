import { webhookEventTypeSchema } from '@agentport/shared';

import { nativeOpenAPIPaths } from '../packages/api/src/http/native-openapi.js';
import { buildExternalOpenApiDocument, V1_DOCS_HTML } from '../packages/api/src/http/openapi.js';
import { apiContract } from '../packages/contract/src/index.js';

type Op = {
  operationId?: unknown;
  parameters?: Array<{ name?: unknown; in?: unknown }>;
  responses?: Record<string, { content?: Record<string, unknown> } | undefined>;
  security?: Array<Record<string, unknown>>;
};
type OpMap = Record<string, Op | undefined>;
type Doc = {
  openapi?: unknown;
  paths?: Record<string, OpMap | undefined>;
  webhooks?: Record<string, OpMap | undefined>;
  components?: Record<'schemas' | 'securitySchemes', Record<string, unknown> | undefined>;
};

const EXPECTED =
  '/v1/agents:get /v1/events/stream:get /v1/runs:post,get /v1/runs/{id}:get /v1/runs/{id}/cancel:post /v1/runs/{id}/instructions:post /v1/runs/{id}/events:get /v1/runs/{id}/outputs/download:get /webhooks/inbound/{id}:post';
const HTTP = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
const hasId = (op?: { operationId?: unknown }) => typeof op?.operationId === 'string' && Boolean(op.operationId.trim());

const doc = (await buildExternalOpenApiDocument(apiContract, nativeOpenAPIPaths)) as unknown as Doc;
const failures: string[] = [];
const fail = (m: string) => failures.push(m);
const ver = typeof doc.openapi === 'string' ? doc.openapi : '';
if (!ver.startsWith('3.1.')) fail(`Expected openapi 3.1.*, got ${JSON.stringify(doc.openapi)}`);

const paths = doc.paths ?? {};
for (const [p, item] of Object.entries(paths)) {
  if (!/^\/(?:v1|webhooks\/inbound)\//.test(p)) fail(`Forbidden internal path exposed in /api/v1/openapi.json: ${p}`);
  for (const [m, op] of Object.entries(item ?? {}))
    if (HTTP.has(m.toLowerCase()) && op && !hasId(op)) fail(`Missing operationId on ${m.toUpperCase()} ${p}`);
}
for (const entry of EXPECTED.split(' ')) {
  const [p = '', ms = ''] = entry.split(':');
  const item = paths[p];
  if (!item) fail(`Missing expected external path: ${p}`);
  else
    for (const m of ms.split(',')) {
      if (!item[m]) fail(`Missing expected operation: ${m.toUpperCase()} ${p}`);
      else if (!hasId(item[m])) fail(`Missing operationId on ${m.toUpperCase()} ${p}`);
    }
}

const streamOp = paths['/v1/events/stream']?.get;
if (streamOp) {
  const params = streamOp.parameters ?? [];
  if (!params.some((p) => p.name === 'Last-Event-ID' && p.in === 'header'))
    fail('GET /v1/events/stream is missing header parameter Last-Event-ID');
  if (!params.some((p) => p.name === 'events' && p.in === 'query'))
    fail('GET /v1/events/stream is missing query parameter events');
  if (!('text/event-stream' in (streamOp.responses?.['200']?.content ?? {})))
    fail('GET /v1/events/stream 200 response is missing text/event-stream');
  if (!(streamOp.security ?? []).some((s) => 'apiToken' in s))
    fail('GET /v1/events/stream is missing apiToken security requirement');
}

const [expHooks, actHooks] = [new Set<string>(webhookEventTypeSchema.options), Object.keys(doc.webhooks ?? {})];
for (const h of expHooks) if (!actHooks.includes(h)) fail(`Missing webhook event in top-level webhooks: ${h}`);
for (const h of actHooks) {
  if (!expHooks.has(h)) fail(`Unexpected webhook event in top-level webhooks: ${h}`);
  if (!hasId(doc.webhooks?.[h]?.post)) fail(`Missing post.operationId on webhook ${h}`);
}
for (const s of ['Problem', 'ErrorCodeCatalog'])
  if (!(s in (doc.components?.schemas ?? {}))) fail(`components.schemas is missing ${s}`);
if (!('apiToken' in (doc.components?.securitySchemes ?? {}))) fail('components.securitySchemes is missing apiToken');
if (!V1_DOCS_HTML.includes('data-url="/api/v1/openapi.json"'))
  fail('V1_DOCS_HTML does not reference /api/v1/openapi.json');
if (!/@scalar\/api-reference@\d+\.\d+\.\d+/.test(V1_DOCS_HTML))
  fail('V1_DOCS_HTML must pin an exact @scalar/api-reference version');

if (failures.length) {
  console.error(`[check-openapi-v1] ${failures.length} check(s) failed:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`openapi v1 OK (${ver}, ${Object.keys(paths).length} paths, ${actHooks.length} webhooks, V1_DOCS_HTML OK)`);
