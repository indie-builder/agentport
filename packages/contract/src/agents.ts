import * as S from '@agentport/shared';
import { z } from 'zod';

import * as B from './base.js';

const { arr, bool, C, CS, enm, ep, id, ne, obj, pageOf, pq, scope, scopeA, str, voidOut } = B;

const ag = scope('/agents', { perm: 'agents' });
const agId = scope('/agents/{id}', { p: id, perm: 'agents' });
const E_RC = ['INVALID_REFERENCE', 'CONFLICT'] as const;
const E_TRIAL = ['AGENT_DISABLED', 'BUDGET_EXCEEDED', 'CONTENT_BLOCKED', 'CONTENT_APPROVAL_REQUIRED'] as const;
const E_UPD = ['INVALID_REFERENCE', 'CONFLICT', 'CONFLICT_STALE'] as const;
const agS = S.agentSchema;
const agSum = S.agentSummarySchema;
const memP = obj({ id: ne, name: S.memoryFileNameSchema });
const slugP = obj({ id: ne, slug: S.slugSchema });
const agMem = scope('/agents/{id}/memory/{name}', { p: memP, perm: 'agents.memory' });
const agRule = scopeA('/agents/{id}/rules/{slug}', 'agents.rules.write', { p: slugP, e: C });
const agSty = scopeA('/agents/{id}/output-styles/{slug}', 'agents.styles.write', {
  p: slugP,
  e: C,
});
const agMb = scopeA('/agents/{id}/members/{businessId}', 'agents.members.manage', {
  p: obj({ id: ne, businessId: S.businessIdSchema }),
});
const ruleB = B.pick(S.ruleInputSchema, 'content globs').extend({
  content: S.ruleInputSchema.shape.content.removeDefault(),
});
const styleB = B.pick(S.outputStyleInputSchema, 'description keepCodingInstructions body');
const agentPatch = B.stripDefaults(S.agentInputSchema)
  .partial()
  .extend({
    model: B.oId,
    runtimeEnvironmentId: B.nId.optional(),
    effort: S.agentInputSchema.shape.effort.nullable().optional(),
    expectedUpdatedAt: S.expectedUpdatedAtSchema,
  })
  .strict();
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
const verP = obj({ id: ne, version: z.coerce.number().int().positive() });
const impAgB = obj({ agentMd: str.max(S.MARKDOWN_FILE_MAX_CODE_POINTS) });
const impAgOut = obj({ agent: agS, warnings: B.strArr });
const identOut = S.offsetPageSchema(obj({ ...B.strs('businessId name'), accountActive: bool }));
const identQ = S.offsetQuerySchema().extend({ agentId: ne, q: str.max(128).optional() });
const verItem = obj({ id: str, version: z.number(), note: B.nStr, createdAt: str });
const accOut = obj({ agentId: str, permissionIds: arr(S.permissionIdSchema) });
const memsOut = obj({ ownerBusinessId: str, members: arr(S.agentMemberSchema) });
const noteB = obj({ note: str.max(200).optional() });
const revQ = obj({ reveal: enm('0 1').optional() });
const rollB = obj({ version: z.number().int().positive() });
const hksSetB = S.agentHooksSettingsInputSchema;
const hksFileB = S.agentHookFileInputSchema;
const hksDelQ = obj({ path: S.agentHookFilePathSchema });
const ownB = obj({ ownerBusinessId: S.businessIdSchema }).strict();
const trialB = obj({ prompt: ne.max(20_000) });
const trialOut = obj(B.strs('runId conversationId'));
export const agentsContract = {
  list: ag('GET', 'auth', pageOf(agSum), { q: listQ }),
  reference: ag('GET /reference', 'auth', obj({ items: arr(agSum), truncated: bool }), {
    empty: true,
  }),
  tags: ag('GET /tags', 'auth', B.itemsOf(str), { empty: true }),
  favorite: agId('PUT /favorite', 'use', favObj, { b: favObj }),
  archive: agId('POST /archive', 'delete', agSum),
  restore: agId('POST /restore', 'delete', agSum),
  create: ag('POST:201', 'create', agS, { b: S.agentInputSchema.strict(), e: E_RC }),
  duplicate: agId('POST:201 /duplicate', 'clone', agS, { b: S.agentDuplicateInputSchema, e: E_RC }),
  importFile: ag('POST:201 /import-file', 'import', impAgOut, { b: impAgB, e: E_RC }),
  options: ag('GET /options', 'auth', S.agentOptionsSchema, { empty: true }),
  get: agId('GET', 'config.read', agS),
  budget: agId('GET /budget', 'config.read', S.agentBudgetStatusSchema),
  access: agId('GET /access', 'auth', accOut),
  update: agId('PATCH', 'auth', writeOut, { b: agentPatch, e: E_UPD }),
  publish: agId('POST /publish', 'publish', writeOut, { b: noteB, e: C }),
  offline: agId('POST /offline', 'enable', writeOut, { e: C }),
  trial: agId('POST /trial', 'config.update', trialOut, { b: trialB, e: E_TRIAL, rl: 10 }),
  delete: agId('DELETE', 'delete', voidOut),
  files: agId('GET /files', 'files.read', S.workspaceFilesSchema, { q: revQ }),
  versions: agId('GET /versions', 'versions.read', arr(verItem)),
  version: ag('GET /{id}/versions/{version}', 'versions.read', verDetail, { p: verP }),
  rollback: agId('POST /rollback', 'versions.restore', writeOut, { b: rollB, e: E_RC }),
  memory: agId('GET /memory', 'memory.read', S.memoryFileListSchema),
  memoryFile: agMem('GET', 'read', memC),
  writeMemory: agMem('PUT', 'write', memC, { b: obj({ content: str }), e: C }),
  deleteMemory: agMem('DELETE', 'write', voidOut, { e: C }),
  rules: agId('GET /rules', 'rules.read', arr(S.ruleSchema)),
  writeRule: agRule('PUT', S.ruleSchema, { b: ruleB }),
  deleteRule: agRule('DELETE', voidOut),
  outputStyles: agId('GET /output-styles', 'styles.read', arr(S.outputStyleSchema)),
  writeOutputStyle: agSty('PUT', S.outputStyleSchema, { b: styleB }),
  unselectOutputStyle: agSty('POST /unselect', voidOut),
  deleteOutputStyle: agSty('DELETE', voidOut),
  hooks: agId('GET /hooks', 'hooks.read', hksS),
  writeHooksSettings: agId('PUT /hooks/settings', 'hooks.write', hksS, { b: hksSetB, e: C }),
  writeHookFile: agId('PUT /hooks/files', 'hooks.write', S.agentHookFileSchema, {
    b: hksFileB,
    e: C,
  }),
  deleteHookFile: agId('DELETE /hooks/files', 'hooks.write', voidOut, { q: hksDelQ, e: C }),
  members: agId('GET /members', 'members.manage', memsOut),
  setMember: agMb('PUT', S.agentMemberSchema, { b: S.agentMemberInputSchema }),
  deleteMember: agMb('DELETE', voidOut),
  transfer: agId('POST /transfer', 'transfer', agS, { b: ownB }),
  identities: ep('GET /identities', 'auth', identOut, { q: identQ }),
};

