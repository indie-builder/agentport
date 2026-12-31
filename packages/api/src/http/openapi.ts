import { ERROR_META, problemSchema } from '@agentport/shared';
import type { RouterContract } from '@orpc/contract';
import {
  OpenAPIGenerator,
  type OpenAPIGeneratorGenerateOptions,
  type OpenAPIV3_1,
  type OpenAPIV3_2,
} from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod';
import type { Context, Hono } from 'hono';
import { z } from 'zod';

import { AUTH_COOKIE } from './auth.js';
import { type HttpEnv, requestContext } from './context.js';
import { access } from './middleware.js';
import { externalWebhookOpenAPI, nativeOpenAPISchemas } from './native-openapi.js';
import { ORPC_ERROR_STATUSES } from './orpc.js';

const { version }: { version: string } = await Bun.file(new URL('../../../../package.json', import.meta.url)).json();
const SCALAR_API_REFERENCE_VERSION = '1.88.0';
const SCALAR_API_REFERENCE_INTEGRITY = 'sha384-EqxZbpc6fWzLoOtNJjm24j61zNQ6Rx5036TDFn84mI+ScgpUOYBghjuYMGddOviy';
const DOCS_CSP =
  "default-src 'self'; base-uri 'self'; font-src 'self' https: data:; form-action 'self'; frame-ancestors 'self'; img-src 'self' data:; object-src 'none'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; connect-src 'self' https://cdn.jsdelivr.net";
const docsHtml = (specUrl: string) =>
  `<!doctype html><html><head><title>Agentport API Reference</title><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body><script id="api-reference" data-url="${specUrl}"></script><script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@${SCALAR_API_REFERENCE_VERSION}/dist/browser/standalone.js" integrity="${SCALAR_API_REFERENCE_INTEGRITY}" crossorigin="anonymous"></script></body></html>`;
export const V1_DOCS_HTML = docsHtml('/api/v1/openapi.json');
const BODYLESS = new Set(['204', '205', '304']);
const EXTERNAL_NATIVE_PATHS = [
  '/v1/events/stream',
  '/v1/runs/{id}/events',
  '/v1/runs/{id}/outputs/download',
  '/webhooks/inbound/{id}',
] as const;
const API_TOKEN_SECURITY_SCHEME: OpenAPIV3_2.SecuritySchemeObject = {
  type: 'http',
  scheme: 'bearer',
  description: '应用级 API token，按接口需要包含 agents.read、runs.create、runs.read、runs.cancel 或 mcp.invoke 权限。',
};

function collectReferencedSchemas(
  roots: readonly unknown[],
  allSchemas: Record<string, OpenAPIV3_2.SchemaObject>,
): Record<string, OpenAPIV3_2.SchemaObject> {
  const prefix = '#/components/schemas/';
  const picked: Record<string, OpenAPIV3_2.SchemaObject> = {};
  const queue = [...roots];
  const seen = new Set<object>();
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === '$ref' && typeof v === 'string' && v.startsWith(prefix)) {
        const name = v.slice(prefix.length);
        const schema = allSchemas[name];
        if (!(name in picked) && schema) {
          picked[name] = schema;
          queue.push(schema);
        }
      } else {
        visit(v);
      }
    }
  };
  while (queue.length > 0) visit(queue.shift());
  return picked;
}

function finalizeDoc(doc: OpenAPIV3_1.OpenAPIObject): OpenAPIV3_1.OpenAPIObject {
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    const isV1 = path.startsWith('/v1/');
    for (const op of Object.values(item ?? {})) {
      if (typeof op !== 'object' || !op || !('responses' in op)) continue;
      const operation = op as OpenAPIV3_1.OperationObject;
      if (isV1 && operation.security === undefined) operation.security = [{ apiToken: [] }];
      for (const [status, res] of Object.entries(operation.responses ?? {})) {
        if (BODYLESS.has(status) && typeof res === 'object' && res) delete (res as { content?: unknown }).content;
      }
    }
  }
  const schemas = doc.components?.schemas;
  if (schemas && 'UndefinedError' in schemas) {
    const stack: unknown[] = [doc];
    const seen = new Set<object>();
    let referenced = false;
    while (stack.length > 0 && !referenced) {
      const node = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const item of node) stack.push(item);
        continue;
      }
      for (const [k, v] of Object.entries(node)) {
        if (k === '$ref' && v === '#/components/schemas/UndefinedError') {
          referenced = true;
          break;
        }
        if (v && typeof v === 'object') stack.push(v);
      }
    }
    if (!referenced) delete schemas.UndefinedError;
  }
  return doc;
}

