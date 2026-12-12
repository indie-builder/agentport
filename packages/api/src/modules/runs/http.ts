import { fail, notFound } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import { and, eq, inArray } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';

import { attachmentResponse } from '../../http/attachment.js';
import { actorOf, type HttpEnv, parseRequest, requestContext } from '../../http/context.js';
import { access } from '../../http/middleware.js';
import { runExportQuerySchema } from '../../http/native-schemas.js';
import { requireCursorPage } from '../../http/pagination.js';
import { authorizeRun, RUN_MISSING, runListOpts } from './access.js';

const qSchema = z.object({ query: runExportQuerySchema });
const exportJson = (format: string, rest: Record<string, unknown>, file: string) =>
  attachmentResponse(
    JSON.stringify({ format, exportedAt: new Date().toISOString(), ...rest }),
    file,
    'application/json',
  );

export function registerRunExportHttp(app: Hono<HttpEnv>): void {
  const guard = access({ kind: 'permission', permissionId: 'runs.export' });
  app.get('/api/runs/export', guard, async (c) => {
    const [ctx, q] = [requestContext(c), parseRequest(c, qSchema).query];
    const page = requireCursorPage(await repo.runs.listRuns(ctx.db, runListOpts(ctx, q, 'runs.export')));
    if (page.nextCursor !== null) fail('CONFLICT', `运行记录超过 ${q.limit} 条，请先按智能体或状态缩小范围后再导出`);
    const ids = page.items.map((item) => item.id);
    const rows = ids.length
      ? await ctx.db
          .select({ id: schema.agentRuns.id })
          .from(schema.agentRuns)
          .innerJoin(schema.conversations, eq(schema.conversations.id, schema.agentRuns.conversationId))
          .where(and(inArray(schema.agentRuns.id, ids), eq(schema.conversations.dataDomainRestricted, true)))
      : [];
    const restricted = new Set(rows.map((r) => r.id));
    const items = page.items.filter((i) => !restricted.has(i.id));
    await repo.audit.writeAudit(ctx.db, ctx.log, {
      actor: actorOf(ctx),
      action: 'agent.run.exported',
      input: {
        mode: 'list',
        count: items.length,
        excludedRestricted: restricted.size,
        ...(q.agentId && { agentId: q.agentId }),
        ...(q.status && { status: q.status }),
        ...(q.trigger && { trigger: q.trigger }),
        ...(q.since && { since: q.since }),
      },
      status: 'ok',
      requestId: ctx.requestId,
    });
    return exportJson('agentport/runs@1', { items }, 'runs.json');
  });
  app.get('/api/runs/:id/export', guard, async (c) => {
    const [ctx, id] = [requestContext(c), c.req.param('id')];
    await authorizeRun(ctx, id, 'runs.export');
    const d = (await repo.runs.getRunDetail(ctx.db, id)) ?? notFound('run', RUN_MISSING);
    if (await repo.chat.isConversationDataDomainRestricted(ctx.db, d.run.conversationId))
      fail('FORBIDDEN', '该会话包含受限数据域查询结果，禁止导出');
    await repo.audit.writeAudit(ctx.db, ctx.log, {
      actor: actorOf(ctx),
      action: 'agent.run.exported',
      target: id,
      input: {
        mode: 'trajectory',
        agentId: d.run.agentId,
        conversationId: d.run.conversationId,
        steps: d.steps.length,
      },
      status: 'ok',
      requestId: ctx.requestId,
    });
    return exportJson('agentport/run-trajectory@1', d, `run-${id}.json`);
  });
}
