import { z } from 'zod';
import { accountNameSchema, permissionGrantSchema, roleSummarySchema } from './access.js';
import { agentResourceVersionsSchema } from './agent.js';
import { publicRunQuestionSchema } from './chat.js';
import { resolvedRuntimeEnvironmentSchema } from './mcp.js';
import { runTriggerSchema } from './ops.js';
import { outputShareSchema } from './outputs.js';
import * as h from './schema-helpers.js';

const { cursorPageSchema, pageQuerySchema, runErrorKindSchema, runStatusSchema } = h;

const { obj: o, strictObj: so, str: s, bool: b, num: n, reqStr: rs, nullStr: ns, optStr: os } = h;
const { arr: a, en, lit, nullNum: nm, sf, nsf, osf, nf, nmf, nnf, tsf } = h;

export const runListItemSchema = o({
  ...sf('id agentId'),
  ...nsf('agentName startedAt endedAt costUsd error'),
  ...nmf('latencyMs turns inputTokens outputTokens'),
  status: runStatusSchema,
  trigger: runTriggerSchema.optional(),
  scheduleId: ns.optional(),
  agentVersion: nm.optional(),
});
export type RunListItem = z.infer<typeof runListItemSchema>;

const runStepTextBase = { at: s, text: s, messageId: os };
export const runStepSchema = z.discriminatedUnion('kind', [
  o({ kind: lit('user'), ...runStepTextBase }),
  o({ kind: lit('assistant'), ...runStepTextBase }),
  o({
    kind: lit('tool'),
    at: s,
    ...nsf('name toolUseId parentToolUseId'),
    content: z.unknown(),
    result: z.unknown().optional(),
    question: publicRunQuestionSchema.optional(),
  }),
]);
export type RunStep = z.infer<typeof runStepSchema>;
export const runDetailSchema = o({
  run: runListItemSchema.extend({
    conversationId: s,
    ...nsf('initiatedBy sessionId sandboxId'),
    runtimeEnvironment: resolvedRuntimeEnvironmentSchema.nullable(),
    errorKind: runErrorKindSchema.nullable().optional(),
  }),
  steps: a(runStepSchema),
  conversation: o(sf('id agentId title')),
});
export type RunDetail = z.infer<typeof runDetailSchema>;
export const recentRunSchema = runListItemSchema.pick(
  h.keysMask('id agentId agentName status startedAt endedAt costUsd turns latencyMs error'),
);
export type RecentRun = z.infer<typeof recentRunSchema>;

export const overviewSchema = o({
  window: o({ days: n, since: s }),
  counts: o({ ...nf('servers agents runs running failed tokens costUsd'), avgLatencyMs: nm }),
  agents: a(
    o({
      ...sf('agentId name slug'),
      ...nsf('createdAt lastRunStartTime'),
      enabled: b,
      ...nf('runCount totalCost errorRate totalTokens'),
      ...nmf('latencyP50 latencyP99'),
    }),
  ),
  recent: a(recentRunSchema),
});
export type Overview = z.infer<typeof overviewSchema>;
export type OverviewAgentRow = z.infer<typeof overviewSchema>['agents'][number];
export const overviewTimeseriesSchema = a(o({ date: s, ...nf('runs failed costUsd tokens') }));
export type OverviewTimeseriesPoint = z.infer<typeof overviewTimeseriesSchema>[number];

export const evalJudgeModeSchema = en(['contains', 'llm']);
export type EvalJudgeMode = z.infer<typeof evalJudgeModeSchema>;
export const evalRunStatusSchema = en(['running', 'succeeded', 'failed', 'cancelled']);
export type EvalRunStatus = z.infer<typeof evalRunStatusSchema>;
export const evalToolNamesSchema = a(rs.max(200)).max(50);
export const evalCaseFieldsSchema = o({
  name: h.trimmedStr(128),
  prompt: rs.max(20_000),
  expectation: s.max(5_000).default(''),
  judgeMode: evalJudgeModeSchema.default('contains'),
  ...h.optf('expectedTools forbiddenTools', evalToolNamesSchema),
});
export const evalDatasetSchema = o({
  format: lit('agentport/eval@1'),
  exportedAt: h.isoTimestamp,
  cases: a(evalCaseFieldsSchema).max(500),
});
export type EvalDataset = z.infer<typeof evalDatasetSchema>;
export const evalDatasetImportResultSchema = o({ ...nnf('imported skipped'), warnings: h.strList });
export type EvalDatasetImportResult = z.infer<typeof evalDatasetImportResultSchema>;

export const evalRunSchema = o({
  ...sf('id agentId createdAt'),
  status: evalRunStatusSchema,
  agentVersion: nm.optional(),
  resourceVersions: agentResourceVersionsSchema.nullable().optional(),
  ...nf('total passed'),
  ...nsf('error finishedAt'),
});
export type EvalRun = z.infer<typeof evalRunSchema>;
export const evalRunPageSchema = cursorPageSchema(evalRunSchema);
export type EvalRunPage = z.infer<typeof evalRunPageSchema>;
export const evalRunListQuerySchema = pageQuerySchema.extend({ agentId: rs.optional() });
export const evalResultSchema = o({
  ...sf('name prompt expectation output'),
  ...nsf('caseId judgeReason runId'),
  passed: b,
});
export const evalRunExportSchema = o({
  format: lit('agentport/eval-run@1'),
  exportedAt: h.isoTimestamp,
  configurationPinned: lit(false),
  evalRun: evalRunSchema,
  results: a(evalResultSchema).max(500),
});
export type EvalRunExport = z.infer<typeof evalRunExportSchema>;
const cmpA = ['improved', 'regressed', 'unchanged', 'changed_inputs'] as const;
const cmpB = ['base_only', 'head_only', 'unverified'] as const;
export const evalComparisonRowSchema = o({
  key: s,
  status: en([...cmpA, ...cmpB]),
  base: evalResultSchema.nullable(),
  head: evalResultSchema.nullable(),
});
export const evalComparisonSchema = o({
  baseRun: evalRunSchema,
  headRun: evalRunSchema,
  rows: a(evalComparisonRowSchema),
});
export type EvalComparison = z.infer<typeof evalComparisonSchema>;
export const evalRunDetailSchema = o({ evalRun: evalRunSchema, results: a(evalResultSchema) });

