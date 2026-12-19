import { afterEach, describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';

import * as C from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import { type Database, newId, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { call } from '@orpc/server';
import { Hono } from 'hono';

import type { HttpEnv, RequestContext } from '../src/http/context.js';
import { errorProblem } from '../src/http/errors.js';
import { jobHandlers } from '../src/modules/knowledge/bases.js';
import { baseDocHandlers, documentHandlers } from '../src/modules/knowledge/documents.js';
import { registerKnowledgeHttp } from '../src/modules/knowledge/http.js';
import { searchKnowledgeByImage } from '../src/modules/knowledge/image-search.js';
import { lintWikiPages, wikiHandlers } from '../src/modules/knowledge/wiki.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

afterEach(async () => {
  while (servers.length) await servers.pop()?.stop(true);
});

const baseSettings = (patch: Partial<S.KnowledgeBaseSettings> = {}): S.KnowledgeBaseSettings =>
  S.knowledgeBaseSettingsSchema.parse({
    chunkTokens: 800,
    chunkOverlap: 120,
    wikiAutoUpdate: false,
    ...patch,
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
    requestId: 'req_r2_1',
    request: new Request('http://127.0.0.1/api/test'),
    responseHeaders: new Headers(),
    remoteAddress: '127.0.0.1',
    startedAt: 0,
    limit: async () => undefined,
    limitGlobal: async () => undefined,
    ...overrides,
  };
}

function makeSelectChain(rows: unknown[]) {
  const chain = Object.assign(Promise.resolve(rows), {
    from: () => chain,
    where: (_cond?: unknown) => chain,
    orderBy: () => chain,
    limit: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    for: () => chain,
  });
  return chain;
}

function makeBase(id: string, patch: Partial<typeof schema.knowledgeBases.$inferSelect> = {}) {
  const now = new Date();
  return {
    id,
    slug: 'kb-r2',
    name: 'Round 2 KB',
    description: '',
    status: 'active' as const,
    serverId: 'srv_1',
    ownerBusinessId: 'biz_1',
    embeddingProfileId: 'kmp_1',
    rerankProfileId: null,
    asrProfileId: null,
    settings: baseSettings(),
    createdAt: now,
    updatedAt: now,
    ...patch,
  };
}

describe('knowledge jobs spans mapping', () => {
  test('jobs.get and jobs.list expose spans cleanly', async () => {
    const now = new Date();
    const baseId = newId('knowledgeBase');
    const jobId = newId('knowledgeJob');
    const spans: S.KnowledgeJobSpan[] = [
      {
        stage: 'parse',
        status: 'completed',
        startedAt: now.toISOString(),
        finishedAt: now.toISOString(),
        durationMs: 25,
        detail: 'chars=500',
      },
      {
        stage: 'embed',
        status: 'completed',
        startedAt: now.toISOString(),
        finishedAt: now.toISOString(),
        durationMs: 80,
      },
    ];
    const jobRow = {
      id: jobId,
      type: 'ingest' as const,
      baseId,
      baseName: 'Round 2 KB',
      documentId: null,
      documentTitle: null,
      sourceId: null,
      sourceName: null,
      status: 'succeeded' as const,
      step: null,
      error: null,
      progress: 100,
      attempts: 1,
      result: null,
      spans,
      payload: { type: 'ingest', documentId: 'kdoc_1', publish: 'automatic' },
      createdAt: now,
      startedAt: now,
      endedAt: now,
    };
    const base = makeBase(baseId);
    const db = {
      select: () => ({
        from: (table: unknown) => {
          const rows = table === schema.knowledgeJobs ? [jobRow] : table === schema.knowledgeBases ? [base] : [];
          return makeSelectChain(rows);
        },
      }),
    } as unknown as Database;

    const ctx = makeContext(db);
    const got = await call(jobHandlers.get, { params: { jobId } }, { context: ctx });
    expect(got.spans).toEqual(spans);

    const listed = await call(jobHandlers.list, { query: { baseId, limit: 10 } }, { context: ctx });
    expect(listed.items[0]?.spans).toEqual(spans);
  });
});

describe('document custom KV metadata & filtering', () => {
  test('documents.updateMetadata persists customMetadata with audit and returns updated KnowledgeDocument', async () => {
    const now = new Date();
    const baseId = newId('knowledgeBase');
    const docId = newId('knowledgeDocument');
    const base = makeBase(baseId);
    const doc = {
      id: docId,
      baseId,
      folderId: null,
      title: 'Policy Handbook',
      sourceType: 'upload' as const,
      contentKind: 'document' as const,
      sourceId: null,
      sourceConnectionId: null,
      sourceUrl: null,
      sourcePath: null,
      mimeType: 'text/markdown',
      sizeBytes: 256,
      currentVersionId: null,
      summary: null,
      summaryStatus: 'none' as const,
      summaryVersionId: null,
      summaryGeneratedAt: null,
      summaryError: null,
      contentHash: null,
      status: 'ready' as const,
      disabledReason: null,
      lastSyncedAt: null,
      metadata: {},
      customMetadata: {},
      createdAt: now,
      updatedAt: now,
    };

    const savedMeta: { value: Record<string, string> | null } = { value: null };
    const auditActions: string[] = [];

    const makeTx = () => ({
      execute: async () => [],
      select: () => makeSelectChain([]),
      update: () => ({
        set: (vals: Record<string, unknown>) => {
          if (vals.customMetadata && typeof vals.customMetadata === 'object') {
            savedMeta.value = vals.customMetadata as Record<string, string>;
          }
          return {
            where: () => ({
              returning: async () => [{ ...doc, customMetadata: savedMeta.value ?? {} }],
            }),
          };
        },
      }),
      insert: () => ({
        values: (vals: unknown) => {
          const rows = Array.isArray(vals) ? vals : [vals];
          for (const v of rows) {
            if (v && typeof v === 'object' && 'action' in v && typeof v.action === 'string') {
              auditActions.push(v.action);
            }
          }
          return Promise.resolve([]);
        },
      }),
    });

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === schema.knowledgeDocuments) return makeSelectChain([doc]);
          if (table === schema.knowledgeBases) return makeSelectChain([base]);
          return makeSelectChain([]);
        },
      }),
      transaction: async <T>(fn: (tx: ReturnType<typeof makeTx>) => Promise<T>) => fn(makeTx()),
    } as unknown as Database;

    const updated = await call(
      documentHandlers.updateMetadata,
      { params: { documentId: docId }, body: { metadata: { department: 'security', region: 'cn-east' } } },
      { context: makeContext(db) },
    );

    expect(savedMeta.value).toEqual({ department: 'security', region: 'cn-east' });
    expect(auditActions).toContain('knowledge.document.metadata_updated');
    expect(updated.customMetadata).toEqual({ department: 'security', region: 'cn-east' });
  });

  test('bases.documents accepts metadataKey & metadataValue query filters', async () => {
    const baseId = newId('knowledgeBase');
    const base = makeBase(baseId);
    const seenWhere: unknown[] = [];

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === schema.knowledgeBases) return makeSelectChain([base]);
          const chain = makeSelectChain([]);
          chain.where = (cond: unknown) => {
            seenWhere.push(cond);
            return chain;
          };
          return chain;
        },
      }),
    } as unknown as Database;

    const page = await call(
      baseDocHandlers.documents,
      { params: { id: baseId }, query: { limit: 20, metadataKey: 'department', metadataValue: 'security' } },
      { context: makeContext(db) },
    );

    expect(page).toEqual({ items: [], nextCursor: null });
    expect(seenWhere.length).toBeGreaterThan(0);
  });
});

