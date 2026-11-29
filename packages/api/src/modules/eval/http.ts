import { evalCaseExportQuerySchema } from '@agentport/contract/eval';
import { AGENT_SELECTION_MISSING_MESSAGE, fail } from '@agentport/core';
import { type Database, repo, schema } from '@agentport/db';
import {
  DEFAULT_JOB_RETENTION,
  type EvalDatasetImportResult,
  type evalDatasetSchema,
  evalRunExportSchema,
} from '@agentport/shared';
import { asc, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import type { z } from 'zod';
import { authorizeObject } from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import { type HttpEnv, requestContext } from '../../http/context.js';
import { EVAL_RUN_MISSING_MESSAGE, INVALID_REQUEST_FALLBACK_MESSAGE } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { serializeDates } from '../../http/route-helpers.js';
import { getEvalQueue, getQueue } from '../../queue/producer.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';

const EXPORT_LIMIT = 500;
export const toEvalRun = (row: repo.evalRepo.EvalRunSummary) => serializeDates(row);
export const importEvalCases = (
  db: Database,
  agentId: string,
  dataset: z.infer<typeof evalDatasetSchema>,
  createdBy: string,
): Promise<EvalDatasetImportResult> =>
  repo.evalRepo.importCases(db, agentId, dataset.cases, createdBy);

export async function startEvalRun(
  db: Database,
  agentId: string,
  createdBy: string,
  target: 'published' | 'draft' = 'published',
): Promise<{ evalRunId: string }> {
  await requireRunQueueCapacity(undefined, [getQueue(), getEvalQueue()]);
  const evalRun = await repo.evalRepo.startRun(db, agentId, createdBy, target);
  if (!evalRun) fail('EVAL_RUN_IN_PROGRESS', '该智能体已有正在运行的评估');
  try {
    await getEvalQueue().add(
      'eval-run',
      { evalRunId: evalRun.id },
      { jobId: evalRun.id, ...DEFAULT_JOB_RETENTION },
    );
  } catch {
    try {
      if (await repo.evalRepo.failUnclaimedEvalRun(db, evalRun.id, '评估入队失败，请稍后重试')) {
        await getEvalQueue()
          .getJob(evalRun.id)
          .then((j) => j?.remove())
          .catch(() => undefined);
      }
    } catch {}
    fail('SERVICE_UNAVAILABLE', '评估入队失败，请稍后重试');
  }
  return { evalRunId: evalRun.id };
}

function jsonExportResponse(filename: string, payload: unknown, limitMessage: string): Response {
  const body = JSON.stringify(payload, null, 2);
  if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) fail('CONFLICT', limitMessage);
  return attachmentResponse(body, filename, 'application/json; charset=utf-8');
}

export function registerEvalHttp(app: Hono<HttpEnv>): void {
  const readEval = access({ kind: 'permission', permissionId: 'eval.read' });

  app.get('/api/eval/cases/export', readEval, async (c) => {
    const context = requestContext(c);
    const parsed = evalCaseExportQuerySchema.safeParse(
      Object.fromEntries(new URL(context.request.url).searchParams),
    );
    if (!parsed.success)
      fail('INVALID_INPUT', parsed.error.issues[0]?.message ?? INVALID_REQUEST_FALLBACK_MESSAGE);
    const { agentId } = parsed.data;
    await authorizeObject(context, 'eval.read', { agentId }, AGENT_SELECTION_MISSING_MESSAGE);
    const cases = await context.db
      .select({
        name: schema.evalCases.name,
        prompt: schema.evalCases.prompt,
        expectation: schema.evalCases.expectation,
        judgeMode: schema.evalCases.judgeMode,
        expectedTools: schema.evalCases.expectedTools,
        forbiddenTools: schema.evalCases.forbiddenTools,
      })
      .from(schema.evalCases)
      .where(eq(schema.evalCases.agentId, agentId))
      .orderBy(asc(schema.evalCases.createdAt), asc(schema.evalCases.id))
      .limit(EXPORT_LIMIT + 1);
    if (cases.length > EXPORT_LIMIT)
      fail('CONFLICT', `用例超过 ${EXPORT_LIMIT} 条，请拆分成多个数据集后导出`);
    return jsonExportResponse(
      'eval-cases.json',
      {
        format: 'agentport/eval@1',
        exportedAt: new Date().toISOString(),
        cases: cases.map(({ expectedTools, forbiddenTools, ...rest }) => ({
          ...rest,
          ...(expectedTools === null ? {} : { expectedTools }),
          ...(forbiddenTools === null ? {} : { forbiddenTools }),
        })),
      },
      '导出内容超过 1 MiB，请拆分成多个数据集后导出',
    );
  });

  app.get('/api/eval/runs/:id/export', readEval, async (c) => {
    const context = requestContext(c);
    const detail = await repo.evalRepo.getRunDetail(
      context.db,
      c.req.param('id'),
      EXPORT_LIMIT + 1,
    );
    if (!detail) fail('NOT_FOUND', EVAL_RUN_MISSING_MESSAGE);
    await authorizeObject(
      context,
      'eval.read',
      { agentId: detail.evalRun.agentId },
      AGENT_SELECTION_MISSING_MESSAGE,
    );
    if (detail.evalRun.status === 'running')
      fail('EVAL_RUN_IN_PROGRESS', '评估运行尚未结束，无法导出结果');
    if (detail.results.length > EXPORT_LIMIT)
      fail('CONFLICT', `结果超过 ${EXPORT_LIMIT} 条，请拆分为多次运行后再导出`);
    return jsonExportResponse(
      'eval-result.json',
      evalRunExportSchema.parse({
        format: 'agentport/eval-run@1',
        exportedAt: new Date().toISOString(),
        configurationPinned: false,
        evalRun: toEvalRun(detail.evalRun),
        results: detail.results,
      }),
      '导出内容超过 1 MiB，请拆分为多次运行后再导出',
    );
  });
}
