import { ERROR_META, problemSchema } from '@agentport/shared';
import type { AnyContractRouter, OpenAPI } from '@orpc/contract';
import { OpenAPIGenerator, type OpenAPIGeneratorGenerateOptions, toOpenAPISchema } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod/zod4';
import type { Hono } from 'hono';
import { z } from 'zod';

import { AUTH_COOKIE } from './auth.js';
import { type HttpEnv, requestContext } from './context.js';
import { access } from './middleware.js';
import { nativeOpenAPISchemas } from './native-openapi.js';

const { version }: { version: string } = await Bun.file(new URL('../../../../package.json', import.meta.url)).json();
const DOCS_CSP =
  "default-src 'self'; base-uri 'self'; font-src 'self' https: data:; form-action 'self'; frame-ancestors 'self'; img-src 'self' data:; object-src 'none'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; connect-src 'self' https://cdn.jsdelivr.net";
const DOCS_HTML = `<!doctype html>
<html>
  <head>
    <title>Agentport API Reference</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <script id="api-reference" data-url="/api/openapi.json"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>`;
const BODYLESS = new Set(['204', '205', '304']);
const EXTERNAL_INTEGRATION_PATHS = ['/v1/runs', '/v1/runs/{id}', '/webhooks/inbound/{id}'] as const;
const API_TOKEN_SECURITY_SCHEME: OpenAPI.SecuritySchemeObject = {
  type: 'http',
  scheme: 'bearer',
  description: '应用级 API token，scope 为 runs.create 或 runs.read。',
};

function collectReferencedSchemas(
  roots: readonly unknown[],
  allSchemas: Record<string, OpenAPI.SchemaObject>,
): Record<string, OpenAPI.SchemaObject> {
  const prefix = '#/components/schemas/';
  const picked: Record<string, OpenAPI.SchemaObject> = {};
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
        if (!(name in picked) && name in allSchemas) {
          const schema = allSchemas[name];
          if (schema) {
            picked[name] = schema;
            queue.push(schema);
          }
        }
      } else {
        visit(v);
      }
    }
  };

  while (queue.length > 0) visit(queue.shift());
  return picked;
}

function omitBodylessResponseContent(doc: OpenAPI.Document): OpenAPI.Document {
  for (const item of Object.values(doc.paths ?? {})) {
    for (const op of Object.values(item ?? {})) {
      if (typeof op !== 'object' || !op || !('responses' in op)) continue;
      for (const [status, res] of Object.entries(op.responses ?? {})) {
        if (BODYLESS.has(status) && typeof res === 'object' && res) delete (res as { content?: unknown }).content;
      }
    }
  }
  return doc;
}

export function registerOpenApi(
  app: Hono<HttpEnv>,
  contract: AnyContractRouter,
  paths: OpenAPIGeneratorGenerateOptions['paths'] = {},
): void {
  const converter = new ZodToJsonSchemaConverter();
  const generator = new OpenAPIGenerator({ schemaConverters: [converter] });
  const [, errorSchema] = converter.convert(problemSchema, { strategy: 'output' });
  const [, errorCodeCatalog] = converter.convert(
    z.object(
      Object.fromEntries(
        Object.entries(ERROR_META).map(([code, { status, retryable, hint }]) => [
          code,
          z.object({
            status: z.literal(status),
            retryable: z.literal(retryable),
            hint: z.literal(hint),
          }),
        ]),
      ),
    ),
    { strategy: 'output' },
  );
  const allSchemas: Record<string, OpenAPI.SchemaObject> = {
    ...nativeOpenAPISchemas,
    ErrorCodeCatalog: toOpenAPISchema(errorCodeCatalog),
  };
  let document: ReturnType<typeof generator.generate> | undefined;
  let externalDocument: ReturnType<typeof generator.generate> | undefined;
  app.use('/api/docs/*', access({ kind: 'authenticated' }));
  app.get(
    '/api/v1/openapi.json',
    access({ kind: 'public', reason: 'public external integration OpenAPI contract' }),
    async (c) => {
      externalDocument ??= generator
        .generate(
          {},
          {
            info: { title: 'Agentport External Integration API', version },
            servers: [{ url: '/api' }],
            paths: Object.fromEntries(EXTERNAL_INTEGRATION_PATHS.flatMap((p) => (paths?.[p] ? [[p, paths[p]]] : []))),
            components: {
              schemas: {
                ...collectReferencedSchemas(
                  EXTERNAL_INTEGRATION_PATHS.map((p) => paths?.[p]),
                  allSchemas,
                ),
                ...(allSchemas.Problem ? { Problem: allSchemas.Problem } : {}),
                ...(allSchemas.ErrorCodeCatalog ? { ErrorCodeCatalog: allSchemas.ErrorCodeCatalog } : {}),
              },
              securitySchemes: { apiToken: API_TOKEN_SECURITY_SCHEME },
            },
          },
        )
        .then(omitBodylessResponseContent)
        .catch((error) => {
          externalDocument = undefined;
          throw error;
        });
      return c.json(await externalDocument);
    },
  );
  app.on('GET', ['/api/openapi.json', '/api/docs/openapi.json'], access({ kind: 'authenticated' }), async (c) => {
    document ??= generator
      .generate(contract, {
        info: { title: 'Agentport API', version },
        servers: [{ url: '/api' }],
        paths,
        components: {
          schemas: allSchemas,
          securitySchemes: {
            sessionCookie: { type: 'apiKey', in: 'cookie', name: AUTH_COOKIE },
            shareToken: {
              type: 'http',
              scheme: 'bearer',
              description: '分享链接 token，独立于用户登录会话。',
            },
            apiToken: API_TOKEN_SECURITY_SCHEME,
          },
        },
        externalDocs: {
          url: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports',
          description: '/mcp 与 /mcp/{serverId} 是 MCP Streamable HTTP 传输，不属于 REST JSON 契约。',
        },
        customErrorResponseBodySchema: (errors) =>
          errors.length === 0 ? errorSchema : { ...errorSchema, anyOf: errors.map(([, , , s]) => s) },
      })
      .then(omitBodylessResponseContent)
      .catch((error) => {
        document = undefined;
        throw error;
      });
    return c.json(await document);
  });
  app.on('GET', ['/api/docs', '/api/docs/'], access({ kind: 'authenticated' }), (c) => {
    requestContext(c).responseHeaders.set('content-security-policy', DOCS_CSP);
    return c.html(DOCS_HTML);
  });
}
