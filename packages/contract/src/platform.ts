import * as S from '@agentport/shared';
import { z } from 'zod';

import * as B from './base.js';

const {
  arr,
  C,
  cInt,
  crudA,
  ep,
  int,
  ne,
  nStr,
  obj,
  ok,
  pageOf,
  pq,
  rwA,
  scopeA,
  str,
  typeIdObj,
  typeIdParam,
  voidOut,
} = B;

export const loginBodySchema = obj({
  username: z.string({ error: '请输入用户名' }).min(1, '请输入用户名').max(128, '用户名不能超过 128 个字符'),
  password: z.string({ error: '请输入密码' }).min(1, '请输入密码').max(128, '密码不能超过 128 个字符'),
});

const bizP = obj({ businessId: S.businessIdSchema });
const shortIdP = obj({ id: ne.max(200) });
const [accR, accM] = rwA('/accounts', 'accounts');
const accMB = scopeA('/accounts/{businessId}', 'accounts.manage', { p: bizP });
const [roleR, roleM] = rwA('', 'roles');
const permsOut = obj({
  permissions: arr(obj({ id: S.permissionIdSchema, label: str, treePath: B.strArr, scopes: arr(S.accessScopeSchema) })),
  scopes: arr(obj({ id: S.accessScopeSchema, label: str })),
});
const pub = (reason: string) => ({ kind: 'public', reason }) as const;
export const authNativeContract = {
  login: ep('POST /auth/login', pub('login'), ok, { b: loginBodySchema, rl: 10 }),
  logout: ep('POST /auth/logout', pub('logout'), ok),
  bootstrap: ep('GET /bootstrap', 'auth', S.authBootstrapSchema),
};
export const authContract = {
  me: ep('GET /auth/me', pub('auth status'), S.authMeSchema),
  getInviteInfo: ep('GET /auth/invites/{code}', pub('invite info'), S.publicInviteInfoSchema, {
    p: obj({ code: ne.max(128) }),
  }),
  registerByInvite: ep('POST:201 /auth/register-by-invite', pub('register by invite'), S.registerByInviteResultSchema, {
    b: S.registerByInviteInputSchema,
    e: C,
    rl: 10,
  }),
  changePassword: ep('POST /auth/change-password', 'auth', ok, { b: S.changeOwnPasswordSchema }),
  profile: ep('PATCH /me/profile', 'auth', S.personalProfileSchema, { b: S.updatePersonalProfileInputSchema }),
  sessions: ep('GET /me/sessions', 'auth', S.personalSessionListSchema),
  revokeSession: ep('DELETE /me/sessions/{id}', 'auth', voidOut, { p: shortIdP, e: C }),
  accounts: {
    list: accR('GET', S.offsetPageSchema(S.accountSchema), {
      q: S.listQuerySchema.extend({ status: S.accountStatusSchema.optional(), roleId: B.oId }),
    }),
    create: accM('POST:201', S.accountSchema, { b: S.accountCreateSchema, e: C }),
    status: accMB('PATCH /status', S.accountSchema, { b: z.strictObject({ status: S.accountStatusSchema }), e: C }),
    update: accMB('PATCH', S.accountSchema, { b: S.accountUpdateSchema, e: C }),
    password: accMB('POST /password', ok, { b: S.accountPasswordSchema }),
    delete: accMB('DELETE', ok, { e: C }),
    roles: roleM('PUT /accounts/{businessId}/roles', ok, { p: bizP, b: S.accountRolesSchema, e: C }),
  },
  roles: {
    list: roleR('GET /roles', S.roleMatrixSchema),
    replace: roleM('PUT /roles', S.roleMatrixSchema, { b: S.roleMatrixInputSchema, e: C }),
  },
  permissions: roleR('GET /permissions', permsOut),
};

