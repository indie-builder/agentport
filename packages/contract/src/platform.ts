import * as S from '@agentport/shared';
import { z } from 'zod';

import * as B from './base.js';

const { arr, C, cInt, ep, id, int, ne, nStr, obj, ok, pageOf, pq, scopeA, str, voidOut } = B;

export const loginBodySchema = obj({
  username: z.string({ error: '请输入用户名' }).min(1, '请输入用户名').max(128, '用户名不能超过 128 个字符'),
  password: z.string({ error: '请输入密码' }).min(1, '请输入密码').max(128, '密码不能超过 128 个字符'),
});

const bizP = obj({ businessId: S.businessIdSchema });
const shortIdP = obj({ id: ne.max(200) });
const accR = scopeA('/accounts', 'accounts.read');
const accM = scopeA('/accounts', 'accounts.manage');
const accMB = scopeA('/accounts/{businessId}', 'accounts.manage', { p: bizP });
const roleR = scopeA('', 'roles.read');
const roleM = scopeA('', 'roles.manage');
const accQ = S.listQuerySchema.extend({ status: S.accountStatusSchema.optional(), roleId: B.oId });
const accStatB = obj({ status: S.accountStatusSchema }).strict();
const permItem = obj({
  id: S.permissionIdSchema,
  label: str,
  treePath: B.strArr,
  scopes: arr(S.accessScopeSchema),
});
const permsOut = obj({
  permissions: arr(permItem),
  scopes: arr(obj({ id: S.accessScopeSchema, label: str })),
});
const profB = S.updatePersonalProfileInputSchema;
const pub = (reason: string) => ({ kind: 'public', reason }) as const;
export const authNativeContract = {
  login: ep('POST /auth/login', pub('login'), ok, { b: loginBodySchema, rl: 10 }),
  logout: ep('POST /auth/logout', pub('logout'), ok),
};
export const authContract = {
  me: ep('GET /auth/me', pub('auth status'), S.authMeSchema),
  changePassword: ep('POST /auth/change-password', 'auth', ok, { b: S.changeOwnPasswordSchema }),
  profile: ep('PATCH /me/profile', 'auth', S.personalProfileSchema, { b: profB }),
  sessions: ep('GET /me/sessions', 'auth', S.personalSessionListSchema),
  revokeSession: ep('DELETE /me/sessions/{id}', 'auth', voidOut, { p: shortIdP, e: C }),
  accounts: {
    list: accR('GET', S.offsetPageSchema(S.accountSchema), { q: accQ }),
    create: accM('POST:201', S.accountSchema, { b: S.accountCreateSchema, e: C }),
    status: accMB('PATCH /status', S.accountSchema, { b: accStatB, e: C }),
    update: accMB('PATCH', S.accountSchema, { b: S.accountUpdateSchema, e: C }),
    password: accMB('POST /password', ok, { b: S.accountPasswordSchema }),
    delete: accMB('DELETE', ok, { e: C }),
    roles: roleM('PUT /accounts/{businessId}/roles', ok, {
      p: bizP,
      b: S.accountRolesSchema,
      e: C,
    }),
  },
  roles: {
    list: roleR('GET /roles', S.roleMatrixSchema),
    replace: roleM('PUT /roles', S.roleMatrixSchema, { b: S.roleMatrixInputSchema, e: C }),
  },
  permissions: roleR('GET /permissions', permsOut),
};

