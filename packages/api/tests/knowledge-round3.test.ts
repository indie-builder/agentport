import { afterEach, describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';

import * as C from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import { type Database, newId, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { call } from '@orpc/server';

import type { RequestContext } from '../src/http/context.js';
import { baseHandlers } from '../src/modules/knowledge/bases.js';
import { baseDocHandlers, documentHandlers } from '../src/modules/knowledge/documents.js';
import { sourceHandlers } from '../src/modules/knowledge/sources.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });
const servers: Array<ReturnType<typeof Bun.serve>> = [];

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
      { permissionId: 'knowledge.sources.manage', scope: 'platform' },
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
    requestId: 'req_r3_1',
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
    where: () => chain,
    orderBy: () => chain,
    groupBy: () => chain,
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
    slug: `kb-${id.slice(-6)}`,
    name: 'Round 3 KB',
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

function makeDoc(
  id: string,
  baseId: string,
  patch: Partial<typeof schema.knowledgeDocuments.$inferSelect> = {},
): typeof schema.knowledgeDocuments.$inferSelect {
  const now = new Date();
  return {
    id,
    baseId,
    folderId: null,
    title: 'Guide.md',
    sourceType: 'upload',
    contentKind: 'document',
    sourceId: null,
    sourceConnectionId: null,
    sourceUrl: null,
    sourcePath: null,
    mimeType: 'text/markdown',
    sizeBytes: 512,
    currentVersionId: newId('knowledgeVersion'),
    summary: null,
    summaryStatus: 'none',
    summaryVersionId: null,
    summaryGeneratedAt: null,
    summaryError: null,
    contentHash: 'abc',
    status: 'ready',
    disabledReason: null,
    lastSyncedAt: null,
    metadata: {},
    customMetadata: {},
    createdAt: now,
    updatedAt: now,
    ...patch,
  };
}

describe('KB list stats & document chunk counts', () => {
  test('bases.list attaches batched stats without N+1 queries and bases.get includes stats', async () => {
    const baseA = makeBase(newId('knowledgeBase'), { name: 'Alpha' });
    const baseB = makeBase(newId('knowledgeBase'), { name: 'Beta' });
    let executeCount = 0;

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === schema.knowledgeBases) return makeSelectChain([baseA, baseB]);
          return makeSelectChain([]);
        },
      }),
      execute: async () => {
        executeCount += 1;
        return [{ id: baseA.id, documentCount: 12, faqCount: 4, wikiPageCount: 3, activeJobCount: 2 }];
      },
    } as unknown as Database;

    const listRes = await call(baseHandlers.list, { query: { limit: 20 } }, { context: makeContext(db) });
    expect(executeCount).toBe(1);
    expect(listRes.items).toHaveLength(2);
    expect(listRes.items[0]).toMatchObject({
      id: baseA.id,
      documentCount: 12,
      faqCount: 4,
      wikiPageCount: 3,
      activeJobCount: 2,
    });
    expect(listRes.items[1]).toMatchObject({
      id: baseB.id,
      documentCount: 0,
      faqCount: 0,
      wikiPageCount: 0,
      activeJobCount: 0,
    });

    const getDb = {
      select: () => ({
        from: (table: unknown) => (table === schema.knowledgeBases ? makeSelectChain([baseA]) : makeSelectChain([])),
      }),
      execute: async () => [{ id: baseA.id, documentCount: 7, faqCount: 1, wikiPageCount: 2, activeJobCount: 0 }],
    } as unknown as Database;

    const got = await call(baseHandlers.get, { params: { id: baseA.id } }, { context: makeContext(getDb) });
    expect(got).toMatchObject({
      id: baseA.id,
      documentCount: 7,
      faqCount: 1,
      wikiPageCount: 2,
      activeJobCount: 0,
    });
  });

  test('bases.documents and documents.get attach batched leaf chunkCount', async () => {
    const baseId = newId('knowledgeBase');
    const base = makeBase(baseId);
    const ver1 = newId('knowledgeVersion');
    const doc1 = makeDoc(newId('knowledgeDocument'), baseId, { currentVersionId: ver1, title: 'Indexed' });
    const doc2 = makeDoc(newId('knowledgeDocument'), baseId, { currentVersionId: null, title: 'Pending' });
    let chunkSelectCalls = 0;

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === schema.knowledgeBases) return makeSelectChain([base]);
          if (table === schema.knowledgeDocuments) return makeSelectChain([doc1, doc2]);
          if (table === schema.knowledgeDocumentTags) return makeSelectChain([{ docId: doc1.id, name: 'ops' }]);
          if (table === schema.knowledgeChunks) {
            chunkSelectCalls += 1;
            return makeSelectChain([{ versionId: ver1, count: 9 }]);
          }
          return makeSelectChain([]);
        },
      }),
    } as unknown as Database;

    const listRes = await call(
      baseDocHandlers.documents,
      { params: { id: baseId }, query: { limit: 20 } },
      { context: makeContext(db) },
    );
    expect(chunkSelectCalls).toBe(1);
    expect(listRes.items).toHaveLength(2);
    expect(listRes.items[0]).toMatchObject({ id: doc1.id, chunkCount: 9, tags: ['ops'] });
    expect(listRes.items[1]).toMatchObject({ id: doc2.id, chunkCount: 0, tags: [] });

    const singleDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === schema.knowledgeBases) return makeSelectChain([base]);
          if (table === schema.knowledgeDocuments) return makeSelectChain([doc1]);
          if (table === schema.knowledgeDocumentTags) return makeSelectChain([{ docId: doc1.id, name: 'ops' }]);
          if (table === schema.knowledgeChunks) return makeSelectChain([{ versionId: ver1, count: 9 }]);
          return makeSelectChain([]);
        },
      }),
    } as unknown as Database;

    const got = await call(
      documentHandlers.get,
      { params: { documentId: doc1.id } },
      { context: makeContext(singleDb) },
    );
    expect(got).toMatchObject({ id: doc1.id, chunkCount: 9, tags: ['ops'] });
  });
});

