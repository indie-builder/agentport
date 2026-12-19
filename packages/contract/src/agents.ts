import * as S from '@agentport/shared';
import { z } from 'zod';

import * as B from './base.js';

const { arr, bool, C, CS, enm, ep, ne, obj, pageOf, pq, res, scope, scopeA, str, typeIdObj, typeIdParam, voidOut } = B;

const [ag, agId] = res('/agents', { perm: 'agents', entity: 'agent' });
const agIdS = S.typeIdSchema('agent');
const E_RC = ['INVALID_REFERENCE', 'CONFLICT'] as const;
const E_TRIAL = ['AGENT_DISABLED', 'BUDGET_EXCEEDED', 'CONTENT_BLOCKED', 'CONTENT_APPROVAL_REQUIRED'] as const;
const agS = S.agentSchema;
const agSum = S.agentSummarySchema;
const slugP = obj({ id: agIdS, slug: S.slugSchema });
const memQ = obj({ name: S.memoryFileNameSchema });
const agMemEp = scope('/agents/{id}/memory/file', {
  p: obj({ id: agIdS }),
  perm: 'agents.memory',
});
const agMem = <
  Out extends z.ZodType,
  Q extends z.ZodType = typeof memQ,
  B extends z.ZodType | undefined = undefined,
  const E extends readonly S.ErrorCode[] | undefined = undefined,
>(
  spec: Parameters<typeof agMemEp>[0],
  access: 'read' | 'write',
  out: Out,
  opts?: { q?: Q; b?: B; e?: E },
) => agMemEp(spec, access, out, { ...opts, q: (opts?.q ?? memQ) as Q });
const agRule = scopeA('/agents/{id}/rules/{slug}', 'agents.rules.write', { p: slugP, e: CS });
const agSty = scopeA('/agents/{id}/output-styles/{slug}', 'agents.styles.write', { p: slugP, e: C });
const agMb = scopeA('/agents/{id}/members/{businessId}', 'agents.members.manage', {
  p: obj({ id: agIdS, businessId: S.businessIdSchema }),
});
const beforeField = { before: str.nullable().optional() };
const ruleB = B.pick(S.ruleInputSchema, 'content globs').extend({
  content: S.ruleInputSchema.shape.content.unwrap(),
  ...beforeField,
});
const agentPatch = z.strictObject({
  ...B.stripDefaults(S.agentInputSchema).partial().shape,
  model: B.oId,
  runtimeEnvironmentId: B.nId.optional(),
  effort: S.agentInputSchema.shape.effort.nullable().optional(),
  expectedUpdatedAt: S.expectedUpdatedAtSchema,
});
const writeOut = z.discriminatedUnion('kind', [
  obj({ kind: z.literal('detail'), agent: agS }),
  obj({ kind: z.literal('summary'), agent: agSum }),
]);
const listQ = pq.extend({
  q: str.trim().max(128).optional(),
  tag: str.max(24).optional(),
  favorite: z.stringbool().optional(),
  sort: enm('name recent').optional(),
  status: S.agentLifecycleStatusSchema.default('active'),
});
const verDetail = obj({
  version: z.number(),
  snapshot: agS,
  definition: S.agentDefinitionSchema.nullable(),
  definitionState: enm('available forbidden legacy'),
  createdAt: str,
});
const favObj = obj({ favorite: bool });
const memC = S.memoryFileContentSchema;
const hksS = S.agentHooksSchema;
export const agentsContract = {
  list: ag('GET', 'auth', pageOf(agSum), { q: listQ }),
  reference: ag('GET /reference', 'auth', obj({ items: arr(agSum), truncated: bool }), { empty: true }),
  tags: ag('GET /tags', 'auth', B.itemsOf(str), { empty: true }),
  favorite: agId('PUT /favorite', 'use', favObj, { b: favObj }),
  archive: agId('POST /archive', 'delete', agSum),
  restore: agId('POST /restore', 'delete', agSum),
  create: ag('POST:201', 'create', agS, { b: z.strictObject(S.agentInputSchema.shape), e: E_RC }),
  duplicate: agId('POST:201 /duplicate', 'clone', agS, { b: S.agentDuplicateInputSchema, e: E_RC }),
  importFile: ag('POST:201 /import-file', 'import', obj({ agent: agS, warnings: B.strArr }), {
    b: obj({ agentMd: str.max(S.MARKDOWN_FILE_MAX_CODE_POINTS) }),
    e: E_RC,
  }),
  options: ag('GET /options', 'auth', S.agentOptionsSchema, { empty: true }),
  get: agId('GET', 'config.read', agS),
  budget: agId('GET /budget', 'config.read', S.agentBudgetStatusSchema),
  access: agId('GET /access', 'auth', obj({ agentId: str, permissionIds: arr(S.permissionIdSchema) })),
  update: agId('PATCH', 'auth', writeOut, { b: agentPatch, e: ['INVALID_REFERENCE', 'CONFLICT', 'CONFLICT_STALE'] }),
  publish: agId('POST /publish', 'publish', writeOut, { b: obj({ note: str.max(200).optional() }), e: C }),
  offline: agId('POST /offline', 'enable', writeOut, { e: C }),
  trial: agId('POST /trial', 'config.update', obj(B.strs('runId conversationId')), {
    b: obj({ prompt: ne.max(20_000) }),
    e: E_TRIAL,
    rl: 10,
  }),
  delete: agId('DELETE', 'delete', voidOut),
  files: agId('GET /files', 'files.read', S.workspaceFilesSchema, { q: obj({ reveal: enm('0 1').optional() }) }),
  versions: agId(
    'GET /versions',
    'versions.read',
    arr(obj({ id: str, version: z.number(), note: B.nStr, createdAt: str })),
  ),
  version: ag('GET /{id}/versions/{version}', 'versions.read', verDetail, {
    p: obj({ id: agIdS, version: z.coerce.number().int().positive() }),
  }),
  rollback: agId('POST /rollback', 'versions.restore', writeOut, {
    b: obj({ version: z.number().int().positive() }),
    e: E_RC,
  }),
  memory: agId('GET /memory', 'memory.read', S.memoryFileListSchema),
  memoryFile: agMem('GET', 'read', memC),
  writeMemory: agMem('PUT', 'write', memC, { b: obj({ content: str, ...beforeField }), e: CS }),
  deleteMemory: agMem('DELETE', 'write', voidOut, { b: obj(beforeField).optional(), e: CS }),
  rules: agId('GET /rules', 'rules.read', arr(S.ruleSchema)),
  writeRule: agRule('PUT', S.ruleSchema, { b: ruleB }),
  deleteRule: agRule('DELETE', voidOut, { b: obj(beforeField).optional() }),
  outputStyles: agId('GET /output-styles', 'styles.read', arr(S.outputStyleSchema)),
  writeOutputStyle: agSty('PUT', S.outputStyleSchema, {
    b: B.pick(S.outputStyleInputSchema, 'description keepCodingInstructions body'),
  }),
  unselectOutputStyle: agSty('POST /unselect', voidOut),
  deleteOutputStyle: agSty('DELETE', voidOut),
  hooks: agId('GET /hooks', 'hooks.read', hksS),
  writeHooksSettings: agId('PUT /hooks/settings', 'hooks.write', hksS, { b: S.agentHooksSettingsInputSchema, e: C }),
  writeHookFile: agId('PUT /hooks/files', 'hooks.write', S.agentHookFileSchema, {
    b: S.agentHookFileInputSchema,
    e: C,
  }),
  deleteHookFile: agId('DELETE /hooks/files', 'hooks.write', voidOut, {
    q: obj({ path: S.agentHookFilePathSchema }),
    e: C,
  }),
  members: agId('GET /members', 'members.manage', obj({ ownerBusinessId: str, members: arr(S.agentMemberSchema) })),
  setMember: agMb('PUT', S.agentMemberSchema, { b: S.agentMemberInputSchema }),
  deleteMember: agMb('DELETE', voidOut),
  transfer: agId('POST /transfer', 'transfer', agS, { b: z.strictObject({ ownerBusinessId: S.businessIdSchema }) }),
  identities: ep(
    'GET /identities',
    'auth',
    S.offsetPageSchema(obj({ ...B.strs('businessId name'), accountActive: bool })),
    {
      q: S.offsetQuerySchema().extend({ agentId: ne, q: str.max(128).optional() }),
    },
  ),
};

