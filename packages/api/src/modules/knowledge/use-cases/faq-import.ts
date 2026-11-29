import { AppError, fail, isAppError } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import type { KnowledgeFaqImportResponse, KnowledgeFaqImportResult } from '@agentport/shared';
import { and, desc, eq } from 'drizzle-orm';
import {
  FAQ_MAX_BYTES,
  type FaqTransferEntry,
  newFaqImportBatchId,
  parseFaqImport,
  planFaqImport,
  serializeFaqExport,
} from '../faq.js';
import { searchKnowledge } from '../retrieval.js';
import { enqueueKnowledgeJobsAfterCommit } from '../service.js';
import {
  faqEnabledForVersion,
  loadExistingFaqEntries,
  loadFaqVersionState,
  publishFaqVersion,
  setFaqEnabled,
} from './faq-state.js';
import {
  assertBodyBytes,
  BATCH_ITEM_FAILED_MESSAGE,
  FAQ_DISABLED_BASE_MESSAGE,
  FAQ_NOT_IN_BASE_MESSAGE,
  type KnowledgeDeps,
  notFound,
  VERSION_PUBLISH_REQUIRED_MESSAGE,
} from './shared.js';
import { requireActiveBase, stageFaqVersionFiles } from './version-staging.js';

const FAQ_IMPORT_BODY_LIMIT = 3 * 1024 * 1024;

export async function faqBatch(
  deps: KnowledgeDeps,
  id: string,
  input: {
    action: 'publish' | 'enable' | 'disable' | 'delete';
    items: Array<{
      documentId: string;
      versionId?: string | undefined;
      expectedVersionId?: string | null | undefined;
    }>;
    importBatchId?: string | undefined;
  },
) {
  const base = await repo.knowledge.getBase(deps.db, id);
  if (!base) notFound('知识库');
  if (input.importBatchId !== undefined) {
    if (input.action !== 'publish' || input.items.length > 500) {
      throw new AppError('INVALID_INPUT', '导入批次只能整批发布，最多 500 条');
    }
    const published = await repo.knowledge.publishFaqImport(deps.db, {
      baseId: base.id,
      importBatchId: input.importBatchId,
      items: input.items.map((item) => {
        if (item.versionId === undefined || item.expectedVersionId === undefined) {
          fail('INVALID_INPUT', VERSION_PUBLISH_REQUIRED_MESSAGE);
        }
        return {
          documentId: item.documentId,
          versionId: item.versionId,
          expectedVersionId: item.expectedVersionId,
        };
      }),
    });
    return {
      results: published.map((doc) => ({ documentId: doc.id, status: 'succeeded' as const })),
    };
  }
  if (input.items.length > 100) {
    throw new AppError('INVALID_INPUT', '普通批量操作最多 100 条');
  }
  const results: Array<{
    documentId: string;
    status: 'succeeded' | 'failed';
    code?: string | undefined;
    message?: string | undefined;
  }> = [];
  const documents = await repo.knowledge
    .getDocumentsByIds(
      deps.db,
      input.items.map((item) => item.documentId),
    )
    .catch(() => new Map<string, repo.knowledge.KnowledgeDocumentRow>());
  for (const item of input.items) {
    const document = documents.get(item.documentId);
    if (!document || document.baseId !== base.id || document.contentKind !== 'faq') {
      results.push({
        documentId: item.documentId,
        status: 'failed',
        code: 'NOT_FOUND',
        message: FAQ_NOT_IN_BASE_MESSAGE,
      });
      continue;
    }
    try {
      if (input.action === 'publish') {
        if (item.versionId === undefined || item.expectedVersionId === undefined) {
          fail('INVALID_INPUT', VERSION_PUBLISH_REQUIRED_MESSAGE);
        }
        const updated = await publishFaqVersion(
          deps,
          document,
          item.versionId,
          item.expectedVersionId,
        );
        documents.set(updated.id, updated);
      } else if (input.action === 'delete') {
        if (!(await repo.knowledge.deleteDocument(deps.db, document.id))) {
          results.push({
            documentId: document.id,
            status: 'failed',
            code: 'NOT_FOUND',
            message: FAQ_NOT_IN_BASE_MESSAGE,
          });
          continue;
        }
      } else {
        await setFaqEnabled(deps, document, input.action === 'enable');
      }
      results.push({ documentId: document.id, status: 'succeeded' });
    } catch (err) {
      results.push({
        documentId: document.id,
        status: 'failed',
        code: isAppError(err) ? err.code : 'INTERNAL_ERROR',
        message: isAppError(err) ? err.message : BATCH_ITEM_FAILED_MESSAGE,
      });
    }
  }
  return { results };
}

