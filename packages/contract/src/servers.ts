import * as s from '@agentport/shared';
import { z } from 'zod';
import { contractProcedure, paged, pageQ, patchOf, reqId, scope } from './base.js';
import { domainErrors } from './errors.js';

const editableKind = s.serverKindSchema.extract(['stdio', 'http', 'generated']);
const toolParams = s.idParams.extend({ toolId: reqId });
const f = s.stdioServerSchema.shape;
const serverPatchSchema = z.object({
  kind: editableKind.optional(),
  name: f.name.optional(),
  description: f.description.removeDefault().optional(),
  command: f.command.optional(),
  args: f.args.removeDefault().optional(),
  env: f.env.removeDefault().optional(),
  url: s.httpServerSchema.shape.url.optional(),
  baseUrl: s.generatedServerSchema.shape.baseUrl.optional(),
  headers: s.httpServerSchema.shape.headers.removeDefault().optional(),
  expectedUpdatedAt: s.expectedUpdatedAtSchema,
});
const toolPatchSchema = patchOf(s.apiToolInputSchema)
  .extend({ enabled: z.boolean().optional() })
  .refine((v) => Object.keys(v).length > 0, { message: '至少需要修改一项' });
const importedSummary = z.object({
  id: z.string(),
  name: z.string(),
  kind: editableKind,
  secretKeys: z.array(z.string()),
});

const root = scope({ base: contractProcedure.errors(domainErrors('AGENT_DISABLED')) });
const srv = root.with({ prefix: '/servers' });
const item = srv.with({ prefix: '/{id}', params: s.idParams });
const tools = item.with({ prefix: '/tools' }).access('servers.tools.manage');

export const serversContract = {
  list: srv.get('', 'servers.read', paged(s.serverSchema), { query: pageQ }),
  catalog: root.get('/connector-catalog', 'servers.read', s.connectorCatalogSchema),
  create: srv.created('', 'servers.create', s.serverSchema, {
    errors: ['CONFLICT'],
    body: s.serverInputSchema,
  }),
  importFile: srv.created(
    '/import-file',
    'servers.import',
    z.object({ servers: z.array(importedSummary), warnings: z.array(z.string()) }),
    {
      errors: ['CONFLICT'],
      body: z.object({ mcpJson: z.string().max(1_048_576) }),
    },
  ),
  get: item.get('', 'servers.read', s.serverSchema),
  token: item.get(
    '/token',
    'servers.tokens.read',
    z.object({ maskedToken: z.string(), endpoint: z.string() }),
  ),
  rotateToken: item.post(
    '/rotate-token',
    'servers.tokens.rotate',
    z.object({ token: z.string(), endpoint: z.string() }),
  ),
  update: item.patch('', 'servers.update', s.serverSchema, {
    errors: ['CONFLICT', 'CONFLICT_STALE'],
    body: serverPatchSchema,
  }),
  delete: item.delVoid('', 'servers.delete'),
  impact: item.get(
    '/impact',
    'servers.delete',
    z.object({
      agents: z.array(z.object({ id: z.string(), name: z.string() })),
      hiddenCount: z.number().int().nonnegative(),
      toolCount: z.number().int().nonnegative(),
    }),
  ),
  test: item.post('/test', 'servers.test', s.serverTestResultSchema, {
    rateLimit: 20,
    body: z.object({ runtimeEnvironmentId: reqId.nullable().optional() }).strict().nullish(),
  }),
  tools: {
    list: item.get('/tools', 'servers.read', z.array(s.apiToolSchema)),
    create: tools.created('', s.apiToolSchema, {
      errors: ['CONFLICT'],
      body: s.apiToolInputSchema,
    }),
    previewOpenApi: tools.post(
      '/import-openapi/preview',
      z.object({
        tools: z.array(s.apiToolInputSchema),
        warnings: z.array(z.string()),
        total: z.number().int(),
      }),
      {
        body: z.object({ spec: z.string().min(1).max(5_000_000) }),
      },
    ),
    importOpenApi: tools.created(
      '/import-openapi',
      z.object({ created: z.array(s.apiToolSchema), warnings: z.array(z.string()) }),
      {
        errors: ['CONFLICT'],
        body: z.object({
          spec: z.string().min(1).max(5_000_000),
          selectedNames: z.array(z.string()).optional(),
        }),
      },
    ),
    batchSetEnabled: tools.post('/batch-enabled', z.object({ updated: z.number().int() }), {
      body: z.object({ toolIds: z.array(reqId).min(1).max(200), enabled: z.boolean() }),
    }),
    testInvoke: tools.post(
      '/{toolId}/test-invoke',
      z.object({
        ok: z.boolean(),
        text: z.string().optional(),
        isError: z.boolean().optional(),
        error: z.string().optional(),
        durationMs: z.number().int(),
      }),
      {
        rateLimit: 20,
        params: toolParams,
        body: z.object({ args: z.record(z.string(), z.unknown()).default({}) }),
      },
    ),
    update: tools.patch('/{toolId}', s.apiToolSchema, {
      errors: ['CONFLICT'],
      params: toolParams,
      body: toolPatchSchema,
    }),
    delete: tools.delVoid('/{toolId}', { params: toolParams }),
  },
};