describe('wiki health lint & rebuildLinks', () => {
  test('lintWikiPages detects all 5 issue kinds with accurate severities and stats', () => {
    const longBody =
      '这是一段足够长的正文内容，用于确保不会被判定为空白存根页面，包含完整的知识体系说明、架构原则、操作步骤与上下文细节说明，确保总长度严格大于八十个字符以满足健康检查要求。';
    const result = lintWikiPages(
      [
        {
          id: 'kwp_root',
          slug: 'overview',
          title: '知识库概览',
          status: 'published',
          parentId: null,
          position: 0,
          currentVersionId: 'kwv_1',
          markdown: `${longBody}\n\n参见 [[linked-guide]] 和 [[does-not-exist]]。`,
        },
        {
          id: 'kwp_linked',
          slug: 'linked-guide',
          title: '部署指南',
          status: 'published',
          parentId: null,
          position: 1,
          currentVersionId: 'kwv_2',
          markdown: `${longBody}\n\n详细说明参考主文档。`,
        },
        {
          id: 'kwp_orphan',
          slug: 'orphan-page',
          title: '  部署指南 ',
          status: 'published',
          parentId: null,
          position: 2,
          currentVersionId: 'kwv_3',
          markdown: '太短了',
        },
        {
          id: 'kwp_stale',
          slug: 'stale-page',
          title: '过期页面',
          status: 'stale',
          parentId: null,
          position: 3,
          currentVersionId: 'kwv_4',
          markdown: `${longBody}\n\n来自旧版本。`,
        },
      ],
      [
        {
          pageId: 'kwp_linked',
          documentId: 'kdoc_1',
          versionId: 'kver_old',
          stale: false,
          docCurrentVersionId: 'kver_new',
          docStatus: 'ready',
        },
      ],
    );

    expect(result.stats).toEqual({
      totalPages: 4,
      brokenLinks: 1,
      orphanPages: 1,
      stalePages: 2,
      emptyStubs: 1,
      duplicateTitles: 2,
    });

    const broken = result.issues.find((i) => i.kind === 'broken_link');
    expect(broken).toMatchObject({ pageId: 'kwp_root', targetSlug: 'does-not-exist', severity: 'error' });

    const orphans = result.issues.filter((i) => i.kind === 'orphan_page');
    expect(orphans.map((i) => i.pageId)).toEqual(['kwp_orphan']);
    expect(orphans[0]?.severity).toBe('warning');

    const stale = result.issues.filter((i) => i.kind === 'stale_page');
    expect(stale.map((i) => i.pageId).sort()).toEqual(['kwp_linked', 'kwp_stale']);
    expect(stale.every((i) => i.severity === 'warning')).toBe(true);

    const stubs = result.issues.filter((i) => i.kind === 'empty_stub');
    expect(stubs.map((i) => i.pageId)).toEqual(['kwp_orphan']);
    expect(stubs[0]?.severity).toBe('info');

    const dupes = result.issues.filter((i) => i.kind === 'duplicate_title');
    expect(dupes.map((i) => i.pageId).sort()).toEqual(['kwp_linked', 'kwp_orphan']);
    expect(dupes.every((i) => i.severity === 'warning')).toBe(true);
  });

  test('wiki.rebuildLinks refreshes link metadata, writes audit, and returns counts', async () => {
    const baseId = newId('knowledgeBase');
    const base = makeBase(baseId);
    const updatedShadowMeta: Record<string, unknown>[] = [];
    const touchedPages: string[] = [];
    const auditActions: string[] = [];

    const pages = [
      {
        id: 'kwp_1',
        slug: 'overview',
        title: 'Overview',
        status: 'published',
        parentId: null,
        position: 0,
        currentVersionId: 'kwv_1',
        markdown: 'Link to [[guide]] and [[missing-page]]',
      },
      {
        id: 'kwp_2',
        slug: 'guide',
        title: 'Guide',
        status: 'draft',
        parentId: null,
        position: 1,
        currentVersionId: null,
        markdown: 'Back to [[overview]]',
      },
      {
        id: 'kwp_3',
        slug: 'empty',
        title: 'Empty',
        status: 'draft',
        parentId: null,
        position: 2,
        currentVersionId: null,
        markdown: null,
      },
    ];

    const makeTx = () => ({
      execute: async () => [],
      select: () => ({
        from: (table: unknown) => {
          if (table === schema.knowledgeWikiPages) {
            return makeSelectChain([
              { id: 'kwp_2', baseId, slug: 'guide', title: 'Guide', parentId: null, position: 1 },
            ]);
          }
          return makeSelectChain([]);
        },
      }),
      update: (table: unknown) => ({
        set: (vals: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              if (table === schema.knowledgeDocuments && vals.metadata) {
                updatedShadowMeta.push(vals.metadata as Record<string, unknown>);
                return [{ id: 'kdoc_wiki_1', baseId, metadata: vals.metadata }];
              }
              if (table === schema.knowledgeWikiPages) {
                touchedPages.push('kwp_2');
                return [{ id: 'kwp_2', baseId, slug: 'guide', title: 'Guide', parentId: null, position: 1 }];
              }
              return [];
            },
          }),
        }),
      }),
      insert: () => ({
        values: (vals: unknown) => {
          const rows = Array.isArray(vals) ? vals : [vals];
          for (const v of rows) {
            if (v && typeof v === 'object' && 'action' in v && typeof v.action === 'string') {
              auditActions.push(v.action);
            }
          }
          return Promise.resolve([]);
        },
      }),
    });

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === schema.knowledgeBases) return makeSelectChain([base]);
          if (table === schema.knowledgeDocuments) {
            return makeSelectChain([{ id: 'kdoc_wiki_1', metadata: { wikiPageId: 'kwp_1' } }]);
          }
          return makeSelectChain([]);
        },
      }),
      execute: async () => pages,
      transaction: async <T>(fn: (tx: ReturnType<typeof makeTx>) => Promise<T>) => fn(makeTx()),
    } as unknown as Database;

    const res = await call(wikiHandlers.rebuildLinks, { params: { baseId } }, { context: makeContext(db) });
    expect(res).toEqual({ updatedPages: 2, totalLinks: 3, brokenLinks: 1 });
    expect(updatedShadowMeta).toHaveLength(1);
    expect(updatedShadowMeta[0]?.wikiLinks).toMatchObject({
      outgoing: [
        { targetPageId: 'kwp_2', slug: 'guide', anchor: null },
        { targetPageId: null, slug: 'missing-page', anchor: null },
      ],
      broken: ['missing-page'],
    });
    expect(touchedPages).toEqual(['kwp_2']);
    expect(auditActions).toContain('knowledge.wiki.links_rebuilt');
  });
});