export const updatePersonalProfileInputSchema = so({ name: accountNameSchema }).refine(
  (v) => v.name.trim().length > 0,
  { message: '姓名不能只包含空白字符', path: ['name'] },
);
export const personalProfileSchema = o(sf('businessId username name'));
export type PersonalProfile = z.infer<typeof personalProfileSchema>;
export const authMeSchema = z.discriminatedUnion('authenticated', [
  o({ authenticated: lit(false) }),
  o({
    authenticated: lit(true),
    user: personalProfileSchema,
    roles: a(roleSummarySchema),
    grants: a(permissionGrantSchema),
  }),
]);
export type AuthMe = z.infer<typeof authMeSchema>;
export const personalSessionSchema = o({
  id: s,
  ...tsf('createdAt updatedAt expiresAt'),
  ...nsf('ipAddress userAgent'),
  current: b,
});
export type PersonalSession = z.infer<typeof personalSessionSchema>;
export const personalSessionListSchema = o({ items: a(personalSessionSchema) });
export type PersonalSessionList = z.infer<typeof personalSessionListSchema>;

export const personalOutputShareSchema = outputShareSchema.extend(
  sf('conversationId conversationTitle agentId'),
);
export type PersonalOutputShare = z.infer<typeof personalOutputShareSchema>;
export const personalOutputShareListSchema = cursorPageSchema(personalOutputShareSchema);
export type PersonalOutputShareList = z.infer<typeof personalOutputShareListSchema>;
export const personalUsageSummarySchema = o({
  days: h.int.min(1).max(90),
  ...tsf('since until'),
  ...nnf(
    'runCount succeeded failed cancelled timeout queued running inputTokens outputTokens costRecordedRuns costMissingRuns',
  ),
  costUsd: ns,
});
export type PersonalUsageSummary = z.infer<typeof personalUsageSummarySchema>;
export const personalRunSchema = runListItemSchema.extend({
  trigger: runTriggerSchema,
  createdAt: h.isoTimestamp,
  conversationId: ns,
});
export type PersonalRun = z.infer<typeof personalRunSchema>;
export const personalRunListSchema = cursorPageSchema(personalRunSchema);
export type PersonalRunList = z.infer<typeof personalRunListSchema>;
export const personalShareListQuerySchema = pageQuerySchema.strict();
const usageDaysField = h.intLimit(1, 90, 30);
export const personalUsageQuerySchema = so({ days: usageDaysField });
export const personalRunListQuerySchema = pageQuerySchema
  .extend({
    days: usageDaysField,
    agentId: rs.optional(),
    status: runStatusSchema.optional(),
    trigger: runTriggerSchema.optional(),
  })
  .strict();
export type PersonalRunListQuery = z.infer<typeof personalRunListQuerySchema>;
export const personalRunExportQuerySchema = personalRunListQuerySchema
  .omit({ cursor: true, limit: true })
  .strict();
export type PersonalRunExportQuery = z.infer<typeof personalRunExportQuerySchema>;
export const personalRunExportSchema = o({
  format: lit('agentport/personal-usage@1'),
  exportedAt: h.isoTimestamp,
  items: a(personalRunSchema),
  truncated: b,
});
export type PersonalRunExport = z.infer<typeof personalRunExportSchema>;
export const personalOutputListQuerySchema = so({
  q: s.trim().max(128).optional(),
  limit: pageQuerySchema.shape.limit,
});
export const personalOutputItemSchema = o({
  ...sf('conversationId conversationTitle agentId agentName runId path mimeType createdAt'),
  size: n,
});
export type PersonalOutputItem = z.infer<typeof personalOutputItemSchema>;
export const personalOutputListSchema = o({ items: a(personalOutputItemSchema), truncated: b });
export type PersonalOutputList = z.infer<typeof personalOutputListSchema>;

const skA = ['agent', 'conversation', 'knowledge', 'server'] as const;
const skB = ['skill', 'plugin', 'output'] as const;
export const searchKindSchema = en([...skA, ...skB]);
export const searchItemSchema = o({
  kind: searchKindSchema,
  ...sf('id title'),
  subtitle: s.default(''),
  ...osf('updatedAt conversationId agentId runId path'),
});
export type SearchItem = z.infer<typeof searchItemSchema>;
export const searchQuerySchema = o({ q: h.trimmedStr(128), limit: h.intLimit(1, 20, 5) });
export type SearchQuery = z.infer<typeof searchQuerySchema>;
export const searchResponseSchema = o({ items: a(searchItemSchema) });
export type SearchResponse = z.infer<typeof searchResponseSchema>;
