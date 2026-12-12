import { fail, NOT_FOUND_MESSAGES, notFound } from '@agentport/core';
import { repo } from '@agentport/db';
import type { ErrorCode, PermissionId } from '@agentport/shared';

import { authorizeObject } from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { isAppError } from '../../http/errors.js';
import { invalidCursor } from '../../http/pagination.js';
import * as O from '../../lib/outputs.js';

export const CONVERSATION_MISSING = '会话不存在，可能已被删除；请从会话列表重新打开';
export const ATTACHMENT_MISSING_MESSAGE = '附件不存在，可能已被清理';
export const MESSAGE_NOT_IN_CONVERSATION_MESSAGE = '消息不属于该会话，可能已被删除；请刷新后重试';
const OUTPUT_PATH_INVALID_MESSAGE = '所选成果路径不合法；请刷新成果列表后重试';

async function loadConv(c: Ctx, id: string, p: PermissionId, m = CONVERSATION_MISSING) {
  const conv = (await repo.chat.getConversation(c.db, id)) ?? notFound('conversation', m);
  await authorizeObject(
    c,
    p,
    { objectId: conv.id, createdBy: conv.createdBy, privateContent: true },
    m,
    'conversation',
  );
  return conv;
}
export const loadReadableConversation = (c: Ctx, id: string) => loadConv(c, id, 'conversations.read');
export const loadWritableConversation = (c: Ctx, id: string) => loadConv(c, id, 'conversations.update');
export const loadOpenuiConversation = (c: Ctx, id: string, p: PermissionId) =>
  loadConv(c, id, p, NOT_FOUND_MESSAGES.conversation);
export function outputSelectionProblem(err: unknown): { code: ErrorCode; message: string } | null {
  if (!isAppError(err)) return null;
  if (err.code === 'NOT_FOUND')
    return { code: 'INVALID_INPUT', message: '所选成果不存在或不属于该会话；请刷新成果列表后重试' };
  return err.code === 'INVALID_INPUT' ? { code: 'INVALID_INPUT', message: OUTPUT_PATH_INVALID_MESSAGE } : null;
}
type ConvRef = { id: string; agentId: string };
export async function listConvOutputs(
  c: Ctx,
  conv: ConvRef,
  q: { limit: number; cursor?: string | undefined; runId?: string | undefined },
) {
  const slug = await repo.agents.findAgentSlug(c.db, conv.agentId);
  if (slug === null) {
    if (q.cursor !== undefined) invalidCursor();
    return { items: [], nextCursor: null };
  }
  const ex = { ...(q.cursor && { before: q.cursor }), ...(q.runId && { runId: q.runId }) };
  return O.listWorkspaceOutputs(c, { slug, conversationId: conv.id, limit: q.limit, ...ex });
}
export async function statConvOutput(
  c: Pick<Ctx, 'db' | 'config'>,
  conv: ConvRef,
  runId: string,
  path: string,
  errMode?: 'selection' | 'channel',
) {
  const slug = await repo.agents.findAgentSlug(c.db, conv.agentId);
  if (slug === null) fail('NOT_FOUND', O.OUTPUT_MISSING_MESSAGE);
  try {
    return await O.statWorkspaceOutput(c, { slug, conversationId: conv.id, runId, path });
  } catch (err) {
    if (errMode === 'selection') {
      const p = outputSelectionProblem(err);
      if (p) fail(p.code, p.message);
    } else if (errMode === 'channel' && isAppError(err)) {
      if (err.code === 'NOT_FOUND') fail('NOT_FOUND', O.OUTPUT_MISSING_MESSAGE);
      if (err.code === 'INVALID_INPUT') fail('INVALID_INPUT', OUTPUT_PATH_INVALID_MESSAGE);
    }
    throw err;
  }
}
export async function readConvOutput(
  c: Pick<Ctx, 'db' | 'config'>,
  conv: ConvRef,
  runId: string,
  path: string,
  errMode?: 'selection' | 'channel',
) {
  const slug = await repo.agents.findAgentSlug(c.db, conv.agentId);
  if (slug === null) fail('NOT_FOUND', O.OUTPUT_MISSING_MESSAGE);
  try {
    return await O.readWorkspaceOutput(c, { slug, conversationId: conv.id, runId, path });
  } catch (err) {
    if (errMode === 'selection') {
      const p = outputSelectionProblem(err);
      if (p) fail(p.code, p.message);
    } else if (errMode === 'channel' && isAppError(err)) {
      if (err.code === 'NOT_FOUND') fail('NOT_FOUND', O.OUTPUT_MISSING_MESSAGE);
      if (err.code === 'INVALID_INPUT') fail('INVALID_INPUT', OUTPUT_PATH_INVALID_MESSAGE);
    }
    throw err;
  }
}
export const sendOutputDownload = (out: { file: { path: string; mediaType: string }; fullPath: string }) =>
  attachmentResponse(Bun.file(out.fullPath), out.file.path, O.safeMediaType(out.file.mediaType));
export async function sendAttachmentFile(
  stat: () => Promise<{ fullPath: string; filename: string; mimeType: string }>,
) {
  try {
    const f = await stat();
    return attachmentResponse(Bun.file(f.fullPath), f.filename, f.mimeType);
  } catch (err) {
    if (isAppError(err) && err.code === 'NOT_FOUND') fail('NOT_FOUND', ATTACHMENT_MISSING_MESSAGE);
    throw err;
  }
}
