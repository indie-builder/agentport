import type {
  CostGroupBy,
  CreateMemoryReviewInput,
  DataDomainQueryApprovalList,
  DataDomainQueryApprovalListQuery,
  DataDomainQueryLogList,
  DataDomainQueryLogListQuery,
  EvalDataset,
  EvalRunExport,
  HealthMetrics,
  PersonalRunExportQuery,
  PersonalRunListQuery,
  ResourceKind,
  ServerInput,
} from '@agentport/shared';
import type { ApiClient } from '../orpc.js';
import { rpc } from '../orpc.js';
import {
  type ApiOutput,
  byBody,
  byBodyField,
  byCursor,
  byId,
  byIdBody,
  byIdField,
  byKey,
  byKeyBody,
  byKeyField,
  byKeyQuery,
  byKeySig,
  byOptQuery,
  byPair,
  byPairBody,
  byQuery,
  clientOptions,
  nativeRequest,
  querySearch,
  withUpdatedAt,
} from './shared.js';

export type {
  Account,
  DataDomain,
  DataDomainEnrichmentProposal,
  DataDomainIdentity,
  DataDomainQueryApproval,
  DataDomainQueryApprovalListQuery,
  DataDomainQueryLogListQuery,
  DataDomainVersion,
  EvalComparison,
  EvalRun,
  EvalRunStatus,
  HealthMetrics,
  OverviewAgentRow,
  Role,
  RoleMatrix,
} from '@agentport/shared';

type AuditList = ApiOutput<ApiClient['audit']['list']>;
export type AuditEntry = AuditList['items'][number];
export type AuditStatus = AuditEntry['status'];
export type AuditQuery = Omit<Parameters<ApiClient['audit']['list']>[0]['query'], 'limit'> & {
  limit?: number;
};
export type AccountPage = ApiOutput<ApiClient['auth']['accounts']['list']>;
export type PermissionCatalog = ApiOutput<ApiClient['auth']['permissions']>;
export type DataDomainQueryApprovalPage = DataDomainQueryApprovalList;
export type DataDomainQueryLog = DataDomainQueryLogList['items'][number];
export type EvalTarget = NonNullable<
  Parameters<ApiClient['eval']['runs']['create']>[0]['body']['target']
>;
export type EvalCase = ApiOutput<ApiClient['eval']['cases']['list']>['items'][number];
export type EvalSampleCandidate = ApiOutput<ApiClient['eval']['cases']['sampleCandidates']>[number];
export type EvalResult = ApiOutput<ApiClient['eval']['runs']['detail']>['results'][number];
export type SecurityEventQuery = Omit<
  Parameters<ApiClient['security']['events']['list']>[0]['query'],
  'limit'
> & { limit?: number };

export interface HealthLive {
  status: string;
}
export interface HealthReady {
  status: 'ok' | 'degraded';
  db: 'ok' | 'error';
  redis: 'ok' | 'error';
}
export interface HealthProbe<T> {
  reachable: boolean;
  httpStatus: number | null;
  body: T | null;
  error: string | null;
}

async function probeHealth<T>(path: string): Promise<HealthProbe<T>> {
  try {
    const res = await fetch(path, { credentials: 'include' });
    return {
      reachable: true,
      httpStatus: res.status,
      body: (await res.json().catch(() => null)) as T | null,
      error: null,
    };
  } catch {
    return {
      reachable: false,
      httpStatus: null,
      body: null,
      error: '连不上 API 服务：进程未启动、端口未发布，或被反向代理拦截。',
    };
  }
}

const {
  auth: a,
  dataDomains: dd,
  eval: ev,
  governance: gov,
  integrations: intg,
  memory: mem,
  memoryReviews: mr,
  modelProviders: mp,
  notifications: notif,
  observability: obs,
  ops,
  personal: p,
  runtimeEnvironments: re,
  security: sec,
  servers: sv,
  workflows: wf,
} = rpc;
const acc = a.accounts;

