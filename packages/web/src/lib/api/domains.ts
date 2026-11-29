import type {
  ApiToolInput,
  CostGroupBy,
  CreateMemoryReviewInput,
  DepartmentMembersInput,
  MemoryPolicy,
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
  byCursor,
  byId,
  byIdBody,
  byKey,
  byKeySig,
  byOptQuery,
  byQuery,
  clientOptions,
  withUpdatedAt,
} from './shared.js';

type MemoryReviewQuery = Omit<
  Parameters<ApiClient['memoryReviews']['list']>[0]['query'],
  'limit'
> & { limit?: number };

const {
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
  servers: sv,
  workflows: wf,
} = rpc;

export default {
  // governance
  resourceGrants: byQuery(gov.resourceGrants.list),
  handoverChecklist: byKey('businessId', gov.handover.checklist),
  costSummary: (days: number, groupBy: CostGroupBy) =>
    gov.costSummary({ query: { days, groupBy } }),
  alertSettings: () => gov.alerts.get(),
  departments: byOptQuery(gov.departments.list),
  budgets: byOptQuery(gov.budgets.list),
  governanceResources: byQuery(gov.resources),
  governanceIdentities: byQuery(gov.identities),
  createDepartment: (name: string) => gov.departments.create({ body: { name } }),
  updateDepartment: (id: string, name: string) =>
    gov.departments.update({ params: { id }, body: { name } }),
  deleteDepartment: byId(gov.departments.remove),
  setDepartmentMembers: (id: string, members: DepartmentMembersInput['members']) =>
    gov.departments.members({ params: { id }, body: { members } }),
  upsertBudget: byBody(gov.budgets.upsert),
  deleteBudget: byId(gov.budgets.remove),
  upsertResourceGrant: byBody(gov.resourceGrants.upsert),
  deleteResourceGrant: (query: {
    resourceKind: ResourceKind;
    resourceId: string;
    businessId: string;
  }) => gov.resourceGrants.remove({ query }),
  transferHandover: (businessId: string, toBusinessId: string) =>
    gov.handover.transfer({ params: { businessId }, body: { toBusinessId } }),
  updateAlertSettings: byBody(gov.alerts.update),

  // integrations & market
  apiTokens: byOptQuery(intg.tokens.list),
  createApiToken: byBody(intg.tokens.create),
  revokeApiToken: byId(intg.tokens.revoke),
  webhookEndpoints: byOptQuery(intg.webhooks.list),
  createWebhookEndpoint: byBody(intg.webhooks.create),
  removeWebhookEndpoint: byId(intg.webhooks.remove),
  marketSkills: byOptQuery(rpc.market.list),
  installMarketSkill: byBody(rpc.market.install),

  // memory
  agentMemory: byId(rpc.agents.memory),
  agentMemoryDownloadUrl: (id: string) => `/api/agents/${id}/memory/download`,
  agentMemoryVersions: (id: string, name: string, signal?: AbortSignal) =>
    mem.agentFileVersions({ params: { id, name }, query: {} }, clientOptions(signal)),
  agentRuleVersions: (id: string, slug: string, signal?: AbortSignal) =>
    mem.agentRuleVersions({ params: { id, slug }, query: {} }, clientOptions(signal)),
  agentMemoryFile: (id: string, name: string) => rpc.agents.memoryFile({ params: { id, name } }),
  agentMemoryOverview: byId(mem.agentMemoryOverview),
  agentMemoryAssembly: byId(mem.agentMemoryAssembly),
  updateAgentMemoryPolicy: (id: string, policy: MemoryPolicy) =>
    mem.updateAgentMemoryPolicy({ params: { id }, body: { policy } }),
  writeAgentMemoryFile: (id: string, name: string, content: string) =>
    rpc.agents.writeMemory({ params: { id, name }, body: { content } }),
  deleteAgentMemoryFile: (id: string, name: string) =>
    rpc.agents.deleteMemory({ params: { id, name } }),
  personalMemory: () => mem.readPersonal(),
  writePersonalMemory: byBody(mem.writePersonal),
  personalMemoryDownloadUrl: '/api/me/memory/download',
  personalMemoryVersions: byOptQuery(mem.personalVersions),
  rollbackMemoryChange: byId(mem.rollback),
  memoryReviews: byOptQuery<MemoryReviewQuery, ApiOutput<ApiClient['memoryReviews']['list']>>(
    mr.list,
  ),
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
    options: { unreadOnly?: boolean; cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ) =>
    notif.list(
      {
        query: {
          unreadOnly: options.unreadOnly === true ? 'true' : 'false',
          limit: options.limit ?? 30,
          ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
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
  scheduleRuns: (id: string, limit?: number) =>
    ops.schedules.runs({ params: { id }, query: limit === undefined ? {} : { limit } }),
  retryScheduleRun: (id: string, runId: string) => ops.schedules.retry({ params: { id, runId } }),

  // personal, runtimeEnvironments, search
  updatePersonalProfile: byBody(rpc.auth.profile),
  meSessions: (signal?: AbortSignal) => rpc.auth.sessions(undefined, clientOptions(signal)),
  revokeMeSession: byId(rpc.auth.revokeSession),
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
  runtimeEnvironmentVersion: (id: string, versionId: string) =>
    re.versionDetail({ params: { id, versionId } }),
  buildRuntimeEnvironment: byId(re.build),
  publishRuntimeEnvironment: (id: string, versionId: string) =>
    re.publish({ params: { id }, body: { versionId } }),
  search: byQuery(rpc.search.search),

  // servers & workflows
  servers: byCursor(sv.list),
  server: byId(sv.get),
  connectorCatalog: () => sv.catalog(),
  createServer: byBody(sv.create),
  updateServer: (id: string, input: Partial<ServerInput>, expectedUpdatedAt?: string) =>
    sv.update({ params: { id }, body: withUpdatedAt(input, expectedUpdatedAt) }),
  deleteServer: byId(sv.delete),
  serverImpact: byId(sv.impact),
  testServer: (id: string, runtimeEnvironmentId?: string | null) =>
    sv.test({
      params: { id },
      ...(runtimeEnvironmentId ? { body: { runtimeEnvironmentId } } : {}),
    }),
  importMcpFile: (mcpJson: string) => sv.importFile({ body: { mcpJson } }),
  serverToken: async (id: string) => {
    const { maskedToken, endpoint } = await sv.token({ params: { id } });
    return { token: maskedToken, endpoint };
  },
  rotateServerToken: byId(sv.rotateToken),
  tools: byId(sv.tools.list),
  createTool: byIdBody(sv.tools.create),
  deleteTool: (id: string, toolId: string) => sv.tools.delete({ params: { id, toolId } }),
  updateTool: (id: string, toolId: string, body: Partial<ApiToolInput> & { enabled?: boolean }) =>
    sv.tools.update({ params: { id, toolId }, body }),
  previewOpenApiTools: (id: string, spec: string) =>
    sv.tools.previewOpenApi({ params: { id }, body: { spec } }),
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
  deleteAgentWorkflow: (id: string, workflowId: string) =>
    wf.delete({ params: { id, workflowId } }),
};
