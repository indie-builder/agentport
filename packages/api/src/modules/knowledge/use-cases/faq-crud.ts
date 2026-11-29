import { AppError, fail } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import type {
  KnowledgeDocumentStatus,
  KnowledgeFaq,
  KnowledgeFaqImportIssue,
  KnowledgeJobPayload,
  ResourceAccessFilter,
} from '@agentport/shared';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { type PageQuery, pageOptions, requireCursorPage } from '../../../http/pagination.js';
import { type FaqInput, normalizeFaqEntry, normalizeFaqQuestion } from '../faq.js';
import { createJob, enqueueKnowledgeJobAfterCommit } from '../service.js';
import {
  latestFaqDraftVersion,
  loadExistingFaqEntries,
  loadFaqDocument,
  publishFaqVersion,
  setFaqEnabled,
} from './faq-state.js';
import { toFaqDocument, toFaqVersion } from './mappers.js';
import {
  assertFolderInBase,
  type BaseRow,
  type DocumentRow,
  FAQ_DISABLED_BASE_MESSAGE,
  type KnowledgeDeps,
  notFound,
  type VersionRow,
} from './shared.js';
import { assignDocumentTags, requireActiveBase, stageFaqVersionFiles } from './version-staging.js';

function cleanFaqInput(input: FaqInput): { faq: KnowledgeFaq; issues: KnowledgeFaqImportIssue[] } {
  const normalized = normalizeFaqEntry(input);
  if (!normalized.entry) fail('INVALID_INPUT', normalized.issues[0]?.message ?? 'FAQ 内容不合法');
  const { question, similarQuestions, negativeQuestions, answers, answerStrategy, isRecommended } =
    normalized.entry;
  return {
    faq: {
      question,
      similarQuestions,
      negativeQuestions,
      answers,
      answerStrategy,
      isRecommended,
    },
    issues: normalized.issues,
  };
}

const positiveKeysOf = (faq: KnowledgeFaq) =>
  [faq.question, ...faq.similarQuestions].map(normalizeFaqQuestion);

async function assertNoPositiveConflict(
  deps: KnowledgeDeps,
  baseId: string,
  faq: KnowledgeFaq,
  ignoreDocumentId?: string,
): Promise<void> {
  const existing = await loadExistingFaqEntries(deps, baseId);
  const incoming = new Set(positiveKeysOf(faq));
  for (const entry of existing) {
    if (entry.documentId === ignoreDocumentId) continue;
    if (positiveKeysOf(entry.faq).some((key) => incoming.has(key))) {
      fail('CONFLICT', 'FAQ 正向问已存在，请修改问题或答案');
    }
  }
}

async function writeFaqVersion(
  deps: KnowledgeDeps,
  input: {
    base: BaseRow;
    document: DocumentRow;
    faq: KnowledgeFaq;
    title: string;
    tags: string[] | undefined;
    parentVersionId: string | null;
    auditAction: string;
  },
) {
  if (input.tags !== undefined) {
    await assignDocumentTags(deps.db, input.base.id, input.document.id, input.tags);
  }
  const versionId = newId('knowledgeVersion');
  const originalFilename = `${input.title}.faq.json`;
  const mimeType = 'application/json';
  const staged = await stageFaqVersionFiles(deps, input.document.id, versionId, input.faq);
  const payload: KnowledgeJobPayload = {
    type: 'ingest',
    documentId: input.document.id,
    publish: 'draft',
    versionId,
    input: {
      blobSha256: staged.blobSha,
      filename: originalFilename,
      mimeType,
      expectedCurrentVersionId: input.parentVersionId,
    },
  };
  const { version, job } = await deps.db.transaction(async (tx) => {
    const job = await createJob(tx, {
      baseId: input.base.id,
      documentId: input.document.id,
      payload,
    });
    const version = await repo.knowledge.createVersion(tx, {
      id: versionId,
      documentId: input.document.id,
      blobSha256: staged.blobSha,
      markdownSha256: staged.markdownSha256,
      originalFilename,
      mimeType,
      sizeBytes: staged.sizeBytes,
      sourceRevision: null,
      origin: 'faq',
      parentVersionId: input.parentVersionId,
      metadata: { publication: 'draft', indexingJobId: job.id },
      faq: input.faq,
      parseStatus: 'parsed',
      pageMap: [],
      images: [],
      embeddingProfileId: input.base.embeddingProfileId,
    });
    return { version, job };
  });
  await enqueueKnowledgeJobAfterCommit(deps.log, job);
  await repo.audit.writeAudit(deps.db, deps.log, {
    actor: deps.actor,
    action: input.auditAction,
    target: input.document.id,
    input: { title: input.title, question: input.faq.question },
    status: 'ok',
    requestId: deps.requestId,
  });
  return { version, jobId: job.id };
}

