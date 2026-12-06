import { fail, readConversationAttachment } from '@agentport/core';
import { repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';

import { authorize } from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import * as H from '../../http/context.js';
import { access } from '../../http/middleware.js';
import { beginSse } from '../../http/sse.js';
import * as O from '../../lib/outputs.js';
import { authorizeRun } from '../runs/access.js';
import { relayRunEvents } from '../runs/stream.js';
import * as A from './access.js';

const idStr = z.string().min(1);
const runReq = z.object({ params: z.object({ runId: idStr }) });
const outputReq = z.object({
  params: z.object({ id: S.outputOwnerIdSchema, runId: S.outputOwnerIdSchema }),
  query: z.object({ path: S.outputPathSchema }),
});
const attachReq = z.object({ params: z.object({ id: idStr, attachmentId: idStr }) });

async function readOut(c: H.HttpContext) {
  const ctx = H.requestContext(c);
  const { params: p, query: q } = H.parseRequest(c, outputReq);
  const conv = await A.loadReadableConversation(ctx, p.id);
  return A.readConvOutput(ctx, conv, p.runId, q.path);
}
const unavail = (reason: 'missing' | 'forbidden') => ({ kind: 'unavailable' as const, reason });

export function registerChatHttp(app: Hono<H.HttpEnv>, deps: H.NativeHttpDependencies): void {
  const readConv = access({ kind: 'permission', permissionId: 'conversations.read' });
  const readRuns = access({ kind: 'permission', permissionId: 'runs.read' });
  app.on('POST', '/api/chat', requestBodyLimit(S.ATTACHMENT_LIMITS.bodyBytes));
  app.get('/api/chat/:runId/events', readRuns, async (c) => {
    const [ctx, { runId }] = [H.requestContext(c), H.parseRequest(c, runReq).params];
    const initialRun = await authorizeRun(ctx, runId, 'runs.read');
    const isPlat =
      ctx.principal?.kind === 'user' &&
      ctx.principal.grants.some((g) => g.permissionId === 'runs.read' && g.scope === 'platform');
    beginSse(c, deps.timeout);
    const load = async () => {
      const cur = await repo.chat.getRun(ctx.db, runId);
      if (cur === null) return unavail('missing');
      if (!isPlat) {
        const r = { objectId: cur.id, createdBy: cur.initiatedBy, privateContent: true };
        const ok = await authorize(ctx, 'runs.read', r).then(
          () => true,
          () => false,
        );
        if (!ok) return unavail('forbidden');
      }
      return { kind: 'run' as const, run: cur };
    };
    const unavailableMsg = (r: 'missing' | 'forbidden') =>
      r === 'missing' ? '运行记录已不存在，已停止接收。' : '当前账户已无权读取该运行，已停止接收。';
    const domain = { load, unavailableMsg, prefix: 'sse' };
    const lastEventId = c.req.header('last-event-id');
    const o = { signal: c.req.raw.signal, runId, initialRun, log: ctx.log, domain, lastEventId };
    return streamSSE(c, (stream) => relayRunEvents({ ...o, stream }));
  });
  app.get('/api/conversations/:id/outputs/:runId/content', readConv, async (c) => {
    const { file, data } = await readOut(c);
    const prev = O.previewText(data, file.mediaType);
    if (!prev.ok) fail(prev.code, prev.message);
    return c.json(S.outputContentSchema.parse({ file, content: prev.content }));
  });
  app.get('/api/conversations/:id/outputs/:runId/download', readConv, async (c) => {
    const { file, data } = await readOut(c);
    return attachmentResponse(new Uint8Array(data), file.path, O.safeMediaType(file.mediaType));
  });
  app.get('/api/conversations/:id/attachments/:attachmentId/download', readConv, async (c) => {
    const [ctx, { id, attachmentId }] = [H.requestContext(c), H.parseRequest(c, attachReq).params];
    const conv = await A.loadReadableConversation(ctx, id);
    const attachment = await repo.chat.findConversationAttachment(ctx.db, conv.id, attachmentId);
    const slug = attachment ? await repo.agents.findAgentSlug(ctx.db, conv.agentId) : null;
    if (!attachment || slug === null) fail('NOT_FOUND', A.ATTACHMENT_MISSING_MESSAGE);
    const opt = { root: ctx.config.WORKSPACES_DIR, slug, conversationId: conv.id, attachment };
    return A.sendAttachmentFile(() => readConversationAttachment(opt));
  });
}
