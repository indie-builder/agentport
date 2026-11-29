import * as s from '@agentport/shared';
import { z } from 'zod';
import { authed, emptyInput, get, itemsOf, paged, pageQ, patchOf, reqId, scope } from './base.js';

const versionParams = z.object({ id: reqId, version: z.coerce.number().int().positive() });
const memParams = z.object({ id: reqId, name: s.memoryFileNameSchema });
const slugParams = z.object({ id: reqId, slug: s.slugSchema });
const memberParams = z.object({ id: reqId, businessId: s.businessIdSchema });
const ruleBody = s.ruleInputSchema
  .pick({ content: true, globs: true })
  .extend({ content: s.ruleInputSchema.shape.content.removeDefault() });
const styleBody = s.outputStyleInputSchema.pick({
  description: true,
  keepCodingInstructions: true,
  body: true,
});
const f = s.agentInputSchema.shape;
const patchSchema = patchOf(
  s.agentInputSchema.omit({ model: true, runtimeEnvironmentId: true, effort: true }),
)
  .extend({
    model: f.model.removeDefault().min(1).optional(),
    runtimeEnvironmentId: f.runtimeEnvironmentId
      .removeDefault()
      .unwrap()
      .min(1)
      .nullable()
      .optional(),
    effort: f.effort.nullable().optional(),
    expectedUpdatedAt: s.expectedUpdatedAtSchema,
  })
  .strict();

export const agentWriteResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('detail'), agent: s.agentSchema }),
  z.object({ kind: z.literal('summary'), agent: s.agentSummarySchema }),
]);

const agents = scope({ prefix: '/agents' });
const agent = agents.with({ prefix: '/{id}', params: s.idParams });
const refAgents = agents.with({ errors: ['INVALID_REFERENCE', 'CONFLICT'] });
const memW = agent
  .with({ prefix: '/memory/{name}', params: memParams, errors: ['CONFLICT'] })
  .access('agents.memory.write');
const ruleW = agent
  .with({ prefix: '/rules/{slug}', params: slugParams, errors: ['CONFLICT'] })
  .access('agents.rules.write');
const styleW = agent
  .with({ prefix: '/output-styles/{slug}', params: slugParams, errors: ['CONFLICT'] })
  .access('agents.styles.write');
const hookW = agent.with({ prefix: '/hooks', errors: ['CONFLICT'] }).access('agents.hooks.write');
const memberM = agent.with({ prefix: '/members' }).access('agents.members.manage');

