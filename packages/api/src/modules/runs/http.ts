import { fail, notFound } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import { and, eq, inArray } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';

import { attachmentResponse } from '../../http/attachment.js';
import { type HttpEnv, parseRequest, requestContext } from '../../http/context.js';
import { access } from '../../http/middleware.js';
import { runExportQuerySchema } from '../../http/native-schemas.js';
import { isoPage } from '../../http/pagination.js';
import { authorizeRun, RUN_MISSING, runListOpts } from './access.js';
import { toRunDetail } from './events.js';

const qSchema = z.object({ query: runExportQuerySchema });
const exportJson = (format: string, rest: Record<string, unknown>, file: string) => {
  const body = JSON.stringify({ format, exportedAt: new Date().toISOString(), ...rest });
  return attachmentResponse(body, file, 'application/json');
};
export function registerRunExportHttp(app: Hono<HttpEnv>): void {
  const guard = access({ kind: 'permission', permissionId: 'runs.export' });
  app.get('/api/runs/export', guard, async (c) => {
    const ctx = requestContext(c);
    const q = parseRequest(c, qSchema).query;
    const page = isoPage(await repo.runs.listRuns(ctx.db, runListOpts(ctx, q, 'runs.export')));
    if (page.nextCursor !== null) fail('CONFLICT', `运行记录超过 ${q.limit} 条，请先按智能体或状态缩小范围后再导出`);
    const ids = page.items.map((item) => item.id);
    const restricted =
      ids.length === 0
        ? new Set<string>()
        : new Set(
            (
              await ctx.db
                .select({ id: schema.agentRuns.id })
                .from(schema.agentRuns)
                .innerJoin(schema.conversations, eq(schema.conversations.id, schema.agentRuns.conversationId))
                .where(and(inArray(schema.agentRuns.id, ids), eq(schema.conversations.dataDomainRestricted, true)))
            ).map((r) => r.id),
          );
    return exportJson(
      'agentport/runs@1',
      { items: page.items.filter((item) => !restricted.has(item.id)) },
      'runs.json',
    );
  });
  app.get('/api/runs/:id/export', guard, async (c) => {
    const ctx = requestContext(c);
    const id = c.req.param('id');
    await authorizeRun(ctx, id, 'runs.export');
    const d = await repo.runs.getRunDetail(ctx.db, id);
    if (!d) notFound('run', RUN_MISSING);
    if (await repo.chat.isConversationDataDomainRestricted(ctx.db, d.run.conversationId)) {
      fail('FORBIDDEN', '该会话包含受限数据域查询结果，禁止导出');
    }
    return exportJson('agentport/run-trajectory@1', toRunDetail(d), `run-${id}.json`);
  });
}