const gov = rwA('/governance', 'governance');
const [govR, govM] = gov;
const resQ = obj({ resourceKind: S.resourceKindSchema, resourceId: ne });
const deptS = S.departmentSchema;
export const governanceContract = {
  departments: {
    ...crudA(gov, '/departments', deptS, S.departmentInputSchema, S.departmentInputSchema, {
      q: S.adminPageQuerySchema,
      ce: C,
      ue: C,
      entity: 'department',
    }),
    members: govM('PUT /departments/{id}/members', deptS, {
      p: typeIdParam('department'),
      b: S.departmentMembersInputSchema,
    }),
  },
  budgets: {
    list: govR('GET /budgets', pageOf(S.budgetStatusSchema), {
      q: S.adminPageQuerySchema.extend({
        scopeKind: S.budgetScopeKindSchema.optional(),
        scopeId: ne.optional(),
      }),
    }),
    upsert: govM('PUT /budgets', S.budgetStatusSchema, { b: S.budgetInputSchema }),
    remove: govM('DELETE /budgets/{id}', voidOut, { p: typeIdParam('budgetLimit') }),
  },
  resourceGrants: {
    list: govR('GET /resource-grants', arr(S.resourceGrantSchema), { q: resQ }),
    upsert: govM('PUT /resource-grants', S.resourceGrantSchema, { b: S.resourceGrantInputSchema }),
    remove: govM('DELETE /resource-grants', voidOut, { q: resQ.extend({ businessId: S.businessIdSchema }) }),
  },
  resources: govR('GET /resources', pageOf(S.governanceResourceSchema), {
    q: S.adminPageQuerySchema.extend({ resourceKind: S.resourceKindSchema, q: str.max(200).optional() }),
  }),
  identities: govR('GET /identities', pageOf(S.governanceIdentitySchema), {
    q: S.adminPageQuerySchema.extend({ q: str.max(200).optional() }),
  }),
  handover: {
    checklist: govR('GET /handover/{businessId}', S.handoverChecklistSchema, { p: bizP }),
    transfer: govM('POST /handover/{businessId}/transfer', S.handoverTransferResultSchema, {
      p: bizP,
      b: S.handoverTransferInputSchema,
    }),
  },
  costSummary: govR('GET /cost-summary', S.costSummarySchema, {
    q: obj({ days: cInt(1, 365, 30), groupBy: S.costGroupBySchema.default('user') }),
  }),
  alerts: {
    get: govR('GET /alerts', S.alertSettingsSchema),
    update: govM('PUT /alerts', S.alertSettingsSchema, { b: S.alertSettingsSchema }),
  },
  systemSettings: {
    get: govR('GET /system-settings', S.platformSystemSettingsSchema),
    update: govM('PATCH /system-settings', S.platformSystemSettingsSchema, { b: S.platformSystemSettingsUpdateSchema }),
  },
  inviteLinks: {
    list: govR('GET /invite-links', pageOf(S.inviteLinkSchema), { q: S.adminPageQuerySchema }),
    create: govM('POST:201 /invite-links', S.inviteLinkSchema, { b: S.inviteLinkCreateInputSchema, e: C }),
    revoke: govM('POST /invite-links/{id}/revoke', S.inviteLinkSchema, {
      p: typeIdParam('inviteLink'),
      empty: true,
      e: C,
    }),
  },
};

