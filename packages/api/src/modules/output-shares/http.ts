import { decryptSecrets, fail, isAppError, sha256Hex } from '@agentport/core';
import { repo } from '@agentport/db';
import type { OutputFile, OutputShare } from '@agentport/shared';
import type { Hono } from 'hono';
import { auditOk } from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import { bearerToken, tokenMatches } from '../../http/bearer.js';
import { type HttpEnv, type RequestContext, requestContext } from '../../http/context.js';
import { access } from '../../http/middleware.js';
import { serializeDates } from '../../http/route-helpers.js';
import { readWorkspaceOutput, SHARE_MISSING_MESSAGE, safeMediaType } from '../../lib/outputs.js';

export type OutputShareRow = repo.outputShares.OutputShareRow;

export async function toOutputShare(
  row: Pick<
    OutputShareRow,
    'id' | 'runId' | 'path' | 'sha256' | 'createdAt' | 'revokedAt' | 'tokenEncrypted'
  >,
  context: RequestContext,
): Promise<OutputShare> {
  const { token } = await decryptSecrets(row.tokenEncrypted, context.config.APP_SECRET_KEY);
  return {
    ...serializeDates({
      id: row.id,
      runId: row.runId,
      path: row.path,
      sha256: row.sha256,
      createdAt: row.createdAt,
      revokedAt: row.revokedAt,
    }),
    urlPath: `/s/${row.id}#${token}`,
  };
}

export const auditShareRevoked = (context: RequestContext, row: OutputShareRow) =>
  auditOk(context, 'share.revoked', row.id, {
    conversationId: row.conversationId,
    runId: row.runId,
    path: row.path,
  });

export async function resolveSharedFile(
  context: RequestContext,
  id: string,
): Promise<{ row: OutputShareRow; file: OutputFile; data: Buffer } | null> {
  const token = bearerToken(context.request.headers.get('authorization') ?? undefined);
  if (token === undefined) return null;
  const row = await repo.outputShares.findActiveById(context.db, id);
  if (row === null || !tokenMatches(row.tokenHash, token, sha256Hex)) return null;
  const conversation = await repo.chat.getConversation(context.db, row.conversationId);
  if (
    !conversation ||
    (await repo.chat.isConversationDataDomainRestricted(context.db, conversation.id))
  )
    return null;
  const slug = await repo.agents.findAgentSlug(context.db, conversation.agentId);
  if (slug === null) return null;
  try {
    const { file, data } = await readWorkspaceOutput(context, {
      slug,
      conversationId: conversation.id,
      runId: row.runId,
      path: row.path,
    });
    return file.sha256 === row.sha256 && sha256Hex(data) === row.sha256
      ? { row, file, data }
      : null;
  } catch (err) {
    if (isAppError(err)) return null;
    throw err;
  }
}

export function registerOutputSharesHttp(app: Hono<HttpEnv>): void {
  app.get(
    '/api/public/output-shares/:id/download',
    access({
      kind: 'service',
      boundary: 'share-token',
      reason: 'public share authenticates with the link token, not a session',
    }),
    async (c) => {
      const shared = await resolveSharedFile(requestContext(c), c.req.param('id'));
      if (shared === null) fail('NOT_FOUND', SHARE_MISSING_MESSAGE);
      return attachmentResponse(
        new Uint8Array(shared.data),
        shared.file.path,
        safeMediaType(shared.file.mediaType),
      );
    },
  );
}