describe('bases.chunkPreview with configurable strategy & parent-child', () => {
  test('supports heading, heuristic, recursive strategies and parent-child toggle', async () => {
    const baseId = newId('knowledgeBase');
    const base = makeBase(baseId, {
      settings: baseSettings({
        chunkTokens: 240,
        chunkOverlap: 20,
        chunkStrategy: 'recursive',
        chunkSeparators: ['---', '\n'],
        parentChildEnabled: true,
        parentChunkTokens: 1024,
      }),
    });
    const db = {
      select: () => ({ from: () => makeSelectChain([base]) }),
    } as unknown as Database;

    const headingSample = `# 第一章\n\n${'这是第一章的第一段详细说明文本。'.repeat(12)}\n\n${'这是第一章的第二段补充说明文本。'.repeat(12)}\n\n# 第二章\n\n第二章正文内容。`;
    const withParent = await call(
      baseHandlers.chunkPreview,
      {
        params: { id: baseId },
        body: {
          sample: headingSample,
          chunkTokens: 240,
          chunkOverlap: 20,
          chunkStrategy: 'heading',
          parentChildEnabled: true,
          parentChunkTokens: 1024,
        },
      },
      { context: makeContext(db) },
    );
    expect(S.knowledgeChunkPreviewResultSchema.safeParse(withParent).success).toBe(true);
    expect(withParent.strategyUsed).toBe('heading');
    expect(withParent.parentCount).toBeGreaterThan(0);
    expect(withParent.totalChunks).toBeGreaterThan(1);
    expect(withParent.avgTokens).toBeGreaterThan(0);
    expect(withParent.chunks.some((c) => c.indexRole === 'parent')).toBe(true);
    const linkedLeaf = withParent.chunks.find((c) => c.indexRole === 'leaf' && c.parentOrdinal !== null);
    expect(linkedLeaf).toBeDefined();
    expect(withParent.chunks.find((c) => c.index === linkedLeaf?.parentOrdinal)?.indexRole).toBe('parent');

    const withoutParent = await call(
      baseHandlers.chunkPreview,
      {
        params: { id: baseId },
        body: {
          sample: headingSample,
          chunkTokens: 240,
          chunkOverlap: 20,
          chunkStrategy: 'heading',
          parentChildEnabled: false,
        },
      },
      { context: makeContext(db) },
    );
    expect(withoutParent.parentCount).toBe(0);
    expect(withoutParent.chunks.every((c) => c.indexRole === 'leaf' && c.parentOrdinal === null)).toBe(true);

    const recursiveSample = `${'甲段落测试文本。'.repeat(25)}---${'乙段落测试文本。'.repeat(25)}`;
    const recursiveRes = await call(
      baseHandlers.chunkPreview,
      {
        params: { id: baseId },
        body: { sample: recursiveSample, parentChildEnabled: false },
      },
      { context: makeContext(db) },
    );
    expect(recursiveRes.strategyUsed).toBe('recursive');
    expect(recursiveRes.totalChunks).toBeGreaterThanOrEqual(2);
    expect(recursiveRes.chunks.some((c) => c.content.includes('甲段落'))).toBe(true);
    expect(recursiveRes.chunks.some((c) => c.content.includes('乙段落'))).toBe(true);

    const heuristicRes = await call(
      baseHandlers.chunkPreview,
      {
        params: { id: baseId },
        body: { sample: headingSample, chunkStrategy: 'heuristic', parentChildEnabled: false },
      },
      { context: makeContext(db) },
    );
    expect(heuristicRes.strategyUsed).toBe('heuristic');
  });
});

