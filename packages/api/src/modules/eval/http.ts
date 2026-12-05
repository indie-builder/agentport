import { evalCaseExportQuerySchema } from '@agentport/contract/eval';
import { AGENT_SELECTION_MISSING_MESSAGE, fail } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import { evalRunExportSchema } from '@agentport/shared';
import { asc, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { authorizeObject } from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import { type HttpEnv, requestContext } from '../../http/context.js';
import { EVAL_RUN_MISSING_MESSAGE, INVALID_REQUEST_FALLBACK_MESSAGE } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { isoDates } from '../../lib/iso.js';

const LIM = 500;
const MAX_B = 1024 * 1024;
const evalRead = access({ kind: 'permission', permissionId: 'eval.read' });
const ec = schema.evalCases;
function jsonExp(payload: unknown, filename: string, overMsg: string): Response {
  const body = JSON.stringify(payload, null, 2);
  if (Buffer.byteLength(body, 'utf8') > MAX_B) fail('CONFLICT', overMsg);
  return attachmentResponse(body, filename, 'application/json; charset=utf-8');
}

export function registerEvalHttp(app: Hono<HttpEnv>): void {
  app.get('/api/eval/cases/export', evalRead, async (c) => {
    const ctx = requestContext(c);
    const qs = Object.fromEntries(new URL(ctx.request.url).searchParams);
    const p = evalCaseExportQuerySchema.safeParse(qs);
    if (!p.success)
      fail('INVALID_INPUT', p.error.issues[0]?.message ?? INVALID_REQUEST_FALLBACK_MESSAGE);
    const { agentId } = p.data;
    await authorizeObject(ctx, 'eval.read', { agentId }, AGENT_SELECTION_MISSING_MESSAGE);
    const { name, prompt, expectation, judgeMode, expectedTools, forbiddenTools } = ec;
    const cols = { name, prompt, expectation, judgeMode, expectedTools, forbiddenTools };
    const q = ctx.db.select(cols).from(ec).where(eq(ec.agentId, agentId));
    const rows = await q.orderBy(asc(ec.createdAt), asc(ec.id)).limit(LIM + 1);
    if (rows.length > LIM) fail('CONFLICT', `用例超过 ${LIM} 条，请拆分成多个数据集后导出`);
    const cases = rows.map(({ expectedTools: e, forbiddenTools: f, ...r }) => ({
      ...r,
      ...(e ? { expectedTools: e } : {}),
      ...(f ? { forbiddenTools: f } : {}),
    }));
    const data = { format: 'agentport/eval@1', exportedAt: new Date().toISOString(), cases };
    return jsonExp(data, 'eval-cases.json', '导出内容超过 1 MiB，请拆分成多个数据集后导出');
  });
  app.get('/api/eval/runs/:id/export', evalRead, async (c) => {
    const ctx = requestContext(c);
    const d =
      (await repo.evalRepo.getRunDetail(ctx.db, c.req.param('id'), LIM + 1)) ??
      fail('NOT_FOUND', EVAL_RUN_MISSING_MESSAGE);
    const res = { agentId: d.evalRun.agentId };
    await authorizeObject(ctx, 'eval.read', res, AGENT_SELECTION_MISSING_MESSAGE);
    if (d.evalRun.status === 'running')
      fail('EVAL_RUN_IN_PROGRESS', '评估运行尚未结束，无法导出结果');
    if (d.results.length > LIM) fail('CONFLICT', `结果超过 ${LIM} 条，请拆分为多次运行后再导出`);
    const h = { format: 'agentport/eval-run@1', exportedAt: new Date().toISOString() };
    const raw = {
      ...h,
      configurationPinned: false,
      evalRun: isoDates(d.evalRun),
      results: d.results,
    };
    const over = '导出内容超过 1 MiB，请拆分为多次运行后再导出';
    return jsonExp(evalRunExportSchema.parse(raw), 'eval-result.json', over);
  });
}
