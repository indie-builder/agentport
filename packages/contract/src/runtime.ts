import * as S from '@agentport/shared';
import { z } from 'zod';

import * as B from './base.js';

const { arr, bool, C, CS, enm, ep, id, int, ne, obj, ok, pageOf, pq, scope, scopeA, str, voidOut } = B;

const E_CHAT = [
  'AGENT_DISABLED',
  'BUDGET_EXCEEDED',
  'CONTENT_BLOCKED',
  'CONTENT_APPROVAL_REQUIRED',
  'CONFLICT',
] as const;
const startBody = obj({
  ...B.strs('runId conversationId'),
  attachments: arr(S.messageAttachmentSchema).optional(),
});
const startOut = z.union([B.statusBody(202, startBody), B.statusBody(204, B.undefOut)]);
const regenOut = B.statusBody(202, obj(B.strs('runId conversationId')));
const uiToolOut = z.union([B.statusBody(202, S.openUiToolResultSchema), B.statusBody(200, S.openUiToolResultSchema)]);
const uiStateP = obj({ conversationId: ne, messageId: ne });
const uiStateB = obj({ blockKey: ne.max(256), state: B.rec });
const uiStateOut = obj({ version: z.literal(1), blockKey: str });
const uiToolP = obj({ conversationId: ne, toolName: ne });
const uiToolB = obj({ args: B.rec.default({}), messageId: ne, blockKey: ne.max(256) });
const uiAppP = obj({ conversationId: ne, approvalId: ne });
const uiAppOut = obj({ approvalId: str, ...B.nStrs('approvedAt expiresAt') });
const ownerP = obj({ id: S.outputOwnerIdSchema });
const outP = obj({ id: S.outputOwnerIdSchema, runId: S.outputOwnerIdSchema });
const outListQ = pq.extend({ runId: S.outputOwnerIdSchema.optional() });
const pathQ = obj({ path: S.outputPathSchema });
const cv = scope('/conversations', { perm: 'conversations' });
const cvId = scope('/conversations/{id}', { p: id, perm: 'conversations' });
const chR = scope('/chat', { perm: 'conversations' });
const cvSrchQ = S.conversationSearchQuerySchema;
const cvRenB = S.conversationRenameSchema;
const brB = obj({ fromMessageId: B.oId });
const convP = B.idParam('conversationId');
export const chatContract = {
  startRun: chR('POST:202', 'create', startOut, {
    b: S.chatRequestSchema,
    e: E_CHAT,
    rl: 20,
    detailed: true,
  }),
  regenerate: chR('POST:202 /{conversationId}/regenerate', 'update', regenOut, {
    p: convP,
    e: E_CHAT,
    rl: 20,
    detailed: true,
  }),
  searchConversations: cv('GET /search', 'read', S.conversationSearchResponseSchema, {
    q: cvSrchQ,
  }),
  conversation: cvId('GET', 'read', S.conversationDetailSchema, { q: pq }),
  renameConversation: cvId('PATCH', 'update', S.publicConversationSchema, { b: cvRenB }),
  deleteConversation: cvId('DELETE', 'delete', B.undefOut, { e: C }),
  cancelRun: ep('POST:202 /chat/{runId}/cancel', 'runs.cancel', ok, { p: B.idParam('runId') }),
  branchConversation: cvId('POST:201 /branch', 'create', S.conversationBranchSchema, {
    b: brB,
    e: C,
  }),
  listConversations: cv('GET', 'read', pageOf(S.conversationSummarySchema), {
    q: pq.extend({ agentId: B.oId }),
  }),
  saveOpenuiState: cv('PUT /{conversationId}/messages/{messageId}/openui-state', 'update', uiStateOut, {
    p: uiStateP,
    b: uiStateB,
  }),
  callOpenuiTool: chR('POST /{conversationId}/openui/tools/{toolName}', 'update', uiToolOut, {
    p: uiToolP,
    b: uiToolB,
    rl: 60,
    detailed: true,
  }),
  approveOpenuiTool: ep('POST /chat/{conversationId}/openui/approvals/{approvalId}/approve', 'runs.approve', uiAppOut, {
    p: uiAppP,
    e: C,
  }),
  listOutputs: cv('GET /{id}/outputs', 'read', S.outputListSchema, { p: ownerP, q: outListQ }),
  output: cv('GET /{id}/outputs/{runId}', 'read', obj({ file: S.outputFileSchema }), {
    p: outP,
    q: pathQ,
  }),
};