describe('documents.chunks parentContent & bases.images filter/sort', () => {
  test('documents.chunks backfills parentContent via batch parent ordinal lookup', async () => {
    const baseId = newId('knowledgeBase');
    const base = makeBase(baseId);
    const verId = newId('knowledgeVersion');
    const doc = makeDoc(newId('knowledgeDocument'), baseId, { currentVersionId: verId });
    let chunkQueryCall = 0;

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === schema.knowledgeBases) return makeSelectChain([base]);
          if (table === schema.knowledgeDocuments) return makeSelectChain([doc]);
          if (table === schema.knowledgeChunks) {
            chunkQueryCall += 1;
            if (chunkQueryCall === 1) {
              return makeSelectChain([
                {
                  id: newId('knowledgeChunk'),
                  documentId: doc.id,
                  versionId: verId,
                  ordinal: 1,
                  parentOrdinal: 0,
                  indexRole: 'leaf',
                  kind: 'text',
                  heading: 'Section A',
                  content: 'Leaf 1 content',
                  enabled: true,
                  editedByUser: false,
                  pageFrom: 1,
                  pageTo: 1,
                  locator: null,
                  tokenCount: 10,
                  metadata: {},
                  generatedQuestions: [],
                },
                {
                  id: newId('knowledgeChunk'),
                  documentId: doc.id,
                  versionId: verId,
                  ordinal: 2,
                  parentOrdinal: null,
                  indexRole: 'leaf',
                  kind: 'text',
                  heading: 'Standalone',
                  content: 'Standalone leaf',
                  enabled: true,
                  editedByUser: false,
                  pageFrom: 2,
                  pageTo: 2,
                  locator: null,
                  tokenCount: 8,
                  metadata: {},
                  generatedQuestions: [],
                },
              ]);
            }
            return makeSelectChain([{ ordinal: 0, content: 'Full Section A Parent Context' }]);
          }
          return makeSelectChain([]);
        },
      }),
    } as unknown as Database;

    const page = await call(
      documentHandlers.chunks,
      { params: { documentId: doc.id }, query: { limit: 20 } },
      { context: makeContext(db) },
    );
    expect(chunkQueryCall).toBe(2);
    expect(page.items[0]?.parentContent).toBe('Full Section A Parent Context');
    expect(page.items[1]?.parentContent).toBeNull();
  });

  test('bases.images forwards documentId and sort to listImageAssets', async () => {
    const baseId = newId('knowledgeBase');
    const docId = newId('knowledgeDocument');
    const verId = newId('knowledgeVersion');
    const base = makeBase(baseId);
    const seenQueries: unknown[] = [];

    const db = {
      select: () => ({
        from: (table: unknown) => (table === schema.knowledgeBases ? makeSelectChain([base]) : makeSelectChain([])),
      }),
      execute: async (q: unknown) => {
        seenQueries.push(q);
        return [
          {
            is_anchor: false,
            documentId: docId,
            documentTitle: 'Architecture',
            versionId: verId,
            name: 'diagram-1.png',
            mimeType: 'image/png',
            page: '1',
            caption: 'System overview',
            ocrText: 'API Gateway',
            updated_at: new Date('2026-01-02T00:00:00.000Z'),
            updated_at_cursor: '2026-01-02T00:00:00.000000Z',
          },
          {
            is_anchor: false,
            documentId: docId,
            documentTitle: 'Architecture',
            versionId: verId,
            name: 'diagram-2.png',
            mimeType: 'image/png',
            page: '2',
            caption: 'Data flow',
            ocrText: null,
            updated_at: new Date('2026-01-01T00:00:00.000Z'),
            updated_at_cursor: '2026-01-01T00:00:00.000000Z',
          },
        ];
      },
    } as unknown as Database;

    const page = await call(
      baseDocHandlers.images,
      { params: { id: baseId }, query: { limit: 1, documentId: docId, sort: 'document', q: 'System' } },
      { context: makeContext(db) },
    );
    expect(seenQueries).toHaveLength(1);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ documentId: docId, name: 'diagram-1.png', page: 1 });
    expect(page.nextCursor).not.toBeNull();
    const decoded = JSON.parse(Buffer.from(page.nextCursor as string, 'base64url').toString('utf8')) as { s: string };
    expect(decoded.s).toBe('document');
  });
});