describe('image-to-image search & multipart overrides validation', () => {
  test('searchKnowledgeByImage validates file magic bytes, size limit, imageProcessing, and multimodal profile', async () => {
    const baseId = newId('knowledgeBase');
    const baseDisabledImg = makeBase(baseId, {
      settings: baseSettings({
        imageProcessing: S.knowledgeImageProcessingSchema.parse({ enabled: false }),
      }),
    });
    const fakeDb = { select: () => makeSelectChain([]) } as unknown as Database;

    await expect(
      searchKnowledgeByImage(
        fakeDb,
        baseDisabledImg,
        { data: Buffer.from('not an image') },
        { secretKey: APP_SECRET_KEY },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    await expect(
      searchKnowledgeByImage(
        fakeDb,
        baseDisabledImg,
        { data: new Uint8Array(10 * 1024 * 1024 + 1) },
        { secretKey: APP_SECRET_KEY },
      ),
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });

    await expect(
      searchKnowledgeByImage(fakeDb, baseDisabledImg, { data: TINY_PNG_BYTES }, { secretKey: APP_SECRET_KEY }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const baseEnabledImg = makeBase(baseId, {
      settings: baseSettings({
        imageProcessing: S.knowledgeImageProcessingSchema.parse({
          enabled: true,
          model: 'claude-vision',
          ocrEnabled: true,
          captionEnabled: true,
          imageVectorEnabled: true,
        }),
      }),
    });
    const textOnlyProfileDb = {
      select: () =>
        makeSelectChain([
          {
            id: 'kmp_1',
            kind: 'embedding',
            name: 'text-only',
            endpointUrl: 'http://127.0.0.1:9999',
            model: 'text-embedding-3-small',
            dimensions: 1024,
            embeddingProtocol: 'openai',
            imageInputEnabled: false,
            secretsEncrypted: null,
            enabled: true,
          },
        ]),
    } as unknown as Database;

    await expect(
      searchKnowledgeByImage(
        textOnlyProfileDb,
        baseEnabledImg,
        { data: TINY_PNG_BYTES },
        { secretKey: APP_SECRET_KEY },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  test('searchKnowledgeByImage embeds query image, ranks HNSW vector hits, and enriches sibling OCR/caption', async () => {
    const vec = Array.from({ length: S.KNOWLEDGE_EMBEDDING_DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0));
    const srv = Bun.serve({
      port: 0,
      idleTimeout: 0,
      async fetch() {
        return Response.json({ embeddings: { float: [vec] } });
      },
    });
    servers.push(srv);

    const baseId = newId('knowledgeBase');
    const base = makeBase(baseId, {
      settings: baseSettings({
        imageProcessing: S.knowledgeImageProcessingSchema.parse({
          enabled: true,
          model: 'claude-vision',
          ocrEnabled: true,
          captionEnabled: true,
          imageVectorEnabled: true,
        }),
      }),
    });

    const multimodalProfile = {
      id: 'kmp_1',
      kind: 'embedding',
      name: 'cohere-v4',
      endpointUrl: srv.url.origin,
      model: 'embed-v4.0',
      dimensions: 1024,
      embeddingProtocol: 'cohere_v2',
      imageInputEnabled: true,
      secretsEncrypted: await C.encryptSecrets({ apiKey: 'test-key' }, APP_SECRET_KEY),
      enabled: true,
    };

    const db = {
      select: () => makeSelectChain([multimodalProfile]),
      transaction: async <T>(fn: (tx: { execute: (q: unknown) => Promise<unknown[]> }) => Promise<T>) =>
        fn({
          execute: async () => [
            {
              chunk_id: 'kchk_img_1',
              document_id: 'kdoc_1',
              version_id: 'kver_1',
              document_title: 'Architecture Diagram',
              asset_key: 'image-1.png',
              locator: { pageFrom: 2, pageTo: 2 },
              score: 0.94,
            },
            {
              chunk_id: 'kchk_img_2',
              document_id: 'kdoc_2',
              version_id: 'kver_2',
              document_title: 'Flow Chart',
              asset_key: 'image-2.png',
              locator: { pageFrom: 5, pageTo: 5 },
              score: 0.72,
            },
          ],
        }),
      execute: async () => [
        {
          version_id: 'kver_1',
          asset_key: 'image-1.png',
          caption: '系统架构拓扑图',
          ocr_text: 'API Gateway -> Worker -> Postgres',
        },
      ],
    } as unknown as Database;

    const result = await searchKnowledgeByImage(db, base, { data: TINY_PNG_BYTES }, { secretKey: APP_SECRET_KEY });
    expect(result.warnings).toEqual([]);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.hits).toEqual([
      {
        documentId: 'kdoc_1',
        documentTitle: 'Architecture Diagram',
        chunkId: 'kchk_img_1',
        assetKey: 'image-1.png',
        score: 0.94,
        caption: '系统架构拓扑图',
        ocrText: 'API Gateway -> Worker -> Postgres',
        locator: { pageFrom: 2, pageTo: 2 },
      },
      {
        documentId: 'kdoc_2',
        documentTitle: 'Flow Chart',
        chunkId: 'kchk_img_2',
        assetKey: 'image-2.png',
        score: 0.72,
        caption: null,
        ocrText: null,
        locator: { pageFrom: 5, pageTo: 5 },
      },
    ]);
  });

  test('POST /api/knowledge/bases/:baseId/documents rejects invalid overrides JSON and invalid chunkOverlap', async () => {
    const baseId = newId('knowledgeBase');
    const base = makeBase(baseId);
    const db = {
      select: () => makeSelectChain([base]),
    } as unknown as Database;

    const app = new Hono<HttpEnv>();
    app.use('*', async (c, next) => {
      c.set('context', makeContext(db, { request: c.req.raw }));
      await next();
    });
    app.onError((err, c) => {
      const problem = errorProblem('req_http_1', err);
      return c.json(problem, problem.status as 400 | 403 | 404 | 409 | 413 | 500 | 502);
    });
    registerKnowledgeHttp(app);

    const badJsonForm = new FormData();
    badJsonForm.append('file', new File(['# hello'], 'note.md', { type: 'text/markdown' }));
    badJsonForm.append('overrides', '{not-json');
    const res1 = await app.request(`/api/knowledge/bases/${baseId}/documents`, {
      method: 'POST',
      body: badJsonForm,
    });
    expect(res1.status).toBe(400);

    const badOverlapForm = new FormData();
    badOverlapForm.append('file', new File(['# hello'], 'note.md', { type: 'text/markdown' }));
    badOverlapForm.append('overrides', JSON.stringify({ chunkTokens: 300, chunkOverlap: 350 }));
    const res2 = await app.request(`/api/knowledge/bases/${baseId}/documents`, {
      method: 'POST',
      body: badOverlapForm,
    });
    expect(res2.status).toBe(400);

    const badImgForm = new FormData();
    badImgForm.append('file', new File(['plain text'], 'fake.png', { type: 'image/png' }));
    const res3 = await app.request(`/api/knowledge/bases/${baseId}/image-search`, {
      method: 'POST',
      body: badImgForm,
    });
    expect(res3.status).toBe(400);
  });
});
