import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as core from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import type { KnowledgeFaq } from '@agentport/shared';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { unzipSync, zipSync } from 'fflate';

import { runKnowledgeJob } from '../../worker/src/knowledge/sync-jobs.js';
import * as M from '../src/modules/knowledge/common.js';
import { type IdObj, startSuite, T, type TestSuite } from './helpers.js';

const ready = (await T.ready) && (await T.idle);
const EMPTY_SHA = core.sha256Hex(Buffer.alloc(0));

const repackZip = (
  archive: Buffer,
  mutate: (files: Record<string, Uint8Array>, manifest: Record<string, unknown>) => void,
) => {
  const entries = unzipSync(new Uint8Array(archive));
  const files: Record<string, Uint8Array> = Object.create(null);
  for (const [k, v] of Object.entries(entries)) files[k] = v;
  const manifest = JSON.parse(Buffer.from(files['manifest.json']!).toString('utf8')) as Record<string, unknown>;
  mutate(files, manifest);
  files['manifest.json'] = Buffer.from(JSON.stringify(manifest), 'utf8');
  return Buffer.from(zipSync(files, { level: 6 }));
};

describe.skipIf(!ready)(
  'knowledge atomicity, locks, audit (D-92), package import (D-91), blob cleanup (D-89) & account 409',
  () => {
    let s: TestSuite;
    let knowledgeDir: string;
    let embUrl: string;

    beforeAll(async () => {
      knowledgeDir = await mkdtemp(join(realpathSync(tmpdir()), 'knowledge-atomicity-'));
      s = await startSuite({ KNOWLEDGE_DIR: knowledgeDir });
      embUrl = s.mock('/embeddings', async (req) => {
        const { input } = (await req.json()) as { input: string[] };
        return Response.json({
          data: input.map(() => ({ embedding: Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0)) })),
        });
      });
    });

    afterAll(async () => {
      await s.close();
      await rm(knowledgeDir, { recursive: true, force: true });
    });

    const newKb = async (slug?: string) => {
      const p = await s.post<IdObj>('knowledge/model-profiles', {
        kind: 'embedding',
        name: T.u('emb'),
        endpointUrl: embUrl,
        model: 'test-emb',
      });
      s.tr.profiles.push(p.id);
      const b = await s.post<IdObj>('knowledge/bases', {
        slug: slug ?? T.u('kb'),
        name: '原子性测试知识库',
        embeddingProfileId: p.id,
      });
      s.tr.bases.push(b.id);
      return { pid: p.id, bid: b.id, kb: `knowledge/bases/${b.id}` };
    };

    const seedReadyDoc = async (bid: string, pid: string, title = 'doc.md', text = '初始文档分块内容') => {
      const docId = newId('knowledgeDocument');
      const verId = newId('knowledgeVersion');
      const chunkId = newId('knowledgeChunk');
      const raw = Buffer.from(text, 'utf8');
      const sha = core.sha256Hex(raw);
      await M.storeBlob(knowledgeDir, raw);
      await mkdir(core.knowledgeVersionDir(knowledgeDir, docId, verId), { recursive: true });
      await Bun.write(core.knowledgeVersionMarkdownPath(knowledgeDir, docId, verId), text);
      await s.sql(
        `insert into knowledge_documents (id, base_id, title, source_type, content_kind, mime_type, size_bytes, status, content_hash, metadata)
       values ($1, $2, $3, 'manual', 'document', 'text/markdown', $4, 'ready', $5, $6::jsonb)`,
        [docId, bid, title, raw.length, sha, JSON.stringify({ originalFilename: title })],
      );
      await s.sql(
        `insert into knowledge_document_versions (id, document_id, version, blob_sha256, markdown_sha256, original_filename, mime_type, size_bytes, origin, metadata, parse_status, page_map, images, embedding_profile_id)
       values ($1, $2, 1, $3, $3, $4, 'text/markdown', $5, 'manual', '{"publication":"published"}'::jsonb, 'parsed', '[]', '[]', $6)`,
        [verId, docId, sha, title, raw.length, pid],
      );
      await s.sql(
        `insert into knowledge_chunks (id, base_id, document_id, version_id, ordinal, index_role, kind, heading, content, search_text, enabled, token_count)
       values ($1, $2, $3, $4, 0, 'leaf', 'text', null, $5, $5, true, 5)`,
        [chunkId, bid, docId, verId, text],
      );
      await s.sql('update knowledge_documents set current_version_id = $2 where id = $1', [docId, verId]);
      return { docId, verId, chunkId, sha };
    };

    it('1. HNSW index knowledge_chunks_embedding_idx 已同步至 Drizzle schema、迁移与数据库', async () => {
      const cfg = getTableConfig(schema.knowledgeChunks);
      const hnswIdx = cfg.indexes.find((idx) => idx.config.name === 'knowledge_chunks_embedding_idx');
      expect(hnswIdx).toBeDefined();
      expect(hnswIdx?.config.method).toBe('hnsw');

      const migSql = await Bun.file(new URL('../../db/migrations/0003_even_captain_flint.sql', import.meta.url)).text();
      expect(migSql).toContain('CREATE INDEX IF NOT EXISTS "knowledge_chunks_embedding_idx"');
      expect(migSql).toContain('USING hnsw');

      const [pgIdx] = await s.sql<{ indexdef: string }>(
        "select indexdef from pg_indexes where tablename = 'knowledge_chunks' and indexname = 'knowledge_chunks_embedding_idx'",
      );
      expect(pgIdx?.indexdef).toContain('USING hnsw');
      expect(pgIdx?.indexdef).toContain('vector_cosine_ops');
    });

    it('2. Wiki stale 随分块修改/文档删除/FAQ 批发布原子落库，且 kb FOR SHARE 阻塞并发 updateBase', async () => {
      const { pid, bid, kb } = await newKb();
      const d1 = await seedReadyDoc(bid, pid, 'd1.md', '文档一内容');
      const d2 = await seedReadyDoc(bid, pid, 'd2.md', '文档二内容');

      const faq: KnowledgeFaq = {
        question: '原 FAQ 问题',
        similarQuestions: [],
        negativeQuestions: [],
        answers: ['原 FAQ 答案'],
        answerStrategy: 'all',
        isRecommended: true,
      };
      const f1 = await s.post<{ documentId: string; jobId: string }>(`${kb}/faqs`, { faq }, 202);
      const f1Draft = (await s.get<{ draftVersion: IdObj | null }>(`knowledge/faqs/${f1.documentId}`)).draftVersion!.id;
      const f1Chunk = newId('knowledgeChunk');
      await s.sql(
        `insert into knowledge_chunks (id, base_id, document_id, version_id, ordinal, kind, content, search_text, metadata)
       values ($1, $2, $3, $4, 0, 'text', '原 FAQ 答案', '原 FAQ 答案', '{"answerOrdinal":0,"faqRole":"standard"}'::jsonb)`,
        [f1Chunk, bid, f1.documentId, f1Draft],
      );
      await s.sql("update knowledge_jobs set status='succeeded', ended_at=now() where id=$1", [f1.jobId]);
      await s.post(`knowledge/faqs/${f1.documentId}/publish`, { versionId: f1Draft, expectedVersionId: null }, 200);

      const page = await s.post<IdObj>(`${kb}/wiki-pages`, { slug: T.u('wiki-atom'), title: '引用手册' });
      const wv1 = await repo.knowledge.saveWikiDraft(s.app.db, page.id, {
        markdown: '# 手册\n\n引用内容',
        sourceChunkIds: [d1.chunkId, d2.chunkId, f1Chunk],
        model: 'manual',
        generatedBy: 'manual',
      });
      await s.post(`knowledge/wiki-pages/${page.id}/publish`, { versionId: wv1!.id }, 200);
      expect((await s.get<{ status: string }>(`knowledge/wiki-pages/${page.id}`)).status).toBe('published');

      // 2a. editDocumentChunks marks wiki stale inside tx
      await s.patch(`knowledge/chunks/${d1.chunkId}`, { expectedVersionId: d1.verId, content: '文档一修改后内容' });
      expect((await s.get<{ status: string }>(`knowledge/wiki-pages/${page.id}`)).status).toBe('stale');

      // Re-publish citing d2 + f1Chunk
      const wv2 = await repo.knowledge.saveWikiDraft(s.app.db, page.id, {
        markdown: '# 手册 v2',
        sourceChunkIds: [d2.chunkId, f1Chunk],
        model: 'manual',
        generatedBy: 'manual',
      });
      await s.post(`knowledge/wiki-pages/${page.id}/publish`, { versionId: wv2!.id }, 200);

      // 2b. deleteDocument marks wiki stale inside tx even though FK sets document_id null
      const delRes = await s.del<{ wikiPagesMarkedStale: number }>(`knowledge/documents/${d2.docId}`, 200);
      expect(delRes.wikiPagesMarkedStale).toBe(1);
      expect((await s.get<{ status: string }>(`knowledge/wiki-pages/${page.id}`)).status).toBe('stale');
      const [staleRow] = await s.sql<{ stale: boolean }>(
        'select stale from knowledge_wiki_sources where page_id = $1 and chunk_id is null',
        [page.id],
      );
      expect(staleRow?.stale).toBe(true);

      // Re-publish citing f1Chunk, then replace via publishFaqImport
      const wv3 = await repo.knowledge.saveWikiDraft(s.app.db, page.id, {
        markdown: '# 手册 v3',
        sourceChunkIds: [f1Chunk],
        model: 'manual',
        generatedBy: 'manual',
      });
      await s.post(`knowledge/wiki-pages/${page.id}/publish`, { versionId: wv3!.id }, 200);

      const impRes = await s.post<{
        importBatchId: string;
        results: Array<{ documentId: string | null; expectedVersionId?: string | null; jobId?: string | null }>;
      }>(
        `${kb}/faqs/import`,
        {
          format: 'json',
          mode: 'replace',
          dryRun: false,
          content: JSON.stringify({ items: [{ question: '新替换 FAQ', answers: ['新答案'] }] }),
        },
        202,
      );
      const f2Id = impRes.results[0]!.documentId!;
      const f2Draft = (await s.get<{ draftVersion: IdObj | null }>(`knowledge/faqs/${f2Id}`)).draftVersion!.id;
      await s.sql(
        `insert into knowledge_chunks (id, base_id, document_id, version_id, ordinal, kind, content, search_text, metadata)
       values ($1, $2, $3, $4, 0, 'text', '新答案', '新答案', '{"answerOrdinal":0,"faqRole":"standard"}'::jsonb)`,
        [newId('knowledgeChunk'), bid, f2Id, f2Draft],
      );
      await s.sql("update knowledge_jobs set status='succeeded', ended_at=now() where id=$1", [
        impRes.results[0]!.jobId!,
      ]);
      await s.post(
        `${kb}/faqs/batch`,
        {
          action: 'publish',
          importBatchId: impRes.importBatchId,
          items: [{ documentId: f2Id, versionId: f2Draft, expectedVersionId: null }],
        },
        200,
      );
      expect((await s.get<{ status: string }>(`knowledge/wiki-pages/${page.id}`)).status).toBe('stale');
      s.tr.audit.push(bid);
      const [batchAud] = await s.sql<{ action: string }>(
        "select action from audit_log where target = $1 and action = 'knowledge.faq.batch_published'",
        [bid],
      );
      expect(batchAud?.action).toBe('knowledge.faq.batch_published');

      // 2c. Concurrency: updateBase (FOR NO KEY UPDATE) vs activateDocumentVersion (FOR SHARE on kb)
      const d3 = await seedReadyDoc(bid, pid, 'd3.md', '版本锁测试');
      const v2Id = newId('knowledgeVersion');
      await s.sql(
        `insert into knowledge_document_versions (id, document_id, version, blob_sha256, markdown_sha256, original_filename, mime_type, size_bytes, origin, metadata, parse_status, page_map, images, embedding_profile_id)
       values ($1, $2, 2, $3, $3, 'd3.md', 'text/markdown', 10, 'manual', '{"publication":"published"}'::jsonb, 'parsed', '[]', '[]', $4)`,
        [v2Id, d3.docId, d3.sha, pid],
      );
      const imageProcessingJson = JSON.stringify(
        (await repo.knowledge.getBase(s.app.db, bid))!.settings.imageProcessing,
      );
      const reserved = await s.app.client.reserve();
      let releaseTx!: () => void;
      const txReady = new Promise<void>((r) => {
        releaseTx = r;
      });
      const txDone = reserved.begin(async (sqlTx) => {
        await sqlTx`update knowledge_bases set status = 'disabled' where id = ${bid}`;
        releaseTx();
        await Bun.sleep(80);
      });
      await txReady;
      const settled = await Promise.allSettled([
        txDone,
        repo.knowledge.setCurrentVersion(s.app.db, d3.docId, v2Id, {
          jobId: 'missing',
          baseId: bid,
          embeddingProfileId: pid,
          imageProcessingJson,
          expectedCurrentVersionId: d3.verId,
        }),
      ]);
      await reserved.release();
      expect(settled[0].status).toBe('fulfilled');
      // setCurrentVersion waited for updateBase commit and observed status = 'disabled' (returns null on guard conflict)
      expect(settled[1].status).toBe('fulfilled');
      if (settled[1].status === 'fulfilled') expect(settled[1].value).toBeNull();
      // Ensure kb status can be restored for cleanup
      await s.patch(kb, { status: 'active' });
    });

    it('3. D-92 知识库缺失审计补齐，且审计失败时事务回滚业务变更', async () => {
      const { pid, bid, kb } = await newKb();

      // Folder update & delete audit
      const folder = await s.post<IdObj>(`${kb}/folders`, { name: 'folder-a', parentId: null });
      await s.patch(`knowledge/folders/${folder.id}`, { name: 'folder-b' });
      await s.del(`knowledge/folders/${folder.id}`, 204);

      // Manual doc draft + publish + rollback audit
      const man = await s.post<{ documentId: string; jobId: string }>(
        `${kb}/documents/manual`,
        { title: '手写文档', content: 'v1 content', folderId: null, tags: [] },
        202,
      );
      const v1 = newId('knowledgeVersion');
      const sha1 = core.sha256Hex(Buffer.from('v1 content', 'utf8'));
      await s.sql(
        `insert into knowledge_document_versions (id, document_id, version, blob_sha256, markdown_sha256, original_filename, mime_type, size_bytes, origin, metadata, parse_status, page_map, images, embedding_profile_id)
       values ($1, $2, 1, $3, $3, '手写文档.md', 'text/markdown', 10, 'manual', '{"publication":"published"}'::jsonb, 'parsed', '[]', '[]', $4)`,
        [v1, man.documentId, sha1, pid],
      );
      await s.sql('update knowledge_documents set status = $2, current_version_id = $3 where id = $1', [
        man.documentId,
        'ready',
        v1,
      ]);
      const saveRes = await s.put<{ documentId: string; jobId: string }>(
        `knowledge/documents/${man.documentId}/manual`,
        { content: 'v2 content', expectedVersionId: v1 },
        202,
      );
      const sha2 = core.sha256Hex(Buffer.from('v2 content', 'utf8'));
      const v2 = newId('knowledgeVersion');
      await s.sql(
        `insert into knowledge_document_versions (id, document_id, version, parent_version_id, blob_sha256, markdown_sha256, original_filename, mime_type, size_bytes, origin, metadata, parse_status, page_map, images, embedding_profile_id)
       values ($1, $2, 2, $3, $4, $4, '手写文档.md', 'text/markdown', 10, 'manual', $5::jsonb, 'parsed', '[]', '[]', $6)`,
        [v2, man.documentId, v1, sha2, JSON.stringify({ publication: 'draft', indexingJobId: saveRes.jobId }), pid],
      );
      await s.sql("update knowledge_jobs set status='succeeded', ended_at=now() where id=$1", [saveRes.jobId]);
      await s.post(`knowledge/documents/${man.documentId}/publish`, { versionId: v2, expectedVersionId: v1 }, 200);
      await s.post(`knowledge/documents/${man.documentId}/rollback`, { versionId: v1, expectedVersionId: v2 }, 200);

      // FAQ publish, status, delete audit
      const faq: KnowledgeFaq = {
        question: '审计测试 FAQ',
        similarQuestions: [],
        negativeQuestions: [],
        answers: ['审计答案'],
        answerStrategy: 'all',
        isRecommended: true,
      };
      const fRes = await s.post<{ documentId: string; jobId: string }>(`${kb}/faqs`, { faq }, 202);
      const fDraft = (await s.get<{ draftVersion: IdObj | null }>(`knowledge/faqs/${fRes.documentId}`)).draftVersion!
        .id;
      await s.sql(
        `insert into knowledge_chunks (id, base_id, document_id, version_id, ordinal, kind, content, search_text, metadata)
       values ($1, $2, $3, $4, 0, 'text', '审计答案', '审计答案', '{"answerOrdinal":0,"faqRole":"standard"}'::jsonb)`,
        [newId('knowledgeChunk'), bid, fRes.documentId, fDraft],
      );
      await s.sql("update knowledge_jobs set status='succeeded', ended_at=now() where id=$1", [fRes.jobId]);
      await s.post(`knowledge/faqs/${fRes.documentId}/publish`, { versionId: fDraft, expectedVersionId: null }, 200);
      await s.patch(`knowledge/faqs/${fRes.documentId}/status`, { enabled: false });
      await s.del(`knowledge/faqs/${fRes.documentId}`, 204);

      // Wiki update, publish, rollback audit
      const wp = await s.post<IdObj>(`${kb}/wiki-pages`, { slug: T.u('wiki-aud'), title: '审计 Wiki' });
      await s.patch(`knowledge/wiki-pages/${wp.id}`, { markdown: '# v1' });
      const wv1 = (await s.get<{ versions: IdObj[] }>(`knowledge/wiki-pages/${wp.id}`)).versions[0]!.id;
      await s.post(`knowledge/wiki-pages/${wp.id}/publish`, { versionId: wv1 }, 200);
      await s.patch(`knowledge/wiki-pages/${wp.id}`, { markdown: '# v2' });
      const wv2 = (await s.get<{ versions: IdObj[] }>(`knowledge/wiki-pages/${wp.id}`)).versions[0]!.id;
      await s.post(`knowledge/wiki-pages/${wp.id}/publish`, { versionId: wv2 }, 200);
      await s.post(`knowledge/wiki-pages/${wp.id}/rollback`, { versionId: wv1 }, 201);

      const targetIds = [folder.id, man.documentId, fRes.documentId, wp.id];
      s.tr.audit.push(...targetIds);
      const rows = await s.sql<{ action: string; target: string }>(
        'select action, target from audit_log where target = any($1::text[]) order by chain_seq asc',
        [s.app.client.array(targetIds, 'TEXT')],
      );
      expect(rows.map((r) => [r.target, r.action])).toEqual(
        expect.arrayContaining([
          [folder.id, 'knowledge.folder.updated'],
          [folder.id, 'knowledge.folder.deleted'],
          [man.documentId, 'knowledge.document.published'],
          [man.documentId, 'knowledge.document.rolled_back'],
          [fRes.documentId, 'knowledge.faq.published'],
          [fRes.documentId, 'knowledge.faq.status_updated'],
          [fRes.documentId, 'knowledge.faq.deleted'],
          [wp.id, 'knowledge.wiki.updated'],
          [wp.id, 'knowledge.wiki.published'],
          [wp.id, 'knowledge.wiki.rolled_back'],
        ]),
      );

      // Prove audit failure rolls back business mutation + wiki stale marking
      const docKeep = await seedReadyDoc(bid, pid, 'keep-on-audit-fail.md', '保留文本');
      const wpKeep = await s.post<IdObj>(`${kb}/wiki-pages`, { slug: T.u('wiki-rb'), title: '回滚手册' });
      const wvKeep = await repo.knowledge.saveWikiDraft(s.app.db, wpKeep.id, {
        markdown: '# keep',
        sourceChunkIds: [docKeep.chunkId],
        model: 'manual',
        generatedBy: 'manual',
      });
      await s.post(`knowledge/wiki-pages/${wpKeep.id}/publish`, { versionId: wvKeep!.id }, 200);

      await s.sql(`
      create or replace function test_fail_knowledge_audit() returns trigger language plpgsql as $$
      begin
        if NEW.target = '${docKeep.docId}' and NEW.action = 'knowledge.document.deleted' then
          raise exception 'simulated audit failure';
        end if;
        return NEW;
      end $$;
    `);
      await s.sql(
        'create trigger trg_test_fail_knowledge_audit before insert on audit_log for each row execute function test_fail_knowledge_audit()',
      );
      try {
        let caught: unknown;
        try {
          await repo.knowledge.deleteDocument(s.app.db, docKeep.docId, {
            actor: 'bootstrap-admin',
            action: 'knowledge.document.deleted',
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        const msg = `${(caught as Error).message} ${(caught as { cause?: { message?: string } }).cause?.message ?? ''}`;
        expect(msg).toContain('simulated audit failure');
      } finally {
        await s.sql('drop trigger if exists trg_test_fail_knowledge_audit on audit_log');
        await s.sql('drop function if exists test_fail_knowledge_audit()');
      }
      expect(await repo.knowledge.getDocument(s.app.db, docKeep.docId)).not.toBeNull();
      expect((await repo.knowledge.getWikiPage(s.app.db, wpKeep.id))?.status).toBe('published');
    });

    it('4. D-91 知识包导入校验：slug 冲突、markdownSha256、草稿指针、无启用分块 ready、publish 权限与 indexingJobId 剥离', async () => {
      const slug = T.u('pkg-src');
      const { pid, bid, kb } = await newKb(slug);
      const doc = await seedReadyDoc(bid, pid, 'live.md', '已发布正文');

      // Also create a manual doc with an unpublished draft carrying indexingJobId
      const draftDocId = newId('knowledgeDocument');
      const draftVerId = newId('knowledgeVersion');
      const draftBody = Buffer.from('# 草稿内容', 'utf8');
      const draftSha = core.sha256Hex(draftBody);
      await M.storeBlob(knowledgeDir, draftBody);
      await mkdir(core.knowledgeVersionDir(knowledgeDir, draftDocId, draftVerId), { recursive: true });
      await Bun.write(core.knowledgeVersionMarkdownPath(knowledgeDir, draftDocId, draftVerId), '# 草稿内容');
      await s.sql(
        `insert into knowledge_documents (id, base_id, title, source_type, content_kind, mime_type, size_bytes, status, content_hash, metadata)
       values ($1, $2, 'draft-doc', 'manual', 'document', 'text/markdown', $3, 'pending', $4, '{"originalFilename":"draft.md"}'::jsonb)`,
        [draftDocId, bid, draftBody.length, draftSha],
      );
      await s.sql(
        `insert into knowledge_document_versions (id, document_id, version, blob_sha256, markdown_sha256, original_filename, mime_type, size_bytes, origin, metadata, parse_status, page_map, images, embedding_profile_id)
       values ($1, $2, 1, $3, $3, 'draft.md', 'text/markdown', $4, 'manual', '{"publication":"draft","indexingJobId":"kjob_fake_source"}'::jsonb, 'parsed', '[]', '[]', $5)`,
        [draftVerId, draftDocId, draftSha, draftBody.length, pid],
      );

      const wp = await s.post<IdObj>(`${kb}/wiki-pages`, { slug: T.u('wiki-pkg'), title: '包内 Wiki' });
      const wv = await repo.knowledge.saveWikiDraft(s.app.db, wp.id, {
        markdown: '# 包内 Wiki 正文',
        sourceChunkIds: [doc.chunkId],
        model: 'manual',
        generatedBy: 'manual',
      });
      await s.post(`knowledge/wiki-pages/${wp.id}/publish`, { versionId: wv!.id }, 200);

      const expRes = await s.raw('GET', `${kb}/export`, undefined, 200);
      const exportedZip = expRes.rawPayload;

      // 4a. Slug conflict detected immediately by baseSlugExists -> 409 CONFLICT
      await s.prob('POST', 'knowledge/bases/import', 'CONFLICT', exportedZip);

      // Prepare role with knowledge.import (no knowledge.publish)
      const matrix = await s.get<{
        revision: number;
        roles: Array<{ id: string; name: string; grants: Array<{ permissionId: string; scope: string }> }>;
      }>('roles');
      const roleName = T.u('importer-only');
      const updatedMatrix = await s.put<{ roles: Array<{ id: string; name: string }> }>('roles', {
        expectedRevision: matrix.revision,
        roles: [
          ...matrix.roles.map(({ id, name, grants }) => ({ id, name, grants })),
          {
            name: roleName,
            grants: [
              { permissionId: 'knowledge.read', scope: 'own_data' },
              { permissionId: 'knowledge.import', scope: 'own_data' },
            ],
          },
        ],
      });
      const impRoleId = updatedMatrix.roles.find((r) => r.name === roleName)!.id;
      const impUser = await s.account();
      await s.put(`accounts/${T.enc(impUser.businessId)}/roles`, { roleIds: [impRoleId] });

      // 4b. User without knowledge.publish cannot import live published pointers -> 403 FORBIDDEN
      const liveNewSlugZip = repackZip(exportedZip, (_, m) => {
        (m.base as Record<string, unknown>).slug = T.u('pkg-nopub');
      });
      await impUser.api.prob('POST', 'knowledge/bases/import', 'FORBIDDEN', liveNewSlugZip);

      // 4c. Package with only pending/draft pointers CAN be imported by importer-only user
      const draftOnlyZip = repackZip(exportedZip, (_, m) => {
        (m.base as Record<string, unknown>).slug = T.u('pkg-draftonly');
        const docs = m.documents as Array<Record<string, unknown>>;
        m.documents = docs.filter((d) => d.id === draftDocId);
        const pages = m.wikiPages as Array<Record<string, unknown>>;
        for (const p of pages) {
          p.status = 'draft';
          p.currentVersionId = null;
          p.sources = [];
          for (const v of p.versions as Array<Record<string, unknown>>) {
            v.sourceChunkIds = [];
            v.unresolvedSourceChunkIds = [];
          }
        }
      });
      const draftImpRes = await impUser.api.post<{ baseId: string }>('knowledge/bases/import', draftOnlyZip, 201);
      s.tr.bases.push(draftImpRes.baseId);

      // 4d. Tampered markdown.md (files sha256 updated, v.markdownSha256 left stale) -> 400 INVALID_INPUT
      const badMdShaZip = repackZip(exportedZip, (files, m) => {
        (m.base as Record<string, unknown>).slug = T.u('pkg-badmd');
        const mdPath = `documents/${doc.docId}/${doc.verId}/markdown.md`;
        const tampered = Buffer.from('被篡改的正文', 'utf8');
        files[mdPath] = tampered;
        for (const f of m.files as Array<{ path: string; sha256: string; size: number }>) {
          if (f.path === mdPath) {
            f.sha256 = core.sha256Hex(tampered);
            f.size = tampered.length;
          }
        }
      });
      await s.prob('POST', 'knowledge/bases/import', 'INVALID_INPUT', badMdShaZip);

      // 4e. doc.currentVersionId pointing to draft or superseded -> 400 INVALID_INPUT
      for (const pubState of ['draft', 'superseded'] as const) {
        const badPtrZip = repackZip(exportedZip, (_, m) => {
          (m.base as Record<string, unknown>).slug = T.u(`pkg-${pubState}`);
          const dEntry = (m.documents as Array<Record<string, unknown>>).find((d) => d.id === doc.docId)!;
          const vEntry = (dEntry.versions as Array<Record<string, unknown>>)[0]!;
          vEntry.metadata = { ...(vEntry.metadata as Record<string, unknown>), publication: pubState };
        });
        await s.prob('POST', 'knowledge/bases/import', 'INVALID_INPUT', badPtrZip);
      }

      // 4f. ready doc with no enabled chunks -> 400 INVALID_INPUT
      const noEnabledChunkZip = repackZip(exportedZip, (_, m) => {
        (m.base as Record<string, unknown>).slug = T.u('pkg-nochunk');
        const dEntry = (m.documents as Array<Record<string, unknown>>).find((d) => d.id === doc.docId)!;
        const vEntry = (dEntry.versions as Array<Record<string, unknown>>)[0]!;
        for (const c of vEntry.chunks as Array<Record<string, unknown>>) c.enabled = false;
      });
      await s.prob('POST', 'knowledge/bases/import', 'INVALID_INPUT', noEnabledChunkZip);

      // 4g. Admin with knowledge.publish imports live package cleanly & strips indexingJobId
      const importedSlug = T.u('pkg-ok');
      const cleanLiveZip = repackZip(exportedZip, (_, m) => {
        (m.base as Record<string, unknown>).slug = importedSlug;
      });
      const impOk = await s.post<{ baseId: string }>('knowledge/bases/import', cleanLiveZip, 201);
      s.tr.bases.push(impOk.baseId);
      s.tr.audit.push(impOk.baseId);

      const [impDraftVer] = await s.sql<{ metadata: Record<string, unknown> }>(
        `select v.metadata from knowledge_document_versions v
       join knowledge_documents d on d.id = v.document_id
       where d.base_id = $1 and d.title = 'draft-doc' limit 1`,
        [impOk.baseId],
      );
      expect(impDraftVer?.metadata.publication).toBe('draft');
      expect(impDraftVer?.metadata.indexingJobId).toBeUndefined();

      const [impAud] = await s.sql<{ action: string }>(
        "select action from audit_log where target = $1 and action = 'knowledge.base.imported'",
        [impOk.baseId],
      );
      expect(impAud?.action).toBe('knowledge.base.imported');

      // Cleanup temporary custom role
      const mNow = await s.get<{
        revision: number;
        roles: Array<{ id: string; name: string; grants: Array<{ permissionId: string; scope: string }> }>;
      }>('roles');
      await s.put('roles', {
        expectedRevision: mNow.revision,
        roles: mNow.roles.filter((r) => r.id !== impRoleId).map(({ id, name, grants }) => ({ id, name, grants })),
      });
    });

    it('5. D-89 touchOrStoreBlob 刷新旧 blob mtime 且 runCleanup 二次校验避免误删并发导入复用 blob', async () => {
      const dir = await mkdtemp(join(realpathSync(tmpdir()), 'knowledge-cleanup-'));
      try {
        const reused = Buffer.from('reused-blob-content', 'utf8');
        const reusedSha = core.sha256Hex(reused);
        const stale = Buffer.from('stale-orphan-content', 'utf8');
        const staleSha = core.sha256Hex(stale);

        await core.writeKnowledgeBlob(dir, reusedSha, reused);
        await core.writeKnowledgeBlob(dir, staleSha, stale);
        const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
        await utimes(core.knowledgeBlobPath(dir, reusedSha), oldTime, oldTime);
        await utimes(core.knowledgeBlobPath(dir, staleSha), oldTime, oldTime);

        // Simulate concurrent import touching reusedSha while runCleanup runs:
        // 1) touchOrStoreBlob refreshes mtime
        await M.touchOrStoreBlob(dir, reusedSha, reused);
        const freshStat = await stat(core.knowledgeBlobPath(dir, reusedSha));
        expect(freshStat.mtimeMs).toBeGreaterThan(Date.now() - 60_000);

        // 2) Also simulate race where a 48h-old blob gets referenced in DB right after runCleanup's initial scan!
        const raceContent = Buffer.from('race-referenced-blob', 'utf8');
        const raceSha = core.sha256Hex(raceContent);
        await core.writeKnowledgeBlob(dir, raceSha, raceContent);
        await utimes(core.knowledgeBlobPath(dir, raceSha), oldTime, oldTime);

        const { bid } = await newKb();
        const raceDocId = newId('knowledgeDocument');
        let injectedRef = false;
        const proxyDb = Object.assign(Object.create(s.app.db), {
          execute: async (...args: unknown[]) => {
            if (!injectedRef) {
              injectedRef = true;
              await s.sql(
                `insert into knowledge_documents (id, base_id, title, source_type, content_kind, mime_type, size_bytes, status, content_hash, metadata)
               values ($1, $2, 'race-doc', 'manual', 'document', 'text/markdown', $3, 'pending', $4, '{}'::jsonb)`,
                [raceDocId, bid, raceContent.length, raceSha],
              );
            }
            return (s.app.db.execute as (...a: unknown[]) => Promise<unknown>)(...args);
          },
        });

        const job = await repo.knowledge.createJob(s.app.db, {
          type: 'cleanup',
          baseId: null,
          documentId: null,
          sourceId: null,
          payload: { type: 'cleanup' },
        });
        try {
          await runKnowledgeJob(
            {
              db: proxyDb,
              logger: s.app.log,
              knowledgeDir: dir,
              parse: async () => ({ markdown: '', images: [], pageMap: [] }),
              chunkMarkdown: () => [],
              connectors: {},
              decrypt: () => ({}),
              anthropicBaseUrl: undefined,
            },
            job,
            new AbortController().signal,
          );

          // Stale orphan blob deleted; reused (fresh mtime) and race-referenced blob kept!
          expect(await stat(core.knowledgeBlobPath(dir, staleSha)).catch(() => null)).toBeNull();
          expect(await stat(core.knowledgeBlobPath(dir, reusedSha)).catch(() => null)).not.toBeNull();
          expect(await stat(core.knowledgeBlobPath(dir, raceSha)).catch(() => null)).not.toBeNull();
          expect(EMPTY_SHA).toHaveLength(64);
        } finally {
          await s.sql('delete from knowledge_jobs where id = $1', [job.id]);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('6. 并发 createAccount / updateAccount 唯一约束冲突映射为 409 Conflict 而非 500', async () => {
      const sharedUser = T.u('race-user');
      const [b1, b2] = [T.u('race-biz1'), T.u('race-biz2')];
      s.tr.biz.push(b1, b2);

      // 6a. Concurrent createAccount via HTTP with same username
      const [r1, r2] = await Promise.all([
        s.raw('POST', 'accounts', {
          businessId: b1,
          username: sharedUser,
          name: 'U1',
          password: 'password-1234',
          restore: false,
        }),
        s.raw('POST', 'accounts', {
          businessId: b2,
          username: sharedUser,
          name: 'U2',
          password: 'password-1234',
          restore: false,
        }),
      ]);
      const codesCreate = [r1.statusCode, r2.statusCode].sort((a, b) => a - b);
      expect(codesCreate).toEqual([201, 409]);

      // 6b. Concurrent createAccount directly on repo with same businessId
      const b3 = T.u('race-biz3');
      s.tr.biz.push(b3);
      const repoCreates = await Promise.allSettled([
        repo.access.createAccount(s.app.db, {
          businessId: b3,
          username: T.u('ru1'),
          name: 'R1',
          passwordHash: 'hash1',
          restore: false,
        }),
        repo.access.createAccount(s.app.db, {
          businessId: b3,
          username: T.u('ru2'),
          name: 'R2',
          passwordHash: 'hash2',
          restore: false,
        }),
      ]);
      expect(repoCreates.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const createFail = repoCreates.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(core.isAppError(createFail?.reason) && createFail.reason.code === 'CONFLICT').toBe(true);

      // 6c. Concurrent updateAccount via HTTP renaming two accounts to the same username -> [200, 409]
      const [accA, accB] = await Promise.all([s.account('user'), s.account('user')]);
      const targetName = T.u('race-rename');
      const [u1, u2] = await Promise.all([
        s.raw('PATCH', `accounts/${T.enc(accA.businessId)}`, { username: targetName }),
        s.raw('PATCH', `accounts/${T.enc(accB.businessId)}`, { username: targetName }),
      ]);
      expect([u1.statusCode, u2.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);

      // 6d. Concurrent repo.access.updateAccount directly -> AppError('CONFLICT')
      const [accC, accD] = await Promise.all([s.account('user'), s.account('user')]);
      const targetName2 = T.u('race-rename-repo');
      const repoUpdates = await Promise.allSettled([
        repo.access.updateAccount(s.app.db, accC.businessId, { username: targetName2 }),
        repo.access.updateAccount(s.app.db, accD.businessId, { username: targetName2 }),
      ]);
      expect(repoUpdates.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const updateFail = repoUpdates.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(core.isAppError(updateFail?.reason) && updateFail.reason.code === 'CONFLICT').toBe(true);
    });
  },
);