export const agentsContract = {
  list: agents.get('', authed, paged(s.agentSummarySchema), {
    query: pageQ.extend({
      q: z.string().trim().max(128).optional(),
      tag: z.string().max(24).optional(),
      favorite: z.stringbool().optional(),
      sort: z.enum(['name', 'recent']).optional(),
      status: s.agentLifecycleStatusSchema.default('active'),
    }),
  }),
  reference: agents.get(
    '/reference',
    authed,
    z.object({ items: z.array(s.agentSummarySchema), truncated: z.boolean() }),
    { input: emptyInput },
  ),
  tags: agents.get('/tags', authed, itemsOf(z.string()), { input: emptyInput }),
  favorite: agent.put('/favorite', 'agents.use', z.object({ favorite: z.boolean() }), {
    body: z.object({ favorite: z.boolean() }),
  }),
  archive: agent.post('/archive', 'agents.delete', s.agentSummarySchema),
  restore: agent.post('/restore', 'agents.delete', s.agentSummarySchema),
  create: refAgents.created('', 'agents.create', s.agentSchema, {
    body: s.agentInputSchema.strict(),
  }),
  duplicate: refAgents.created('/{id}/duplicate', 'agents.clone', s.agentSchema, {
    params: s.idParams,
    body: s.agentDuplicateInputSchema,
  }),
  importFile: refAgents.created(
    '/import-file',
    'agents.import',
    z.object({ agent: s.agentSchema, warnings: z.array(z.string()) }),
    {
      body: z.object({ agentMd: z.string().max(s.MARKDOWN_FILE_MAX_CODE_POINTS) }),
    },
  ),
  options: agents.get('/options', authed, s.agentOptionsSchema, { input: emptyInput }),
  get: agent.get('', 'agents.config.read', s.agentSchema),
  budget: agent.get('/budget', 'agents.config.read', s.agentBudgetStatusSchema),
  access: agent.get(
    '/access',
    authed,
    z.object({ agentId: z.string(), permissionIds: z.array(s.permissionIdSchema) }),
  ),
  update: agent.patch('', authed, agentWriteResultSchema, {
    errors: ['INVALID_REFERENCE', 'CONFLICT', 'CONFLICT_STALE'],
    body: patchSchema,
  }),
  publish: agent.post('/publish', 'agents.publish', agentWriteResultSchema, {
    errors: ['CONFLICT'],
    body: z.object({ note: z.string().max(200).optional() }),
  }),
  offline: agent.post('/offline', 'agents.enable', agentWriteResultSchema, {
    errors: ['CONFLICT'],
  }),
  trial: agent.post(
    '/trial',
    'agents.config.update',
    z.object({ runId: z.string(), conversationId: z.string() }),
    {
      rateLimit: 10,
      errors: ['AGENT_DISABLED', 'BUDGET_EXCEEDED', 'CONTENT_BLOCKED', 'CONTENT_APPROVAL_REQUIRED'],
      body: z.object({ prompt: z.string().min(1).max(20_000) }),
    },
  ),
  delete: agent.delVoid('', 'agents.delete'),
  files: agent.get('/files', 'agents.files.read', s.workspaceFilesSchema, {
    query: z.object({ reveal: z.enum(['0', '1']).optional() }),
  }),
  versions: agent.get(
    '/versions',
    'agents.versions.read',
    z.array(
      z.object({
        id: z.string(),
        version: z.number(),
        note: z.string().nullable(),
        createdAt: z.string(),
      }),
    ),
  ),
  version: agent.get(
    '/versions/{version}',
    'agents.versions.read',
    z.object({
      version: z.number(),
      snapshot: s.agentSchema,
      definition: s.agentDefinitionSchema.nullable(),
      definitionState: z.enum(['available', 'forbidden', 'legacy']),
      createdAt: z.string(),
    }),
    { params: versionParams },
  ),
  rollback: agent.post('/rollback', 'agents.versions.restore', agentWriteResultSchema, {
    errors: ['INVALID_REFERENCE', 'CONFLICT'],
    body: z.object({ version: z.number().int().positive() }),
  }),
  memory: agent.get('/memory', 'agents.memory.read', s.memoryFileListSchema),
  memoryFile: agent.get('/memory/{name}', 'agents.memory.read', s.memoryFileContentSchema, {
    params: memParams,
  }),
  writeMemory: memW.put('', s.memoryFileContentSchema, { body: z.object({ content: z.string() }) }),
  deleteMemory: memW.delVoid(''),
  rules: agent.get('/rules', 'agents.rules.read', z.array(s.ruleSchema)),
  writeRule: ruleW.put('', s.ruleSchema, { body: ruleBody }),
  deleteRule: ruleW.delVoid(''),
  outputStyles: agent.get('/output-styles', 'agents.styles.read', z.array(s.outputStyleSchema)),
  writeOutputStyle: styleW.put('', s.outputStyleSchema, { body: styleBody }),
  unselectOutputStyle: styleW.post('/unselect', z.void(), { status: 204 }),
  deleteOutputStyle: styleW.delVoid(''),
  hooks: agent.get('/hooks', 'agents.hooks.read', s.agentHooksSchema),
  writeHooksSettings: hookW.put('/settings', s.agentHooksSchema, {
    body: s.agentHooksSettingsInputSchema,
  }),
  writeHookFile: hookW.put('/files', s.agentHookFileSchema, { body: s.agentHookFileInputSchema }),
  deleteHookFile: hookW.delVoid('/files', { query: z.object({ path: s.agentHookFilePathSchema }) }),
  members: memberM.get(
    '',
    z.object({ ownerBusinessId: z.string(), members: z.array(s.agentMemberSchema) }),
  ),
  setMember: memberM.put('/{businessId}', s.agentMemberSchema, {
    params: memberParams,
    body: s.agentMemberInputSchema,
  }),
  deleteMember: memberM.delVoid('/{businessId}', { params: memberParams }),
  transfer: agent.post('/transfer', 'agents.transfer', s.agentSchema, {
    body: z.object({ ownerBusinessId: s.businessIdSchema }).strict(),
  }),
  identities: get(
    '/identities',
    authed,
    s.offsetPageSchema(
      z.object({ businessId: z.string(), name: z.string(), accountActive: z.boolean() }),
    ),
    {
      query: s.offsetQuerySchema().extend({ agentId: reqId, q: z.string().max(128).optional() }),
    },
  ),
};