export async function importFaqs(
  deps: KnowledgeDeps,
  id: string,
  input: {
    format: 'json' | 'csv' | 'xlsx';
    content: string;
    mode: 'append' | 'replace';
    dryRun: boolean;
  },
): Promise<KnowledgeFaqImportResponse> {
  const base = await requireActiveBase(deps, id, FAQ_DISABLED_BASE_MESSAGE);
  assertBodyBytes(input.content, FAQ_IMPORT_BODY_LIMIT);
  const rows = await parseFaqImport({ format: input.format, content: input.content });
  const existing = await loadExistingFaqEntries(deps, base.id);
  const plan = planFaqImport({
    mode: input.mode,
    rows,
    existing,
    newDocumentId: () => newId('knowledgeDocument'),
  });
  const response: KnowledgeFaqImportResponse = {
    dryRun: input.dryRun,
    mode: input.mode,
    committed: false,
    importBatchId: null,
    counts: plan.counts,
    results: plan.results,
  };
  if (input.dryRun || plan.counts.failed > 0) return response;
  if (plan.drafts.length === 0) {
    if (input.mode === 'replace') throw new AppError('INVALID_INPUT', '替换批次为空，未执行删除');
    return response;
  }
  await repo.governance.assertKnowledgeDocumentQuota(
    deps.db,
    base.id,
    plan.drafts.filter((draft) => draft.operation === 'add').length,
  );
  const importBatchId = newFaqImportBatchId();
  const existingById = new Map(existing.map((entry) => [entry.documentId, entry]));
  const targets =
    input.mode === 'replace'
      ? existing
      : plan.drafts.flatMap((draft) => {
          const entry = existingById.get(draft.documentId);
          return entry ? [entry] : [];
        });
  const prepared: repo.knowledge.FaqImportDraftInput[] = [];
  for (const draft of plan.drafts) {
    const versionId = newId('knowledgeVersion');
    const staged = await stageFaqVersionFiles(deps, draft.documentId, versionId, draft.faq);
    prepared.push({
      operation: draft.operation,
      documentId: draft.documentId,
      faq: draft.faq,
      enabled: draft.enabled,
      version: {
        id: versionId,
        blobSha256: staged.blobSha,
        markdownSha256: staged.markdownSha256,
        originalFilename: `${draft.faq.question.slice(0, 300)}.faq.json`,
        mimeType: 'application/json',
        sizeBytes: staged.sizeBytes,
        sourceRevision: null,
        parseStatus: 'parsed',
        pageMap: [],
        images: [],
      },
      ...(draft.operation === 'add'
        ? { title: draft.faq.question.slice(0, 300), folderId: null }
        : {}),
    });
  }
  const saved = await repo.knowledge.saveFaqImportDrafts(deps.db, {
    baseId: base.id,
    importBatchId,
    mode: input.mode,
    expectedState: targets.map((e) => ({
      documentId: e.documentId,
      currentVersionId: e.publishedVersionId,
      latestDraftVersionId: e.latestDraftVersionId,
      updatedAt: e.updatedAt,
    })),
    drafts: prepared,
  });
  const jobs = new Map(saved.items.map((item) => [item.documentId, item]));
  await enqueueKnowledgeJobsAfterCommit(
    deps.log,
    saved.items.map((item) => ({ id: item.jobId })),
  );
  await repo.governance.notifyKnowledgeDocumentQuota(deps.db, base.id);
  const results: KnowledgeFaqImportResult[] = plan.results.map((result) => {
    const item = result.documentId ? jobs.get(result.documentId) : undefined;
    return item
      ? { ...result, expectedVersionId: item.expectedVersionId, jobId: item.jobId }
      : result;
  });
  await repo.audit.writeAudit(deps.db, deps.log, {
    actor: deps.actor,
    action: 'knowledge.faq.imported',
    target: base.id,
    input: { importBatchId, mode: input.mode, counts: plan.counts },
    status: 'ok',
    requestId: deps.requestId,
  });
  return { ...response, committed: true, importBatchId, results };
}

export async function testFaqs(
  deps: KnowledgeDeps,
  id: string,
  body: {
    q: string;
    limit: number;
    rerank: boolean;
    minVectorScore: number;
    onlyRecommended: boolean;
    faqPriority: boolean;
    faqDirectAnswerThreshold: number;
  },
) {
  if (!(await repo.knowledge.getBase(deps.db, id))) notFound('知识库');
  return searchKnowledge(
    deps.db,
    id,
    { ...body, kinds: ['faq'], folders: [], tags: [], diagnostics: false },
    { secretKey: deps.config.APP_SECRET_KEY },
  );
}

export async function exportFaqs(
  deps: KnowledgeDeps,
  id: string,
  query: { format: 'json' | 'csv'; version: 'published' | 'draft' },
) {
  const base = await repo.knowledge.getBase(deps.db, id);
  if (!base) notFound('知识库');
  const documents = await deps.db
    .select()
    .from(schema.knowledgeDocuments)
    .where(
      and(
        eq(schema.knowledgeDocuments.baseId, base.id),
        eq(schema.knowledgeDocuments.contentKind, 'faq'),
      ),
    )
    .orderBy(desc(schema.knowledgeDocuments.createdAt), desc(schema.knowledgeDocuments.id))
    .limit(501);
  if (documents.length > 500) throw new AppError('CONFLICT', 'FAQ 超过 500 条，无法一次导出');
  const { versionById, draftByDocument } = await loadFaqVersionState(deps.db, documents);
  const items = documents.flatMap((document) => {
    const published = document.currentVersionId
      ? versionById.get(document.currentVersionId)
      : undefined;
    const version =
      query.version === 'published' ? published : (draftByDocument.get(document.id) ?? published);
    return version?.faq
      ? [
          {
            ...version.faq,
            enabled: faqEnabledForVersion(document, version),
          } satisfies FaqTransferEntry,
        ]
      : [];
  });
  const content = serializeFaqExport(query.format, items);
  if (Buffer.byteLength(content, 'utf8') > FAQ_MAX_BYTES) {
    throw new AppError('CONFLICT', 'FAQ 导出内容超过 2MiB，请缩小范围');
  }
  return {
    content,
    contentType: query.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json',
    filename: `faqs.${query.format}`,
  };
}
