import { z } from 'zod';
import { agentResourceVersionsSchema } from './agent-definition.js';
import { runTriggerSchema } from './ops.js';
import { cursorPageSchema, pageQuerySchema } from './pagination.js';
import { publicRunQuestionSchema } from './questions.js';
import { runErrorKindSchema, runStatusSchema } from './run-state.js';
import { resolvedRuntimeEnvironmentSchema } from './runtime-environment.js';
import { isoTimestamp, nonNegInt, nullStr, optStr, reqStr, trimmedStr } from './schema-helpers.js';

export const runListItemSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  agentName: nullStr,
  status: runStatusSchema,
  startedAt: nullStr,
  endedAt: nullStr,
  latencyMs: z.number().nullable(),
  costUsd: nullStr,
  turns: z.number().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  error: nullStr,
  trigger: runTriggerSchema.optional(),
  scheduleId: nullStr.optional(),
  agentVersion: z.number().nullable().optional(),
});
export type RunListItem = z.infer<typeof runListItemSchema>;

const runStepTextBase = { at: z.string(), text: z.string(), messageId: optStr };

export const runStepSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), ...runStepTextBase }),
  z.object({ kind: z.literal('assistant'), ...runStepTextBase }),
  z.object({
    kind: z.literal('tool'),
    at: z.string(),
    name: nullStr,
    toolUseId: nullStr,
    content: z.unknown(),
    result: z.unknown().optional(),
    parentToolUseId: nullStr,
    question: publicRunQuestionSchema.optional(),
  }),
]);
export type RunStep = z.infer<typeof runStepSchema>;

export const runDetailSchema = z.object({
  run: runListItemSchema.extend({
    conversationId: z.string(),
    initiatedBy: nullStr,
    sessionId: nullStr,
    sandboxId: nullStr,
    runtimeEnvironment: resolvedRuntimeEnvironmentSchema.nullable(),
    errorKind: runErrorKindSchema.nullable().optional(),
  }),
  steps: z.array(runStepSchema),
  conversation: z.object({ id: z.string(), agentId: z.string(), title: z.string() }),
});
export type RunDetail = z.infer<typeof runDetailSchema>;

export const recentRunSchema = runListItemSchema.pick({
  id: true,
  agentId: true,
  agentName: true,
  status: true,
  startedAt: true,
  endedAt: true,
  costUsd: true,
  turns: true,
  latencyMs: true,
  error: true,
});
export type RecentRun = z.infer<typeof recentRunSchema>;

export const overviewSchema = z.object({
  window: z.object({ days: z.number(), since: z.string() }),
  counts: z.object({
    servers: z.number(),
    agents: z.number(),
    runs: z.number(),
    running: z.number(),
    failed: z.number(),
    tokens: z.number(),
    costUsd: z.number(),
    avgLatencyMs: z.number().nullable(),
  }),
  agents: z.array(
    z.object({
      agentId: z.string(),
      name: z.string(),
      slug: z.string(),
      createdAt: z.string().nullable(),
      enabled: z.boolean(),
      lastRunStartTime: z.string().nullable(),
      runCount: z.number(),
      totalCost: z.number(),
      errorRate: z.number(),
      latencyP50: z.number().nullable(),
      latencyP99: z.number().nullable(),
      totalTokens: z.number(),
    }),
  ),
  recent: z.array(recentRunSchema),
});
export type Overview = z.infer<typeof overviewSchema>;
export type OverviewAgentRow = z.infer<typeof overviewSchema>['agents'][number];

export const overviewTimeseriesSchema = z.array(
  z.object({
    date: z.string(),
    runs: z.number(),
    failed: z.number(),
    costUsd: z.number(),
    tokens: z.number(),
  }),
);
export type OverviewTimeseriesPoint = z.infer<typeof overviewTimeseriesSchema>[number];

export const evalJudgeModeSchema = z.enum(['contains', 'llm']);
export type EvalJudgeMode = z.infer<typeof evalJudgeModeSchema>;

export const evalRunStatusSchema = z.enum(['running', 'succeeded', 'failed', 'cancelled']);
export type EvalRunStatus = z.infer<typeof evalRunStatusSchema>;

export const evalToolNamesSchema = z.array(reqStr.max(200)).max(50);

export const evalCaseFieldsSchema = z.object({
  name: trimmedStr(128),
  prompt: reqStr.max(20_000),
  expectation: z.string().max(5_000).default(''),
  judgeMode: evalJudgeModeSchema.default('contains'),
  expectedTools: evalToolNamesSchema.optional(),
  forbiddenTools: evalToolNamesSchema.optional(),
});

export const evalDatasetSchema = z.object({
  format: z.literal('agentport/eval@1'),
  exportedAt: isoTimestamp,
  cases: z.array(evalCaseFieldsSchema).max(500),
});
export type EvalDataset = z.infer<typeof evalDatasetSchema>;

export const evalDatasetImportResultSchema = z.object({
  imported: nonNegInt,
  skipped: nonNegInt,
  warnings: z.array(z.string()),
});
export type EvalDatasetImportResult = z.infer<typeof evalDatasetImportResultSchema>;

export const evalRunSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  status: evalRunStatusSchema,
  agentVersion: z.number().nullable().optional(),
  resourceVersions: agentResourceVersionsSchema.nullable().optional(),
  total: z.number(),
  passed: z.number(),
  error: nullStr,
  createdAt: z.string(),
  finishedAt: nullStr,
});
export type EvalRun = z.infer<typeof evalRunSchema>;

export const evalRunPageSchema = cursorPageSchema(evalRunSchema);
export type EvalRunPage = z.infer<typeof evalRunPageSchema>;

export const evalRunListQuerySchema = pageQuerySchema.extend({ agentId: reqStr.optional() });

export const evalResultSchema = z.object({
  caseId: nullStr,
  name: z.string(),
  prompt: z.string(),
  expectation: z.string(),
  passed: z.boolean(),
  output: z.string(),
  judgeReason: nullStr,
  runId: nullStr,
});

export const evalRunExportSchema = z.object({
  format: z.literal('agentport/eval-run@1'),
  exportedAt: isoTimestamp,
  configurationPinned: z.literal(false),
  evalRun: evalRunSchema,
  results: z.array(evalResultSchema).max(500),
});
export type EvalRunExport = z.infer<typeof evalRunExportSchema>;

export const evalComparisonRowSchema = z.object({
  key: z.string(),
  status: z.enum([
    'improved',
    'regressed',
    'unchanged',
    'changed_inputs',
    'base_only',
    'head_only',
    'unverified',
  ]),
  base: evalResultSchema.nullable(),
  head: evalResultSchema.nullable(),
});

export const evalComparisonSchema = z.object({
  baseRun: evalRunSchema,
  headRun: evalRunSchema,
  rows: z.array(evalComparisonRowSchema),
});
export type EvalComparison = z.infer<typeof evalComparisonSchema>;

export const evalRunDetailSchema = z.object({
  evalRun: evalRunSchema,
  results: z.array(evalResultSchema),
});