const ch = scopeA('/channels', 'auth');
const chId = scopeA('/channels/{id}', 'auth', { p: id });
const chRunP = B.idPair('runId');
const chRun = scopeA('/channels/{id}/runs/{runId}', 'auth', { p: chRunP });
const chAppP = B.idPair('approvalId');
const chBiz = scopeA('/channels/{id}/members/{businessId}', 'auth', {
  p: B.idPair('businessId'),
  e: C,
});
const chAg = scopeA('/channels/{id}/agents/{agentId}', 'auth', { p: B.idPair('agentId') });
const chApp = scopeA('/channels/{id}/approvals/{approvalId}', 'auth', { p: chAppP, e: C });
const chAppOut = obj({
  ...B.strs('id channelId runId serverId toolName createdAt'),
  ...B.nStrs('serverName approvedAt expiresAt'),
  argumentsSummary: B.rec.nullable(),
});
const chActive = obj({
  ...B.strs('runId agentId'),
  status: S.runStatusSchema,
  ...B.nStrs('initiatedBy startedAt'),
});
const chMsg = S.channelMessageSchema;
const postMsgOut = z.union([B.statusBody(200, chMsg), B.statusBody(201, chMsg)]);
const chReqP = chRunP.extend({ requestId: ne.max(256) });
const qResB = S.publicQuestionResponseSchema;
const qOut = S.publicRunQuestionSchema;
const chAgOut = S.channelAgentBindingSchema;
const chMemB = S.channelMemberInputSchema;
const chMsgB = S.channelMessageInputSchema;
export const channelsContract = {
  list: ch('GET', pageOf(S.channelListItemSchema), { q: pq }),
  create: ch('POST:201', S.channelSchema, { b: S.channelCreateSchema }),
  detail: chId('GET', S.channelDetailSchema),
  update: chId('PATCH', S.channelSchema, { b: S.channelUpdateSchema }),
  addMember: chId('POST:201 /members', S.channelMemberSchema, { b: chMemB, e: C }),
  updateMember: chBiz('PATCH', S.channelMemberSchema, { b: obj({ role: S.channelRoleSchema }) }),
  removeMember: chBiz('DELETE', B.undefOut),
  addAgent: chId('POST:201 /agents', chAgOut, { b: S.channelAgentInputSchema, e: C }),
  updateAgent: chAg('PATCH', chAgOut, { b: S.channelAgentWakeInputSchema }),
  removeAgent: chAg('DELETE', B.undefOut),
  messages: chId('GET /messages', arr(chMsg), { q: S.channelMessagesQuerySchema }),
  postMessage: chId('POST /messages', postMsgOut, { b: chMsgB, e: C, detailed: true }),
  markRead: chId('POST /read', S.channelReadStateSchema, { b: S.channelReadInputSchema }),
  handoff: chId('POST:201 /handoffs', chMsg, { b: S.channelHandoffInputSchema, e: C }),
  activeRuns: chId('GET /runs', B.itemsOf(chActive), {
    q: obj({ status: z.literal('active').default('active') }),
  }),
  stopRun: chRun('POST:202 /stop', ok),
  runDetail: chRun('GET', S.runDetailSchema),
  runQuestions: chRun('GET /questions', B.itemsOf(qOut)),
  respondToRunQuestion: chRun('POST /questions/{requestId}/response', qOut, {
    p: chReqP,
    b: qResB,
    e: C,
  }),
  runOutputs: chRun('GET /outputs', S.outputListSchema, { q: pq }),
  runOutputContent: chRun('GET /outputs/content', S.outputContentSchema, { q: pathQ }),
  disconnectAgent: chAg('POST /disconnect', B.undefOut),
  close: chId('POST /close', obj(B.strs('id archivedAt'))),
  approvals: chId('GET /approvals', B.itemsOf(chAppOut)),
  approve: chApp('POST /approve', chAppOut),
  deny: chApp('POST /deny', chAppOut),
};