const wfS = S.agentWorkflowSchema;
const wfW = scopeA('/agents/{id}/workflows/{workflowId}', 'agents.workflows.write', {
  p: typeIdObj({ id: 'agent', workflowId: 'agentWorkflow' }),
});
export const workflowsContract = {
  list: agId('GET /workflows', 'workflows.read', arr(wfS)),
  create: agId('POST:201 /workflows', 'workflows.write', wfS, {
    b: B.pick(S.agentWorkflowInputSchema, 'slug content'),
    e: C,
  }),
  update: wfW('PATCH', wfS, {
    b: obj({ content: S.agentWorkflowInputSchema.shape.content, expectedUpdatedAt: S.expectedUpdatedAtSchema }),
    e: CS,
  }),
  delete: wfW('DELETE', voidOut, { e: C }),
};

const [sk, skId] = res('/skills', { perm: 'skills', entity: 'skill' });
const sf = S.skillInputSchema.shape;
const skS = S.skillSchema;
const skillPatch = B.stripDefaults(S.skillInputSchema).omit({ slug: true }).partial().extend({
  license: sf.license.nullable(),
  compatibility: sf.compatibility.nullable(),
  metadata: sf.metadata.nullable(),
  expectedUpdatedAt: S.expectedUpdatedAtSchema,
});
const skFileW = scopeA('/skills/{id}/files/{+path}', 'skills.files.write', {
  p: obj({ id: S.typeIdSchema('skill'), path: S.skillFileInputSchema.shape.path }),
});
const skOut = obj({ skill: skS, warnings: B.strArr });
export const skillsContract = {
  list: sk('GET', 'read', pageOf(S.skillWithAgentCountSchema), {
    q: pq.extend({ status: S.skillStatusSchema.optional() }),
  }),
  create: sk('POST:201', 'create', skS, { b: S.skillInputSchema, e: C }),
  importFile: sk('POST:201 /import', 'import', skOut, {
    b: obj({ skillMd: str.max(S.MARKDOWN_FILE_MAX_CODE_POINTS) }),
    e: C,
  }),
  get: skId('GET', 'read', skS),
  update: skId('PATCH', 'update', skS, { b: skillPatch, e: CS }),
  delete: skId('DELETE', 'delete', voidOut),
  files: skId('GET /files', 'files.read', arr(S.skillFileSchema)),
  writeFile: skFileW('PUT', S.skillFileSchema, { b: B.pick(S.skillFileInputSchema, 'content') }),
  deleteFile: skFileW('DELETE', voidOut),
  submit: skId('POST /submit', 'update', skS, { e: C }),
  approve: skId('POST /approve', 'review', skS, { e: C }),
  reject: skId('POST /reject', 'review', skS, { b: obj({ note: B.trim(500) }), e: C }),
};