const sec = rwA('/security', 'security');
const [secR, secM] = sec;
export const securityContract = {
  policies: crudA(sec, '/policies', S.contentPolicySchema, S.contentPolicyCreateSchema, S.contentPolicyUpdateSchema, {
    entity: 'contentPolicy',
  }),
  events: {
    list: secR('GET /events', pageOf(S.policyEventSchema), {
      q: pq.extend({ sourceKind: S.policySourceKindSchema.optional(), action: S.contentPolicyActionSchema.optional() }),
    }),
  },
  approvals: {
    list: secR('GET /approvals', pageOf(S.policyApprovalSchema), {
      q: pq.extend({ status: S.policyApprovalStatusSchema.default('pending') }),
    }),
    decide: secM('POST /approvals/{id}/decision', S.policyApprovalSchema, {
      p: typeIdParam('policyApproval'),
      b: S.policyApprovalDecisionSchema,
      e: C,
    }),
  },
  violations: {
    list: secR('GET /violations', pageOf(S.violationCaseSchema), {
      q: pq.extend({ status: S.violationCaseStatusSchema.optional() }),
    }),
    update: secM('PATCH /violations/{id}', S.violationCaseSchema, {
      p: typeIdParam('violationCase'),
      b: S.violationCaseUpdateSchema,
    }),
  },
  toolPolicies: crudA(
    sec,
    '/tool-policies',
    S.toolApprovalPolicySchema,
    S.toolApprovalPolicyCreateSchema,
    S.toolApprovalPolicyUpdateSchema,
    { entity: 'toolApprovalPolicy' },
  ),
};

const [opsR, opsM] = rwA('', 'operations');
const sch = rwA('/schedules', 'schedules');
const [schR, schM] = sch;
const schP = typeIdParam('schedule');
export const opsContract = {
  attention: opsR('GET /attention', S.attentionSchema),
  retention: opsR('GET /retention', S.retentionSettingsSchema),
  updateRetention: opsM('PUT /retention', S.retentionSettingsSchema, { b: S.retentionUpdateSchema }),
  schedules: {
    ...crudA(sch, '', S.scheduleSchema, S.scheduleInputSchema, S.schedulePatchSchema, {
      q: pq,
      ue: ['CONFLICT_STALE'],
      entity: 'schedule',
    }),
    runs: schR('GET /{id}/runs', arr(S.scheduleRunSchema), { p: schP, q: obj({ limit: cInt(1, 50, 20) }) }),
    retry: schM('POST:201 /{id}/runs/{runId}/retry', S.scheduleRunSchema, {
      p: typeIdObj({ id: 'schedule', runId: 'run' }),
      e: C,
    }),
    runNow: schM(
      'POST:201 /{id}/run',
      obj({ runId: S.typeIdSchema('run'), conversationId: S.typeIdSchema('conversation') }),
      {
        p: schP,
        e: ['CONFLICT', 'AGENT_DISABLED', 'BUDGET_EXCEEDED', 'CONTENT_BLOCKED', 'CONTENT_APPROVAL_REQUIRED'],
      },
    ),
  },
  agentStats: ep('GET /agents/{id}/stats', 'agents.read', S.agentStatsSchema, {
    p: typeIdParam('agent'),
    q: obj({ days: cInt(1, 365, 30) }),
  }),
};

export const observabilityContract = {
  snapshot: opsR('GET /observability', S.observabilitySnapshotSchema, {
    q: obj({ windowMinutes: cInt(15, 1440, 60) }),
  }),
  slo: {
    get: opsR('GET /observability/slo', S.sloSettingsSchema),
    update: opsM('PUT /observability/slo', S.sloSettingsSchema, { b: S.sloSettingsSchema }),
  },
};

const ovQ = obj({ days: cInt(1, 3650, 7) });
export const overviewContract = {
  snapshot: ep('GET /overview', 'overview.read', S.overviewSchema, { q: ovQ }),
  timeseries: ep('GET /overview/timeseries', 'overview.read', S.overviewTimeseriesSchema, { q: ovQ }),
  onboardingStatus: ep('GET /overview/onboarding', 'overview.read', S.onboardingStatusSchema),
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
  durationMs: B.nNum,
  detail: z.record(str, nStr).nullable(),
  createdAt: z.iso.datetime(),
});
export const auditContract = {
  list: ep('GET /audit', 'audit.read', pageOf(auditItemSchema), { q: auditQuerySchema }),
  verify: ep(
    'GET /audit/verify',
    'audit.read',
    obj({ ...B.bools('ok complete'), checked: int, brokenSeq: nStr, nextAfterSeq: B.nInt }),
    {
      q: obj({
        afterSeq: z.coerce.number().int().nonnegative().optional(),
        limit: z.coerce.number().int().positive().max(5000).optional(),
      }),
    },
  ),
};