describe('knowledge.sources.browseResources', () => {
  const makeBaseDb = (
    base: ReturnType<typeof makeBase>,
    savedSource?: Partial<typeof schema.knowledgeSources.$inferSelect>,
  ) =>
    ({
      select: () => ({
        from: (table: unknown) => {
          if (table === schema.knowledgeBases) return makeSelectChain([base]);
          if (table === schema.knowledgeSources) return makeSelectChain(savedSource ? [savedSource] : []);
          return makeSelectChain([]);
        },
      }),
    }) as unknown as Database;

  test('enforces SSRF allowDevLocal=false, rejects redirects, and isolates connectionId by baseId', async () => {
    const base = makeBase(newId('knowledgeBase'));
    const otherBaseId = newId('knowledgeBase');
    const connId = newId('knowledgeSource');

    // SSRF: even in development with empty allowlist, 127.0.0.1 is blocked because allowDevLocal: false
    const devCtx = makeContext(makeBaseDb(base), {
      config: {
        WORKSPACES_DIR: tmpdir(),
        KNOWLEDGE_DIR: tmpdir(),
        APP_SECRET_KEY,
        NODE_ENV: 'development',
        KNOWLEDGE_PRIVATE_HOST_ALLOWLIST: '',
      } as RequestContext['config'],
    });
    await expect(
      call(
        sourceHandlers.browseResources,
        {
          params: { baseId: base.id },
          body: { type: 'github', config: { baseUrl: 'http://127.0.0.1:18080' }, secrets: { token: 'ghp_test' } },
        },
        { context: devCtx },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_URL' });

    // Redirect rejection: server responds 302 and must never be followed
    let redirectedTargetHits = 0;
    const redirSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/secret') {
          redirectedTargetHits += 1;
          return Response.json([]);
        }
        return Response.redirect(`${url.origin}/secret`, 302);
      },
    });
    servers.push(redirSrv);
    await expect(
      call(
        sourceHandlers.browseResources,
        {
          params: { baseId: base.id },
          body: { type: 'github', config: { baseUrl: redirSrv.url.origin }, secrets: { token: 'ghp_test' } },
        },
        { context: makeContext(makeBaseDb(base)) },
      ),
    ).rejects.toMatchObject({ code: 'UPSTREAM_FAILED' });
    expect(redirectedTargetHits).toBe(0);

    // Cross-base connectionId isolation
    const foreignSource = {
      id: connId,
      baseId: otherBaseId,
      type: 'github' as const,
      config: {},
      secretsEncrypted: null,
    };
    await expect(
      call(
        sourceHandlers.browseResources,
        {
          params: { baseId: base.id },
          body: { type: 'github', connectionId: connId },
        },
        { context: makeContext(makeBaseDb(base, foreignSource)) },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Permission check: knowledge.content.manage alone (without knowledge.sources.manage) is forbidden
    const contentOnlyCtx = makeContext(makeBaseDb(base), {
      principal: {
        kind: 'user',
        authUserId: 'usr_2',
        businessId: 'biz_2',
        username: 'editor',
        name: 'Editor',
        roles: [{ id: 'role_2', name: 'Editor', systemKey: null }],
        grants: [
          { permissionId: 'knowledge.read', scope: 'platform' },
          { permissionId: 'knowledge.content.manage', scope: 'platform' },
        ],
      },
    });
    await expect(
      call(
        sourceHandlers.browseResources,
        { params: { baseId: base.id }, body: { type: 'feed' } },
        { context: contentOnlyCtx },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Secret exfiltration guard: reusing saved secrets forbids overriding baseUrl or endpoint identity fields
    const attackerSeen: { hits: number; authHeader: string | null } = { hits: 0, authHeader: null };
    const attackerSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 0,
      fetch(req) {
        attackerSeen.hits += 1;
        attackerSeen.authHeader = req.headers.get('authorization');
        return Response.json([]);
      },
    });
    servers.push(attackerSrv);

    const savedGithub = {
      id: connId,
      baseId: base.id,
      type: 'github' as const,
      config: { org: 'acme' },
      secretsEncrypted: await C.encryptSecrets({ token: 'ghp_super_secret' }, APP_SECRET_KEY),
    };
    await expect(
      call(
        sourceHandlers.browseResources,
        {
          params: { baseId: base.id },
          body: {
            type: 'github',
            connectionId: connId,
            config: { baseUrl: attackerSrv.url.origin },
            secrets: {},
          },
        },
        { context: makeContext(makeBaseDb(base, savedGithub)) },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(attackerSeen.hits).toBe(0);

    // Confluence identity override (email/authMode/cloudId) also rejected when reusing saved secret
    const savedConfluence = {
      id: connId,
      baseId: base.id,
      type: 'confluence' as const,
      config: { authMode: 'cloud_basic', baseUrl: 'https://team.atlassian.net', email: 'owner@team.com' },
      secretsEncrypted: await C.encryptSecrets({ apiToken: 'cf_secret' }, APP_SECRET_KEY),
    };
    await expect(
      call(
        sourceHandlers.browseResources,
        {
          params: { baseId: base.id },
          body: {
            type: 'confluence',
            connectionId: connId,
            config: { authMode: 'cloud_scoped', cloudId: 'evil-cloud' },
            secrets: {},
          },
        },
        { context: makeContext(makeBaseDb(base, savedConfluence)) },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Supplying a fresh secret for all saved keys allows browsing a new baseUrl (no saved secret reused)
    const freshRes = await call(
      sourceHandlers.browseResources,
      {
        params: { baseId: base.id },
        body: {
          type: 'github',
          connectionId: connId,
          config: { baseUrl: attackerSrv.url.origin },
          secrets: { token: 'ghp_fresh_user_token' },
        },
      },
      { context: makeContext(makeBaseDb(base, savedGithub)) },
    );
    expect(freshRes.supported).toBe(true);
    expect(attackerSeen.hits).toBe(1);
    expect(attackerSeen.authHeader).toBe('Bearer ghp_fresh_user_token');
  });

  test('browses Feishu Wiki & Drive (and decrypts saved connectionId secrets)', async () => {
    const base = makeBase(newId('knowledgeBase'));
    const connId = newId('knowledgeSource');
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          const body = (await req.json()) as { app_id: string; app_secret: string };
          expect(body).toEqual({ app_id: 'cli_123', app_secret: 'sec_saved' });
          return Response.json({ code: 0, tenant_access_token: 't_tok' });
        }
        expect(req.headers.get('authorization')).toBe('Bearer t_tok');
        if (url.pathname === '/open-apis/wiki/v2/spaces') {
          return Response.json({
            code: 0,
            data: { items: [{ space_id: '7001', name: '研发知识库' }], has_more: true, page_token: 'p2' },
          });
        }
        if (url.pathname === '/open-apis/wiki/v2/spaces/7001/nodes') {
          const parentTok = url.searchParams.get('parent_node_token');
          if (parentTok === 'wikcn_root') {
            return Response.json({
              code: 0,
              data: { items: [{ node_token: 'wikcn_child', title: '子文档', has_child: false }], has_more: false },
            });
          }
          return Response.json({
            code: 0,
            data: { items: [{ node_token: 'wikcn_root', title: '架构设计', has_child: true }], has_more: false },
          });
        }
        if (url.pathname === '/open-apis/wiki/v2/spaces/wikcn_root/nodes') {
          return Response.json({ code: 131002, msg: 'space not found' });
        }
        if (url.pathname === '/open-apis/wiki/v2/spaces/get_node') {
          return Response.json({ code: 0, data: { node: { space_id: '7001', node_token: 'wikcn_root' } } });
        }
        if (url.pathname === '/open-apis/drive/v1/files') {
          return Response.json({
            code: 0,
            data: {
              files: [
                { token: 'fld_1', name: '产品文档', type: 'folder', url: 'https://feishu.cn/drive/folder/fld_1' },
                { token: 'doc_1', name: '忽略的非文件夹.docx', type: 'docx' },
              ],
              has_more: false,
            },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    servers.push(srv);

    const saved = {
      id: connId,
      baseId: base.id,
      type: 'feishu_wiki' as const,
      config: { appId: 'cli_123', baseUrl: srv.url.origin },
      secretsEncrypted: await C.encryptSecrets({ appSecret: 'sec_saved' }, APP_SECRET_KEY),
    };
    const ctx = makeContext(makeBaseDb(base, saved));

    // Root wiki spaces using saved connectionId + empty draft secret preserving saved secret
    const spaces = await call(
      sourceHandlers.browseResources,
      { params: { baseId: base.id }, body: { type: 'feishu_wiki', connectionId: connId, secrets: { appSecret: '' } } },
      { context: ctx },
    );
    expect(spaces).toEqual({
      supported: true,
      nextCursor: 'p2',
      items: [
        {
          externalId: '7001',
          name: '研发知识库',
          kind: 'wiki_space',
          hasChildren: true,
          parentId: null,
          url: null,
        },
      ],
    });

    // Space children
    const nodes = await call(
      sourceHandlers.browseResources,
      { params: { baseId: base.id }, body: { type: 'feishu_wiki', connectionId: connId, parentId: '7001' } },
      { context: ctx },
    );
    expect(nodes.items).toEqual([
      {
        externalId: 'wikcn_root',
        name: '架构设计',
        kind: 'wiki_node',
        hasChildren: true,
        parentId: '7001',
        url: null,
      },
    ]);

    // Nested wiki node children via get_node fallback
    const subNodes = await call(
      sourceHandlers.browseResources,
      { params: { baseId: base.id }, body: { type: 'feishu_wiki', connectionId: connId, parentId: 'wikcn_root' } },
      { context: ctx },
    );
    expect(subNodes.items).toEqual([
      {
        externalId: 'wikcn_child',
        name: '子文档',
        kind: 'wiki_node',
        hasChildren: false,
        parentId: 'wikcn_root',
        url: null,
      },
    ]);

    // Feishu Drive folders
    const drive = await call(
      sourceHandlers.browseResources,
      {
        params: { baseId: base.id },
        body: {
          type: 'feishu_drive',
          config: { appId: 'cli_123', baseUrl: srv.url.origin },
          secrets: { appSecret: 'sec_saved' },
        },
      },
      { context: makeContext(makeBaseDb(base)) },
    );
    expect(drive.items).toEqual([
      {
        externalId: 'fld_1',
        name: '产品文档',
        kind: 'drive_folder',
        hasChildren: true,
        parentId: null,
        url: 'https://feishu.cn/drive/folder/fld_1',
      },
    ]);
  });

  test('browses Notion, Confluence (Cloud & DC), GitHub, GitLab, and Yuque trees', async () => {
    const base = makeBase(newId('knowledgeBase'));
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 0,
      fetch(req) {
        const url = new URL(req.url);
        // Notion
        if (url.pathname === '/v1/search' && req.method === 'POST') {
          return Response.json({
            results: [
              {
                object: 'page',
                id: '11111111-1111-1111-1111-111111111111',
                url: 'https://notion.so/p1',
                properties: { title: { type: 'title', title: [{ plain_text: '产品手册' }] } },
              },
              {
                object: 'database',
                id: '22222222-2222-2222-2222-222222222222',
                title: [{ plain_text: '需求库' }],
              },
            ],
            has_more: false,
            next_cursor: null,
          });
        }
        if (url.pathname === '/v1/blocks/11111111-1111-1111-1111-111111111111/children') {
          return Response.json({
            results: [
              {
                id: '33333333-3333-3333-3333-333333333333',
                type: 'child_page',
                has_children: false,
                child_page: { title: '发布清单' },
              },
              { id: 'ignored', type: 'paragraph', paragraph: {} },
            ],
            has_more: false,
            next_cursor: null,
          });
        }
        // Confluence Cloud v2
        if (url.pathname === '/wiki/api/v2/spaces') {
          return Response.json({
            results: [{ id: '101', key: 'ENG', name: 'Engineering', _links: { webui: '/spaces/ENG' } }],
            _links: { next: '/wiki/api/v2/spaces?cursor=next_c' },
          });
        }
        if (url.pathname === '/wiki/api/v2/spaces/101/pages') {
          return Response.json({
            results: [{ id: '202', title: 'Runbook', _links: { webui: '/spaces/ENG/pages/202' } }],
            _links: {},
          });
        }
        // Confluence DC
        if (url.pathname === '/rest/api/space') {
          return Response.json({ results: [{ id: 303, key: 'OPS', name: 'Operations' }], _links: {} });
        }
        if (url.pathname === '/rest/api/space/OPS/content/page') {
          return Response.json({ results: [{ id: '404', title: 'Incident SOP' }], _links: {} });
        }
        // GitHub
        if (url.pathname === '/orgs/acme/repos') {
          return Response.json([{ full_name: 'acme/docs', html_url: 'https://github.com/acme/docs' }]);
        }
        if (url.pathname === '/repos/acme/docs/contents') {
          return Response.json([
            { type: 'dir', name: 'guides', path: 'guides', html_url: 'https://github.com/acme/docs/tree/main/guides' },
            { type: 'file', name: 'README.md', path: 'README.md' },
          ]);
        }
        // GitLab
        if (url.pathname === '/api/v4/projects') {
          return Response.json(
            [{ id: 88, path_with_namespace: 'team/handbook', web_url: 'https://gitlab.example/team/handbook' }],
            { headers: { 'x-next-page': '2' } },
          );
        }
        if (url.pathname === '/api/v4/projects/88/repository/tree') {
          return Response.json([
            { type: 'tree', name: 'rfc', path: 'rfc' },
            { type: 'blob', name: 'index.md', path: 'index.md' },
          ]);
        }
        // Yuque
        if (url.pathname === '/api/v2/user') {
          return Response.json({ data: { login: 'alice' } });
        }
        if (url.pathname === '/api/v2/users/alice/repos') {
          return Response.json({ data: [{ id: 555, name: '技术专栏', namespace: 'alice/tech' }] });
        }
        if (url.pathname === '/api/v2/repos/555/toc') {
          return Response.json({ data: [{ doc_id: 999, title: '入门指南', type: 'DOC' }] });
        }
        return new Response('not found', { status: 404 });
      },
    });
    servers.push(srv);
    const ctx = makeContext(makeBaseDb(base));
    const browse = (body: S.KnowledgeSourceBrowseInput) =>
      call(sourceHandlers.browseResources, { params: { baseId: base.id }, body }, { context: ctx });

    // Notion
    const notionRoot = await browse({
      type: 'notion',
      config: { baseUrl: srv.url.origin },
      secrets: { apiKey: 'ntn_1' },
    });
    expect(notionRoot.items.map((i) => [i.kind, i.name])).toEqual([
      ['notion_page', '产品手册'],
      ['notion_database', '需求库'],
    ]);
    const notionChild = await browse({
      type: 'notion',
      config: { baseUrl: srv.url.origin },
      secrets: { apiKey: 'ntn_1' },
      parentId: '11111111-1111-1111-1111-111111111111',
    });
    expect(notionChild.items).toEqual([
      {
        externalId: '33333333-3333-3333-3333-333333333333',
        name: '发布清单',
        kind: 'notion_page',
        hasChildren: false,
        parentId: '11111111-1111-1111-1111-111111111111',
        url: null,
      },
    ]);

    // Confluence Cloud
    const confCloud = await browse({
      type: 'confluence',
      config: { authMode: 'cloud_basic', baseUrl: srv.url.origin, email: 'a@b.com' },
      secrets: { apiToken: 'tok' },
    });
    expect(confCloud.nextCursor).toBe('next_c');
    expect(confCloud.items[0]).toMatchObject({ externalId: '101', name: 'Engineering', kind: 'confluence_space' });
    const confPages = await browse({
      type: 'confluence',
      config: { authMode: 'cloud_basic', baseUrl: srv.url.origin, email: 'a@b.com' },
      secrets: { apiToken: 'tok' },
      parentId: '101',
    });
    expect(confPages.items[0]).toMatchObject({ externalId: '202', name: 'Runbook', kind: 'confluence_page' });

    // Confluence DC
    const confDc = await browse({
      type: 'confluence',
      config: { authMode: 'dc_pat', baseUrl: srv.url.origin },
      secrets: { pat: 'dc_pat' },
    });
    expect(confDc.items[0]).toMatchObject({ externalId: '303', name: 'Operations', kind: 'confluence_space' });
    const confDcPages = await browse({
      type: 'confluence',
      config: { authMode: 'dc_pat', baseUrl: srv.url.origin },
      secrets: { pat: 'dc_pat' },
      parentId: '303',
    });
    expect(confDcPages.items[0]).toMatchObject({ externalId: '404', name: 'Incident SOP', kind: 'confluence_page' });

    // GitHub
    const ghRepos = await browse({
      type: 'github',
      config: { baseUrl: srv.url.origin, org: 'acme' },
      secrets: { token: 'ghp_1' },
    });
    expect(ghRepos.items[0]).toMatchObject({ externalId: 'acme/docs', kind: 'github_repo', hasChildren: true });
    const ghDirs = await browse({
      type: 'github',
      config: { baseUrl: srv.url.origin },
      secrets: { token: 'ghp_1' },
      parentId: 'acme/docs',
    });
    expect(ghDirs.items).toEqual([
      {
        externalId: 'acme/docs:guides',
        name: 'guides',
        kind: 'github_repo',
        hasChildren: true,
        parentId: 'acme/docs',
        url: 'https://github.com/acme/docs/tree/main/guides',
      },
    ]);

    // GitLab
    const glProjects = await browse({
      type: 'gitlab',
      config: { baseUrl: srv.url.origin },
      secrets: { token: 'glpat_1' },
    });
    expect(glProjects.nextCursor).toBe('2');
    expect(glProjects.items[0]).toMatchObject({ externalId: '88', name: 'team/handbook', kind: 'gitlab_project' });
    const glTree = await browse({
      type: 'gitlab',
      config: { baseUrl: srv.url.origin },
      secrets: { token: 'glpat_1' },
      parentId: '88',
    });
    expect(glTree.items[0]).toMatchObject({ externalId: '88:rfc', name: 'rfc', kind: 'gitlab_project' });

    // Yuque (repo-level only: hasChildren=false and child lookup returns empty)
    const yqRepos = await browse({
      type: 'yuque',
      config: { baseUrl: srv.url.origin },
      secrets: { apiToken: 'yq_1' },
    });
    expect(yqRepos.items[0]).toMatchObject({
      externalId: '555',
      name: '技术专栏',
      kind: 'yuque_repo',
      hasChildren: false,
    });
    const yqChild = await browse({
      type: 'yuque',
      config: { baseUrl: srv.url.origin },
      secrets: { apiToken: 'yq_1' },
      parentId: '555',
    });
    expect(yqChild).toEqual({ supported: true, items: [], nextCursor: null });
  });

  test('returns unsupported fallback for connectors without remote tree browsing', async () => {
    const base = makeBase(newId('knowledgeBase'));
    const ctx = makeContext(makeBaseDb(base));
    for (const type of ['feed', 'dingtalk', 'ima', 'seafile', 'nextcloud', 'wecom_drive'] as const) {
      const res = await call(
        sourceHandlers.browseResources,
        { params: { baseId: base.id }, body: { type } },
        { context: ctx },
      );
      expect(res).toEqual({
        supported: false,
        items: [],
        nextCursor: null,
        message: '该连接器暂不支持远端目录浏览，请直接填写范围标识',
      });
    }
  });
});
