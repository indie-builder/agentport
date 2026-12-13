import {
  cleanupExpiredStagedAttachments,
  fail,
  stageAttachmentStream,
  statConversationAttachment,
} from '@agentport/core';
import { repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Hono } from 'hono';
import { z } from 'zod';

import { authorize, requireUser } from '../../http/access.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import * as H from '../../http/context.js';
import { access } from '../../http/middleware.js';
import * as O from '../../lib/outputs.js';
import { authorizeRun } from '../runs/access.js';
import { sseUnavail, streamRunSse } from '../runs/stream.js';
import * as A from './access.js';

const idStr = z.string().min(1);
const runReq = z.object({ params: z.object({ runId: idStr }) });
const outputReq = z.object({
  params: z.object({ id: S.outputOwnerIdSchema, runId: S.outputOwnerIdSchema }),
  query: z.object({ path: S.outputPathSchema }),
});
const attachReq = z.object({ params: z.object({ id: idStr, attachmentId: idStr }) });

async function readOut(c: H.HttpContext) {
  const [ctx, { params: p, query: q }] = [H.requestContext(c), H.parseRequest(c, outputReq)];
  return A.readConvOutput(ctx, await A.loadReadableConversation(ctx, p.id), p.runId, q.path);
}
async function statOut(c: H.HttpContext) {
  const [ctx, { params: p, query: q }] = [H.requestContext(c), H.parseRequest(c, outputReq)];
  return A.statConvOutput(ctx, await A.loadReadableConversation(ctx, p.id), p.runId, q.path);
}

export function registerChatHttp(app: Hono<H.HttpEnv>, deps: H.NativeHttpDependencies): void {
  const readConv = access({ kind: 'permission', permissionId: 'conversations.read' });
  const createConv = access({ kind: 'permission', permissionId: 'conversations.create' });
  const readRuns = access({ kind: 'permission', permissionId: 'runs.read' });
  app.on('POST', '/api/chat', requestBodyLimit(S.ATTACHMENT_LIMITS.bodyBytes));
  app.on('POST', '/api/chat/attachments', requestBodyLimit(S.ATTACHMENT_LIMITS.bodyBytes));
  app.post('/api/chat/attachments', createConv, async (c) => {
    const ctx = H.requestContext(c);
    const user = requireUser(ctx);
    const contentType = c.req.header('content-type') ?? '';
    if (!contentType.toLowerCase().includes('multipart/form-data'))
      fail('UNSUPPORTED_MEDIA_TYPE', '请使用 multipart/form-data 上传附件');
    const form = await c.req.raw
      .formData()
      .catch(() => fail('INVALID_INPUT', '无法解析 multipart 表单数据', { path: '/file' }));
    const entry = form.get('file');
    if (!(entry instanceof File)) fail('INVALID_INPUT', '缺少 file 文件字段', { path: '/file' });
    const staged = await stageAttachmentStream({
      root: ctx.config.WORKSPACES_DIR,
      businessId: user.businessId,
      filename: entry.name,
      stream: entry.stream(),
      declaredMime: entry.type || undefined,
      declaredSize: entry.size,
    });
    void cleanupExpiredStagedAttachments({ root: ctx.config.WORKSPACES_DIR, businessId: user.businessId }).catch(
      () => undefined,
    );
    return c.json(
      S.stagedAttachmentResponseSchema.parse({
        attachmentId: staged.id,
        name: staged.filename,
        mediaType: staged.mimeType,
        size: staged.size,
      }),
      201,
    );
  });
  app.get('/api/chat/:runId/events', readRuns, async (c) => {
    const [ctx, { runId }] = [H.requestContext(c), H.parseRequest(c, runReq).params];
    const initialRun = await authorizeRun(ctx, runId, 'runs.read');
    const isPlat =
      ctx.principal?.kind === 'user' &&
      ctx.principal.grants.some((g) => g.permissionId === 'runs.read' && g.scope === 'platform');
    return streamRunSse(c, deps, runId, initialRun, {
      load: async () => {
        const cur = await repo.chat.getRun(ctx.db, runId);
        if (cur === null) return sseUnavail('missing');
        if (!isPlat) {
          const r = { objectId: cur.id, createdBy: cur.initiatedBy, privateContent: true };
          if (
            !(await authorize(ctx, 'runs.read', r).then(
              () => true,
              () => false,
            ))
          )
            return sseUnavail('forbidden');
        }
        return { kind: 'run' as const, run: cur };
      },
      unavailableMsg: (r) =>
        r === 'missing' ? '运行记录已不存在，已停止接收。' : '当前账户已无权读取该运行，已停止接收。',
      prefix: 'sse',
    });
  });
  app.get('/api/conversations/:id/outputs/:runId/content', readConv, async (c) => {
    const { file, data } = await readOut(c);
    const prev = O.previewText(data, file.mediaType);
    if (!prev.ok) fail(prev.code, prev.message);
    return c.json(S.outputContentSchema.parse({ file, content: prev.content }));
  });
  app.get('/api/conversations/:id/outputs/:runId/download', readConv, async (c) =>
    A.sendOutputDownload(await statOut(c)),
  );
  app.get('/api/conversations/:id/attachments/:attachmentId/download', readConv, async (c) => {
    const [ctx, { id, attachmentId }] = [H.requestContext(c), H.parseRequest(c, attachReq).params];
    const conv = await A.loadReadableConversation(ctx, id);
    const attachment = await repo.chat.findConversationAttachment(ctx.db, conv.id, attachmentId);
    const slug = attachment ? await repo.agents.findAgentSlug(ctx.db, conv.agentId) : null;
    if (!attachment || slug === null) fail('NOT_FOUND', A.ATTACHMENT_MISSING_MESSAGE);
    const opt = { root: ctx.config.WORKSPACES_DIR, slug, conversationId: conv.id, attachment };
    return A.sendAttachmentFile(() => statConversationAttachment(opt));
  });
}