const nt = scopeA('/notifications', 'auth');
const unread = S.notificationUnreadCountSchema;
export const notificationsContract = {
  list: nt('GET', S.notificationListSchema, { q: S.notificationListQuerySchema }),
  unreadCount: nt('GET /unread-count', unread, { empty: true }),
  markRead: nt('POST /{id}/read', unread, { p: typeIdParam('notification') }),
  markAllRead: nt('POST /read-all', unread, { empty: true }),
};

const [intR, intM] = rwA('/integrations', 'integrations');
const tokOut = S.apiTokenCreateResultSchema;
const tokP = typeIdParam('apiToken');
const whP = typeIdParam('webhookEndpoint');
const embP = typeIdParam('embedChannel');
const imcP = typeIdParam('imChannel');
export const integrationsContract = {
  tokens: {
    list: intR('GET /tokens', pageOf(S.apiTokenSchema), { q: pq }),
    create: intM('POST:201 /tokens', tokOut, { b: S.apiTokenCreateInputSchema }),
    rotate: intM('POST /tokens/{id}/rotate', tokOut, { p: tokP, b: S.apiTokenRotateInputSchema, e: C }),
    revoke: intM('DELETE /tokens/{id}', voidOut, { p: tokP }),
  },
  imChannels: {
    list: intR('GET /im-channels', pageOf(S.imChannelSchema), {
      q: pq.extend({ agentId: S.typeIdSchema('agent').optional(), platform: S.imPlatformSchema.optional() }),
    }),
    create: intM('POST:201 /im-channels', S.imChannelSchema, { b: S.imChannelCreateInputSchema, e: C }),
    update: intM('PATCH /im-channels/{id}', S.imChannelSchema, {
      p: imcP,
      b: S.imChannelUpdateInputSchema,
      e: C,
    }),
    remove: intM('DELETE /im-channels/{id}', voidOut, { p: imcP }),
    test: intM('POST /im-channels/{id}/test', S.imChannelTestResultSchema, { p: imcP, empty: true, e: C }),
  },
  embedChannels: {
    list: intR('GET /embed-channels', pageOf(S.embedChannelSchema), {
      q: pq.extend({ agentId: S.typeIdSchema('agent').optional() }),
    }),
    create: intM('POST:201 /embed-channels', S.embedChannelSchema, { b: S.embedChannelCreateInputSchema, e: C }),
    update: intM('PATCH /embed-channels/{id}', S.embedChannelSchema, {
      p: embP,
      b: S.embedChannelUpdateInputSchema,
      e: C,
    }),
    remove: intM('DELETE /embed-channels/{id}', voidOut, { p: embP }),
    rotateToken: intM('POST /embed-channels/{id}/rotate-token', S.embedChannelSchema, { p: embP, empty: true }),
  },
  webhooks: {
    list: intR('GET /webhooks', pageOf(S.webhookEndpointSchema), { q: pq }),
    create: intM('POST:201 /webhooks', S.webhookEndpointCreateResultSchema, { b: S.webhookEndpointCreateInputSchema }),
    update: intM('PATCH /webhooks/{id}', S.webhookEndpointSchema, {
      p: whP,
      b: S.webhookEndpointUpdateInputSchema,
      e: ['INVALID_URL', 'CONFLICT'],
    }),
    rotateSecret: intM('POST /webhooks/{id}/rotate-secret', S.webhookRotateSecretResultSchema, {
      p: whP,
      b: S.webhookRotateSecretInputSchema,
      e: C,
    }),
    test: intM('POST /webhooks/{id}/test', S.webhookDeliverySchema, { p: whP, empty: true, e: C }),
    deliveries: intR('GET /webhooks/{id}/deliveries', pageOf(S.webhookDeliverySchema), {
      p: whP,
      q: S.webhookDeliveryListQuerySchema,
    }),
    redeliver: intM('POST /webhooks/{id}/deliveries/{deliveryId}/redeliver', S.webhookDeliverySchema, {
      p: typeIdObj({ id: 'webhookEndpoint', deliveryId: 'webhookDelivery' }),
      empty: true,
      e: C,
    }),
    remove: intM('DELETE /webhooks/{id}', voidOut, { p: whP }),
  },
};

