import { webhookEventTypeSchema } from '@agentport/shared';

import { nativeOpenAPIPaths } from '../packages/api/src/http/native-openapi.js';
import { buildExternalOpenApiDocument, V1_DOCS_HTML } from '../packages/api/src/http/openapi.js';
import { apiContract } from '../packages/contract/src/index.js';

type OpenApiOperation = {
  operationId?: unknown;
};

type OpenApiDocument = {
  openapi?: unknown;
  paths?: Record<string, Record<string, OpenApiOperation | undefined> | undefined>;
  webhooks?: Record<string, Record<string, OpenApiOperation | undefined> | undefined>;
  components?: {
    schemas?: Record<string, unknown>;
    securitySchemes?: Record<string, unknown>;
  };
};

const EXPECTED_PATH_METHODS: Readonly<Record<string, readonly string[]>> = {
  '/v1/agents': ['get'],
  '/v1/runs': ['post', 'get'],
  '/v1/runs/{id}': ['get'],
  '/v1/runs/{id}/cancel': ['post'],
  '/v1/runs/{id}/instructions': ['post'],
  '/v1/runs/{id}/events': ['get'],
  '/v1/runs/{id}/outputs/download': ['get'],
  '/webhooks/inbound/{id}': ['post'],
};

const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

const doc = (await buildExternalOpenApiDocument(apiContract, nativeOpenAPIPaths)) as OpenApiDocument;
const failures: string[] = [];

const openapiVersion = typeof doc.openapi === 'string' ? doc.openapi : '';
if (!openapiVersion.startsWith('3.1.')) {
  failures.push(`Expected openapi 3.1.*, got ${JSON.stringify(doc.openapi)}`);
}

const paths = doc.paths ?? {};
for (const path of Object.keys(paths)) {
  if (!path.startsWith('/v1/') && !path.startsWith('/webhooks/inbound/')) {
    failures.push(`Forbidden internal path exposed in /api/v1/openapi.json: ${path}`);
  }
}

for (const [path, methods] of Object.entries(EXPECTED_PATH_METHODS)) {
  const item = paths[path];
  if (!item) {
    failures.push(`Missing expected external path: ${path}`);
    continue;
  }
  for (const method of methods) {
    const op = item[method];
    if (!op) {
      failures.push(`Missing expected operation: ${method.toUpperCase()} ${path}`);
    } else if (typeof op.operationId !== 'string' || !op.operationId.trim()) {
      failures.push(`Missing operationId on ${method.toUpperCase()} ${path}`);
    }
  }
}

for (const [path, item] of Object.entries(paths)) {
  if (!item) continue;
  for (const [method, op] of Object.entries(item)) {
    if (!HTTP_METHODS.has(method.toLowerCase()) || !op) continue;
    if (typeof op.operationId !== 'string' || !op.operationId.trim()) {
      failures.push(`Missing operationId on ${method.toUpperCase()} ${path}`);
    }
  }
}

const expectedWebhooks = new Set<string>(webhookEventTypeSchema.options);
const actualWebhooks = Object.keys(doc.webhooks ?? {});
for (const expected of expectedWebhooks) {
  if (!actualWebhooks.includes(expected)) {
    failures.push(`Missing webhook event in top-level webhooks: ${expected}`);
  }
}
for (const actual of actualWebhooks) {
  if (!expectedWebhooks.has(actual)) {
    failures.push(`Unexpected webhook event in top-level webhooks: ${actual}`);
  }
  const item = doc.webhooks?.[actual];
  const postOp = item?.post;
  if (!postOp || typeof postOp.operationId !== 'string' || !postOp.operationId.trim()) {
    failures.push(`Missing post.operationId on webhook ${actual}`);
  }
}

const schemas = doc.components?.schemas ?? {};
if (!('Problem' in schemas)) failures.push('components.schemas is missing Problem');
if (!('ErrorCodeCatalog' in schemas)) failures.push('components.schemas is missing ErrorCodeCatalog');

const securitySchemes = doc.components?.securitySchemes ?? {};
if (!('apiToken' in securitySchemes)) failures.push('components.securitySchemes is missing apiToken');

if (!V1_DOCS_HTML.includes('data-url="/api/v1/openapi.json"')) {
  failures.push('V1_DOCS_HTML does not reference /api/v1/openapi.json');
}

if (failures.length > 0) {
  console.error(`[check-openapi-v1] ${failures.length} check(s) failed:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}

console.log(
  `openapi v1 OK (${openapiVersion}, ${Object.keys(paths).length} paths, ${actualWebhooks.length} webhooks, V1_DOCS_HTML OK)`,
);