const rn = scope('/runs/{id}', { p: id, perm: 'runs' });
const runQ = pq.extend({
  agentId: B.oId,
  status: S.runStatusSchema.optional(),
  trigger: S.runTriggerSchema.optional(),
  since: z.iso.datetime().optional(),
});
const runAppItem = obj({
  ...B.strs('id serverId toolName createdAt'),
  ...B.nStrs('serverName approvedAt deniedAt expiresAt'),
  waiting: bool,
});
const appIdB = obj({ approvalId: ne });
const appOut = obj({ ...B.strs('serverId toolName approvedAt'), waiting: bool });
const denyOut = obj({ ...B.strs('serverId toolName deniedAt'), waiting: bool });
const runReqP = id.extend({ requestId: ne.max(256) });
const runFbB = S.submitRunFeedbackSchema;
export const runsContract = {
  list: ep('GET /runs', 'runs.read', pageOf(S.runListItemSchema), { q: runQ }),
  detail: rn('GET', 'read', S.runDetailSchema),
  feedback: rn('GET /feedback', 'read', S.runFeedbackListSchema),
  submitFeedback: rn('POST:201 /feedback', 'feedback', S.runFeedbackSchema, { b: runFbB, e: C }),
  approvals: rn('GET /approvals', 'read', B.itemsOf(runAppItem)),
  approve: rn('POST /approve', 'approve', appOut, { b: appIdB, e: C }),
  deny: rn('POST /deny', 'approve', denyOut, { b: appIdB, e: C }),
  skillDraft: ep('POST:201 /runs/{id}/skill-draft', 'skills.create', S.skillSchema, {
    p: id,
    e: C,
  }),
  questions: rn('GET /questions', 'read', B.itemsOf(qOut)),
  respondToQuestion: rn('POST /questions/{requestId}/response', 'questions.answer', qOut, {
    p: runReqP,
    b: qResB,
    e: C,
  }),
};

const evR = scopeA('/eval', 'eval.read');
const evM = scopeA('/eval', 'eval.manage');
const evCaseOut = obj({
  ...B.strs('id agentId name prompt expectation createdBy'),
  judgeMode: S.evalJudgeModeSchema,
  expectedTools: S.evalToolNamesSchema.nullable(),
  forbiddenTools: S.evalToolNamesSchema.nullable(),
  createdAt: z.iso.datetime(),
});
export const evalCaseExportQuerySchema = obj({ agentId: ne });
const createCaseB = S.evalCaseFieldsSchema.extend({ agentId: ne });
const patchCaseB = B.stripDefaults(S.evalCaseFieldsSchema).partial();
const evImpB = obj({ agentId: ne, dataset: S.evalDatasetSchema });
const fromRunB = obj({
  runId: ne,
  name: B.trim(128).optional(),
  expectation: B.trim(5000),
  judgeMode: S.evalJudgeModeSchema.default('contains'),
  confirmed: z.literal(true),
  feedbackId: ne.max(200).optional(),
});
const sampleCand = obj(B.strs('runId conversationId title prompt endedAt'));
const runCreateB = obj({ agentId: ne, target: enm('published draft').default('published') });
const E_EIP = ['EVAL_RUN_IN_PROGRESS'] as const;
const headQ = obj({ head: ne });
export const evalContract = {
  cases: {
    list: evR('GET /cases', pageOf(evCaseOut), { q: pq.extend({ agentId: B.oId }) }),
    create: evM('POST:201 /cases', evCaseOut, { b: createCaseB }),
    update: evM('PATCH /cases/{id}', evCaseOut, { p: id, b: patchCaseB }),
    remove: evM('DELETE /cases/{id}', voidOut, { p: id }),
    import: evM('POST:201 /cases/import', S.evalDatasetImportResultSchema, { b: evImpB }),
    fromRun: evM('POST:201 /cases/from-run', evCaseOut, { b: fromRunB, e: C }),
    sampleCandidates: evR('GET /cases/sample-candidates', arr(sampleCand), {
      q: obj({ agentId: ne, limit: B.cInt(1, 50, 10) }),
    }),
  },
  runs: {
    list: evR('GET /runs', S.evalRunPageSchema, { q: S.evalRunListQuerySchema }),
    create: ep('POST:202 /eval/runs', 'eval.execute', obj({ evalRunId: str }), {
      b: runCreateB,
      e: E_EIP,
      rl: 10,
    }),
    cancel: evM('POST:202 /runs/{id}/cancel', ok, { p: id }),
    compare: evR('GET /runs/{id}/compare', S.evalComparisonSchema, { p: id, q: headQ, e: E_EIP }),
    detail: evR('GET /runs/{id}', S.evalRunDetailSchema, { p: id }),
  },
};

const E_AD = ['AGENT_DISABLED'] as const;
const sv = scope('/servers', { e: E_AD, perm: 'servers' });
const svId = scope('/servers/{id}', { p: id, e: E_AD, perm: 'servers' });
const svR = scopeA('', 'servers.read', { e: E_AD });
const svT = scopeA('/servers/{id}/tools', 'servers.tools.manage', { p: id, e: E_AD });
const editKind = S.serverKindSchema.extract(['stdio', 'http', 'generated']);
const toolP = B.idPair('toolId');
const srvPatch = B.stripDefaults(S.stdioServerSchema)
  .omit({ kind: true })
  .extend({
    kind: editKind,
    url: S.httpServerSchema.shape.url,
    baseUrl: S.generatedServerSchema.shape.baseUrl,
    headers: S.httpServerSchema.shape.headers.removeDefault(),
  })
  .partial()
  .extend({ expectedUpdatedAt: S.expectedUpdatedAtSchema });