const mp = rwA('/model-providers', 'models', { e: ['INVALID_URL'] });
export const modelProvidersContract = {
  ...crudA(mp, '', S.modelProviderSchema, S.modelProviderCreateSchema, S.modelProviderUpdateSchema, {
    de: C,
    entity: 'modelProvider',
  }),
  usage: mp[0]('GET /usage', arr(S.modelProviderUsageSchema)),
  test: mp[1]('POST /{id}/test', S.modelProviderTestResultSchema, { p: typeIdParam('modelProvider') }),
  debug: mp[1]('POST /{id}/debug', S.modelProviderDebugResultSchema, {
    p: typeIdParam('modelProvider'),
    b: S.modelProviderDebugInputSchema,
  }),
  failoverStatus: mp[0]('GET /failover-status', S.modelProviderFailoverStatusSchema),
};

const CS_P = 'conversations.share';
const osP = scopeA('/conversations/{id}/output-shares', CS_P, { p: typeIdParam('conversation') });
const pubSh = scopeA(
  '/public/output-shares/{id}',
  { kind: 'service', boundary: 'share-token', reason: 'public share authenticates with the link token, not a session' },
  { p: shortIdP },
);
export const outputSharesContract = {
  create: osP('POST:201', S.outputShareSchema, { b: S.outputRefSchema, e: C }),
  list: osP('GET', B.itemsOf(S.outputShareSchema), {
    q: obj({ runId: S.outputOwnerIdSchema, path: S.outputPathSchema }),
  }),
  revoke: ep('DELETE /output-shares/{id}', CS_P, voidOut, { p: typeIdParam('outputShare') }),
  publicMetadata: pubSh('GET', S.publicOutputShareSchema),
  publicContent: pubSh('GET /content', obj({ file: S.publicOutputShareSchema.shape.file, content: str })),
};

const me = B.scope('/me');
export const personalContract = {
  outputShares: me('GET /output-shares', CS_P, S.personalOutputShareListSchema, { q: S.personalShareListQuerySchema }),
  usage: me('GET /usage', 'overview.read', S.personalUsageSummarySchema, { q: S.personalUsageQuerySchema }),
  runs: me('GET /runs', 'runs.read', S.personalRunListSchema, { q: S.personalRunListQuerySchema }),
  exportRuns: me('GET /runs/export', 'runs.read', S.personalRunExportSchema, { q: S.personalRunExportQuerySchema }),
  conversations: me('GET /conversations', 'conversations.read', pageOf(S.conversationSummarySchema), {
    q: pq.extend({ agentId: B.oId }),
  }),
  outputs: me('GET /outputs', 'conversations.read', S.personalOutputListSchema, { q: S.personalOutputListQuerySchema }),
  listEnvVars: me('GET /env-vars', 'auth', B.itemsOf(S.userEnvVarSchema), {
    q: obj({ scope: S.userEnvVarScopeSchema.optional() }),
  }),
  upsertEnvVar: me('PUT /env-vars', 'auth', S.userEnvVarSchema, { b: S.userEnvVarUpsertInputSchema }),
  deleteEnvVar: me('DELETE /env-vars/{id}', 'auth', voidOut, { p: typeIdParam('userEnvVar') }),
};

export const searchContract = {
  search: ep('GET /search', 'auth', S.searchResponseSchema, { q: S.searchQuerySchema }),
};
