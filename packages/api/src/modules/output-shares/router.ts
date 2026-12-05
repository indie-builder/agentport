import { outputSharesContract } from '@agentport/contract/output-shares';
import { encryptSecrets, fail, isAppError, sha256Hex } from '@agentport/core';
import { repo } from '@agentport/db';
import type { OutputFile, PublicOutputShare } from '@agentport/shared';
import { authorizeObject } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { requireFound, routerFor } from '../../http/orpc.js';
import {
  OUTPUT_MISSING_MESSAGE,
  previewText,
  readWorkspaceOutput,
  SHARE_MISSING_MESSAGE,
} from '../../lib/outputs.js';
import { CONVERSATION_MISSING } from '../chat/access.js';
import { auditShare, auditShareRevoked, resolveSharedFile, toOutputShare } from './shared.js';

const os = routerFor(outputSharesContract);

const publicFile = (f: OutputFile, sha256: string): PublicOutputShare['file'] => ({
  name: f.path.split('/').at(-1) ?? 'download',
  size: f.size,
  mediaType: f.mediaType,
  sha256,
  createdAt: f.createdAt,
});

async function needConv(c: RequestContext, id: string) {
  const conv = requireFound(await repo.chat.getConversation(c.db, id), 'conversation');
  await authorizeObject(
    c,
    'conversations.share',
    { objectId: conv.id, createdBy: conv.createdBy, privateContent: true },
    CONVERSATION_MISSING,
  );
  return conv;
}

async function needShared(c: RequestContext, id: string) {
  c.responseHeaders.set('cache-control', 'no-store');
  return (await resolveSharedFile(c, id)) ?? fail('NOT_FOUND', SHARE_MISSING_MESSAGE);
}

export const outputSharesRouter = os.router({
  create: os.create.handler(async ({ input: { params, body }, context: c }) => {
    const conv = await needConv(c, params.id);
    if (await repo.chat.isConversationDataDomainRestricted(c.db, conv.id))
      fail('FORBIDDEN', '该会话读取过数据域治理数据，其成果不支持公开分享');
    const slug = await repo.agents.findAgentSlug(c.db, conv.agentId);
    if (slug === null) fail('NOT_FOUND', OUTPUT_MISSING_MESSAGE);

    const { file, data } = await readWorkspaceOutput(c, {
      slug,
      conversationId: conv.id,
      runId: body.runId,
      path: body.path,
    }).catch((err) => {
      if (isAppError(err) && (err.code === 'NOT_FOUND' || err.code === 'INVALID_INPUT'))
        fail('INVALID_INPUT', '所选成果不存在或不属于该会话；请刷新成果列表后重试');
      throw err;
    });
    if (sha256Hex(data) !== file.sha256)
      fail('CONFLICT', '成果文件内容与快照记录不一致，请重新发布后再分享');

    const existing = await repo.chat.findOutputShareByTriple(c.db, conv.id, body.runId, body.path);
    if (existing?.sha256 === file.sha256) return toOutputShare(existing, c);

    const token = crypto
      .getRandomValues(new Uint8Array(32))
      .toBase64({ alphabet: 'base64url', omitPadding: true });
    const row = await repo.chat.createOutputShare(c.db, {
      conversationId: conv.id,
      runId: body.runId,
      path: body.path,
      sha256: file.sha256,
      tokenHash: sha256Hex(token),
      tokenEncrypted: await encryptSecrets({ token }, c.config.APP_SECRET_KEY),
    });
    await auditShare(c, 'created', row.id, {
      conversationId: conv.id,
      runId: row.runId,
      path: row.path,
    });
    return toOutputShare(row, c);
  }),
  list: os.list.handler(async ({ input: { params, query }, context: c }) => {
    const conv = await needConv(c, params.id);
    const rows = await repo.chat.listOutputSharesByTriple(c.db, conv.id, query.runId, query.path);
    return { items: await Promise.all(rows.map((r) => toOutputShare(r, c))) };
  }),
  revoke: os.revoke.handler(async ({ input: { params }, context: c }) => {
    const active = await repo.chat.findActiveOutputShareById(c.db, params.id);
    if (active) {
      const conv = await repo.chat.getConversation(c.db, active.conversationId);
      if (!conv) fail('NOT_FOUND', SHARE_MISSING_MESSAGE);
      await authorizeObject(
        c,
        'conversations.share',
        { objectId: active.id, createdBy: conv.createdBy, privateContent: true },
        SHARE_MISSING_MESSAGE,
      );
    }
    const row = await repo.chat.revokeOutputShare(c.db, params.id);
    if (row) await auditShareRevoked(c, row);
    return undefined;
  }),
  publicMetadata: os.publicMetadata.handler(async ({ input: { params }, context: c }) => {
    const s = await needShared(c, params.id);
    return { file: publicFile(s.file, s.row.sha256) };
  }),
  publicContent: os.publicContent.handler(async ({ input: { params }, context: c }) => {
    const s = await needShared(c, params.id);
    const preview = previewText(s.data, s.file.mediaType);
    if (!preview.ok) fail(preview.code, preview.message);
    return { file: publicFile(s.file, s.row.sha256), content: preview.content };
  }),
});