export async function listFaqs(
  deps: KnowledgeDeps,
  id: string,
  query: PageQuery & {
    q?: string | undefined;
    status?: KnowledgeDocumentStatus | undefined;
    folderId?: string | undefined;
    isRecommended?: boolean | undefined;
  },
) {
  const base = await repo.knowledge.getBase(deps.db, id);
  if (!base) notFound('知识库');
  const page = requireCursorPage(
    await repo.knowledge.listFaqDocuments(deps.db, {
      ...pageOptions(query),
      baseId: base.id,
      ...(query.folderId === undefined
        ? {}
        : { folderId: query.folderId === 'null' ? null : query.folderId }),
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.q === undefined ? {} : { q: query.q }),
      ...(query.isRecommended === undefined ? {} : { isRecommended: query.isRecommended }),
    }),
  );
  const ids = page.items.map((row) => row.id);
  const [tags, versions] = await Promise.all([
    repo.knowledge.getDocumentTagNames(deps.db, ids),
    ids.length === 0
      ? Promise.resolve([] as VersionRow[])
      : deps.db
          .select()
          .from(schema.knowledgeDocumentVersions)
          .where(
            and(
              inArray(schema.knowledgeDocumentVersions.documentId, ids),
              isNotNull(schema.knowledgeDocumentVersions.faq),
            ),
          )
          .orderBy(desc(schema.knowledgeDocumentVersions.version)),
  ]);
  const latest = new Map<string, VersionRow>();
  for (const version of versions) {
    if (!latest.has(version.documentId)) latest.set(version.documentId, version);
  }
  return {
    items: page.items.map((row) => ({
      ...toFaqDocument(row, tags.get(row.id) ?? []),
      faq: latest.get(row.id)?.faq ?? null,
    })),
    nextCursor: page.nextCursor,
  };
}

export async function createFaq(
  deps: KnowledgeDeps,
  id: string,
  body: { title?: string | undefined; faq: FaqInput; folderId: string | null; tags: string[] },
) {
  const base = await requireActiveBase(deps, id, FAQ_DISABLED_BASE_MESSAGE);
  await assertFolderInBase(deps, base.id, body.folderId);
  const cleaned = cleanFaqInput(body.faq);
  await assertNoPositiveConflict(deps, base.id, cleaned.faq);
  await repo.governance.assertKnowledgeDocumentQuota(deps.db, base.id);

  const title = body.title ?? cleaned.faq.question.slice(0, 300);
  const document = await repo.knowledge.createDocument(deps.db, {
    baseId: base.id,
    folderId: body.folderId,
    title,
    sourceType: 'manual',
    sourceId: null,
    sourceUrl: null,
    sourcePath: null,
    mimeType: 'application/json',
    sizeBytes: Buffer.byteLength(JSON.stringify(cleaned.faq), 'utf8'),
    contentKind: 'faq',
    metadata: { originalFilename: `${title}.faq.json` },
  });
  let jobId: string;
  try {
    ({ jobId } = await writeFaqVersion(deps, {
      base,
      document,
      faq: cleaned.faq,
      title,
      tags: body.tags,
      parentVersionId: null,
      auditAction: 'knowledge.faq.created',
    }));
  } catch (err) {
    await repo.knowledge.deleteDocument(deps.db, document.id).catch(() => undefined);
    throw err;
  }
  await repo.governance.notifyKnowledgeDocumentQuota(deps.db, base.id);
  return {
    documentId: document.id,
    jobId,
    ...(cleaned.issues.length > 0 ? { issues: cleaned.issues } : {}),
  };
}

export async function getFaq(deps: KnowledgeDeps, documentId: string) {
  const document = await loadFaqDocument(deps, documentId);
  const [published, draft, tags] = await Promise.all([
    document.currentVersionId
      ? repo.knowledge.getVersion(deps.db, document.currentVersionId)
      : null,
    latestFaqDraftVersion(deps, document.id, document.currentVersionId),
    repo.knowledge.getDocumentTagNames(deps.db, [document.id]),
  ]);
  return {
    document: toFaqDocument(document, tags.get(document.id) ?? []),
    draftVersion: draft ? toFaqVersion(draft, false) : null,
    publishedVersion: published
      ? toFaqVersion(published, published.id === document.currentVersionId)
      : null,
    faq: draft?.faq ?? published?.faq ?? null,
  };
}