const toolPatch = B.stripDefaults(S.apiToolInputSchema)
  .partial()
  .extend({ enabled: bool.optional() })
  .refine((v) => Object.keys(v).length > 0, { message: '至少需要修改一项' });
const srvImpOut = obj({
  servers: arr(obj({ ...B.strs('id name'), kind: editKind, secretKeys: B.strArr })),
  warnings: B.strArr,
});
const srvImpactOut = obj({
  agents: arr(obj(B.strs('id name'))),
  hiddenCount: int.nonnegative(),
  toolCount: int.nonnegative(),
});
const invokeOut = obj({
  ok: bool,
  ...B.oStrs('text error'),
  isError: bool.optional(),
  durationMs: int,
});
const testB = obj({ runtimeEnvironmentId: B.nId.optional() }).strict().nullish();
const prevOut = obj({ tools: arr(S.apiToolInputSchema), warnings: B.strArr, total: int });
const impApiOut = obj({ created: arr(S.apiToolSchema), warnings: B.strArr });
const specB = obj({ spec: ne.max(5_000_000) });
const impApiB = specB.extend({ selectedNames: B.strArr.optional() });
const mcpB = obj({ mcpJson: str.max(1_048_576) });
const invB = obj({ args: B.rec.default({}) });
const srvS = S.serverSchema;
export const serversContract = {
  list: svR('GET /servers', pageOf(srvS), { q: pq }),
  catalog: svR('GET /connector-catalog', S.connectorCatalogSchema),
  create: sv('POST:201', 'create', srvS, { b: S.serverInputSchema, e: C }),
  importFile: sv('POST:201 /import-file', 'import', srvImpOut, { b: mcpB, e: C }),
  get: svId('GET', 'read', srvS),
  token: svId('GET /token', 'tokens.read', obj(B.strs('maskedToken endpoint'))),
  rotateToken: svId('POST /rotate-token', 'tokens.rotate', obj(B.strs('token endpoint'))),
  update: svId('PATCH', 'update', srvS, { b: srvPatch, e: CS }),
  delete: svId('DELETE', 'delete', voidOut),
  impact: svId('GET /impact', 'delete', srvImpactOut),
  test: svId('POST /test', 'test', S.serverTestResultSchema, { b: testB, rl: 20 }),
  tools: {
    list: svId('GET /tools', 'read', arr(S.apiToolSchema)),
    create: svT('POST:201', S.apiToolSchema, { b: S.apiToolInputSchema, e: C }),
    previewOpenApi: svT('POST /import-openapi/preview', prevOut, { b: specB }),
    importOpenApi: svT('POST:201 /import-openapi', impApiOut, { b: impApiB, e: C }),
    batchSetEnabled: svT('POST /batch-enabled', obj({ updated: int }), {
      b: obj({ toolIds: arr(ne).min(1).max(200), enabled: bool }),
    }),
    testInvoke: svT('POST /{toolId}/test-invoke', invokeOut, { p: toolP, b: invB, rl: 20 }),
    update: svT('PATCH /{toolId}', S.apiToolSchema, { p: toolP, b: toolPatch, e: C }),
    delete: svT('DELETE /{toolId}', voidOut, { p: toolP }),
  },
};

