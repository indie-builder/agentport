import * as s from '@agentport/shared';
import { z } from 'zod';
import { o, okOutput, reqId, scope, sf, trimStr } from './base.js';

export const evalCaseSchema = o({
  ...sf('id agentId name prompt expectation createdBy'),
  judgeMode: s.evalJudgeModeSchema,
  expectedTools: s.evalToolNamesSchema.nullable(),
  forbiddenTools: s.evalToolNamesSchema.nullable(),
  createdAt: z.iso.datetime(),
});
export const createEvalCaseSchema = s.evalCaseFieldsSchema.extend({ agentId: reqId });
export const patchEvalCaseSchema = createEvalCaseSchema.omit({ agentId: true }).partial().extend({
  expectation: s.evalCaseFieldsSchema.shape.expectation.removeDefault().optional(),
  judgeMode: s.evalJudgeModeSchema.optional(),
});
export const evalCaseListQuerySchema = s.pageQuerySchema.extend({ agentId: reqId.optional() });
export const evalCaseExportQuerySchema = o({ agentId: reqId });
export const evalImportBodySchema = o({ agentId: reqId, dataset: s.evalDatasetSchema });

const fromRunBody = o({
  runId: reqId,
  name: trimStr(128).optional(),
  expectation: trimStr(5000),
  judgeMode: s.evalJudgeModeSchema.default('contains'),
  confirmed: z.literal(true),
  feedbackId: z.string().min(1).max(200).optional(),
});
const sampleOut = z.array(o(sf('runId conversationId title prompt endedAt')));
const sampleQ = o({ agentId: reqId, limit: z.coerce.number().int().min(1).max(50).default(10) });
const runCreateBody = o({
  agentId: reqId,
  target: z.enum(['published', 'draft']).default('published'),
});
const cases = scope({ prefix: '/eval/cases' });
const runs = scope({ prefix: '/eval/runs' });
const readCases = cases.access('eval.read');
const manageCases = cases.access('eval.manage');
const readRuns = runs.access('eval.read');

export const evalContract = {
  cases: {
    list: readCases.get('', s.cursorPageSchema(evalCaseSchema), { query: evalCaseListQuerySchema }),
    create: manageCases.created('', evalCaseSchema, { body: createEvalCaseSchema }),
    update: manageCases.patch('/{id}', evalCaseSchema, {
      params: s.idParams,
      body: patchEvalCaseSchema,
    }),
    remove: manageCases.delVoid('/{id}', { params: s.idParams }),
    import: manageCases.created('/import', s.evalDatasetImportResultSchema, {
      body: evalImportBodySchema,
    }),
    fromRun: manageCases.created('/from-run', evalCaseSchema, {
      errors: ['CONFLICT'],
      body: fromRunBody,
    }),
    sampleCandidates: readCases.get('/sample-candidates', sampleOut, { query: sampleQ }),
  },
  runs: {
    list: readRuns.get('', s.evalRunPageSchema, { query: s.evalRunListQuerySchema }),
    create: runs.accepted('', 'eval.execute', o(sf('evalRunId')), {
      rateLimit: 10,
      errors: ['EVAL_RUN_IN_PROGRESS'],
      body: runCreateBody,
    }),
    cancel: runs.accepted('/{id}/cancel', 'eval.manage', okOutput, { params: s.idParams }),
    compare: readRuns.get('/{id}/compare', s.evalComparisonSchema, {
      errors: ['EVAL_RUN_IN_PROGRESS'],
      params: s.idParams,
      query: o({ head: reqId }),
    }),
    detail: readRuns.get('/{id}', s.evalRunDetailSchema, { params: s.idParams }),
  },
};
