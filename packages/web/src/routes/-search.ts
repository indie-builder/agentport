import * as E from 'virtual:shared-enums';

import { safeInternalPath } from '../lib/auth-redirect.js';
import * as T from '../lib/detail-tabs.js';

type FieldParser<T> = (v: unknown) => T;
type SchemaShape = Record<string, FieldParser<unknown>>;
type SchemaOut<S extends SchemaShape> = {
  [K in keyof S as undefined extends ReturnType<S[K]> ? never : K]: ReturnType<S[K]>;
} & {
  [K in keyof S as undefined extends ReturnType<S[K]> ? K : never]?: Exclude<ReturnType<S[K]>, undefined> | undefined;
};
type SchemaIn<S extends SchemaShape> = {
  [K in keyof S]?: Exclude<ReturnType<S[K]>, undefined> | undefined;
};

const str: FieldParser<string | undefined> = (v) => (typeof v === 'string' ? v : undefined);
const ne: FieldParser<string | undefined> = (v) => (typeof v === 'string' && v.length >= 1 ? v : undefined);
const bool: FieldParser<boolean | undefined> = (v) => (typeof v === 'boolean' ? v : undefined);
const en =
  <const V extends readonly string[]>(vals: V): FieldParser<V[number] | undefined> =>
  (v) =>
    typeof v === 'string' && vals.includes(v) ? (v as V[number]) : undefined;
const e = <const V extends readonly [string, ...string[]]>(...vals: V) => en(vals);
const view = e('table', 'cards');
const range: FieldParser<'7' | '30' | '90' | undefined> = (v) => {
  if (typeof v !== 'string' && typeof v !== 'number') return undefined;
  const s = String(v);
  return s === '7' || s === '30' || s === '90' ? s : undefined;
};
const days: FieldParser<7 | 30 | 90 | undefined> = (v) => {
  const n = Number(v);
  return n === 7 || n === 30 || n === 90 ? n : undefined;
};
const score: FieldParser<number | undefined> = (v) => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= -1 && n <= 1 ? n : undefined;
};
const strLen =
  (min: number, max: number): FieldParser<string | undefined> =>
  (v) =>
    typeof v === 'string' && v.length >= min && v.length <= max ? v : undefined;
const cursor = strLen(1, 200);
const id160 = strLen(1, 160);
const backTo: FieldParser<string | undefined> = (v) =>
  typeof v === 'string' && v.length >= 1 && v.length <= 2048 && safeInternalPath(v) !== undefined ? v : undefined;
const arrOf =
  <T>(item: (v: unknown) => T | undefined): FieldParser<T[] | undefined> =>
  (v) => {
    if (!Array.isArray(v)) return undefined;
    const out: T[] = [];
    for (const x of v) {
      const parsed = item(x);
      if (parsed === undefined) return undefined;
      out.push(parsed);
    }
    return out;
  };
const nonNegInt: FieldParser<number | undefined> = (v) => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
};
const clampedInt =
  (min: number, max: number, def: number): FieldParser<number> =>
  (v) => {
    if (v === undefined || v === null || v === '') return def;
    const n = Number(v);
    return Number.isInteger(n) && n >= min && n <= max ? n : def;
  };

export function searchObj<S extends SchemaShape>(
  shape: S,
): { types: { input: SchemaIn<S>; output: SchemaOut<S> }; parse: (raw: unknown) => SchemaOut<S> } {
  const entries = Object.entries(shape);
  return {
    types: { input: undefined as never, output: undefined as never },
    parse: (raw) => {
      const src = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
      const out: Record<string, unknown> = {};
      for (const [k, parse] of entries) {
        const val = parse(src[k]);
        if (val !== undefined) out[k] = val;
      }
      return out as SchemaOut<S>;
    },
  };
}

const resShape = { q: str, sort: e('newest', 'name') };
const qView = searchObj({ q: str, view });
const viewOnly = searchObj({ view });
const enDis = e('all', 'enabled', 'disabled');
const AGENT_TABS = T.agentTabs.map((i) => i.id);
const AGENT_INSTRUCTIONS = T.agentInstructions.map((i) => i.id);
const AGENT_SECTIONS = T.agentSections.map((i) => i.id);
const MEMORY_VIEWS = T.memoryViews.map((i) => i.id);
const KNOWLEDGE_TABS = T.knowledgeTabs.map((i) => i.id);