export default {
  // audit & overview
  audit: byOptQuery<AuditQuery, AuditList>(rpc.audit.list),
  exportAudit: (q: AuditQuery = {}) =>
    nativeRequest<{ format: string; exportedAt: string; items: AuditEntry[] }>(
      `/audit/export${querySearch({
        action: q.action,
        status: q.status,
        target: q.target,
        actor: q.actor,
        actorKind: q.actorKind,
        since: q.since,
      })}`,
    ),
  verifyAudit: byOptQuery(rpc.audit.verify),
  overview: () => rpc.overview.snapshot({ query: {} }),
  overviewTimeseries: (days = 14) => rpc.overview.timeseries({ query: { days } }),

  // auth & accounts
  me: () => a.me(),
  changePassword: (currentPassword: string, newPassword: string) =>
    a.changePassword({ body: { currentPassword, newPassword } }),
  login: (username: string, password: string) => a.login({ body: { username, password } }),
  logout: () => a.logout(),
  accounts: byOptQuery(acc.list),
  createAccount: (
    input: Omit<Parameters<typeof acc.create>[0]['body'], 'restore'> & { restore: boolean },
  ) => acc.create({ body: input }),
  updateAccount: byKeyBody('businessId', acc.update),
  setAccountStatus: byKeyField('businessId', 'status', acc.status),
  resetAccountPassword: byKeyField('businessId', 'password', acc.password),
  deleteAccount: byKey('businessId', acc.delete),
  setAccountRoles: byKeyField('businessId', 'roleIds', acc.roles),
  roles: (signal?: AbortSignal) => a.roles.list(undefined, clientOptions(signal)),
  permissions: (signal?: AbortSignal) => a.permissions(undefined, clientOptions(signal)),
  saveRoles: byBody(a.roles.replace),
  identities: byQuery(rpc.agents.identities),

  // data domains
  dataDomainPage: (cursor?: string | null) => dd.list({ query: cursor ? { cursor } : {} }),
  dataDomains: async (query?: { cursor?: string; limit?: number }) =>
    (await dd.list({ query: query ?? {} })).items,
  dataDomain: byId(dd.detail),
  createDataDomain: byBody(dd.create),
  updateDataDomain: byIdBody(dd.update),
  deleteDataDomain: byId(dd.remove),
  dataDomainVersions: byId(dd.versions),
  dataDomainVersion: byPair('id', 'versionId', dd.versionDetail),
  createDataDomainVersion: byIdField('projectFiles', dd.createVersion),
  generateDataDomainMdl: byId(dd.generateMdl),
  publishDataDomain: byIdField('versionId', dd.publish),
  testDataDomainConnection: (datasource: string, connection: Record<string, string>) =>
    dd.testConnection({ body: { datasource, connection } }),
  dataDomainIdentities: byId(dd.identities),
  upsertDataDomainIdentity: (id: string, businessId: string, properties: Record<string, string>) =>
    dd.upsertIdentity({ params: { id, businessId }, body: { properties } }),
  removeDataDomainIdentity: byPair('id', 'businessId', dd.removeIdentity),
  dataDomainQueryLogs: byKeyQuery<
    'id',
    DataDomainQueryLogListQuery,
    ApiOutput<typeof dd.queryLogs>
  >('id', dd.queryLogs),
  dataDomainQueryApprovals: byKeyQuery<
    'id',
    DataDomainQueryApprovalListQuery,
    ApiOutput<typeof dd.approvals>
  >('id', dd.approvals),
  decideDataDomainApproval: (
    id: string,
    approvalId: string,
    decision: 'approve' | 'reject',
    note: string,
  ) => dd.decideApproval({ params: { id, approvalId }, body: { decision, note } }),
  enrichDataDomain: byIdBody(dd.enrich),
  dataDomainEnrichmentProposals: byId(dd.proposals),
  dataDomainEnrichmentProposal: byPair('id', 'proposalId', dd.proposalDetail),
  decideDataDomainEnrichmentProposal: (
    id: string,
    proposalId: string,
    decision: 'approve' | 'reject',
  ) => dd.decideProposal({ params: { id, proposalId }, body: { decision } }),

  // eval & health
  evalCases: byOptQuery(ev.cases.list),
  createEvalCase: byBody(ev.cases.create),
  createEvalCaseFromRun: byBody(ev.cases.fromRun),
  sampleEvalCandidates: (input: { agentId: string; limit?: number }) =>
    ev.cases.sampleCandidates({
      query: {
        agentId: input.agentId,
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      },
    }),
  updateEvalCase: byIdBody(ev.cases.update),
  deleteEvalCase: byId(ev.cases.remove),
  exportEvalDataset: (agentId: string) =>
    nativeRequest<EvalDataset>(`/eval/cases/export?agentId=${encodeURIComponent(agentId)}`),
  importEvalDataset: (agentId: string, dataset: EvalDataset) =>
    ev.cases.import({ body: { agentId, dataset } }),
  evalRuns: byOptQuery(ev.runs.list),
  startEvalRun: (agentId: string, target: EvalTarget = 'published') =>
    ev.runs.create({ body: { agentId, target } }),
  cancelEvalRun: byId(ev.runs.cancel),
  evalRun: byId(ev.runs.detail),
  exportEvalRun: (id: string) =>
    nativeRequest<EvalRunExport>(`/eval/runs/${encodeURIComponent(id)}/export`),
  compareEvalRuns: (baseId: string, headId: string) =>
    ev.runs.compare({ params: { id: baseId }, query: { head: headId } }),
  healthMetrics: async () => {
    const probe = await probeHealth<HealthMetrics>('/health/metrics');
    return probe.reachable && probe.httpStatus === 200 ? probe.body : null;
  },
  healthLive: () => probeHealth<HealthLive>('/health/live'),
  healthReady: () => probeHealth<HealthReady>('/health/ready'),

  // governance, integrations, market
  resourceGrants: byQuery(gov.resourceGrants.list),
  handoverChecklist: byKey('businessId', gov.handover.checklist),
  costSummary: (days: number, groupBy: CostGroupBy) =>
    gov.costSummary({ query: { days, groupBy } }),
  alertSettings: () => gov.alerts.get(),
  departments: byOptQuery(gov.departments.list),
  budgets: byOptQuery(gov.budgets.list),
  governanceResources: byQuery(gov.resources),
  governanceIdentities: byQuery(gov.identities),
  createDepartment: byBodyField('name', gov.departments.create),
  updateDepartment: byIdField('name', gov.departments.update),
  deleteDepartment: byId(gov.departments.remove),
  setDepartmentMembers: byIdField('members', gov.departments.members),
  upsertBudget: byBody(gov.budgets.upsert),
  deleteBudget: byId(gov.budgets.remove),
  upsertResourceGrant: byBody(gov.resourceGrants.upsert),
  deleteResourceGrant: (query: {
    resourceKind: ResourceKind;
    resourceId: string;
    businessId: string;
  }) => gov.resourceGrants.remove({ query }),
  transferHandover: byKeyField('businessId', 'toBusinessId', gov.handover.transfer),
  updateAlertSettings: byBody(gov.alerts.update),
  apiTokens: byOptQuery(intg.tokens.list),
  createApiToken: byBody(intg.tokens.create),
  revokeApiToken: byId(intg.tokens.revoke),
  webhookEndpoints: byOptQuery(intg.webhooks.list),
  createWebhookEndpoint: byBody(intg.webhooks.create),
  removeWebhookEndpoint: byId(intg.webhooks.remove),
  marketSkills: byOptQuery(rpc.market.list),
  installMarketSkill: byBody(rpc.market.install),

  // memory & memory reviews
  agentMemory: byId(rpc.agents.memory),
  agentMemoryDownloadUrl: (id: string) => `/api/agents/${id}/memory/download`,
  agentMemoryVersions: (id: string, name: string, signal?: AbortSignal) =>
    mem.agentFileVersions({ params: { id, name }, query: {} }, clientOptions(signal)),
  agentRuleVersions: (id: string, slug: string, signal?: AbortSignal) =>
    mem.agentRuleVersions({ params: { id, slug }, query: {} }, clientOptions(signal)),
  agentMemoryFile: byPair('id', 'name', rpc.agents.memoryFile),
  agentMemoryOverview: byId(mem.agentMemoryOverview),
  agentMemoryAssembly: byId(mem.agentMemoryAssembly),
  updateAgentMemoryPolicy: byIdField('policy', mem.updateAgentMemoryPolicy),
  writeAgentMemoryFile: (id: string, name: string, content: string) =>
    rpc.agents.writeMemory({ params: { id, name }, body: { content } }),
  deleteAgentMemoryFile: byPair('id', 'name', rpc.agents.deleteMemory),
  personalMemory: () => mem.readPersonal(),
  writePersonalMemory: byBody(mem.writePersonal),
  personalMemoryDownloadUrl: '/api/me/memory/download',
  personalMemoryVersions: byOptQuery(mem.personalVersions),
  rollbackMemoryChange: byId(mem.rollback),
  memoryReviews: byOptQuery<
    Omit<Parameters<ApiClient['memoryReviews']['list']>[0]['query'], 'limit'> & { limit?: number },
    ApiOutput<ApiClient['memoryReviews']['list']>
  >(mr.list),
  createMemoryReview: (input: CreateMemoryReviewInput, idempotencyKey: string, scope?: 'own') =>
    mr.create({
      headers: { 'idempotency-key': idempotencyKey },
      query: scope === undefined ? {} : { scope },
      body: input,
    }),
  memoryReview: byKeySig('runId', mr.detail),
  applyMemoryReview: byKey('runId', mr.apply),
  rejectMemoryReview: (runId: string) =>
    mr.decide({ params: { runId }, body: { decision: 'rejected' } }),

  // modelProviders, notifications, observability, ops
  modelProviders: () => mp.list(),
  createModelProvider: byBody(mp.create),
  updateModelProvider: byIdBody(mp.update),
  deleteModelProvider: byId(mp.remove),
  testModelProvider: byId(mp.test),
  notifications: (
    o: { unreadOnly?: boolean; cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ) =>
    notif.list(
      {
        query: {
          unreadOnly: o.unreadOnly === true ? 'true' : 'false',
          limit: o.limit ?? 30,
          ...(o.cursor === undefined ? {} : { cursor: o.cursor }),
        },
      },
      clientOptions(signal),
    ),
  unreadNotificationCount: (signal?: AbortSignal) => notif.unreadCount({}, clientOptions(signal)),
  markNotificationRead: byId(notif.markRead),
  markAllNotificationsRead: () => notif.markAllRead({}),
  observabilitySnapshot: (windowMinutes: number) => obs.snapshot({ query: { windowMinutes } }),
  sloSettings: () => obs.slo.get(),
  updateSloSettings: byBody(obs.slo.update),
  attention: () => ops.attention(),
  retention: () => ops.retention(),
  updateRetention: byBody(ops.updateRetention),
  agentStats: (id: string, days: number) => ops.agentStats({ params: { id }, query: { days } }),
  schedules: byOptQuery(ops.schedules.list),
  createSchedule: byBody(ops.schedules.create),
  updateSchedule: byIdBody(ops.schedules.update),
  deleteSchedule: byId(ops.schedules.remove),
  scheduleRuns: (id: string, signal?: AbortSignal) =>
    ops.schedules.runs({ params: { id }, query: {} }, clientOptions(signal)),
  retryScheduleRun: byPair('id', 'runId', ops.schedules.retry),

  // personal, runtimeEnvironments, search, security, servers, workflows
  updatePersonalProfile: byBody(a.profile),
  meSessions: (signal?: AbortSignal) => a.sessions(undefined, clientOptions(signal)),
  revokeMeSession: byId(a.revokeSession),
  personalOutputShares: byOptQuery(p.outputShares),
  revokePersonalOutputShare: byId(p.revokeOutputShare),
  personalUsage: (days: number, signal?: AbortSignal) =>
    p.usage({ query: { days } }, clientOptions(signal)),
  personalRuns: (query: PersonalRunListQuery = { days: 30, limit: 50 }, signal?: AbortSignal) =>
    p.runs({ query }, clientOptions(signal)),
  personalExportRuns: (query: PersonalRunExportQuery) => p.exportRuns({ query }),
  personalConversations: byOptQuery(p.conversations),
  personalOutputs: byOptQuery(p.outputs),
  runtimeEnvironments: byCursor(re.list),
  runtimeEnvironment: byId(re.detail),
  createRuntimeEnvironment: byBody(re.create),
  updateRuntimeEnvironment: byIdBody(re.update),
  deleteRuntimeEnvironment: byId(re.remove),
  runtimeEnvironmentVersions: byId(re.versions),
  runtimeEnvironmentVersion: byPair('id', 'versionId', re.versionDetail),
  buildRuntimeEnvironment: byId(re.build),
  publishRuntimeEnvironment: byIdField('versionId', re.publish),
  search: byQuery(rpc.search.search),
  securityPolicies: () => sec.policies.list(),
  createSecurityPolicy: byBody(sec.policies.create),
  updateSecurityPolicy: byIdBody(sec.policies.update),
  deleteSecurityPolicy: byId(sec.policies.remove),
  securityEvents: byQuery<SecurityEventQuery, ApiOutput<typeof sec.events.list>>(sec.events.list),
  securityApprovals: byQuery<
    Omit<Parameters<typeof sec.approvals.list>[0]['query'], 'limit'> & { limit?: number },
    ApiOutput<typeof sec.approvals.list>
  >(sec.approvals.list),
  decideSecurityApproval: byIdBody(sec.approvals.decide),
  securityViolations: byQuery<
    Omit<Parameters<typeof sec.violations.list>[0]['query'], 'limit'> & { limit?: number },
    ApiOutput<typeof sec.violations.list>
  >(sec.violations.list),
  updateSecurityViolation: byIdBody(sec.violations.update),
  servers: byCursor(sv.list),
  server: byId(sv.get),
  connectorCatalog: () => sv.catalog(),
  createServer: byBody(sv.create),
  updateServer: (id: string, input: Partial<ServerInput>, exp?: string) =>
    sv.update({ params: { id }, body: withUpdatedAt(input, exp) }),
  deleteServer: byId(sv.delete),
  serverImpact: byId(sv.impact),
  testServer: (id: string, runtimeEnvironmentId?: string | null) =>
    sv.test({
      params: { id },
      ...(runtimeEnvironmentId ? { body: { runtimeEnvironmentId } } : {}),
    }),
  importMcpFile: byBodyField('mcpJson', sv.importFile),
  serverToken: async (id: string) => {
    const { maskedToken, endpoint } = await sv.token({ params: { id } });
    return { token: maskedToken, endpoint };
  },
  rotateServerToken: byId(sv.rotateToken),
  tools: byId(sv.tools.list),
  createTool: byIdBody(sv.tools.create),
  deleteTool: byPair('id', 'toolId', sv.tools.delete),
  updateTool: byPairBody('id', 'toolId', sv.tools.update),
  previewOpenApiTools: byIdField('spec', sv.tools.previewOpenApi),
  importOpenApiTools: (id: string, spec: string, selectedNames?: string[]) =>
    sv.tools.importOpenApi({
      params: { id },
      body: selectedNames ? { spec, selectedNames } : { spec },
    }),
  batchSetToolsEnabled: (id: string, toolIds: string[], enabled: boolean) =>
    sv.tools.batchSetEnabled({ params: { id }, body: { toolIds, enabled } }),
  testInvokeTool: (id: string, toolId: string, args: Record<string, unknown>) =>
    sv.tools.testInvoke({ params: { id, toolId }, body: { args } }),
  agentWorkflows: byId(wf.list),
  createAgentWorkflow: byIdBody(wf.create),
  updateAgentWorkflow: (
    id: string,
    workflowId: string,
    input: { content: string; expectedUpdatedAt?: string },
  ) =>
    wf.update({
      params: { id, workflowId },
      body: withUpdatedAt({ content: input.content }, input.expectedUpdatedAt),
    }),
  deleteAgentWorkflow: byPair('id', 'workflowId', wf.delete),
};