const govR = scopeA('/governance', 'governance.read');
const govM = scopeA('/governance', 'governance.manage');
const resQ = obj({ resourceKind: S.resourceKindSchema, resourceId: ne });
const resRemQ = resQ.extend({ businessId: S.businessIdSchema });
const costQ = obj({ days: cInt(1, 365, 30), groupBy: S.costGroupBySchema.default('user') });
const govResQ = S.adminPageQuerySchema.extend({
  resourceKind: S.resourceKindSchema,
  q: str.max(200).optional(),
});
const deptS = S.departmentSchema;
const deptMemB = S.departmentMembersInputSchema;
const handOut = S.handoverTransferResultSchema;
const handB = S.handoverTransferInputSchema;
export const governanceContract = {
  departments: {
    list: govR('GET /departments', pageOf(deptS), { q: S.adminPageQuerySchema }),
    create: govM('POST:201 /departments', deptS, { b: S.departmentInputSchema, e: C }),
    update: govM('PATCH /departments/{id}', deptS, { p: id, b: S.departmentInputSchema, e: C }),
    remove: govM('DELETE /departments/{id}', voidOut, { p: id }),
    members: govM('PUT /departments/{id}/members', deptS, { p: id, b: deptMemB }),
  },
  budgets: {
    list: govR('GET /budgets', pageOf(S.budgetStatusSchema), { q: S.adminPageQuerySchema }),
    upsert: govM('PUT /budgets', S.budgetStatusSchema, { b: S.budgetInputSchema }),
    remove: govM('DELETE /budgets/{id}', voidOut, { p: id }),
  },
  resourceGrants: {
    list: govR('GET /resource-grants', arr(S.resourceGrantSchema), { q: resQ }),
    upsert: govM('PUT /resource-grants', S.resourceGrantSchema, { b: S.resourceGrantInputSchema }),
    remove: govM('DELETE /resource-grants', voidOut, { q: resRemQ }),
  },
  resources: govR('GET /resources', pageOf(S.governanceResourceSchema), { q: govResQ }),
  identities: govR('GET /identities', pageOf(S.governanceIdentitySchema), {
    q: S.adminPageQuerySchema.extend({ q: str.max(200).optional() }),
  }),
  handover: {
    checklist: govR('GET /handover/{businessId}', S.handoverChecklistSchema, { p: bizP }),
    transfer: govM('POST /handover/{businessId}/transfer', handOut, { p: bizP, b: handB }),
  },
  costSummary: govR('GET /cost-summary', S.costSummarySchema, { q: costQ }),
  alerts: {
    get: govR('GET /alerts', S.alertSettingsSchema),
    update: govM('PUT /alerts', S.alertSettingsSchema, { b: S.alertSettingsSchema }),
  },
};

const secR = scopeA('/security', 'security.read');
const secM = scopeA('/security', 'security.manage');
const secCrud = <O extends z.ZodType, CB extends z.ZodType, UB extends z.ZodType>(
  path: '/policies' | '/tool-policies',
  out: O,
  b: CB,
  ub: UB,
) => ({
  list: secR(`GET ${path}`, arr(out)),
  create: secM(`POST:201 ${path}`, out, { b }),
  update: secM(`PATCH ${path}/{id}`, out, { p: id, b: ub }),
  remove: secM(`DELETE ${path}/{id}`, voidOut, { p: id }),
});
const evQ = pq.extend({
  sourceKind: S.policySourceKindSchema.optional(),
  action: S.contentPolicyActionSchema.optional(),
});
const polDecB = S.policyApprovalDecisionSchema;
const vioU = S.violationCaseUpdateSchema;
export const securityContract = {
  policies: secCrud('/policies', S.contentPolicySchema, S.contentPolicyCreateSchema, S.contentPolicyUpdateSchema),
  events: { list: secR('GET /events', pageOf(S.policyEventSchema), { q: evQ }) },
  approvals: {
    list: secR('GET /approvals', pageOf(S.policyApprovalSchema), {
      q: pq.extend({ status: S.policyApprovalStatusSchema.default('pending') }),
    }),
    decide: secM('POST /approvals/{id}/decision', S.policyApprovalSchema, {
      p: id,
      b: polDecB,
      e: C,
    }),
  },
  violations: {
    list: secR('GET /violations', pageOf(S.violationCaseSchema), {
      q: pq.extend({ status: S.violationCaseStatusSchema.optional() }),
    }),
    update: secM('PATCH /violations/{id}', S.violationCaseSchema, { p: id, b: vioU }),
  },
  toolPolicies: secCrud(
    '/tool-policies',
    S.toolApprovalPolicySchema,
    S.toolApprovalPolicyCreateSchema,
    S.toolApprovalPolicyUpdateSchema,
  ),
};

