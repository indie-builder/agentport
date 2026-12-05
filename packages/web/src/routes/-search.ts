import * as S from '@agentport/shared';
import { z } from 'zod';
import { safeInternalPath } from '../lib/auth-redirect.js';
import * as T from '../lib/detail-tabs.js';

const o = <T extends z.ZodTypeAny>(s: T) => s.optional().catch(undefined);
const str = o(z.string());
const ne = o(z.string().min(1));
const bool = o(z.boolean());
const e = <const T extends readonly [string, ...string[]]>(...v: T) => o(z.enum(v));
const view = e('table', 'cards');
const viewOnly = z.object({ view });
const range = o(z.coerce.string().pipe(z.enum(['7', '30', '90'])));
const days = o(z.coerce.number().pipe(z.union([z.literal(7), z.literal(30), z.literal(90)])));
const score = o(z.coerce.number().min(-1).max(1));
const cursor = o(z.string().min(1).max(200));
const id160 = o(z.string().min(1).max(160));
const backTo = o(
  z
    .string()
    .min(1)
    .max(2048)
    .refine((v) => safeInternalPath(v) !== undefined),
);
const res = z.object({ q: str, sort: e('newest', 'name') });
const qView = z.object({ q: str, view });
const enDis = e('all', 'enabled', 'disabled');
const obj = z.object;