const dd = scope('/data-domains', { perm: 'data_domains' });
const ddId = scope('/data-domains/{id}', { p: id, perm: 'data_domains' });
const ddIdentP = id.extend({ businessId: S.businessIdSchema });
const verP = B.idPair('versionId');
const propP = B.idPair('proposalId');
const ddS = S.dataDomainSchema;
const ddVerS = S.dataDomainVersionSchema;
const ddPropS = S.dataDomainEnrichmentProposalSchema;
const ddIdS = S.dataDomainIdentitySchema;
const ddConnOut = S.dataDomainConnectionTestResultSchema;
const ddConnB = S.dataDomainConnectionTestInputSchema;
const ddOnB = S.dataDomainOnlineVersionInputSchema;
const ddLogQ = S.dataDomainQueryLogListQuerySchema;
const ddAppQ = S.dataDomainQueryApprovalListQuerySchema;
const ddAppOut = S.dataDomainQueryApprovalSchema;
const ddAppDecB = S.dataDomainApprovalDecisionSchema;
const ddIdB = S.dataDomainIdentityInputSchema;
const ddPropDet = S.dataDomainEnrichmentProposalDetailSchema;
const ddPropDecOut = S.dataDomainProposalDecisionResultSchema;
const ddPropDecB = S.dataDomainProposalDecisionSchema;
const ddVerDet = S.dataDomainVersionDetailSchema;
export const dataDomainsContract = {
  list: dd('GET', 'read', S.dataDomainListSchema, { q: S.dataDomainListQuerySchema }),
  create: dd('POST:201', 'create', ddS, { b: S.dataDomainInputSchema, e: C }),
  testConnection: dd('POST /test-connection', 'create', ddConnOut, { b: ddConnB, rl: 20 }),
  testSavedConnection: ddId('POST /test-connection', 'build', ddConnOut, { rl: 20 }),
  detail: ddId('GET', 'read', ddS),
  update: ddId('PATCH', 'update', ddS, { b: S.dataDomainPatchSchema, e: C }),
  remove: ddId('DELETE', 'delete', voidOut, { e: C }),
  versions: ddId('GET /versions', 'read', arr(ddVerS)),
  versionDetail: ddId('GET /versions/{versionId}', 'read', ddVerDet, { p: verP }),
  createVersion: ddId('POST:202 /versions', 'build', ddVerS, { b: S.dataDomainVersionInputSchema, rl: 20 }),
  generateMdl: ddId('POST:202 /generate-mdl', 'build', ddVerS, { rl: 10 }),
  rebuildVersion: ddId('POST:202 /versions/{versionId}/rebuild', 'build', ddVerS, { p: verP, e: C, rl: 20 }),
  dryPlan: ddId('POST /versions/{versionId}/dry-plan', 'read', S.dataDomainDryPlanResultSchema, {
    p: verP,
    b: S.dataDomainDryPlanInputSchema,
    e: C,
    rl: 30,
  }),
  previewQuery: ddId('POST /versions/{versionId}/preview-query', 'build', S.dataDomainPreviewQueryResultSchema, {
    p: verP,
    b: S.dataDomainPreviewQueryInputSchema,
    e: C,
    rl: 30,
  }),
  publish: ddId('PUT /online-version', 'publish', ddS, { b: ddOnB, e: C }),
  identities: ddId('GET /identities', 'read', arr(ddIdS)),
  queryLogs: ddId('GET /query-logs', 'read', S.dataDomainQueryLogListSchema, { q: ddLogQ }),
  approvals: ddId('GET /approvals', 'read', S.dataDomainQueryApprovalListSchema, { q: ddAppQ }),
  decideApproval: ddId('POST /approvals/{approvalId}/decision', 'update', ddAppOut, {
    p: chAppP,
    b: ddAppDecB,
    e: C,
  }),
  upsertIdentity: ddId('PUT /identities/{businessId}', 'update', ddIdS, { p: ddIdentP, b: ddIdB }),
  removeIdentity: ddId('DELETE /identities/{businessId}', 'update', voidOut, { p: ddIdentP }),
  enrich: ddId('POST:202 /enrich', 'build', ddPropS, { b: S.dataDomainEnrichInputSchema, e: C, rl: 10 }),
  proposals: ddId('GET /proposals', 'read', arr(ddPropS)),
  proposalDetail: ddId('GET /proposals/{proposalId}', 'read', ddPropDet, { p: propP }),
  decideProposal: ddId('POST /proposals/{proposalId}/decision', 'build', ddPropDecOut, {
    p: propP,
    b: ddPropDecB,
    e: C,
  }),
};

const re = scope('/runtime-environments', { perm: 'runtime_environments' });
const reId = scope('/runtime-environments/{id}', { p: id, perm: 'runtime_environments' });
const reS = S.runtimeEnvironmentSchema;
const reVerS = S.runtimeEnvironmentVersionSchema;
const reOnB = S.runtimeEnvironmentOnlineVersionInputSchema;
export const runtimeEnvironmentsContract = {
  list: re('GET', 'read', pageOf(reS), { q: pq }),
  create: re('POST:201', 'create', reS, { b: S.runtimeEnvironmentInputSchema, e: C }),
  detail: reId('GET', 'read', reS),
  update: reId('PATCH', 'update', reS, { b: S.runtimeEnvironmentPatchSchema, e: C }),
  remove: reId('DELETE', 'delete', voidOut, { e: C }),
  versions: reId('GET /versions', 'read', arr(S.runtimeEnvironmentVersionSummarySchema)),
  build: reId('POST:202 /versions', 'build', reVerS),
  versionDetail: reId('GET /versions/{versionId}', 'read', reVerS, { p: verP }),
  publish: reId('PUT /online-version', 'publish', reS, { b: reOnB, e: C }),
};