function createOpenApiBuilders() {
  const converter = new ZodToJsonSchemaConverter({ cache: true });
  const generator = new OpenAPIGenerator({ converters: [converter] });
  const [errorSchema] = converter.convert(problemSchema, 'output');
  const [errorCodeCatalog] = converter.convert(
    z.object(
      Object.fromEntries(
        Object.entries(ERROR_META).map(([code, { status, retryable, hint }]) => [
          code,
          z.object({ status: z.literal(status), retryable: z.literal(retryable), hint: z.literal(hint) }),
        ]),
      ),
    ),
    'output',
  );
  const allSchemas: Record<string, OpenAPIV3_2.SchemaObject> = {
    ...nativeOpenAPISchemas,
    ...(typeof errorCodeCatalog === 'object' ? { ErrorCodeCatalog: errorCodeCatalog as OpenAPIV3_2.SchemaObject } : {}),
  };
  const errorResponseBodySchema: NonNullable<OpenAPIGeneratorGenerateOptions<'3.1.1'>['errorResponseBodySchema']> = (
    errors,
  ) =>
    errors.length === 0
      ? errorSchema
      : { ...(typeof errorSchema === 'object' ? errorSchema : {}), anyOf: errors.map((e) => e.dataJsonSchema) };

  const buildExternal = (
    contract: RouterContract,
    paths: OpenAPIV3_2.PathsObject = {},
  ): Promise<OpenAPIV3_1.OpenAPIObject> => {
    const v1Contract =
      'v1' in contract && contract.v1 ? ({ v1: (contract as { v1: RouterContract }).v1 } as RouterContract) : {};
    const externalNativePaths = Object.fromEntries(
      EXTERNAL_NATIVE_PATHS.flatMap((p) => (paths[p] ? [[p, paths[p]]] : [])),
    );
    return generator
      .generate(v1Contract, {
        version: '3.1.1',
        base: {
          info: { title: 'Agentport External Integration API', version },
          servers: [{ url: '/api' }],
          paths: externalNativePaths,
          webhooks: externalWebhookOpenAPI,
          components: {
            schemas: {
              ...collectReferencedSchemas([...Object.values(externalNativePaths), externalWebhookOpenAPI], allSchemas),
              ...(allSchemas.Problem ? { Problem: allSchemas.Problem } : {}),
              ...(allSchemas.ErrorCodeCatalog ? { ErrorCodeCatalog: allSchemas.ErrorCodeCatalog } : {}),
            },
            securitySchemes: { apiToken: API_TOKEN_SECURITY_SCHEME },
          },
        },
        errorResponseBodySchema,
        errorResponseContentType: 'application/problem+json',
        errorStatuses: ORPC_ERROR_STATUSES,
      })
      .then(finalizeDoc);
  };

  const buildInternal = (
    contract: RouterContract,
    paths: OpenAPIV3_2.PathsObject = {},
  ): Promise<OpenAPIV3_1.OpenAPIObject> =>
    generator
      .generate(contract, {
        version: '3.1.1',
        base: {
          info: { title: 'Agentport API', version },
          servers: [{ url: '/api' }],
          paths,
          webhooks: externalWebhookOpenAPI,
          components: {
            schemas: allSchemas,
            securitySchemes: {
              sessionCookie: { type: 'apiKey', in: 'cookie', name: AUTH_COOKIE },
              shareToken: { type: 'http', scheme: 'bearer', description: '分享链接 token，独立于用户登录会话。' },
              apiToken: API_TOKEN_SECURITY_SCHEME,
            },
          },
          externalDocs: {
            url: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports',
            description: '/mcp 与 /mcp/{serverId} 是 MCP Streamable HTTP 传输，不属于 REST JSON 契约。',
          },
        },
        errorResponseBodySchema,
        errorResponseContentType: 'application/problem+json',
        errorStatuses: ORPC_ERROR_STATUSES,
      })
      .then(finalizeDoc);

  return { buildExternal, buildInternal };
}

export const buildExternalOpenApiDocument = (
  contract: RouterContract,
  paths: OpenAPIV3_2.PathsObject = {},
): Promise<OpenAPIV3_1.OpenAPIObject> => createOpenApiBuilders().buildExternal(contract, paths);

async function respondOpenApi(c: Context<HttpEnv>, loadGz: () => Promise<Uint8Array<ArrayBuffer>>): Promise<Response> {
  const gz = await loadGz();
  if (/\bgzip\b/i.test(c.req.header('accept-encoding') ?? '')) {
    return new Response(gz, {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-encoding': 'gzip',
        'content-length': String(gz.byteLength),
        vary: 'Accept-Encoding',
      },
    });
  }
  const raw = Bun.gunzipSync(gz);
  return new Response(raw, {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(raw.byteLength),
      vary: 'Accept-Encoding',
    },
  });
}

export function registerOpenApi(
  app: Hono<HttpEnv>,
  contract: RouterContract,
  paths: OpenAPIV3_2.PathsObject = {},
): void {
  // 仅缓存 gzip 压缩后的字节（~250KB），释放 5.3MB OpenAPI JS AST 与生成器实例。
  const cached = (load: () => Promise<OpenAPIV3_1.OpenAPIObject>) => {
    let gz: Promise<Uint8Array<ArrayBuffer>> | undefined;
    return () =>
      (gz ??= load()
        .then((doc) => Bun.gzipSync(Buffer.from(JSON.stringify(doc))))
        .catch((err) => {
          gz = undefined;
          throw err;
        }));
  };
  const getExt = cached(() => createOpenApiBuilders().buildExternal(contract, paths));
  const getInt = cached(() => createOpenApiBuilders().buildInternal(contract, paths));
  app.use('/api/docs/*', access({ kind: 'authenticated' }));
  app.get(
    '/api/v1/openapi.json',
    access({ kind: 'public', reason: 'public external integration OpenAPI contract' }),
    (c) => respondOpenApi(c, getExt),
  );
  app.on(
    'GET',
    ['/api/v1/docs', '/api/v1/docs/'],
    access({ kind: 'public', reason: 'public external API reference UI' }),
    (c) => {
      requestContext(c).responseHeaders.set('content-security-policy', DOCS_CSP);
      return c.html(V1_DOCS_HTML);
    },
  );
  app.get('/api/openapi.json', access({ kind: 'authenticated' }), (c) => respondOpenApi(c, getInt));
  app.on('GET', ['/api/docs', '/api/docs/'], access({ kind: 'authenticated' }), (c) => {
    requestContext(c).responseHeaders.set('content-security-policy', DOCS_CSP);
    return c.html(docsHtml('/api/openapi.json'));
  });
}
