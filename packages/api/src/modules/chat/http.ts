import { fail, readConversationAttachment } from '@agentport/core';
import { repo } from '@agentport/db';
import {
  ATTACHMENT_LIMITS,
  outputContentSchema,
  outputOwnerIdSchema,
  outputPathSchema,
  type PermissionId,
} from '@agentport/shared';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { authorize } from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import type {
  HttpContext,
  HttpEnv,
  NativeHttpDependencies,
  RequestContext,
} from '../../http/context.js';
import { parseRequest, requestContext } from '../../http/context.js';
import { isAppError } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { beginSse } from '../../http/route-helpers.js';
import {
  OUTPUT_MISSING_MESSAGE,
  previewText,
  readWorkspaceOutput,
  safeMediaType,
} from '../../lib/outputs.js';
import { authorizeRun, relayRunEvents, writeChatEvent } from '../runs/stream.js';
import { ATTACHMENT_MISSING_MESSAGE, loadReadableConversation } from './use-cases.js';

const hasPlatformScope = (context: RequestContext, permissionId: PermissionId) =>
  context.principal?.kind === 'user' &&
  context.principal.grants.some((g) => g.permissionId === permissionId && g.scope === 'platform');

const outputSchema = z.object({
  params: z.object({ id: outputOwnerIdSchema, runId: outputOwnerIdSchema }),
  query: z.object({ path: outputPathSchema }),
});

async function readRequestedOutput(c: HttpContext) {
  const context = requestContext(c);
  const { params, query } = parseRequest(c, outputSchema);
  const conversation = await loadReadableConversation(context, params.id);
  const slug = await repo.agents.findAgentSlug(context.db, conversation.agentId);
  if (slug === null) fail('NOT_FOUND', OUTPUT_MISSING_MESSAGE);
  return readWorkspaceOutput(context, {
    slug,
    conversationId: conversation.id,
    runId: params.runId,
    path: query.path,
  });
}

export function registerChatHttp(app: Hono<HttpEnv>, deps: NativeHttpDependencies): void {
  const readConv = access({ kind: 'permission', permissionId: 'conversations.read' });
  app.on('POST', '/api/chat', requestBodyLimit(ATTACHMENT_LIMITS.bodyBytes));

  app.get(
    '/api/chat/:runId/events',
    access({ kind: 'permission', permissionId: 'runs.read' }),
    async (c) => {
      const context = requestContext(c);
      const { runId } = parseRequest(
        c,
        z.object({ params: z.object({ runId: z.string().min(1) }) }),
      ).params;
      const run = await authorizeRun(context, runId, 'runs.read');
      beginSse(c, deps.timeout);
      return streamSSE(c, async (stream) => {
        await relayRunEvents({
          stream,
          signal: c.req.raw.signal,
          runId,
          initialRun: run,
          log: context.log,
          domain: {
            load: async () => {
              const current = await repo.chat.getRun(context.db, runId);
              if (current === null) return { kind: 'unavailable', reason: 'missing' };
              if (!hasPlatformScope(context, 'runs.read')) {
                try {
                  await authorize(context, 'runs.read', {
                    objectId: current.id,
                    createdBy: current.initiatedBy,
                    privateContent: true,
                  });
                } catch {
                  return { kind: 'unavailable', reason: 'forbidden' };
                }
              }
              return { kind: 'run', run: current };
            },
            writeUnavailable: async (reason) => {
              const message =
                reason === 'missing'
                  ? '运行记录已不存在，已停止接收。'
                  : '当前账户已无权读取该运行，已停止接收。';
              try {
                await writeChatEvent(stream, { type: 'run_unavailable', message });
              } catch (err) {
                context.log.warn(
                  reason === 'missing' ? { runId } : { err, runId },
                  reason === 'missing'
                    ? 'sse run unavailable write failed'
                    : 'sse access recheck write failed',
                );
              }
            },
            labels: {
              recheckFailed: 'sse terminal recheck failed',
              writeFailed: 'sse write failed',
              subscribeFailed: 'sse subscribe failed',
            },
          },
        });
      });
    },
  );

  app.get('/api/conversations/:id/outputs/:runId/content', readConv, async (c) => {
    const { file, data } = await readRequestedOutput(c);
    const preview = previewText(data, file.mediaType);
    if (!preview.ok) fail(preview.code, preview.message);
    return c.json(outputContentSchema.parse({ file, content: preview.content }));
  });

  app.get('/api/conversations/:id/outputs/:runId/download', readConv, async (c) => {
    const { file, data } = await readRequestedOutput(c);
    return attachmentResponse(new Uint8Array(data), file.path, safeMediaType(file.mediaType));
  });

  app.get('/api/conversations/:id/attachments/:attachmentId/download', readConv, async (c) => {
    const context = requestContext(c);
    const { params } = parseRequest(
      c,
      z.object({ params: z.object({ id: z.string().min(1), attachmentId: z.string().min(1) }) }),
    );
    const conversation = await loadReadableConversation(context, params.id);
    const attachment = await repo.chat.findConversationAttachment(
      context.db,
      conversation.id,
      params.attachmentId,
    );
    const slug = attachment
      ? await repo.agents.findAgentSlug(context.db, conversation.agentId)
      : null;
    if (!attachment || slug === null) return fail('NOT_FOUND', ATTACHMENT_MISSING_MESSAGE);
    try {
      const file = await readConversationAttachment({
        root: context.config.WORKSPACES_DIR,
        slug,
        conversationId: conversation.id,
        attachment,
      });
      return attachmentResponse(new Uint8Array(file.data), file.filename, file.mimeType);
    } catch (err) {
      if (isAppError(err) && err.code === 'NOT_FOUND')
        return fail('NOT_FOUND', ATTACHMENT_MISSING_MESSAGE);
      throw err;
    }
  });
}