const opsR = scopeA('', 'operations.read');
const opsM = scopeA('', 'operations.manage');
const schR = scopeA('/schedules', 'schedules.read');
const schM = scopeA('/schedules', 'schedules.manage');
const E_ST = ['CONFLICT_STALE'] as const;
const retUpdB = S.retentionUpdateSchema;
const daysQ = obj({ days: cInt(1, 365, 30) });
const winQ = obj({ windowMinutes: cInt(15, 1440, 60) });
const runIdP = B.idPair('runId');
export const opsContract = {
  attention: opsR('GET /attention', S.attentionSchema),
  retention: opsR('GET /retention', S.retentionSettingsSchema),
  updateRetention: opsM('PUT /retention', S.retentionSettingsSchema, { b: retUpdB }),
  schedules: {
    list: schR('GET', pageOf(S.scheduleSchema), { q: pq }),
    create: schM('POST:201', S.scheduleSchema, { b: S.scheduleInputSchema }),
    update: schM('PATCH /{id}', S.scheduleSchema, { p: id, b: S.schedulePatchSchema, e: E_ST }),
    runs: schR('GET /{id}/runs', arr(S.scheduleRunSchema), {
      p: id,
      q: obj({ limit: cInt(1, 50, 20) }),
    }),
    retry: schM('POST:201 /{id}/runs/{runId}/retry', S.scheduleRunSchema, { p: runIdP, e: C }),
    remove: schM('DELETE /{id}', voidOut, { p: id }),
  },
  agentStats: ep('GET /agents/{id}/stats', 'agents.read', S.agentStatsSchema, { p: id, q: daysQ }),
};

export const observabilityContract = {
  snapshot: opsR('GET /observability', S.observabilitySnapshotSchema, { q: winQ }),
  slo: {
    get: opsR('GET /observability/slo', S.sloSettingsSchema),
    update: opsM('PUT /observability/slo', S.sloSettingsSchema, { b: S.sloSettingsSchema }),
  },
};

const ovQ = obj({ days: cInt(1, 3650, 7) });
const ovTs = S.overviewTimeseriesSchema;
export const overviewContract = {
  snapshot: ep('GET /overview', 'overview.read', S.overviewSchema, { q: ovQ }),
  timeseries: ep('GET /overview/timeseries', 'overview.read', ovTs, { q: ovQ }),
};

export const auditQuerySchema = S.adminPageQuerySchema.extend({
  action: str.trim().max(100).optional(),
  status: S.auditStatusSchema.optional(),
  target: str.trim().max(200).optional(),
  actor: str.trim().max(200).optional(),
  actorKind: S.auditActorKindSchema.optional(),
  since: z.iso.datetime().optional(),
  before: z.iso.datetime().optional(),
});
export const auditItemSchema = obj({
  ...B.strs('id actor action'),
  ...B.nStrs('subjectBusinessId target requestId inputDigest detailType'),
  actorKind: S.auditActorKindSchema,
  status: str.pipe(S.auditStatusSchema),
  durationMs: z.number().nullable(),
  detail: z.record(str, nStr).nullable(),
  createdAt: z.iso.datetime(),
});
const verOut = obj({
  ...B.bools('ok complete'),
  checked: int,
  brokenSeq: nStr,
  nextAfterSeq: B.nInt,
});
const verQ = obj({
  afterSeq: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().positive().max(5000).optional(),
});
export const auditContract = {
  list: ep('GET /audit', 'audit.read', pageOf(auditItemSchema), { q: auditQuerySchema }),
  verify: ep('GET /audit/verify', 'audit.read', verOut, { q: verQ }),
};

const nt = scopeA('/notifications', 'auth');
const unread = S.notificationUnreadCountSchema;
export const notificationsContract = {
  list: nt('GET', S.notificationListSchema, { q: S.notificationListQuerySchema }),
  unreadCount: nt('GET /unread-count', unread, { empty: true }),
  markRead: nt('POST /{id}/read', unread, { p: id }),
  markAllRead: nt('POST /read-all', unread, { empty: true }),
};

