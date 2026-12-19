import { afterEach, describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';

import * as C from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import { type Database, newId, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { call } from '@orpc/server';

import type { RequestContext } from '../src/http/context.js';
import { modelProfileHandlers } from '../src/modules/knowledge/bases.js';
import { chunkHandlers, documentHandlers } from '../src/modules/knowledge/documents.js';
import {
  aggregateMultiBaseResults,
  resolveRetrievalQuery,
  searchMultiBase,
} from '../src/modules/knowledge/retrieval.js';
import { baseSourceHandlers } from '../src/modules/knowledge/sources.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
  while (servers.length) await servers.pop()?.stop(true);
});

function makeContext(db: Database, overrides: Partial<RequestContext> = {}): RequestContext {
  const principal: S.Principal = {
    kind: 'user',
    authUserId: 'usr_1',
    businessId: 'biz_1',
    username: 'tester',
    name: 'Tester',
    roles: [{ id: 'role_1', name: 'Tester', systemKey: null }],
    grants: [
      { permissionId: 'knowledge.read', scope: 'platform' },
      { permissionId: 'knowledge.content.manage', scope: 'platform' },
      { permissionId: 'knowledge.publish', scope: 'platform' },
      { permissionId: 'knowledge.sources.manage', scope: 'platform' },
      { permissionId: 'knowledge.models.manage', scope: 'platform' },
      { permissionId: 'knowledge.execute', scope: 'platform' },
    ],
  };
  return {
    db,
    client: {} as RequestContext['client'],
    config: {
      WORKSPACES_DIR: tmpdir(),
      KNOWLEDGE_DIR: tmpdir(),
      APP_SECRET_KEY,
      NODE_ENV: 'test',
      KNOWLEDGE_PRIVATE_HOST_ALLOWLIST: '127.0.0.1',
    } as RequestContext['config'],
    log: silentLogger,
    auth: {} as RequestContext['auth'],
    authenticate: async () => undefined,
    principal,
    requestId: 'req_weknora_1',
    request: new Request('http://127.0.0.1/api/test'),
    responseHeaders: new Headers(),
    remoteAddress: '127.0.0.1',
    startedAt: 0,
    limit: async () => undefined,
    limitGlobal: async () => undefined,
    ...overrides,
  };
}

const baseSettings = (patch: Partial<S.KnowledgeBaseSettings> = {}): S.KnowledgeBaseSettings =>
  S.knowledgeBaseSettingsSchema.parse({
    chunkTokens: 800,
    chunkOverlap: 120,
    wikiAutoUpdate: false,
    ...patch,
  });

const makeHit = (overrides: Partial<S.KnowledgeSearchHit> = {}): S.KnowledgeSearchHit => ({
  chunkId: 'kchk_1',
  documentId: 'kdoc_1',
  versionId: 'kver_1',
  targetVersionId: 'kver_1',
  title: 'Doc 1',
  heading: null,
  quote: 'Sample quote',
  pageFrom: null,
  pageTo: null,
  parentContent: null,
  sourceUrl: null,
  score: 0.8,
  scoreKind: 'rerank',
  target: { kind: 'document', id: 'kdoc_1' },
  locator: null,
  scores: { keyword: 0.5, vector: 0.8, rrf: 2 / 61, rerank: 0.8 },
  image: null,
  faq: null,
  ...overrides,
});

