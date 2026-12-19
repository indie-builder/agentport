import * as S from '@agentport/shared';
import { z } from 'zod';

import * as B from './base.js';

const {
  arr,
  bool,
  C,
  CS,
  crudA,
  enm,
  ep,
  idObj,
  int,
  ne,
  obj,
  ok,
  pageOf,
  pq,
  res,
  rwA,
  scope,
  scopeA,
  str,
  typeIdObj,
  typeIdParam,
  voidOut,
} = B;

const E_CHAT = [
  'AGENT_DISABLED',
  'BUDGET_EXCEEDED',
  'CONTENT_BLOCKED',
  'CONTENT_APPROVAL_REQUIRED',
  'CONFLICT',
] as const;
const startBody = obj({ ...B.strs('runId conversationId'), attachments: arr(S.messageAttachmentSchema).optional() });
const startOut = z.union([B.statusBody(202, startBody), B.statusBody(204, B.undefOut)]);
const regenOut = B.statusBody(202, obj(B.strs('runId conversationId')));
const uiToolOut = B.statusBodies(202, 200, S.openUiToolResultSchema);
const pathQ = obj({ path: S.outputPathSchema });
const uiStateOut = obj({ version: z.literal(1), blockKey: str });
const uiAppOut = obj({ approvalId: str, ...B.nStrs('approvedAt expiresAt') });
const chatConversationDetailSchema = S.conversationDetailSchema.extend({
  conversation: S.publicConversationSchema.extend({ dataDomainRestricted: bool.default(false) }),
});
const E_RUN_INSTRUCTION = [
  'CONFLICT',
  'IDEMPOTENCY_KEY_CONFLICT',
  'IDEMPOTENCY_IN_PROGRESS',
  'CONTENT_BLOCKED',
  'CONTENT_APPROVAL_REQUIRED',
] as const;
const saveToKnowledgeB = obj({
  baseId: S.typeIdSchema('knowledgeBase'),
  mode: enm('document faq'),
  title: B.trim(300),
  content: str.max(200_000),
  question: B.trim(500).optional(),
  answer: str.max(20_000).optional(),
  folderId: B.nId.optional(),
  sourceConversationId: S.typeIdSchema('conversation').optional(),
  sourceMessageId: S.typeIdSchema('message').optional(),
}).superRefine((v, ctx) => {
  if (v.mode === 'document' && v.content.trim().length === 0)
    ctx.addIssue({ code: 'custom', path: ['content'], message: '正文不能为空' });
  if (v.mode === 'faq') {
    if (!v.question) ctx.addIssue({ code: 'custom', path: ['question'], message: 'FAQ 模式必须填写标准问' });
    if (!v.answer || v.answer.trim().length === 0)
      ctx.addIssue({ code: 'custom', path: ['answer'], message: 'FAQ 模式必须填写答案' });
  }
});
const [cv, cvId] = res('/conversations', { perm: 'conversations', entity: 'conversation' });
const chR = scope('/chat', { perm: 'conversations' });
export const chatContract = {
  startRun: chR('POST:202', 'create', startOut, { b: S.chatRequestSchema, e: E_CHAT, rl: 20, detailed: true }),
  prewarm: chR('POST:202 /prewarm', 'auth', S.chatPrewarmResponseSchema, { b: S.chatPrewarmRequestSchema }),
  regenerate: chR('POST:202 /{conversationId}/regenerate', 'update', regenOut, {
    p: typeIdObj({ conversationId: 'conversation' }),
    e: E_CHAT,
    rl: 20,
    detailed: true,
  }),
  searchConversations: cv('GET /search', 'read', S.conversationSearchResponseSchema, {
    q: S.conversationSearchQuerySchema,
  }),
  conversation: cvId('GET', 'read', chatConversationDetailSchema, { q: pq }),
  renameConversation: cvId('PATCH', 'update', S.publicConversationSchema, { b: S.conversationRenameSchema }),
  deleteConversation: cvId('DELETE', 'delete', B.undefOut, { e: C }),
  cancelRun: ep('POST:202 /chat/{runId}/cancel', 'runs.cancel', ok, { p: typeIdObj({ runId: 'run' }) }),
  addInstruction: chR('POST:201 /{runId}/instructions', 'update', S.externalRunInstructionResultSchema, {
    p: typeIdObj({ runId: 'run' }),
    b: S.externalRunInstructionInputSchema,
    e: E_RUN_INSTRUCTION,
    rl: 30,
  }),
  branchConversation: cvId('POST:201 /branch', 'create', S.conversationBranchSchema, {
    b: obj({ fromMessageId: B.oId }),
    e: C,
  }),
  listConversations: cv('GET', 'read', pageOf(S.conversationSummarySchema), { q: pq.extend({ agentId: B.oId }) }),
  saveOpenuiState: cv('PUT /{conversationId}/messages/{messageId}/openui-state', 'update', uiStateOut, {
    p: typeIdObj({ conversationId: 'conversation', messageId: 'message' }),
    b: obj({ blockKey: ne.max(256), state: B.rec }),
  }),
  callOpenuiTool: chR('POST /{conversationId}/openui/tools/{toolName}', 'update', uiToolOut, {
    p: obj({ conversationId: S.typeIdSchema('conversation'), toolName: ne }),
    b: obj({ args: B.rec.default({}), messageId: ne, blockKey: ne.max(256) }),
    rl: 60,
    detailed: true,
  }),
  approveOpenuiTool: ep('POST /chat/{conversationId}/openui/approvals/{approvalId}/approve', 'runs.approve', uiAppOut, {
    p: typeIdObj({ conversationId: 'conversation', approvalId: 'approval' }),
    e: C,
  }),
  listOutputs: cv('GET /{id}/outputs', 'read', S.outputListSchema, {
    p: typeIdParam('conversation'),
    q: pq.extend({ runId: S.outputOwnerIdSchema.optional() }),
  }),
  output: cv('GET /{id}/outputs/{runId}', 'read', obj({ file: S.outputFileSchema }), {
    p: typeIdObj({ id: 'conversation', runId: 'run' }),
    q: pathQ,
  }),
  saveToKnowledge: ep('POST:202 /chat/save-to-knowledge', 'knowledge.content.manage', obj(B.strs('documentId jobId')), {
    b: saveToKnowledgeB,
    e: ['BUDGET_EXCEEDED', 'CONFLICT'],
  }),
  followUpSuggestions: chR('POST /{conversationId}/suggestions', 'read', obj({ suggestions: B.strArr }), {
    p: typeIdObj({ conversationId: 'conversation' }),
  }),
  exportConversation: chR('GET /{conversationId}/export', 'read', obj(B.strs('filename markdown')), {
    p: typeIdObj({ conversationId: 'conversation' }),
  }),
  pinConversation: chR('PATCH /{conversationId}/pin', 'update', obj({ id: str, pinnedAt: B.nStr }), {
    p: typeIdObj({ conversationId: 'conversation' }),
    b: obj({ pinned: bool }),
  }),
  batchDeleteConversations: chR('POST /conversations/batch-delete', 'delete', obj({ deletedCount: int }), {
    b: obj({ conversationIds: arr(S.typeIdSchema('conversation')).min(1).max(50) }),
    e: C,
  }),
  rewindConversation: chR('POST /{conversationId}/rewind', 'update', obj({ conversationId: str, removedCount: int }), {
    p: typeIdObj({ conversationId: 'conversation' }),
    b: obj({ messageId: S.typeIdSchema('message') }),
    e: C,
  }),
  listSessionSecrets: chR('GET /{conversationId}/secrets', 'read', B.itemsOf(S.sessionSecretItemSchema), {
    p: typeIdObj({ conversationId: 'conversation' }),
  }),
  upsertSessionSecret: chR('PUT /{conversationId}/secrets', 'update', S.sessionSecretItemSchema, {
    p: typeIdObj({ conversationId: 'conversation' }),
    b: S.sessionSecretUpsertInputSchema,
  }),
  deleteSessionSecret: chR('DELETE /{conversationId}/secrets/{key}', 'update', voidOut, {
    p: obj({ conversationId: S.typeIdSchema('conversation'), key: S.userEnvVarKeySchema }),
  }),
};

