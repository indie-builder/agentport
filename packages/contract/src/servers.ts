import * as s from '@agentport/shared';
import { z } from 'zod';
import * as b from './base.js';
import { domainErrors } from './errors.js';

const { contractProcedure, o, paged, pageQ, patchOf, reqId, scope, sf, zb, zi, zs } = b;

const editableKind = s.serverKindSchema.extract(['stdio', 'http', 'generated']);
const toolParams = s.idParams.extend({ toolId: reqId });
const f = s.stdioServerSchema.shape;
const serverPatchSchema = o({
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
  .extend({ enabled: zb.optional() })
  .refine((v) => Object.keys(v).length > 0, { message: '至少需要修改一项' });
const importedSummary = o({ ...sf('id name'), kind: editableKind, secretKeys: z.array(zs) });
const impactOut = o({
  agents: z.array(o(sf('id name'))),
  hiddenCount: zi.nonnegative(),
  toolCount: zi.nonnegative(),
});
const invokeOut = o({
  ok: zb,
  text: zs.optional(),
  isError: zb.optional(),
  error: zs.optional(),
  durationMs: zi,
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
    o({ servers: z.array(importedSummary), warnings: z.array(zs) }),
    {
      errors: ['CONFLICT'],
      body: o({ mcpJson: zs.max(1_048_576) }),
    },
  ),
  get: item.get('', 'servers.read', s.serverSchema),
  token: item.get('/token', 'servers.tokens.read', o(sf('maskedToken endpoint'))),
  rotateToken: item.post('/rotate-token', 'servers.tokens.rotate', o(sf('token endpoint'))),
  update: item.patch('', 'servers.update', s.serverSchema, {
    errors: ['CONFLICT', 'CONFLICT_STALE'],
    body: serverPatchSchema,
  }),
  delete: item.delVoid('', 'servers.delete'),
  impact: item.get('/impact', 'servers.delete', impactOut),
  test: item.post('/test', 'servers.test', s.serverTestResultSchema, {
    rateLimit: 20,
    body: o({ runtimeEnvironmentId: reqId.nullable().optional() }).strict().nullish(),
  }),
  tools: {
    list: item.get('/tools', 'servers.read', z.array(s.apiToolSchema)),
    create: tools.created('', s.apiToolSchema, {
      errors: ['CONFLICT'],
      body: s.apiToolInputSchema,
    }),
    previewOpenApi: tools.post(
      '/import-openapi/preview',
      o({ tools: z.array(s.apiToolInputSchema), warnings: z.array(zs), total: zi }),
      {
        body: o({ spec: zs.min(1).max(5_000_000) }),
      },
    ),
    importOpenApi: tools.created(
      '/import-openapi',
      o({ created: z.array(s.apiToolSchema), warnings: z.array(zs) }),
      {
        errors: ['CONFLICT'],
        body: o({ spec: zs.min(1).max(5_000_000), selectedNames: z.array(zs).optional() }),
      },
    ),
    batchSetEnabled: tools.post('/batch-enabled', o({ updated: zi }), {
      body: o({ toolIds: z.array(reqId).min(1).max(200), enabled: zb }),
    }),
    testInvoke: tools.post('/{toolId}/test-invoke', invokeOut, {
      rateLimit: 20,
      params: toolParams,
      body: o({ args: z.record(zs, z.unknown()).default({}) }),
    }),
    update: tools.patch('/{toolId}', s.apiToolSchema, {
      errors: ['CONFLICT'],
      params: toolParams,
      body: toolPatchSchema,
    }),
    delete: tools.delVoid('/{toolId}', { params: toolParams }),
  },
};