describe('retrievalDefaults merging & multi-base aggregation', () => {
  test('resolveRetrievalQuery merges base.settings.retrievalDefaults and honors explicit overrides', () => {
    const settings = baseSettings({
      retrievalDefaults: {
        kinds: ['faq'],
        rerank: false,
        topK: 5,
        rrfK: 40,
        minVectorScore: 0.55,
        onlyRecommended: true,
        faqPriority: true,
        faqDirectAnswerThreshold: 0.93,
        imageVectorMinScore: 0.45,
      },
    });
    const defaulted = resolveRetrievalQuery({ q: 'hello' }, settings);
    expect(defaulted).toEqual({
      q: 'hello',
      kinds: ['faq'],
      folders: [],
      tags: [],
      limit: 5,
      rerank: false,
      rrfK: 40,
      minVectorScore: 0.55,
      diagnostics: false,
      onlyRecommended: true,
      faqPriority: true,
      faqDirectAnswerThreshold: 0.93,
      imageVectorMinScore: 0.45,
    });

    const overridden = resolveRetrievalQuery(
      { q: 'hello', limit: 20, rerank: true, rrfK: 80, kinds: ['document', 'wiki'], minVectorScore: 0.2 },
      settings,
    );
    expect(overridden.limit).toBe(20);
    expect(overridden.rerank).toBe(true);
    expect(overridden.rrfK).toBe(80);
    expect(overridden.kinds).toEqual(['document', 'wiki']);
    expect(overridden.minVectorScore).toBe(0.2);
    expect(overridden.faqPriority).toBe(true);
  });

  test('aggregateMultiBaseResults normalizes rerank/rrf scores, deduplicates warnings, and caps topK', () => {
    const res = aggregateMultiBaseResults(
      [
        {
          base: { id: 'kb_1', name: 'Base A', settings: baseSettings() },
          result: {
            degraded: false,
            warnings: [{ code: 'rerank_unavailable', message: 'r1' }],
            directAnswer: null,
            hits: [
              makeHit({
                chunkId: 'kchk_a1',
                score: 2 / 61,
                scoreKind: 'rrf',
                scores: { keyword: 1, vector: 0.9, rrf: 2 / 61, rerank: null },
              }),
              makeHit({
                chunkId: 'kchk_a2',
                score: 1 / 62,
                scoreKind: 'rrf',
                scores: { keyword: 0.5, vector: null, rrf: 1 / 62, rerank: null },
              }),
            ],
          },
        },
        {
          base: { id: 'kb_2', name: 'Base B', settings: baseSettings() },
          result: {
            degraded: true,
            warnings: [
              { code: 'rerank_unavailable', message: 'r1' },
              { code: 'embedding_unavailable', message: 'e1' },
            ],
            directAnswer: null,
            hits: [
              makeHit({ chunkId: 'kchk_b1', documentId: 'kdoc_b', title: 'Doc B', score: 0.75, scoreKind: 'rerank' }),
            ],
          },
        },
      ],
      2,
    );
    expect(res.degraded).toBe(true);
    expect(res.warnings.map((w) => w.code)).toEqual(['rerank_unavailable', 'embedding_unavailable']);
    expect(res.hits).toHaveLength(2);
    expect(res.hits[0]?.chunkId).toBe('kchk_a1');
    expect(res.hits[0]?.baseName).toBe('Base A');
    expect(res.hits[1]?.chunkId).toBe('kchk_b1');
    expect(res.hits[1]?.baseName).toBe('Base B');
  });

  test('searchMultiBase rejects inaccessible baseIds with NOT_FOUND and returns empty when no bases match', async () => {
    const selectChain = (rows: unknown[]) =>
      Object.assign(Promise.resolve(rows), {
        from: () => selectChain(rows),
        where: () => selectChain(rows),
        orderBy: () => selectChain(rows),
        limit: () => selectChain(rows),
      });
    const fakeDb = { select: () => selectChain([]) } as unknown as Database;

    await expect(
      searchMultiBase(
        fakeDb,
        {
          query: 'hi',
          baseIds: ['kb_missing'],
          topK: 5,
          rerank: true,
          minVectorScore: 0.3,
          kinds: ['document'],
          onlyRecommended: false,
        },
        { secretKey: APP_SECRET_KEY },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const empty = await searchMultiBase(
      fakeDb,
      { query: 'hi', topK: 5, rerank: true, minVectorScore: 0.3, kinds: ['document'], onlyRecommended: false },
      { secretKey: APP_SECRET_KEY },
    );
    expect(empty).toEqual({ degraded: false, hits: [], warnings: [] });
  });

  test('searchMultiBase isolates per-base search failures into warnings without aborting sibling bases', async () => {
    const now = new Date();
    const mkBase = (id: string, name: string) => ({
      id,
      slug: id,
      name,
      description: '',
      serverId: `srv_${id}`,
      ownerBusinessId: 'biz_1',
      embeddingProfileId: 'kmp_1',
      rerankProfileId: null,
      asrProfileId: null,
      status: 'active' as const,
      settings: baseSettings(),
      createdAt: now,
      updatedAt: now,
    });
    const fakeDb = {
      select: () => {
        const chain = Object.assign(Promise.resolve([]), {
          from: () => chain,
          where: () => chain,
          limit: () => chain,
        });
        return chain;
      },
      execute: async (q: unknown) => {
        const str = JSON.stringify(q);
        if (str.includes('kb_bad')) throw new Error('simulated pg error');
        if (str.includes('count(*)')) return [{ count: 0 }];
        return [
          {
            chunk_id: 'kchk_ok',
            document_id: 'kdoc_ok',
            version_id: 'kver_ok',
            heading: null,
            content: 'Healthy KB hit',
            page_from: null,
            page_to: null,
            title: 'Healthy Doc',
            source_url: null,
            metadata: {},
            content_kind: 'document',
            locator: null,
            parent_ordinal: null,
            wiki_page_id: null,
            wiki_version_id: null,
            rank: 0.9,
          },
        ];
      },
    } as unknown as Database;

    const res = await searchMultiBase(
      fakeDb,
      { query: 'hello', topK: 5, rerank: false, kinds: ['document'] },
      { secretKey: APP_SECRET_KEY, bases: [mkBase('kb_bad', 'Broken KB'), mkBase('kb_ok', 'Healthy KB')] },
    );
    expect(res.degraded).toBe(true);
    expect(res.hits.map((h) => ({ baseId: h.baseId, chunkId: h.chunkId }))).toEqual([
      { baseId: 'kb_ok', chunkId: 'kchk_ok' },
    ]);
    expect(res.warnings.some((w) => w.message.includes('Broken KB'))).toBe(true);
  });
});

describe('knowledge document summary, chunk questions, ASR test, and wecom_drive validation', () => {
  test('documentHandlers.updateSummary sets summaryVersionId, audits in tx, and returns visible summary', async () => {
    const [baseId, docId, verId] = [newId('knowledgeBase'), newId('knowledgeDocument'), newId('knowledgeVersion')];
    const now = new Date();
    const docRow = {
      id: docId,
      baseId,
      folderId: null,
      title: 'Manual Doc',
      sourceType: 'manual' as const,
      sourceId: null,
      sourceUrl: null,
      sourcePath: null,
      mimeType: 'text/markdown',
      sizeBytes: 120,
      contentHash: 'abc',
      sourceConnectionId: null,
      currentVersionId: verId,
      summary: null as string | null,
      summaryStatus: 'none' as const,
      summaryVersionId: null as string | null,
      summaryGeneratedAt: null as Date | null,
      summaryError: null as string | null,
      metadata: {},
      status: 'ready' as const,
      contentKind: 'document' as const,
      disabledReason: null,
      lastSyncedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const audits: Array<Record<string, unknown>> = [];
    let updatedPayload: Record<string, unknown> | null = null;

    const dbObj: object = {
      select: () => {
        let table: unknown = null;
        const run = async (): Promise<unknown[]> => {
          if (table === schema.knowledgeDocuments) return [docRow];
          if (table === schema.knowledgeBases)
            return [{ id: baseId, ownerBusinessId: 'biz_1', status: 'active', settings: baseSettings() }];
          if (table === schema.knowledgeDocumentTags) return [];
          return [];
        };
        const chain = Object.assign(
          Promise.resolve().then(() => run()),
          {
            from: (t: unknown) => ((table = t), chain),
            innerJoin: () => chain,
            where: () => chain,
            orderBy: () => chain,
            limit: () => chain,
          },
        );
        return chain;
      },
      update: () => ({
        set: (vals: Record<string, unknown>) => {
          updatedPayload = vals;
          return {
            where: () => ({
              returning: async () => [{ ...docRow, ...vals }],
            }),
          };
        },
      }),
      execute: async () => [],
      insert: (t: unknown) => ({
        values: (v: Record<string, unknown> | Array<Record<string, unknown>>) => {
          if (t === schema.auditLog) audits.push(...(Array.isArray(v) ? v : [v]));
          return Promise.resolve([]);
        },
      }),
      transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(fakeDb),
    };
    const fakeDb = dbObj as Database;
    const res = await call(
      documentHandlers.updateSummary,
      { params: { documentId: docId }, body: { summary: '  人工修订后的摘要  ' } },
      { context: makeContext(fakeDb) },
    );

    expect(updatedPayload).toMatchObject({
      summary: '人工修订后的摘要',
      summaryStatus: 'ready',
      summaryVersionId: verId,
    });
    expect(res.summary).toBe('人工修订后的摘要');
    expect(res.summaryStatus).toBe('ready');
    expect(audits.some((a) => a.action === 'knowledge.document.summary_updated' && a.target === docId)).toBe(true);
  });

  test('chunkHandlers.updateQuestions deduplicates trimmed questions and audits in tx', async () => {
    const [baseId, docId, verId, chunkId, profId] = [
      newId('knowledgeBase'),
      newId('knowledgeDocument'),
      newId('knowledgeVersion'),
      newId('knowledgeChunk'),
      newId('knowledgeModelProfile'),
    ];
    const now = new Date();
    const chunkRow = {
      id: chunkId,
      baseId,
      documentId: docId,
      versionId: verId,
      folderId: null,
      ordinal: 0,
      parentOrdinal: null,
      indexRole: 'leaf' as const,
      kind: 'text' as const,
      heading: null,
      content: '部署前需要配置 PostgreSQL 和 Redis。',
      searchText: '部署前需要配置',
      embedding: null,
      enabled: true,
      isCurrentVersion: true,
      editedByUser: false,
      pageFrom: null,
      pageTo: null,
      locator: null,
      tokenCount: 16,
      metadata: {},
      generatedQuestions: [] as string[],
      createdAt: now,
      updatedAt: now,
    };
    const audits: Array<Record<string, unknown>> = [];
    const updates: Array<Record<string, unknown>> = [];

    const dbObj: object = {
      select: () => {
        let table: unknown = null;
        const run = async (): Promise<unknown[]> => {
          if (table === schema.knowledgeChunks) return [chunkRow];
          if (table === schema.knowledgeBases)
            return [
              {
                id: baseId,
                ownerBusinessId: 'biz_1',
                status: 'active',
                embeddingProfileId: profId,
                settings: baseSettings(),
              },
            ];
          if (table === schema.knowledgeModelProfiles) return [];
          return [];
        };
        const chain = Object.assign(
          Promise.resolve().then(() => run()),
          { from: (t: unknown) => ((table = t), chain), where: () => chain, orderBy: () => chain, limit: () => chain },
        );
        return chain;
      },
      update: () => ({
        set: (vals: Record<string, unknown>) => {
          updates.push(vals);
          return {
            where: () => Object.assign(Promise.resolve([]), { returning: async () => [{ ...chunkRow, ...vals }] }),
          };
        },
      }),
      execute: async () => [],
      insert: (t: unknown) => ({
        values: (v: Record<string, unknown> | Array<Record<string, unknown>>) => {
          if (t === schema.auditLog) audits.push(...(Array.isArray(v) ? v : [v]));
          return Promise.resolve([]);
        },
      }),
      transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(fakeDb),
    };
    const fakeDb = dbObj as Database;
    const res = await call(
      chunkHandlers.updateQuestions,
      { params: { chunkId }, body: { questions: [' 部署依赖哪些服务？ ', '部署依赖哪些服务？', 'Redis 必须吗？'] } },
      { context: makeContext(fakeDb) },
    );
    expect(res.generatedQuestions).toEqual(['部署依赖哪些服务？', 'Redis 必须吗？']);
    expect(audits.some((a) => a.action === 'knowledge.chunk.questions_updated' && a.target === chunkId)).toBe(true);
    expect(updates[0]?.searchText).toBe(
      C.segmentForSearch(C.composeChunkIndexText(chunkRow.content, ['部署依赖哪些服务？', 'Redis 必须吗？'])),
    );
  });

  test('modelProfileHandlers.test tests ASR profile end-to-end with synthesized silent WAV', async () => {
    let seenAuth = '';
    let seenModel = '';
    let seenFileBytes = 0;
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        seenAuth = req.headers.get('authorization') ?? '';
        if (seenAuth === 'Bearer bad_key') return new Response('unauthorized', { status: 401 });
        const form = await req.formData();
        const modelField = form.get('model');
        seenModel = typeof modelField === 'string' ? modelField : '';
        const file = form.get('file');
        if (file instanceof Blob) seenFileBytes = file.size;
        return Response.json({ text: '', duration: 0.1, segments: [] });
      },
    });
    servers.push(srv);

    const profileId = newId('knowledgeModelProfile');
    const makeAsrDb = (apiKey: string) =>
      ({
        select: () => {
          const run = async () => [
            {
              id: profileId,
              kind: 'asr',
              name: 'Whisper',
              endpointUrl: `http://127.0.0.1:${srv.port}/v1/audio/transcriptions`,
              model: 'whisper-1',
              embeddingProtocol: 'openai',
              imageInputEnabled: false,
              dimensions: null,
              secretsEncrypted: await C.encryptSecrets({ apiKey }, APP_SECRET_KEY),
              enabled: true,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ];
          const chain = Object.assign(
            Promise.resolve().then(() => run()),
            { from: () => chain, where: () => chain, limit: () => chain },
          );
          return chain;
        },
      }) as unknown as Database;

    const okRes = await call(
      modelProfileHandlers.test,
      { params: { profileId } },
      { context: makeContext(makeAsrDb('good_key')) },
    );
    expect(okRes).toEqual({ ok: true });
    expect(seenAuth).toBe('Bearer good_key');
    expect(seenModel).toBe('whisper-1');
    expect(seenFileBytes).toBe(C.buildSilentWav().byteLength);

    const failRes = await call(
      modelProfileHandlers.test,
      { params: { profileId } },
      { context: makeContext(makeAsrDb('bad_key')) },
    );
    expect(failRes).toEqual({ ok: false, kind: 'auth' });
  });

  test('baseSourceHandlers.createSource validates wecom_drive range kinds', async () => {
    const baseId = newId('knowledgeBase');
    const fakeDb = {
      select: () => {
        const chain = Object.assign(Promise.resolve([{ id: baseId, ownerBusinessId: 'biz_1', status: 'active' }]), {
          from: () => chain,
          where: () => chain,
          limit: () => chain,
        });
        return chain;
      },
    } as unknown as Database;

    await expect(
      call(
        baseSourceHandlers.createSource,
        {
          params: { id: baseId },
          body: {
            type: 'wecom_drive',
            name: 'WeCom Bad Range',
            syncCron: null,
            config: { corpId: 'ww123', syncDeletions: false },
            secrets: { corpSecret: 'sec_1' },
            ranges: [{ kind: 'notion_page', externalId: 'sp_1', ref: null, paths: [], enabled: true }],
          },
        },
        { context: makeContext(fakeDb) },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  test('documentHandlers.moveToBase rejects same base and enforces locked transactional quota check', async () => {
    const [srcId, dstId, docId] = [newId('knowledgeBase'), newId('knowledgeBase'), newId('knowledgeDocument')];
    const now = new Date();
    let inTx = false;
    let lockedTargetInTx = false;
    let baseSelects = 0;

    const dbObj: object = {
      select: () => {
        let table: unknown = null;
        let usedForUpdate = false;
        let usedGroupBy = false;
        const run = async (): Promise<Array<Record<string, unknown>>> => {
          if (table === schema.knowledgeBases) {
            baseSelects += 1;
            if (inTx && usedForUpdate) lockedTargetInTx = true;
            const id = baseSelects === 1 ? srcId : dstId;
            return [
              {
                id,
                slug: id === srcId ? 'src' : 'dst',
                name: id === srcId ? 'Source' : 'Target',
                description: '',
                serverId: `srv_${id}`,
                ownerBusinessId: 'biz_1',
                embeddingProfileId: 'kmp_1',
                rerankProfileId: null,
                asrProfileId: null,
                status: 'active',
                settings: baseSettings(),
                createdAt: now,
                updatedAt: now,
              },
            ];
          }
          if (table === schema.knowledgeDocuments) {
            if (usedGroupBy) return [{ id: dstId, used: inTx ? 1 : 0 }];
            return [
              {
                id: docId,
                baseId: srcId,
                contentKind: 'document',
                currentVersionId: null,
              },
            ];
          }
          if (table === schema.budgetLimits) {
            return [
              { scopeKind: 'knowledge_base', scopeId: dstId, metric: 'documents', limitValue: '1', enabled: true },
            ];
          }
          return [];
        };
        const chain = Object.assign(
          Promise.resolve().then(() => run()),
          {
            from: (t: unknown) => ((table = t), chain),
            where: () => chain,
            orderBy: () => chain,
            groupBy: () => ((usedGroupBy = true), run()),
            for: () => ((usedForUpdate = true), chain),
            limit: () => chain,
          },
        );
        return chain;
      },
      transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
        inTx = true;
        try {
          return await fn(fakeDb);
        } finally {
          inTx = false;
        }
      },
    };
    const fakeDb = dbObj as Database;

    await expect(
      call(
        documentHandlers.moveToBase,
        { body: { sourceBaseId: srcId, targetBaseId: srcId, documentIds: [docId] } },
        { context: makeContext(fakeDb) },
      ),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      call(
        documentHandlers.moveToBase,
        { body: { sourceBaseId: srcId, targetBaseId: dstId, documentIds: [docId] } },
        { context: makeContext(fakeDb) },
      ),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    expect(lockedTargetInTx).toBe(true);
  });
});