const ch = scopeA('/channels', 'auth');
const chId = scopeA('/channels/{id}', 'auth', { p: typeIdParam('channel') });
const chRunP = typeIdObj({ id: 'channel', runId: 'run' });
const chRun = scopeA('/channels/{id}/runs/{runId}', 'auth', { p: chRunP });
const chAppP = typeIdObj({ id: 'channel', approvalId: 'approval' });
const chBiz = scopeA('/channels/{id}/members/{businessId}', 'auth', {
  p: obj({ id: S.typeIdSchema('channel'), businessId: ne }),
  e: C,
});
const chAg = scopeA('/channels/{id}/agents/{agentId}', 'auth', {
  p: typeIdObj({ id: 'channel', agentId: 'agent' }),
});
const chApp = scopeA('/channels/{id}/approvals/{approvalId}', 'auth', { p: chAppP, e: C });
const chAppOut = obj({
  ...B.strs('id channelId runId serverId toolName createdAt'),
  ...B.nStrs('serverName approvedAt expiresAt'),
  argumentsSummary: B.rec.nullable(),
});
const chActive = obj({ ...B.strs('runId agentId'), status: S.runStatusSchema, ...B.nStrs('initiatedBy startedAt') });
const chMsg = S.channelMessageSchema;
const qResB = S.publicQuestionResponseSchema;
const qOut = S.publicRunQuestionSchema;
const chAgOut = S.channelAgentBindingSchema;
export const channelsContract = {
  list: ch('GET', pageOf(S.channelListItemSchema), { q: pq }),
  create: ch('POST:201', S.channelSchema, { b: S.channelCreateSchema }),
  detail: chId('GET', S.channelDetailSchema),
  update: chId('PATCH', S.channelSchema, { b: S.channelUpdateSchema }),
  addMember: chId('POST:201 /members', S.channelMemberSchema, { b: S.channelMemberInputSchema, e: C }),
  updateMember: chBiz('PATCH', S.channelMemberSchema, { b: obj({ role: S.channelRoleSchema }) }),
  removeMember: chBiz('DELETE', B.undefOut),
  addAgent: chId('POST:201 /agents', chAgOut, { b: S.channelAgentInputSchema, e: C }),
  updateAgent: chAg('PATCH', chAgOut, { b: S.channelAgentWakeInputSchema }),
  removeAgent: chAg('DELETE', B.undefOut),
  messages: chId('GET /messages', arr(chMsg), { q: S.channelMessagesQuerySchema }),
  postMessage: chId('POST /messages', B.statusBodies(200, 201, chMsg), {
    b: S.channelMessageInputSchema,
    e: C,
    detailed: true,
  }),
  markRead: chId('POST /read', S.channelReadStateSchema, { b: S.channelReadInputSchema }),
  handoff: chId('POST:201 /handoffs', chMsg, { b: S.channelHandoffInputSchema, e: C }),
  activeRuns: chId('GET /runs', B.itemsOf(chActive), { q: obj({ status: z.literal('active').default('active') }) }),
  stopRun: chRun('POST:202 /stop', ok),
  runDetail: chRun('GET', S.runDetailSchema),
  runQuestions: chRun('GET /questions', B.itemsOf(qOut)),
  respondToRunQuestion: chRun('POST /questions/{requestId}/response', qOut, {
    p: chRunP.extend({ requestId: ne.max(256) }),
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

const runP = typeIdParam('run');
const rn = scope('/runs/{id}', { p: runP, perm: 'runs' });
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
const appIdB = idObj('approvalId');
export const runsContract = {
  list: ep('GET /runs', 'runs.read', pageOf(S.runListItemSchema), { q: runQ }),
  detail: rn('GET', 'read', S.runDetailSchema),
  feedback: rn('GET /feedback', 'read', S.runFeedbackListSchema),
  submitFeedback: rn('POST:201 /feedback', 'feedback', S.runFeedbackSchema, { b: S.submitRunFeedbackSchema, e: C }),
  approvals: rn('GET /approvals', 'read', B.itemsOf(runAppItem)),
  approve: rn('POST /approve', 'approve', obj({ ...B.strs('serverId toolName approvedAt'), waiting: bool }), {
    b: appIdB,
    e: C,
  }),
  deny: rn('POST /deny', 'approve', obj({ ...B.strs('serverId toolName deniedAt'), waiting: bool }), {
    b: appIdB,
    e: C,
  }),
  skillDraft: ep('POST:201 /runs/{id}/skill-draft', 'skills.create', S.skillSchema, { p: runP, e: C }),
  questions: rn('GET /questions', 'read', B.itemsOf(qOut)),
  respondToQuestion: rn('POST /questions/{requestId}/response', 'questions.answer', qOut, {
    p: runP.extend({ requestId: ne.max(256) }),
    b: qResB,
    e: C,
  }),
};

const ev = rwA('/eval', 'eval');
const [evR, evM] = ev;
const evCaseOut = obj({
  ...B.strs('id agentId name prompt expectation createdBy'),
  judgeMode: S.evalJudgeModeSchema,
  expectedTools: S.evalToolNamesSchema.nullable(),
  forbiddenTools: S.evalToolNamesSchema.nullable(),
  createdAt: z.iso.datetime(),
});
export const evalCaseExportQuerySchema = idObj('agentId');
const fromRunB = obj({
  runId: ne,
  name: B.trim(128).optional(),
  expectation: B.trim(5000),
  judgeMode: S.evalJudgeModeSchema.default('contains'),
  confirmed: z.literal(true),
  feedbackId: ne.max(200).optional(),
});
const createCaseB = S.evalCaseFieldsSchema.extend({ agentId: ne });
const patchCaseB = B.stripDefaults(S.evalCaseFieldsSchema).partial();
const sampleCand = obj(B.strs('runId conversationId title prompt endedAt'));
const E_EIP = ['EVAL_RUN_IN_PROGRESS'] as const;
const evRunP = typeIdParam('evalRun');
export const evalContract = {
  cases: {
    ...crudA(ev, '/cases', evCaseOut, createCaseB, patchCaseB, { q: S.evalRunListQuerySchema, entity: 'evalCase' }),
    import: evM('POST:201 /cases/import', S.evalDatasetImportResultSchema, {
      b: obj({ agentId: ne, dataset: S.evalDatasetSchema }),
    }),
    fromRun: evM('POST:201 /cases/from-run', evCaseOut, { b: fromRunB, e: C }),
    sampleCandidates: evR('GET /cases/sample-candidates', arr(sampleCand), {
      q: obj({ agentId: ne, limit: B.cInt(1, 50, 10) }),
    }),
  },
  runs: {
    list: evR('GET /runs', S.evalRunPageSchema, { q: S.evalRunListQuerySchema }),
    create: ep('POST:202 /eval/runs', 'eval.execute', S.evalRunJobSchema, {
      b: obj({ agentId: ne, target: enm('published draft').default('published') }),
      e: E_EIP,
      rl: 10,
    }),
    cancel: evM('POST:202 /runs/{id}/cancel', ok, { p: evRunP }),
    compare: evR('GET /runs/{id}/compare', S.evalComparisonSchema, { p: evRunP, q: idObj('head'), e: E_EIP }),
    detail: evR('GET /runs/{id}', S.evalRunDetailSchema, { p: evRunP }),
  },
};

const E_AD = ['AGENT_DISABLED'] as const;
const [sv, svId] = res('/servers', { e: E_AD, perm: 'servers', entity: 'server' });
const svR = scopeA('', 'servers.read', { e: E_AD });
const svT = scopeA('/servers/{id}/tools', 'servers.tools.manage', { p: typeIdParam('server'), e: E_AD });
const editKind = S.serverKindSchema.extract(['stdio', 'http', 'generated']);
const toolP = typeIdObj({ id: 'server', toolId: 'tool' });
const srvPatch = B.stripDefaults(S.stdioServerSchema)
  .omit({ kind: true })
  .extend({
    kind: editKind,
    url: S.httpServerSchema.shape.url,
    baseUrl: S.generatedServerSchema.shape.baseUrl,
    headers: S.httpServerSchema.shape.headers.unwrap(),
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
const prevOut = obj({ tools: arr(S.apiToolInputSchema), warnings: B.strArr, total: int });
const invokeOut = obj({ ok: bool, ...B.oStrs('text error'), isError: bool.optional(), durationMs: int });
const specB = obj({ spec: ne.max(5_000_000) });
const srvS = S.serverSchema;
export const serversContract = {
  list: svR('GET /servers', pageOf(srvS), { q: pq }),
  catalog: svR('GET /connector-catalog', S.connectorCatalogSchema),
  create: sv('POST:201', 'create', srvS, { b: S.serverInputSchema, e: C }),
  importFile: sv('POST:201 /import-file', 'import', srvImpOut, { b: obj({ mcpJson: str.max(1_048_576) }), e: C }),
  get: svId('GET', 'read', srvS),
  token: svId('GET /token', 'tokens.read', obj(B.strs('maskedToken endpoint'))),
  rotateToken: svId('POST /rotate-token', 'tokens.rotate', obj(B.strs('token endpoint'))),
  update: svId('PATCH', 'update', srvS, { b: srvPatch, e: CS }),
  delete: svId('DELETE', 'delete', voidOut),
  impact: svId('GET /impact', 'delete', srvImpactOut),
  test: svId('POST /test', 'test', S.serverTestResultSchema, {
    b: z.strictObject({ runtimeEnvironmentId: B.nId.optional() }).nullish(),
    rl: 20,
  }),
  tools: {
    list: svId('GET /tools', 'read', arr(S.apiToolSchema)),
    create: svT('POST:201', S.apiToolSchema, { b: S.apiToolInputSchema, e: C }),
    previewOpenApi: svT('POST /import-openapi/preview', prevOut, { b: specB }),
    importOpenApi: svT('POST:201 /import-openapi', obj({ created: arr(S.apiToolSchema), warnings: B.strArr }), {
      b: specB.extend({ selectedNames: B.strArr.optional() }),
      e: C,
    }),
    batchSetEnabled: svT('POST /batch-enabled', obj({ updated: int }), {
      b: obj({ toolIds: arr(ne).min(1).max(200), enabled: bool }),
    }),
    testInvoke: svT('POST /{toolId}/test-invoke', invokeOut, { p: toolP, b: obj({ args: B.rec.default({}) }), rl: 20 }),
    update: svT('PATCH /{toolId}', S.apiToolSchema, { p: toolP, b: toolPatch, e: C }),
    delete: svT('DELETE /{toolId}', voidOut, { p: toolP }),
  },
};

const [dd, ddId] = res('/data-domains', { perm: 'data_domains', entity: 'dataDomain' });
const ddIdentP = typeIdParam('dataDomain').extend({ businessId: S.businessIdSchema });
const ddVerP = typeIdObj({ id: 'dataDomain', versionId: 'dataDomainVersion' });
const propP = typeIdObj({ id: 'dataDomain', proposalId: 'dataDomainEnrichmentProposal' });
const ddAppP = obj({ id: S.typeIdSchema('dataDomain'), approvalId: ne });
const ddVer = scope('/data-domains/{id}/versions/{versionId}', { p: ddVerP, perm: 'data_domains' });
const ddProp = scope('/data-domains/{id}/proposals/{proposalId}', { p: propP, perm: 'data_domains' });
const ddS = S.dataDomainSchema;
const ddVerS = S.dataDomainVersionSchema;
const ddPropS = S.dataDomainEnrichmentProposalSchema;
const ddIdS = S.dataDomainIdentitySchema;
const ddConnOut = S.dataDomainConnectionTestResultSchema;
export const dataDomainsContract = {
  list: dd('GET', 'read', S.dataDomainListSchema, { q: S.dataDomainListQuerySchema }),
  create: dd('POST:201', 'create', ddS, { b: S.dataDomainInputSchema, e: C }),
  testConnection: dd('POST /test-connection', 'create', ddConnOut, {
    b: S.dataDomainConnectionTestInputSchema,
    rl: 20,
  }),
  testSavedConnection: ddId('POST /test-connection', 'build', ddConnOut, { rl: 20 }),
  detail: ddId('GET', 'read', ddS),
  update: ddId('PATCH', 'update', ddS, { b: S.dataDomainPatchSchema, e: C }),
  remove: ddId('DELETE', 'delete', voidOut, { e: C }),
  versions: ddId('GET /versions', 'read', arr(ddVerS)),
  versionDetail: ddVer('GET', 'read', S.dataDomainVersionDetailSchema),
  createVersion: ddId('POST:202 /versions', 'build', ddVerS, { b: S.dataDomainVersionInputSchema, rl: 20 }),
  generateMdl: ddId('POST:202 /generate-mdl', 'build', ddVerS, { rl: 10 }),
  rebuildVersion: ddVer('POST:202 /rebuild', 'build', ddVerS, { e: C, rl: 20 }),
  dryPlan: ddVer('POST /dry-plan', 'read', S.dataDomainDryPlanResultSchema, {
    b: S.dataDomainDryPlanInputSchema,
    e: C,
    rl: 30,
  }),
  previewQuery: ddVer('POST /preview-query', 'build', S.dataDomainPreviewQueryResultSchema, {
    b: S.dataDomainPreviewQueryInputSchema,
    e: C,
    rl: 30,
  }),
  publish: ddId('PUT /online-version', 'publish', ddS, { b: S.dataDomainOnlineVersionInputSchema, e: C }),
  identities: ddId('GET /identities', 'read', arr(ddIdS)),
  queryLogs: ddId('GET /query-logs', 'read', S.dataDomainQueryLogListSchema, {
    q: S.dataDomainQueryLogListQuerySchema,
  }),
  approvals: ddId('GET /approvals', 'read', S.dataDomainQueryApprovalListSchema, {
    q: S.dataDomainQueryApprovalListQuerySchema,
  }),
  decideApproval: ddId('POST /approvals/{approvalId}/decision', 'update', S.dataDomainQueryApprovalSchema, {
    p: ddAppP,
    b: S.dataDomainApprovalDecisionSchema,
    e: C,
  }),
  upsertIdentity: ddId('PUT /identities/{businessId}', 'update', ddIdS, {
    p: ddIdentP,
    b: S.dataDomainIdentityInputSchema,
  }),
  removeIdentity: ddId('DELETE /identities/{businessId}', 'update', voidOut, { p: ddIdentP }),
  enrich: ddId('POST:202 /enrich', 'build', ddPropS, { b: S.dataDomainEnrichInputSchema, e: C, rl: 10 }),
  proposals: ddId('GET /proposals', 'read', arr(ddPropS)),
  proposalDetail: ddProp('GET', 'read', S.dataDomainEnrichmentProposalDetailSchema),
  decideProposal: ddProp('POST /decision', 'build', S.dataDomainProposalDecisionResultSchema, {
    b: S.dataDomainProposalDecisionSchema,
    e: C,
  }),
};

const [re, reId] = res('/runtime-environments', { perm: 'runtime_environments', entity: 'runtimeEnvironment' });
const reS = S.runtimeEnvironmentSchema;
const reVerS = S.runtimeEnvironmentVersionSchema;
export const runtimeEnvironmentsContract = {
  list: re('GET', 'read', pageOf(reS), { q: pq }),
  create: re('POST:201', 'create', reS, { b: S.runtimeEnvironmentInputSchema, e: C }),
  detail: reId('GET', 'read', reS),
  update: reId('PATCH', 'update', reS, { b: S.runtimeEnvironmentPatchSchema, e: C }),
  remove: reId('DELETE', 'delete', voidOut, { e: C }),
  versions: reId('GET /versions', 'read', arr(S.runtimeEnvironmentVersionSummarySchema)),
  build: reId('POST:202 /versions', 'build', reVerS),
  versionDetail: reId('GET /versions/{versionId}', 'read', reVerS, {
    p: typeIdObj({ id: 'runtimeEnvironment', versionId: 'runtimeEnvironmentVersion' }),
  }),
  publish: reId('PUT /online-version', 'publish', reS, { b: S.runtimeEnvironmentOnlineVersionInputSchema, e: C }),
};
