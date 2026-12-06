import { afterAll, describe, expect, it } from 'bun:test';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import * as core from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import sharp from 'sharp';

import { embedAll, embeddingClient, listAllPages, runIngest } from '../src/knowledge/ingestion.js';
import { startKnowledgeWorker } from '../src/knowledge/queue.js';
import { runKnowledgeJob } from '../src/knowledge/sync-jobs.js';
import { createReadyLifecycleHarness } from './fixtures/lifecycle-harness.js';

const T = schema;
const redisUrl = process.env.REDIS_URL ?? '';
const harness = await createReadyLifecycleHarness(redisUrl);
const unitVec = (lead: number) => Array.from({ length: 1024 }, (_, j) => (j === 0 ? lead : 0));

async function waitFor<T>(fn: () => Promise<T | null>, ms = 15_000): Promise<T> {
  for (const t0 = performance.now(); ; await Bun.sleep(20)) {
    const val = await fn();
    if (val !== null) return val;
    if (performance.now() - t0 >= ms) throw new Error('waitFor timed out');
  }
}

describe.skipIf(harness === null)('worker knowledge batching, reembed and queue concurrency', () => {
  if (harness === null) return;
  const h = harness;
  afterAll(() => h.close());

  it('1. patchChunkEmbeddings 批量更新非空与 null 向量（跨 200 批边界）及空数组跳过', async () => {
    await repo.knowledge.patchChunkEmbeddings(h.db, []);
    const kb = await h.seedKnowledgeFixture();
    const text = Array.from({ length: 250 }, (_, i) => `chunk-${i}`).join('\n\n');
    const up = await kb.upload(text, 'batch-250.md');
    await runIngest(kb.deps, up.job, new AbortController().signal);
    const doc = await repo.knowledge.getDocument(h.db, up.documentId);
    const vid = doc?.currentVersionId ?? '';
    const chunks = await listAllPages((c) => repo.knowledge.listChunks(h.db, vid, { limit: 200, cursor: c }));
    expect(chunks).toHaveLength(250);

    await repo.knowledge.patchChunkEmbeddings(
      h.db,
      chunks.map((c, idx) => ({ id: c.id, embedding: idx % 3 === 0 ? null : unitVec(idx + 10) })),
    );
    const after = await listAllPages((c) => repo.knowledge.listChunks(h.db, vid, { limit: 200, cursor: c }));
    for (const [idx, c] of after.entries()) {
      if (idx % 3 === 0) expect(c.embedding).toBeNull();
      else expect(c.embedding?.[0]).toBe(idx + 10);
    }
  });

  it('2. reembedMissing 批量回写文本与图片向量，ingestContent 并发写入多张图片', async () => {
    const png = await sharp({
      create: { width: 2, height: 2, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .png()
      .toBuffer();
    let imgEmbedActive = 0;
    let imgEmbedMax = 0;
    let textEmbedActive = 0;
    let textEmbedMax = 0;
    const embUrl = h.startHttpStub(async (req) => {
      const body = (await req.json()) as {
        texts?: string[];
        images?: string[];
      };
      if (body.images) {
        imgEmbedActive += 1;
        imgEmbedMax = Math.max(imgEmbedMax, imgEmbedActive);
        await Bun.sleep(40);
        imgEmbedActive -= 1;
        return Response.json({ embeddings: { float: body.images.map(() => unitVec(0.75)) } });
      }
      textEmbedActive += 1;
      textEmbedMax = Math.max(textEmbedMax, textEmbedActive);
      await Bun.sleep(25);
      textEmbedActive -= 1;
      const list = body.texts ?? [];
      return Response.json({ embeddings: { float: list.map((_, i) => unitVec(i + 1)) } });
    });

    const [serverId, profileId] = [newId('server'), newId('knowledgeModelProfile')];
    const kbId = crypto.randomUUID().slice(0, 8);
    await h.db.insert(T.servers).values({
      id: serverId,
      name: `srv-reemb-${kbId}`,
      kind: 'knowledge',
      config: { knowledgeBaseId: `pending-${kbId}` },
    });
    await h.db.insert(T.knowledgeModelProfiles).values({
      id: profileId,
      kind: 'embedding',
      name: `cohere-${kbId}`,
      endpointUrl: embUrl,
      model: 'embed-v4.0',
      dimensions: 1024,
      embeddingProtocol: 'cohere_v2',
      imageInputEnabled: true,
      secretsEncrypted: 'enc',
      enabled: true,
    });
    const base = await repo.knowledge.createBase(h.db, {
      slug: `reemb-${kbId}`,
      name: `Reembed ${kbId}`,
      description: '',
      serverId,
      embeddingProfileId: profileId,
      rerankProfileId: null,
      settings: S.knowledgeBaseSettingsSchema.parse({
        chunkTokens: 400,
        chunkOverlap: 40,
        wikiAutoUpdate: false,
        imageProcessing: { enabled: true, model: 'claude-test', imageVectorEnabled: true },
      }),
    });

    const kbDir = join(h.workdir, `kb-reemb-${kbId}`);
    const docId = newId('knowledgeDocument');
    const verId = newId('knowledgeVersion');
    const blobData = Buffer.from('# 多图文档\n\n正文内容', 'utf8');
    const blobSha = core.sha256Hex(blobData);
    await core.writeKnowledgeBlob(kbDir, blobSha, blobData);
    await h.db.insert(T.knowledgeDocuments).values({
      id: docId,
      baseId: base.id,
      title: 'multi-img.md',
      sourceType: 'upload',
      mimeType: 'text/markdown',
      sizeBytes: blobData.length,
      status: 'pending',
      contentHash: blobSha,
      metadata: { originalFilename: 'multi-img.md' },
    });
    const ingestCreated = await repo.knowledge.createJob(h.db, {
      type: 'ingest',
      baseId: base.id,
      documentId: docId,
      sourceId: null,
      payload: { type: 'ingest', documentId: docId, publish: 'automatic' },
    });
    const ingestJob = await repo.knowledge.claimJob(h.db, ingestCreated.id);
    if (!ingestJob) throw new Error('expected ingest job');

    const images = Array.from({ length: 10 }, (_, i) => ({
      name: `img-${i + 1}.png`,
      data: new Uint8Array(png),
      mimeType: 'image/png',
      page: i + 1,
    }));
    const deps = {
      db: h.db,
      logger: h.logger,
      knowledgeDir: kbDir,
      parse: async () => ({ markdown: '# 多图文档\n\n正文内容', images, pageMap: [] }),
      chunkMarkdown: () =>
        Array.from({ length: 3 }, (_, i) => ({
          kind: 'text' as const,
          heading: '多图文档',
          content: `段落 ${i + 1}`,
          pageFrom: 1,
          pageTo: 1,
        })),
      connectors: {},
      decrypt: () => ({ apiKey: 'test-key' }),
      anthropicBaseUrl: undefined,
      imageQueryFn: async function* () {
        yield {
          type: 'result',
          subtype: 'success',
          structured_output: { text: '图片描述' },
          result: '图片描述',
          is_error: false,
          duration_ms: 1,
          duration_api_ms: 1,
          num_turns: 1,
          session_id: 's',
          total_cost_usd: 0,
          usage: {},
          modelUsage: {},
          permission_denials: [],
          uuid: crypto.randomUUID(),
        } as unknown as Awaited<
          ReturnType<NonNullable<Parameters<typeof runIngest>[0]['imageQueryFn']>>
        > extends AsyncGenerator<infer M>
          ? M
          : never;
      },
    };
    await runIngest(deps, ingestJob, new AbortController().signal);
    const storedDoc = await repo.knowledge.getDocument(h.db, docId);
    const curVid = storedDoc?.currentVersionId ?? verId;
    const savedFiles = await readdir(core.knowledgeVersionImagesDir(kbDir, docId, curVid));
    expect(savedFiles).toHaveLength(10);

    // Clear embeddings on all leaf text & image vector chunks, keep parent null, then reembedMissing via chunksOnly reindex
    const existing = (await repo.knowledge.listChunks(h.db, curVid, { limit: 200 }))?.items ?? [];
    await repo.knowledge.patchChunkEmbeddings(
      h.db,
      existing.map((c) => ({ id: c.id, embedding: null })),
    );
    imgEmbedMax = 0;
    const reembedCreated = await repo.knowledge.createJob(h.db, {
      type: 'reindex',
      baseId: base.id,
      documentId: null,
      sourceId: null,
      payload: {
        type: 'reindex',
        baseId: base.id,
        documentIds: [docId],
        chunksOnly: true,
        confirmOverwriteManualChunks: false,
      },
    });
    const reembedJob = await repo.knowledge.claimJob(h.db, reembedCreated.id);
    if (!reembedJob) throw new Error('expected reembed job');
    await runKnowledgeJob(deps, reembedJob, new AbortController().signal);

    const refilled = (await repo.knowledge.listChunks(h.db, curVid, { limit: 200 }))?.items ?? [];
    expect(refilled.filter((c) => c.indexRole === 'parent').every((c) => c.embedding === null)).toBe(true);
    expect(refilled.filter((c) => c.indexRole !== 'parent').every((c) => c.embedding !== null)).toBe(true);
    expect(imgEmbedMax).toBeGreaterThanOrEqual(2);

    // Verify embedAll uses concurrency 6 across >6 batches of 32
    textEmbedMax = 0;
    const client = await embeddingClient(deps, profileId);
    const outVecs = await embedAll(
      client,
      Array.from({ length: 200 }, (_, i) => `t-${i}`),
      new AbortController().signal,
    );
    expect(outVecs).toHaveLength(200);
    expect(textEmbedMax).toBe(6);
  });

  it('3. Worker 并发=4、长任务(reindex/sync)限流<=2 且短耗时 ingest 不被排队饿死', async () => {
    const kb = await h.seedKnowledgeFixture();
    const prefix = `kwtest_${crypto.randomUUID().slice(0, 8)}`;
    const q = await h.openTestQueue<S.KnowledgeJobQueuePayload>(S.KNOWLEDGE_JOBS_QUEUE, prefix);

    const [re1, re2] = await Promise.all([kb.upload('r1', 're1.md'), kb.upload('r2', 're2.md')]);
    await Promise.all([re1, re2].map((u) => runIngest(kb.deps, u.job, new AbortController().signal)));
    const docRow = await repo.knowledge.getDocument(h.db, re1.documentId);
    const baseId = docRow?.baseId ?? '';
    const src = await repo.knowledge.createSource(h.db, {
      baseId,
      type: 'feed',
      name: `feed-${prefix}`,
      config: { pollMinutes: 60 },
      secretsEncrypted: null,
      syncCron: null,
      ranges: [{ kind: 'feed', externalId: 'https://example.com/rss', ref: null, paths: [], enabled: true }],
    });

    const [short1, short2] = [newId('knowledgeDocument'), newId('knowledgeDocument')];
    for (const [idx, sid] of [short1, short2].entries()) {
      const data = Buffer.from(`short-doc-${idx}`, 'utf8');
      const sha = core.sha256Hex(data);
      await mkdir(join(kb.kbDir, 'blobs', sha.slice(0, 2)), { recursive: true });
      await Bun.write(core.knowledgeBlobPath(kb.kbDir, sha), data);
      await h.db.insert(T.knowledgeDocuments).values({
        id: sid,
        baseId,
        title: `short-${idx}.md`,
        sourceType: 'upload',
        mimeType: 'text/markdown',
        sizeBytes: data.length,
        status: 'pending',
        contentHash: sha,
        metadata: { originalFilename: `short-${idx}.md` },
      });
    }

    let activeLong = 0;
    let maxLong = 0;
    const gates: Array<() => void> = [];
    const startedLong: string[] = [];
    const finishedShort: string[] = [];

    const worker = await startKnowledgeWorker({
      db: h.db,
      logger: h.logger,
      redisUrl,
      knowledgeDir: kb.kbDir,
      decrypt: () => ({ apiKey: 'test-key' }),
      anthropicBaseUrl: undefined,
      prefix,
      parse: async ({ filename, data }) => {
        if (filename.startsWith('re')) {
          activeLong += 1;
          maxLong = Math.max(maxLong, activeLong);
          startedLong.push(filename);
          await new Promise<void>((res) => gates.push(res));
          activeLong -= 1;
        } else {
          finishedShort.push(filename);
        }
        return { markdown: data.toString('utf8'), images: [], pageMap: [] };
      },
      chunkMarkdown: kb.deps.chunkMarkdown,
      connectors: {
        feed: {
          sync: ({ onCheckpoint }) => ({
            [Symbol.asyncIterator]: () => ({
              async next() {
                activeLong += 1;
                maxLong = Math.max(maxLong, activeLong);
                startedLong.push('sync');
                await new Promise<void>((res) => gates.push(res));
                activeLong -= 1;
                await onCheckpoint({ ok: true }, { complete: true });
                return { done: true as const, value: undefined };
              },
            }),
          }),
        },
      },
    });

    try {
      const reJobs = await Promise.all(
        [re1.documentId, re2.documentId].map((documentId) =>
          repo.knowledge.createJob(h.db, {
            type: 'reindex',
            baseId,
            documentId: null,
            sourceId: null,
            payload: {
              type: 'reindex',
              baseId,
              documentIds: [documentId],
              chunksOnly: false,
              confirmOverwriteManualChunks: true,
            },
          }),
        ),
      );
      const syncCreated = await repo.knowledge.createSyncJob(h.db, src.source.id);
      if (syncCreated.status !== 'created') throw new Error('expected created sync job');
      const longJobs = [...reJobs, syncCreated.job];
      const shortJobs = await Promise.all(
        [short1, short2].map((documentId) =>
          repo.knowledge.createJob(h.db, {
            type: 'ingest',
            baseId,
            documentId,
            sourceId: null,
            payload: { type: 'ingest', documentId, publish: 'automatic' },
          }),
        ),
      );

      for (const j of [...longJobs, ...shortJobs]) {
        await q.queue.add('knowledge', { jobId: j.id }, S.knowledgeEnqueueOptions(j.id));
      }

      // Short ingest jobs must finish while 2 long jobs are still blocked at gates!
      await waitFor(async () => (finishedShort.length === 2 && gates.length === 2 ? true : null));
      expect(maxLong).toBe(2);
      expect(startedLong).toHaveLength(2);
      for (const sj of shortJobs) {
        const row = await waitFor(async () => {
          const r = await repo.knowledge.getJob(h.db, sj.id);
          return r?.status === 'succeeded' ? r : null;
        });
        expect(row.status).toBe('succeeded');
      }

      // Release blocked long jobs and verify the 3rd (sync) promotes and completes
      for (let round = 0; round < 30; round += 1) {
        while (gates.length) gates.shift()?.();
        const rows = await Promise.all(longJobs.map((j) => repo.knowledge.getJob(h.db, j.id)));
        if (rows.every((r) => r?.status === 'succeeded')) break;
        await Bun.sleep(50);
      }
      expect(maxLong).toBeLessThanOrEqual(2);
      const finalLong = await Promise.all(longJobs.map((j) => repo.knowledge.getJob(h.db, j.id)));
      expect(finalLong.every((r) => r?.status === 'succeeded')).toBe(true);
    } finally {
      while (gates.length) gates.shift()?.();
      await worker.close();
      await q.close();
    }
  });
});