export const serversSearchSchema = res.extend({
  kind: e('stdio', 'http', 'generated', 'data_domain'),
  view,
});
export const agentsSearchSchema = res.extend({ status: enDis, role: o(z.enum(S.AGENT_ROLES)) });
export const agentDetailSearchSchema = obj({
  tab: o(z.enum([...T.agentTabs.map((i) => i.id), ...T.legacyAgentTabs])),
  instruction: o(z.enum(T.agentInstructions.map((i) => i.id))),
  section: o(z.enum(T.agentSections.map((i) => i.id))),
  view: o(z.enum(T.memoryViews.map((i) => i.id))),
  file: str,
  usageDays: days,
  backTo,
});
export const skillsSearchSchema = res.extend({
  status: e('draft', 'pending', 'published', 'rejected'),
  usage: e('bound', 'unbound'),
  scope: e('internal', 'market'),
  marketView: e('all-time', 'trending', 'hot'),
  view,
});
export const pluginsSearchSchema = res.extend({ view });
export const pluginDetailSearchSchema = obj({
  tab: e('intro', 'content'),
  file: str,
  mode: e('read', 'source'),
});
export const chatSearchSchema = obj({
  agent: ne,
  conversation: ne,
  outputRun: ne,
  outputPath: ne,
  outputMode: e('read', 'source'),
});
export const rolesSearchSchema = obj({ role: str, q: str });
export const auditSearchSchema = obj({
  action: str,
  status: o(S.auditStatusSchema),
  target: str,
  actor: str,
  actorKind: o(S.auditActorKindSchema),
  range,
});
export const personalReviewsSearchSchema = obj({
  agent: ne,
  run: ne,
  stage: e('pending', 'generating', 'aborted', 'done'),
  view,
  create: o(z.union([z.boolean(), z.enum(['true', 'false'])])).transform((v) =>
    v === undefined ? undefined : v === true || v === 'true',
  ),
});
export const personalSharesSearchSchema = obj({ cursor, view });
export const personalUsageSearchSchema = obj({
  days: z.coerce.number().int().min(1).max(90).default(30).catch(30),
  agent: ne,
  status: o(S.runStatusSchema),
  trigger: o(S.runTriggerSchema),
  cursor,
  view,
});
export const runsSearchSchema = obj({
  agent: str,
  status: o(S.runStatusSchema),
  trigger: o(S.runTriggerSchema),
  range,
  view,
  preview: ne,
});
export const channelsSearchSchema = viewOnly;
export const integrationsSearchSchema = obj({
  tab: e('tokens', 'webhooks'),
  q: str,
  tokenStatus: e('all', 'active', 'revoked'),
  webhookStatus: enDis,
  direction: e('all', 'outbound', 'inbound'),
  view,
});
export const personalWorkSearchSchema = obj({
  tab: e('conversations', 'outputs'),
  q: str,
  source: e('manual', 'scheduled'),
});
export const notificationsSearchSchema = obj({ filter: e('all', 'unread') });
export const schedulesSearchSchema = viewOnly;
export const personalSecuritySearchSchema = viewOnly;
export const accountsSearchSchema = obj({
  q: str,
  status: e('all', 'active', 'disabled'),
  role: ne,
  view,
  page: z.coerce.number().int().min(1).default(1).catch(1),
});
export const governanceTabSchema = z.enum([
  'cost',
  'budgets',
  'departments',
  'grants',
  'handover',
  'alerts',
]);
export const governanceSearchSchema = obj({
  tab: o(governanceTabSchema),
  businessId: id160,
  days,
  groupBy: e('user', 'department', 'model'),
  resourceKind: o(S.resourceKindSchema),
  resourceId: id160,
  resourceQ: str,
});
export const modelsSearchSchema = obj({ q: str, status: enDis, view });
export const securitySearchSchema = obj({
  tab: e('policies', 'approvals', 'events', 'violations'),
  approvalStatus: o(S.policyApprovalStatusSchema),
  eventAction: o(S.contentPolicyActionSchema),
  eventSource: o(S.policySourceKindSchema),
  violationStatus: o(S.violationCaseStatusSchema),
});
export const operationsSearchSchema = obj({
  section: e('overview', 'observability', 'health'),
  obsTab: e('slo', 'queues', 'providers'),
  windowMinutes: o(
    z.coerce
      .number()
      .pipe(z.union([z.literal(15), z.literal(60), z.literal(360), z.literal(1440)])),
  ),
});
export const runDetailSearchSchema = obj({
  step: o(z.coerce.number().int().nonnegative()),
  tab: e('trace', 'delivery'),
  backTo,
});
export const evalSearchSchema = obj({
  agent: str,
  tab: e('runs', 'cases', 'compare'),
  run: ne,
  failedOnly: o(z.coerce.string().pipe(z.enum(['1']))),
  caseId: ne,
  q: str,
  filter: e('all', 'llm', 'contains', 'tools'),
  base: ne,
  head: ne,
  diff: e('changed', 'regressed', 'all'),
});
export const knowledgeSearchSchema = res.extend({ status: o(S.knowledgeBaseStatusSchema), view });
export const runtimeEnvironmentsSearchSchema = qView;
export const runtimeEnvironmentDetailSearchSchema = obj({
  status: o(S.runtimeEnvironmentVersionStatusSchema),
  version: ne,
  tab: e('versions', 'dockerfile'),
  backTo,
});
export const dataDomainsSearchSchema = qView;
export const dataDomainDetailSearchSchema = obj({
  version: ne,
  approvalStatus: e('all', 'pending', 'approved', 'rejected'),
  queryStatus: o(S.dataDomainQueryLogStatusSchema),
  run: o(z.string().min(1).max(128)),
  backTo,
});
export const knowledgeDetailSearchSchema = obj({
  panel: o(z.enum(T.knowledgeTabs.map((i) => i.id))),
  document: ne,
  page: str,
  folder: str,
  source: str,
  q: str,
  status: o(S.knowledgeDocumentStatusSchema),
  tag: ne,
  sort: e('updated', 'created', 'title'),
  folders: o(z.array(z.string())),
  tags: o(z.array(z.string())),
  kinds: o(z.array(S.knowledgeContentKindSchema)),
  rerank: bool,
  minVectorScore: score,
  onlyRecommended: bool,
  faqPriority: bool,
  faqDirectAnswerThreshold: score,
  diagnostics: bool,
});
