import { decryptSecrets, isAppError, sha256Hex } from '@agentport/core';
import { repo } from '@agentport/db';
import type { OutputFile } from '@agentport/shared';

import { domainAudit } from '../../http/audit.js';
import { bearerToken, tokenMatches } from '../../http/bearer.js';
import type { RequestContext } from '../../http/context.js';
import { readWorkspaceOutput } from '../../lib/outputs.js';

export type OutputShareRow = repo.chat.OutputShareRow;
export const auditShare = domainAudit('share');

export async function toOutputShare(
  {
    id,
    runId,
    path,
    sha256,
    createdAt,
    revokedAt,
    tokenEncrypted,
  }: Pick<OutputShareRow, 'id' | 'runId' | 'path' | 'sha256' | 'createdAt' | 'revokedAt' | 'tokenEncrypted'>,
  c: RequestContext,
) {
  const { token } = await decryptSecrets(tokenEncrypted, c.config.APP_SECRET_KEY);
  return { id, runId, path, sha256, createdAt, revokedAt, urlPath: `/s/${id}#${token}` };
}

export const auditShareRevoked = (c: RequestContext, r: OutputShareRow) =>
  auditShare(c, 'revoked', r.id, { conversationId: r.conversationId, runId: r.runId, path: r.path });

export async function resolveSharedFile(
  c: RequestContext,
  id: string,
): Promise<{ row: OutputShareRow; file: OutputFile; data: Buffer } | null> {
  const token = bearerToken(c.request.headers.get('authorization') ?? undefined);
  const row = token ? await repo.chat.findActiveOutputShareById(c.db, id) : null;
  if (!token || !row || !tokenMatches(row.tokenHash, token, sha256Hex)) return null;
  const conv = await repo.chat.getConversation(c.db, row.conversationId);
  if (!conv || (await repo.chat.isConversationDataDomainRestricted(c.db, conv.id))) return null;
  const slug = await repo.agents.findAgentSlug(c.db, conv.agentId);
  if (slug === null) return null;
  try {
    const o = { slug, conversationId: conv.id, runId: row.runId, path: row.path };
    const { file, data } = await readWorkspaceOutput(c, o);
    return file.sha256 === row.sha256 && sha256Hex(data) === row.sha256 ? { row, file, data } : null;
  } catch (err) {
    if (isAppError(err)) return null;
    throw err;
  }
}