export const serversSearchSchema = searchObj({
  ...resShape,
  kind: e('stdio', 'http', 'generated', 'data_domain'),
  view,
});
export const agentsSearchShape = {
  ...resShape,
  status: enDis,
  role: en(E.AGENT_ROLES),
};
export const agentDetailSearchSchema = searchObj({
  tab: en(AGENT_TABS),
  instruction: en(AGENT_INSTRUCTIONS),
  section: en(AGENT_SECTIONS),
  view: en(MEMORY_VIEWS),
  file: str,
  usageDays: days,
  backTo,
});
export const skillsSearchSchema = searchObj({
  ...resShape,
  status: e('draft', 'pending', 'published', 'rejected'),
  usage: e('bound', 'unbound'),
  scope: e('internal', 'market'),
  marketView: e('all-time', 'trending', 'hot'),
  view,
});
export const pluginsSearchSchema = searchObj({ ...resShape, view });
export const pluginDetailSearchSchema = searchObj({
  tab: e('intro', 'content'),
  file: str,
  mode: e('read', 'source'),
});
export const chatSearchSchema = searchObj({
  agent: ne,
  conversation: ne,
  outputRun: ne,
  outputPath: ne,
  outputMode: e('read', 'source'),
});
export const rolesSearchSchema = searchObj({ role: str, q: str });
export const auditSearchSchema = searchObj({
  action: str,
  status: en(E.AUDIT_STATUSES),
  target: str,
  actor: str,
  actorKind: en(E.AUDIT_ACTOR_KINDS),
  range,
});
export const personalReviewsSearchSchema = searchObj({
  agent: ne,
  run: ne,
  stage: e('pending', 'generating', 'aborted', 'done'),
  view,
  create: (v): boolean | undefined =>
    typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : undefined,
});
export const personalSharesSearchSchema = searchObj({ cursor, view });
export const personalUsageSearchSchema = searchObj({
  days: clampedInt(1, 90, 30),
  agent: ne,
  status: en(E.RUN_STATUSES),
  trigger: en(E.RUN_TRIGGERS),
  cursor,
  view,
});
export const runsSearchSchema = searchObj({
  agent: str,
  status: en(E.RUN_STATUSES),
  trigger: en(E.RUN_TRIGGERS),
  range,
  view,
  preview: ne,
});
export const channelsSearchSchema = viewOnly;
export const integrationsSearchSchema = searchObj({
  tab: e('tokens', 'webhooks', 'embeds', 'im', 'playground'),
  agent: ne,
  q: str,
  tokenStatus: e('all', 'active', 'revoked'),
  webhookStatus: enDis,
  direction: e('all', 'outbound', 'inbound'),
  imPlatform: e('all', 'feishu', 'wecom', 'dingtalk', 'slack'),
  view,
});
export const personalWorkSearchSchema = searchObj({
  tab: e('conversations', 'outputs'),
  q: str,
  source: e('manual', 'scheduled'),
});
export const notificationsSearchSchema = searchObj({ filter: e('all', 'unread') });
export const schedulesSearchSchema = viewOnly;
export const personalSecuritySearchSchema = searchObj({ tab: e('sessions', 'env'), view });
export const accountsSearchSchema = searchObj({
  q: str,
  status: e('all', 'active', 'disabled'),
  role: ne,
  view,
  page: clampedInt(1, Number.MAX_SAFE_INTEGER, 1),
});
const GOVERNANCE_TABS = ['cost', 'budgets', 'departments', 'grants', 'handover', 'alerts', 'system'] as const;
export type GovernanceTab = (typeof GOVERNANCE_TABS)[number];
export const parseGovernanceTab = en(GOVERNANCE_TABS);
export const governanceSearchSchema = searchObj({
  tab: parseGovernanceTab,
  businessId: id160,
  days,
  groupBy: e('user', 'department', 'model'),
  resourceKind: en(E.RESOURCE_KINDS),
  resourceId: id160,
  resourceQ: str,
});
export const modelsSearchSchema = searchObj({ tab: e('providers', 'knowledge'), q: str, status: enDis, view });
export const securitySearchSchema = searchObj({
  tab: e('policies', 'approvals', 'events', 'violations'),
  approvalStatus: en(E.POLICY_APPROVAL_STATUSES),
  eventAction: en(E.CONTENT_POLICY_ACTIONS),
  eventSource: en(E.POLICY_SOURCE_KINDS),
  violationStatus: en(E.VIOLATION_CASE_STATUSES),
});
export const operationsSearchSchema = searchObj({
  section: e('overview', 'observability', 'health'),
  obsTab: e('slo', 'queues', 'providers'),
  windowMinutes: (v): 15 | 60 | 360 | 1440 | undefined => {
    const n = Number(v);
    return n === 15 || n === 60 || n === 360 || n === 1440 ? n : undefined;
  },
});
export const runDetailSearchSchema = searchObj({
  step: nonNegInt,
  tab: e('trace', 'delivery'),
  backTo,
});
export const evalSearchSchema = searchObj({
  agent: str,
  tab: e('runs', 'cases', 'compare'),
  run: ne,
  failedOnly: (v): '1' | undefined => (v === '1' || v === 1 ? '1' : undefined),
  caseId: ne,
  q: str,
  filter: e('all', 'llm', 'contains', 'tools'),
  base: ne,
  head: ne,
  diff: e('changed', 'regressed', 'all'),
});
export const knowledgeSearchSchema = searchObj({
  ...resShape,
  status: en(E.KNOWLEDGE_BASE_STATUSES),
  view,
});
export const runtimeEnvironmentsSearchSchema = qView;
export const runtimeEnvironmentDetailSearchSchema = searchObj({
  status: en(E.RUNTIME_ENV_VERSION_STATUSES),
  version: ne,
  tab: e('versions', 'dockerfile'),
  backTo,
});
export const dataDomainsSearchSchema = qView;
export const dataDomainDetailSearchSchema = searchObj({
  tab: e('modeling', 'sql', 'approvals', 'versions'),
  version: ne,
  approvalStatus: e('all', 'pending', 'approved', 'rejected'),
  queryStatus: en(E.DATA_DOMAIN_QUERY_LOG_STATUSES),
  run: strLen(1, 128),
  backTo,
});
export const knowledgeDetailSearchSchema = searchObj({
  panel: en(KNOWLEDGE_TABS),
  document: ne,
  page: str,
  folder: str,
  source: str,
  q: str,
  status: en(E.KNOWLEDGE_DOCUMENT_STATUSES),
  tag: ne,
  sort: e('updated', 'created', 'title'),
  folders: arrOf(str),
  tags: arrOf(str),
  kinds: arrOf(en(E.KNOWLEDGE_CONTENT_KINDS)),
  rerank: bool,
  minVectorScore: score,
  onlyRecommended: bool,
  faqPriority: bool,
  faqDirectAnswerThreshold: score,
  diagnostics: bool,
});