const intR = scopeA('/integrations', 'integrations.read');
const intM = scopeA('/integrations', 'integrations.manage');
const tokOut = S.apiTokenCreateResultSchema;
const whOut = S.webhookEndpointCreateResultSchema;
export const integrationsContract = {
  tokens: {
    list: intR('GET /tokens', pageOf(S.apiTokenSchema), { q: pq }),
    create: intM('POST:201 /tokens', tokOut, { b: S.apiTokenCreateInputSchema }),
    rotate: intM('POST /tokens/{id}/rotate', tokOut, { p: id, b: S.apiTokenRotateInputSchema, e: C }),
    revoke: intM('DELETE /tokens/{id}', voidOut, { p: id }),
  },
  webhooks: {
    list: intR('GET /webhooks', pageOf(S.webhookEndpointSchema), { q: pq }),
    create: intM('POST:201 /webhooks', whOut, { b: S.webhookEndpointCreateInputSchema }),
    update: intM('PATCH /webhooks/{id}', S.webhookEndpointSchema, {
      p: id,
      b: S.webhookEndpointUpdateInputSchema,
      e: ['INVALID_URL', 'CONFLICT'],
    }),
    rotateSecret: intM('POST /webhooks/{id}/rotate-secret', S.webhookRotateSecretResultSchema, {
      p: id,
      b: S.webhookRotateSecretInputSchema,
      e: C,
    }),
    test: intM('POST /webhooks/{id}/test', S.webhookDeliverySchema, { p: id, empty: true, e: C }),
    deliveries: intR('GET /webhooks/{id}/deliveries', pageOf(S.webhookDeliverySchema), {
      p: id,
      q: S.webhookDeliveryListQuerySchema,
    }),
    redeliver: intM('POST /webhooks/{id}/deliveries/{deliveryId}/redeliver', S.webhookDeliverySchema, {
      p: obj({ id: ne, deliveryId: ne }),
      empty: true,
      e: C,
    }),
    remove: intM('DELETE /webhooks/{id}', voidOut, { p: id }),
  },
};

const mpR = scopeA('/model-providers', 'models.read', { e: ['INVALID_URL'] });
const mpM = scopeA('/model-providers', 'models.manage', { e: ['INVALID_URL'] });
const mpS = S.modelProviderSchema;
export const modelProvidersContract = {
  list: mpR('GET', arr(mpS)),
  usage: mpR('GET /usage', arr(S.modelProviderUsageSchema)),
  create: mpM('POST:201', mpS, { b: S.modelProviderCreateSchema }),
  update: mpM('PATCH /{id}', mpS, { p: id, b: S.modelProviderUpdateSchema }),
  remove: mpM('DELETE /{id}', voidOut, { p: id, e: C }),
  test: mpM('POST /{id}/test', S.modelProviderTestResultSchema, { p: id }),
};

const shareAcc = {
  kind: 'service',
  boundary: 'share-token',
  reason: 'public share authenticates with the link token, not a session',
} as const;
const shareQ = obj({ runId: S.outputOwnerIdSchema, path: S.outputPathSchema });
const pubCont = obj({ file: S.publicOutputShareSchema.shape.file, content: str });
const CS_P = 'conversations.share';
const osP = scopeA('/conversations/{id}/output-shares', CS_P, {
  p: obj({ id: S.outputOwnerIdSchema }),
});
const pubSh = scopeA('/public/output-shares/{id}', shareAcc, { p: shortIdP });
export const outputSharesContract = {
  create: osP('POST:201', S.outputShareSchema, { b: S.outputRefSchema, e: C }),
  list: osP('GET', B.itemsOf(S.outputShareSchema), { q: shareQ }),
  revoke: ep('DELETE /output-shares/{id}', CS_P, voidOut, { p: shortIdP }),
  publicMetadata: pubSh('GET', S.publicOutputShareSchema),
  publicContent: pubSh('GET /content', pubCont),
};

const me = B.scope('/me');
const pShareQ = S.personalShareListQuerySchema;
const pUseQ = S.personalUsageQuerySchema;
const pRunExpQ = S.personalRunExportQuerySchema;
const pOutQ = S.personalOutputListQuerySchema;
const meConvQ = pq.extend({ agentId: B.oId });
export const personalContract = {
  outputShares: me('GET /output-shares', CS_P, S.personalOutputShareListSchema, { q: pShareQ }),
  usage: me('GET /usage', 'overview.read', S.personalUsageSummarySchema, { q: pUseQ }),
  runs: me('GET /runs', 'runs.read', S.personalRunListSchema, { q: S.personalRunListQuerySchema }),
  exportRuns: me('GET /runs/export', 'runs.read', S.personalRunExportSchema, { q: pRunExpQ }),
  conversations: me('GET /conversations', 'conversations.read', pageOf(S.conversationSummarySchema), { q: meConvQ }),
  outputs: me('GET /outputs', 'conversations.read', S.personalOutputListSchema, { q: pOutQ }),
};

export const searchContract = {
  search: ep('GET /search', 'auth', S.searchResponseSchema, { q: S.searchQuerySchema }),
};