const wfS = S.agentWorkflowSchema;
const wfW = scopeA('/agents/{id}/workflows/{workflowId}', 'agents.workflows.write', {
  p: B.idPair('workflowId'),
});
const wfCreateB = B.pick(S.agentWorkflowInputSchema, 'slug content');
const wfPatchB = obj({
  content: S.agentWorkflowInputSchema.shape.content,
  expectedUpdatedAt: S.expectedUpdatedAtSchema,
});
export const workflowsContract = {
  list: agId('GET /workflows', 'workflows.read', arr(wfS)),
  create: agId('POST:201 /workflows', 'workflows.write', wfS, { b: wfCreateB, e: C }),
  update: wfW('PATCH', wfS, { b: wfPatchB, e: CS }),
  delete: wfW('DELETE', voidOut, { e: C }),
};

const sk = scope('/skills', { perm: 'skills' });
const skId = scope('/skills/{id}', { p: id, perm: 'skills' });
const sf = S.skillInputSchema.shape;
const skS = S.skillSchema;
const skillPatch = B.stripDefaults(S.skillInputSchema).omit({ slug: true }).partial().extend({
  license: sf.license.nullable(),
  compatibility: sf.compatibility.nullable(),
  metadata: sf.metadata.nullable(),
  expectedUpdatedAt: S.expectedUpdatedAtSchema,
});
const skFileW = scopeA('/skills/{id}/files/{+path}', 'skills.files.write', {
  p: obj({ id: ne, path: S.skillFileInputSchema.shape.path }),
});
const skOut = obj({ skill: skS, warnings: B.strArr });
const skImpB = obj({ skillMd: str.max(S.MARKDOWN_FILE_MAX_CODE_POINTS) });
export const skillsContract = {
  list: sk('GET', 'read', pageOf(S.skillWithAgentCountSchema), {
    q: pq.extend({ status: S.skillStatusSchema.optional() }),
  }),
  create: sk('POST:201', 'create', skS, { b: S.skillInputSchema, e: C }),
  importFile: sk('POST:201 /import', 'import', skOut, { b: skImpB, e: C }),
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

const mktB = S.marketInstallInputSchema;
export const marketContract = {
  list: ep('GET /market/skills', 'market.read', arr(S.marketSkillSchema), {
    q: obj({ view: S.marketViewSchema.optional(), q: str.trim().max(100).optional() }),
  }),
  install: ep('POST:201 /market/skills/install', 'market.install', skOut, { b: mktB, e: C }),
};

const pl = scope('/plugins', { perm: 'plugins' });
const plId = scope('/plugins/{id}', { p: id, perm: 'plugins' });
const plPatch = obj({
  name: ne.max(128).optional(),
  description: str.max(500).optional(),
  version: str.max(64).optional(),
  expectedUpdatedAt: S.expectedUpdatedAtSchema,
});
const natB = obj({ plugin: S.pluginSchema, warnings: B.strArr, reused: bool });
const natOut = z.union([B.statusBody(200, natB), B.statusBody(201, natB)]);
const natListOut = obj({
  installed: arr(S.nativeInstalledPluginSchema.extend({ imported: bool })),
});
const plWithCnt = S.pluginWithAgentCountSchema;
const plInstB = S.nativePluginInstallInputSchema;
const plImpB = S.nativePluginImportInputSchema;
export const pluginsContract = {
  list: pl('GET', 'read', pageOf(plWithCnt), { q: pq }),
  native: pl('GET /native', 'read', natListOut, { empty: true }),
  install: pl('POST:201 /install', 'install', natOut, { b: plInstB, e: C, detailed: true }),
  importNative: pl('POST:201 /native/import', 'import', natOut, {
    b: plImpB,
    e: C,
    detailed: true,
  }),
  get: plId('GET', 'read', plWithCnt),
  update: plId('PATCH', 'update', S.pluginSchema, { b: plPatch, e: CS }),
  delete: plId('DELETE', 'delete', voidOut),
};

const memVer = pageOf(S.memoryChangeSchema);
const polObj = obj({ policy: S.memoryPolicySchema }).strict();
const PMR = 'personal_memory.read';
const PMW = 'personal_memory.write';
const pmWriteOut = S.personalMemorySchema.extend({ changeId: str });
const pmWriteB = S.writePersonalMemoryInputSchema;
export const memoryContract = {
  readPersonal: ep('GET /me/memory', PMR, S.personalMemorySchema),
  writePersonal: ep('PUT /me/memory', PMW, pmWriteOut, { b: pmWriteB, e: C }),
  personalVersions: ep('GET /me/memory/versions', PMR, memVer, { q: pq }),
  agentFileVersions: agMem('GET /versions', 'read', memVer, { q: pq }),
  agentRuleVersions: ag('GET /{id}/rules/{slug}/versions', 'rules.read', memVer, {
    p: slugP,
    q: pq,
  }),
  agentMemoryOverview: agId('GET /memory/overview', 'memory.read', S.agentMemoryOverviewSchema),
  agentMemoryAssembly: agId('GET /memory/assembly', 'memory.read', S.agentMemoryAssemblySchema),
  updateAgentMemoryPolicy: agId('PUT /memory/policy', 'memory.write', polObj, { b: polObj, e: C }),
  rollback: ep('POST /memory/changes/{id}/rollback', PMW, S.memoryChangeSchema, { p: id, e: CS }),
};

const mr = scope('/memory-reviews', { perm: 'personal_memory' });
const mrId = scope('/memory-reviews/{runId}', { p: B.idParam('runId'), perm: 'personal_memory' });
const E_MR = ['AGENT_DISABLED', 'BUDGET_EXCEEDED', 'CONFLICT'] as const;
const mrH = obj({ 'idempotency-key': S.idempotencyKeySchema });
const mrCreateQ = obj({ scope: z.literal('own').optional() });
const mrListQ = pq.extend({ conversationId: B.oId, agentId: B.oId });
const mrDecB = obj({ decision: z.literal('rejected') });
export const memoryReviewsContract = {
  create: mr('POST:202', 'review', obj({ runId: str }), {
    h: mrH,
    q: mrCreateQ,
    b: S.createMemoryReviewInputSchema,
    e: E_MR,
  }),
  list: mr('GET', 'read', pageOf(S.memoryReviewSchema), { q: mrListQ }),
  detail: mrId('GET', 'read', S.memoryReviewSchema),
  apply: mrId('POST /apply', 'write', S.memoryChangeSchema, { e: CS }),
  decide: mrId('PATCH', 'review', S.memoryReviewSchema, { b: mrDecB, e: C }),
};