export async function faqDrafts(
  deps: KnowledgeDeps,
  documentIds: string[],
  access: ResourceAccessFilter,
) {
  const scope = repo.access.resourceScopeWhere(
    access,
    schema.knowledgeBases.id,
    schema.knowledgeBases.ownerBusinessId,
  );
  const documents = await deps.db
    .select({
      id: schema.knowledgeDocuments.id,
      baseId: schema.knowledgeBases.id,
      currentVersionId: schema.knowledgeDocuments.currentVersionId,
    })
    .from(schema.knowledgeDocuments)
    .innerJoin(
      schema.knowledgeBases,
      eq(schema.knowledgeDocuments.baseId, schema.knowledgeBases.id),
    )
    .where(
      and(
        inArray(schema.knowledgeDocuments.id, documentIds),
        eq(schema.knowledgeDocuments.contentKind, 'faq'),
        eq(schema.knowledgeDocuments.sourceType, 'manual'),
        scope,
      ),
    );
  if (documents.length === 0) return [];
  const versions = await deps.db
    .select()
    .from(schema.knowledgeDocumentVersions)
    .where(
      and(
        inArray(
          schema.knowledgeDocumentVersions.documentId,
          documents.map((d) => d.id),
        ),
        sql`${schema.knowledgeDocumentVersions.metadata} ->> 'publication' = 'draft'`,
      ),
    )
    .orderBy(desc(schema.knowledgeDocumentVersions.version));
  const currentVersions = new Map(documents.map((d) => [d.id, d.currentVersionId]));
  const latest = new Map<string, VersionRow>();
  for (const version of versions) {
    if (version.id === currentVersions.get(version.documentId)) continue;
    if (!latest.has(version.documentId)) latest.set(version.documentId, version);
  }
  return documents.map((document) => {
    const draft = latest.get(document.id);
    return {
      documentId: document.id,
      baseId: document.baseId,
      draft: draft ? toFaqVersion(draft, false) : null,
    };
  });
}

export async function updateFaq(
  deps: KnowledgeDeps,
  documentId: string,
  body: {
    title?: string | undefined;
    faq: FaqInput;
    folderId?: string | null | undefined;
    tags?: string[] | undefined;
    expectedVersionId: string;
  },
) {
  const document = await loadFaqDocument(deps, documentId);
  const base = await requireActiveBase(deps, document.baseId, FAQ_DISABLED_BASE_MESSAGE);
  const draft = await latestFaqDraftVersion(deps, document.id, document.currentVersionId);
  if ((draft?.id ?? document.currentVersionId) !== body.expectedVersionId) {
    throw new AppError('CONFLICT_STALE', 'FAQ 已被修改，请刷新后重试');
  }
  await assertFolderInBase(deps, base.id, body.folderId ?? document.folderId);
  const cleaned = cleanFaqInput(body.faq);
  await assertNoPositiveConflict(deps, base.id, cleaned.faq, document.id);
  const result = await writeFaqVersion(deps, {
    base,
    document,
    faq: cleaned.faq,
    title: body.title ?? document.title,
    tags: body.tags,
    parentVersionId: body.expectedVersionId,
    auditAction: 'knowledge.faq.updated',
  });
  const patch: { title?: string; folderId?: string | null } = {};
  if (body.title !== undefined) patch.title = body.title;
  if (body.folderId !== undefined) patch.folderId = body.folderId;
  if (Object.keys(patch).length > 0) {
    await repo.knowledge.updateDocument(deps.db, document.id, patch);
  }
  return {
    documentId: document.id,
    jobId: result.jobId,
    ...(cleaned.issues.length > 0 ? { issues: cleaned.issues } : {}),
  };
}

export async function deleteFaq(deps: KnowledgeDeps, documentId: string): Promise<void> {
  const document = await loadFaqDocument(deps, documentId);
  await repo.knowledge.deleteDocument(deps.db, document.id);
}

export async function publishFaq(
  deps: KnowledgeDeps,
  documentId: string,
  body: { versionId: string; expectedVersionId: string | null },
) {
  const document = await loadFaqDocument(deps, documentId);
  const updated = await publishFaqVersion(deps, document, body.versionId, body.expectedVersionId);
  const tags = await repo.knowledge.getDocumentTagNames(deps.db, [updated.id]);
  return toFaqDocument(updated, tags.get(updated.id) ?? []);
}

export async function setFaqStatus(deps: KnowledgeDeps, documentId: string, enabled: boolean) {
  const document = await loadFaqDocument(deps, documentId);
  const updated = await setFaqEnabled(deps, document, enabled);
  const tags = await repo.knowledge.getDocumentTagNames(deps.db, [updated.id]);
  return toFaqDocument(updated, tags.get(updated.id) ?? []);
}
