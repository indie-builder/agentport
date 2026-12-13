import { fail } from '@agentport/core';
import type {
  KnowledgeFaq,
  KnowledgeFaqImportMetadata,
  KnowledgeFaqImportMode,
  KnowledgeFaqImportState,
} from '@agentport/shared';
import { inArray, sql } from 'drizzle-orm';

import type { Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';

const { knowledgeDocuments: kd, knowledgeDocumentVersions: kdv, knowledgeJobs: kj } = S;

export type FaqImportDraftInput = {
  operation: 'add' | 'merge';
  documentId: string;
  faq: KnowledgeFaq;
  enabled: boolean;
  version: Omit<
    typeof kdv.$inferInsert,
    | 'id'
    | 'version'
    | 'createdAt'
    | 'documentId'
    | 'origin'
    | 'parentVersionId'
    | 'metadata'
    | 'faq'
    | 'embeddingProfileId'
  > & { id: string };
  title?: string;
  folderId?: string | null;
};

export async function insertFaqDraftBatchTx(
  tx: Transaction,
  i: {
    baseId: string;
    importBatchId: string;
    mode: KnowledgeFaqImportMode;
    embeddingProfileId: string;
    replaceTargets: KnowledgeFaqImportState[] | undefined;
    drafts: FaqImportDraftInput[];
    existById: Map<string, typeof kd.$inferSelect>;
    snapById: Map<string, KnowledgeFaqImportState>;
  },
) {
  const baseMeta = {
    batchId: i.importBatchId,
    mode: i.mode,
    ...(i.replaceTargets && { replaceTargets: i.replaceTargets }),
  };
  const jobDef = { type: 'ingest' as const, baseId: i.baseId, sourceId: null };
  const verDef = { origin: 'faq' as const, embeddingProfileId: i.embeddingProfileId };
  const mergeIds = i.drafts.filter((d) => d.operation === 'merge').map((d) => d.documentId);
  const maxVer = new Map<string, number>();
  if (mergeIds.length) {
    const rows = await tx
      .select({ id: kdv.documentId, v: sql<number>`coalesce(max(${kdv.version}), 0)::int` })
      .from(kdv)
      .where(inArray(kdv.documentId, mergeIds))
      .groupBy(kdv.documentId);
    for (const r of rows) maxVer.set(r.id, r.v);
  }
  const [jobRows, verRows]: [(typeof kj.$inferInsert)[], (typeof kdv.$inferInsert)[]] = [[], []];
  const items: Array<{ documentId: string; expectedVersionId: string | null; jobId: string }> = [];
  for (const d of i.drafts) {
    const { documentId, faq, version: ver } = d;
    const expectedVersionId = i.existById.get(documentId)?.currentVersionId ?? null;
    const parentVersionId =
      d.operation === 'merge' ? (i.snapById.get(documentId)?.latestDraftVersionId ?? expectedVersionId) : null;
    const jobId = newId('knowledgeJob');
    const payload = { type: 'ingest' as const, documentId, publish: 'draft' as const, versionId: ver.id };
    jobRows.push({ id: jobId, ...jobDef, documentId, payload });
    const faqImport: KnowledgeFaqImportMetadata = { ...baseMeta, enabled: d.enabled, expectedVersionId };
    const metadata = { publication: 'draft', faqImport, faqImportJobId: jobId };
    const version = (maxVer.get(documentId) ?? 0) + 1;
    verRows.push({ ...ver, ...verDef, documentId, version, parentVersionId, faq, metadata });
    items.push({ documentId, expectedVersionId, jobId });
  }
  await C.insertBatched(tx, kj, jobRows);
  await C.insertBatched(tx, kdv, verRows);
  return items;
}

export async function bulkPublishFaqDocsTx(
  tx: Transaction,
  updates: ReadonlyArray<{
    id: string;
    versionId: string;
    contentHash: string;
    status: (typeof kd.$inferSelect)['status'];
    disabledReason: (typeof kd.$inferSelect)['disabledReason'];
  }>,
  now: Date,
) {
  let updatedCount = 0;
  for (let off = 0; off < updates.length; off += 250) {
    const vals = sql.join(
      updates
        .slice(off, off + 250)
        .map(
          (u) =>
            sql`(${u.id}::text, ${u.versionId}::text, ${u.contentHash}::text, ${u.status}::text, ${u.disabledReason}::text)`,
        ),
      sql`, `,
    );
    const res = await tx.execute<{ id: string }>(sql`
      update knowledge_documents as d
      set current_version_id = v.version_id, content_hash = v.content_hash,
          status = v.status, disabled_reason = v.disabled_reason, updated_at = ${now}
      from (values ${vals}) as v(id, version_id, content_hash, status, disabled_reason)
      where d.id = v.id returning d.id`);
    await tx.execute(sql`
      update knowledge_chunks as c
      set is_current_version = (c.version_id = v.version_id)
      from (values ${vals}) as v(id, version_id, content_hash, status, disabled_reason)
      where c.document_id = v.id
        and c.is_current_version is distinct from (c.version_id = v.version_id)`);
    updatedCount += res.length;
  }
  if (updatedCount !== updates.length) fail('NOT_FOUND', 'FAQ 不存在，可能已被删除');
  const rows = await tx
    .select()
    .from(kd)
    .where(
      inArray(
        kd.id,
        updates.map((u) => u.id),
      ),
    );
  const byId = new Map(rows.map((r) => [r.id, r]));
  return updates.map((u) => byId.get(u.id) ?? fail('NOT_FOUND', 'FAQ 不存在，可能已被删除'));
}