export const marketContract = {
  list: ep('GET /market/skills', 'market.read', arr(S.marketSkillSchema), {
    q: obj({ view: S.marketViewSchema.optional(), q: str.trim().max(100).optional() }),
  }),
  install: ep('POST:201 /market/skills/install', 'market.install', skOut, { b: S.marketInstallInputSchema, e: C }),
};

const [pl, plId] = res('/plugins', { perm: 'plugins', entity: 'plugin' });
const plPatch = obj({
  name: ne.max(128).optional(),
  description: str.max(500).optional(),
  version: str.max(64).optional(),
  expectedUpdatedAt: S.expectedUpdatedAtSchema,
});
const natOut = B.statusBodies(200, 201, obj({ plugin: S.pluginSchema, warnings: B.strArr, reused: bool }));
const plWithCnt = S.pluginWithAgentCountSchema;
export const pluginsContract = {
  list: pl('GET', 'read', pageOf(plWithCnt), { q: pq }),
  native: pl('GET /native', 'read', obj({ installed: arr(S.nativeInstalledPluginSchema.extend({ imported: bool })) }), {
    empty: true,
  }),
  install: pl('POST:201 /install', 'install', natOut, { b: S.nativePluginInstallInputSchema, e: C, detailed: true }),
  importNative: pl('POST:201 /native/import', 'import', natOut, {
    b: S.nativePluginImportInputSchema,
    e: C,
    detailed: true,
  }),
  get: plId('GET', 'read', plWithCnt),
  update: plId('PATCH', 'update', S.pluginSchema, { b: plPatch, e: CS }),
  delete: plId('DELETE', 'delete', voidOut),
};

const memVer = pageOf(S.memoryChangeSchema);
const polObj = z.strictObject({ policy: S.memoryPolicySchema });
const PMR = 'personal_memory.read';
const PMW = 'personal_memory.write';
export const memoryContract = {
  readPersonal: ep('GET /me/memory', PMR, S.personalMemorySchema),
  writePersonal: ep('PUT /me/memory', PMW, S.personalMemorySchema.extend({ changeId: str }), {
    b: S.writePersonalMemoryInputSchema,
    e: C,
  }),
  personalVersions: ep('GET /me/memory/versions', PMR, memVer, { q: pq }),
  agentFileVersions: agMem('GET /versions', 'read', memVer, { q: pq.extend({ name: S.memoryFileNameSchema }) }),
  agentRuleVersions: ag('GET /{id}/rules/{slug}/versions', 'rules.read', memVer, { p: slugP, q: pq }),
  agentMemoryOverview: agId('GET /memory/overview', 'memory.read', S.agentMemoryOverviewSchema),
  agentMemoryAssembly: agId('GET /memory/assembly', 'memory.read', S.agentMemoryAssemblySchema),
  updateAgentMemoryPolicy: agId('PUT /memory/policy', 'memory.write', polObj, { b: polObj, e: C }),
  rollback: ep('POST /memory/changes/{id}/rollback', PMW, S.memoryChangeSchema, {
    p: typeIdParam('memoryChange'),
    e: CS,
  }),
};

const mr = scope('/memory-reviews', { perm: 'personal_memory' });
const mrId = scope('/memory-reviews/{runId}', { p: typeIdObj({ runId: 'run' }), perm: 'personal_memory' });
export const memoryReviewsContract = {
  create: mr('POST:202', 'review', obj({ runId: str }), {
    h: obj({ 'idempotency-key': S.idempotencyKeySchema }),
    q: obj({ scope: z.literal('own').optional() }),
    b: S.createMemoryReviewInputSchema,
    e: ['AGENT_DISABLED', 'BUDGET_EXCEEDED', 'CONFLICT'],
  }),
  list: mr('GET', 'read', pageOf(S.memoryReviewSchema), { q: pq.extend({ conversationId: B.oId, agentId: B.oId }) }),
  detail: mrId('GET', 'read', S.memoryReviewSchema),
  apply: mrId('POST /apply', 'write', S.memoryChangeSchema, { e: CS }),
  decide: mrId('PATCH', 'review', S.memoryReviewSchema, { b: obj({ decision: z.literal('rejected') }), e: C }),
};
