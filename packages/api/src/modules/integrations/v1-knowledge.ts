import { externalV1Contract } from '@agentport/contract';
import * as C from '@agentport/core';
import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { requireResource, resourceAccessFilter } from '../../http/access.js';
import { authApiToken, ensureTokenKnowledgeBaseAllowed } from '../../http/api-token.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, invalidCursor, requireCursorPage } from '../../http/pagination.js';
import * as M from '../knowledge/common.js';
import { searchKnowledge } from '../knowledge/retrieval.js';
import { listScopedKnowledgeBases, searchMultipleBases } from '../servers/mcp-knowledge.js';

const os = routerFor(externalV1Contract);
const K = repo.knowledge;
const MAX_MULTI_BASE_FANOUT = 20;

const safeFilenameStem = (title: string) =>
  title
    .replace(/[\p{Cc}\\/:*?"<>|]/gu, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'document';

async function authorizeV1Base(c: Ctx, baseId: string, perm: 'knowledge.read' | 'knowledge.content.manage') {
  const level = perm === 'knowledge.read' ? 'read' : 'manage';
  return requireResource(c, await K.getBase(c.db, baseId), perm, 'knowledge_base', level, '知识库不存在');
}

export const v1KnowledgeBasesHandlers = {
  list: os.knowledgeBases.list.handler(async ({ input: { query: q }, context: c }) => {
    const tok = await authApiToken(c, 'knowledge.read');
    const access = await resourceAccessFilter(c, 'knowledge.read', 'knowledge_base', 'read');
    const page = await listScopedKnowledgeBases(c.db, {
      access,
      allowedKnowledgeBaseIds: tok.allowedKnowledgeBaseIds,
      limit: q.limit,
      ...cursorOption(q.cursor),
    });
    if (!page) return invalidCursor();
    return page;
  }),

  search: os.knowledgeBases.search.handler(async ({ input: { params, body }, context: c }) => {
    await authApiToken(c, 'knowledge.read', { baseId: params.baseId });
    const base = await authorizeV1Base(c, params.baseId, 'knowledge.read');
    if (base.status !== 'active') fail('BASE_DISABLED', C.KNOWLEDGE_BASE_DISABLED_MESSAGE);
    return searchKnowledge(
      c.db,
      base.id,
      {
        q: body.query,
        limit: body.topK,
        kinds: body.kinds,
        rerank: body.rerank,
        minVectorScore: body.minVectorScore,
        onlyRecommended: body.onlyRecommended,
        faqPriority: body.faqPriority,
        faqDirectAnswerThreshold: body.faqDirectAnswerThreshold,
        folders: [],
        tags: [],
        diagnostics: false,
      },
      { secretKey: c.config.APP_SECRET_KEY },
    );
  }),

  searchAll: os.knowledgeBases.searchAll.handler(async ({ input: { body }, context: c }) => {
    const tok = await authApiToken(c, 'knowledge.read');
    const requestedIds = body.baseIds ? [...new Set(body.baseIds)] : undefined;
    if (requestedIds) {
      for (const id of requestedIds) {
        if (!S.isTypeId('knowledgeBase', id))
          fail('INVALID_INPUT', 'baseIds 必须为合法的知识库 ID', { path: '/body/baseIds' });
        ensureTokenKnowledgeBaseAllowed(tok, id);
      }
    }
    const access = await resourceAccessFilter(c, 'knowledge.read', 'knowledge_base', 'read');
    const page = await listScopedKnowledgeBases(c.db, {
      access,
      allowedKnowledgeBaseIds: tok.allowedKnowledgeBaseIds,
      activeOnly: true,
      ...(requestedIds !== undefined && { requestedIds }),
      limit: MAX_MULTI_BASE_FANOUT,
    });
    return searchMultipleBases(c.db, page?.items ?? [], body, { secretKey: c.config.APP_SECRET_KEY });
  }),

  listDocuments: os.knowledgeBases.listDocuments.handler(async ({ input: { params, query: q }, context: c }) => {
    await authApiToken(c, 'knowledge.read', { baseId: params.baseId });
    await authorizeV1Base(c, params.baseId, 'knowledge.read');
    const page = requireCursorPage(
      await K.listDocuments(c.db, {
        baseId: params.baseId,
        limit: q.limit,
        ...cursorOption(q.cursor),
        ...(q.q !== undefined && q.q.trim() !== '' && { q: q.q.trim() }),
        ...(q.status !== undefined && { status: q.status }),
      }),
    );
    const tags = await K.getDocumentTagNames(
      c.db,
      page.items.map((d) => d.id),
    );
    return {
      items: page.items.map((d) => ({
        id: d.id,
        baseId: d.baseId,
        folderId: d.folderId,
        title: d.title,
        contentKind: d.contentKind,
        status: d.status,
        tags: tags.get(d.id) ?? [],
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
      })),
      nextCursor: page.nextCursor,
    };
  }),

  createDocument: os.knowledgeBases.createDocument.handler(async ({ input: { params, body }, context: c }) => {
    const tok = await authApiToken(c, 'knowledge.write', { baseId: params.baseId });
    const base = await authorizeV1Base(c, params.baseId, 'knowledge.content.manage');
    if (base.status !== 'active') fail('BASE_DISABLED', C.KNOWLEDGE_BASE_DISABLED_MESSAGE);
    if (body.folderId) await M.assertFolderInBase(c.db, base.id, body.folderId);
    const filename = `${safeFilenameStem(body.title)}.md`;
    return M.ingestNewDocument(c, {
      baseId: base.id,
      folderId: body.folderId ?? null,
      title: body.title,
      sourceType: 'manual',
      mimeType: 'text/markdown',
      originalFilename: filename,
      data: Buffer.from(body.content, 'utf8'),
      tags: body.tags,
      withInput: true,
      auditAction: 'integration.v1.knowledge_document_created',
      auditInput: { tokenId: tok.id, baseId: base.id, title: body.title },
    });
  }),
};
