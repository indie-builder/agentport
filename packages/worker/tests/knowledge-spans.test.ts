import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as core from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import type { Database } from '@agentport/db';
import { schema } from '@agentport/db';
import * as S from '@agentport/shared';

import { ingestContent } from '../src/knowledge/ingestion.js';
import { parseKnowledgeFile } from '../src/knowledge/parsing.js';
import {
  createSpanRecorder,
  extractProcessOverrides,
  resolveEffectiveProcessOptions,
  resolveSummaryModel,
  resolveVisionModel,
} from '../src/knowledge/spans.js';

const silentLogger = createServiceLogger({ service: 'worker', env: 'test', version: '0.0.0', level: 'silent' });
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  while (servers.length) await servers.pop()?.stop(true);
  while (tmpDirs.length) {
    const dir = tmpDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

const baseSettings = (patch: Partial<S.KnowledgeBaseSettings> = {}): S.KnowledgeBaseSettings =>
  S.knowledgeBaseSettingsSchema.parse({
    chunkTokens: 800,
    chunkOverlap: 120,
    wikiAutoUpdate: false,
    autoSummary: false,
    autoTag: false,
    autoQuestions: false,
    ...patch,
  });

function makeSelectChain(rows: unknown[]) {
  const chain = Object.assign(Promise.resolve(rows), {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    for: () => chain,
  });
  return chain;
}

describe('knowledge job spans', () => {
  test('createSpanRecorder persists running -> completed, failed, and skipped spans with timing', async () => {
    const snapshots: S.KnowledgeJobSpan[][] = [];
    let tick = 1_700_000_000_000;
    const recorder = createSpanRecorder(
      async (spans) => {
        snapshots.push(spans);
      },
      () => tick,
    );

    const out = await recorder.recordSpan(
      'parse',
      async () => {
        tick += 45;
        return { chars: 1200 };
      },
      { detail: (r) => `chars=${r.chars}` },
    );
    expect(out).toEqual({ chars: 1200 });
    expect(snapshots[0]?.[0]?.status).toBe('running');
    expect(snapshots[0]?.[0]?.finishedAt).toBeNull();
    expect(snapshots[1]?.[0]).toMatchObject({
      stage: 'parse',
      status: 'completed',
      durationMs: 45,
      detail: 'chars=1200',
    });

    await recorder.recordSkipped('image_process', 'no_images');
    expect(recorder.getSpans().at(-1)).toMatchObject({
      stage: 'image_process',
      status: 'skipped',
      durationMs: 0,
      detail: 'no_images',
    });

    await expect(
      recorder.recordSpan('embed', async () => {
        tick += 120;
        throw new Error('embedding endpoint 503');
      }),
    ).rejects.toThrow('embedding endpoint 503');

    const finalSpans = recorder.getSpans();
    expect(finalSpans).toHaveLength(3);
    expect(finalSpans[2]).toMatchObject({
      stage: 'embed',
      status: 'failed',
      durationMs: 120,
      error: 'embedding endpoint 503',
    });
    expect(finalSpans.every((s) => S.knowledgeJobSpanSchema.safeParse(s).success)).toBe(true);
  });

  test('createSpanRecorder swallows persistence failures without breaking work', async () => {
    const recorder = createSpanRecorder(async () => {
      throw new Error('transient db hiccup');
    });
    const res = await recorder.recordSpan('chunk', async () => 42);
    expect(res).toBe(42);
    expect(recorder.getSpans()[0]?.status).toBe('completed');
  });
});

describe('processOverrides precedence & system model fallback', () => {
  test('extractProcessOverrides merges doc metadata overrides with job overrides taking precedence', () => {
    const merged = extractProcessOverrides(
      { chunkTokens: 400, autoSummary: true },
      { processOverrides: { chunkTokens: 600, chunkOverlap: 80, forceDocling: true, autoTag: true } },
    );
    expect(merged).toEqual({
      chunkTokens: 400,
      chunkOverlap: 80,
      forceDocling: true,
      autoSummary: true,
      autoTag: true,
    });
  });

  test('resolveEffectiveProcessOptions honors overrides over KB settings and clamps overlap safely', () => {
    const settings = baseSettings({
      chunkTokens: 800,
      chunkOverlap: 300,
      chunkStrategy: 'heading',
      chunkSeparators: ['\n\n'],
      parentChildEnabled: true,
      parentChunkTokens: 1536,
      autoSummary: false,
      autoTag: true,
    });
    const eff = resolveEffectiveProcessOptions(settings, {
      chunkTokens: 250,
      chunkStrategy: 'recursive',
      chunkSeparators: ['---', '\n'],
      parentChildEnabled: false,
      parentChunkTokens: 1024,
      forceDocling: true,
      autoSummary: true,
      autoTag: false,
      autoQuestions: true,
    });
    expect(eff).toEqual({
      chunkTokens: 250,
      chunkOverlap: 249,
      chunkStrategy: 'recursive',
      chunkSeparators: ['---', '\n'],
      parentChildEnabled: false,
      parentChunkTokens: 1024,
      forceDocling: true,
      autoSummary: true,
      autoTag: false,
      autoQuestions: true,
    });
  });

  test('parseKnowledgeFile honors forceDocling by routing text/pdf to Docling instead of local parser', async () => {
    const mdBytes = Buffer.from('# Local Markdown\nHello world', 'utf8');
    await expect(
      parseKnowledgeFile({
        filename: 'doc.md',
        mimeType: 'text/markdown',
        data: mdBytes,
        forceDocling: true,
      }),
    ).rejects.toThrow('需要配置 Docling 解析服务');

    let doclingHits = 0;
    const srv = Bun.serve({
      port: 0,
      idleTimeout: 0,
      async fetch() {
        doclingHits += 1;
        return Response.json({
          status: 'success',
          document: {
            json_content: {
              texts: [
                { self_ref: '#/texts/0', label: 'paragraph', text: 'Docling Parsed Content', prov: [{ page_no: 1 }] },
              ],
            },
          },
        });
      },
    });
    servers.push(srv);

    const parsed = await parseKnowledgeFile({
      filename: 'doc.md',
      mimeType: 'text/markdown',
      data: mdBytes,
      forceDocling: true,
      parser: { url: srv.url.origin },
    });
    expect(doclingHits).toBe(1);
    expect(parsed.markdown).toContain('Docling Parsed');
  });

  test('resolveSummaryModel and resolveVisionModel fallback to platform system settings before env', async () => {
    const dbWithSystem = {
      select: () =>
        makeSelectChain([
          {
            id: 'singleton',
            defaultChatModel: null,
            defaultSummaryModel: 'sys-summary-model',
            defaultVisionModel: 'sys-vision-model',
            inviteRegisterEnabled: false,
            defaultRetrievalSettings: null,
            updatedAt: new Date(),
            updatedBy: 'admin',
          },
        ]),
    } as unknown as Database;

    expect(await resolveSummaryModel(dbWithSystem, 'kb-summary-model', 'env-summary-model')).toBe('kb-summary-model');
    expect(await resolveSummaryModel(dbWithSystem, null, 'env-summary-model')).toBe('sys-summary-model');

    expect(await resolveVisionModel(dbWithSystem, 'img-vision', 'kb-vision')).toBe('img-vision');
    expect(await resolveVisionModel(dbWithSystem, null, 'kb-vision')).toBe('kb-vision');
    expect(await resolveVisionModel(dbWithSystem, null, null)).toBe('sys-vision-model');

    const dbWithoutSystem = { select: () => makeSelectChain([]) } as unknown as Database;
    expect(await resolveSummaryModel(dbWithoutSystem, null, 'env-summary-model')).toBe('env-summary-model');
    expect(await resolveVisionModel(dbWithoutSystem, null, null)).toBeNull();
  });

  test('ingestContent records parse -> chunk -> image_process -> embed -> post_process spans and applies overrides', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-spans-test-'));
    tmpDirs.push(dir);
    const now = new Date();
    const recordedSpans: S.KnowledgeJobSpan[][] = [];
    const insertedChunks: Array<{ content: string }> = [];

    const base = {
      id: 'kb_span_1',
      slug: 'kb-span-1',
      name: 'Span Test KB',
      description: '',
      status: 'active' as const,
      serverId: 'srv_1',
      ownerBusinessId: 'biz_1',
      embeddingProfileId: 'kmp_1',
      rerankProfileId: null,
      asrProfileId: null,
      settings: baseSettings({ chunkTokens: 1200, chunkOverlap: 100 }),
      createdAt: now,
      updatedAt: now,
    };
    const doc = {
      id: 'kdoc_span_1',
      baseId: base.id,
      folderId: null,
      title: 'Long Doc',
      sourceType: 'upload' as const,
      contentKind: 'document' as const,
      sourceId: null,
      sourceConnectionId: null,
      sourceUrl: null,
      sourcePath: null,
      mimeType: 'text/markdown',
      sizeBytes: 1000,
      currentVersionId: null,
      summary: null,
      summaryStatus: 'none' as const,
      summaryVersionId: null,
      summaryGeneratedAt: null,
      summaryError: null,
      contentHash: null,
      status: 'processing' as const,
      disabledReason: null,
      lastSyncedAt: null,
      metadata: { originalFilename: 'long.md' },
      customMetadata: {},
      createdAt: now,
      updatedAt: now,
    };

    const makeTx = () => ({
      select: () => ({
        from: (table: unknown) => {
          if (table === schema.knowledgeBases) return makeSelectChain([base]);
          return makeSelectChain([{ id: 'kjob_1', status: 'running' }]);
        },
      }),
      insert: () => ({
        values: (vals: unknown) => {
          if (Array.isArray(vals)) {
            for (const v of vals) {
              if (v && typeof v === 'object' && 'content' in v && typeof v.content === 'string') {
                insertedChunks.push({ content: v.content });
              }
            }
          }
          return {
            returning: async () => [{ id: 'kver_1' }],
            onConflictDoNothing: async () => [],
          };
        },
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [{ ...doc, currentVersionId: 'kver_1', status: 'ready' }],
          }),
        }),
      }),
      execute: async () => [{ ok: true }],
    });

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === schema.knowledgeBases) return makeSelectChain([base]);
          return makeSelectChain([{ id: 'kjob_1', status: 'running' }]);
        },
      }),
      insert: () => ({
        values: (vals: unknown) => {
          if (Array.isArray(vals)) {
            for (const v of vals) {
              if (v && typeof v === 'object' && 'content' in v && typeof v.content === 'string') {
                insertedChunks.push({ content: v.content });
              }
            }
          }
          return {
            returning: async () => [{ id: 'kver_1', version: 1, documentId: doc.id }],
            onConflictDoNothing: async () => [],
          };
        },
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [{ ...doc, currentVersionId: 'kver_1', status: 'ready' }],
          }),
        }),
      }),
      transaction: async <T>(fn: (tx: ReturnType<typeof makeTx>) => Promise<T>) => fn(makeTx()),
    } as unknown as Database;

    const spans = createSpanRecorder(async (list) => {
      recordedSpans.push(list);
    });

    const markdown = Array.from(
      { length: 12 },
      (_, i) => `## Section ${i + 1}\n\n${'内容段落测试文本。'.repeat(25)}`,
    ).join('\n\n');
    const data = Buffer.from(markdown, 'utf8');

    const verId = await ingestContent(
      {
        db,
        logger: silentLogger,
        knowledgeDir: dir,
        decrypt: () => ({}),
        enqueue: async () => undefined,
        anthropicBaseUrl: undefined,
      },
      doc,
      {
        filename: 'long.md',
        mimeType: 'text/markdown',
        data,
        contentHash: core.sha256Hex(data),
        sourceRevision: null,
        origin: 'manual',
        publish: 'draft',
        expectedCurrentVersionId: null,
        base,
        client: {
          profileId: 'kmp_1',
          imageVectors: false,
          embed: async (texts) => texts.map(() => Array.from({ length: 1024 }, () => 0.1)),
          embedImage: async () => Array.from({ length: 1024 }, () => 0.1),
        },
        overrides: { chunkTokens: 250, chunkOverlap: 30 },
        spans,
        signal: new AbortController().signal,
        jobId: 'kjob_1',
      },
    );

    expect(verId).toBe('kver_1');
    const final = spans.getSpans();
    expect(final.map((s) => [s.stage, s.status])).toEqual([
      ['parse', 'completed'],
      ['chunk', 'completed'],
      ['image_process', 'skipped'],
      ['embed', 'completed'],
      ['post_process', 'completed'],
    ]);
    expect(final[1]?.detail).toContain('tokens=250');
    expect(final[1]?.detail).toContain('overlap=30');
    expect(recordedSpans.length).toBeGreaterThanOrEqual(5);
    expect(insertedChunks.length).toBeGreaterThan(2);
  });

  test('ingestContent honors job.overrides > doc.metadata.processOverrides > base.settings for chunkStrategy and parentChildEnabled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-strategy-test-'));
    tmpDirs.push(dir);
    const now = new Date();
    const insertedChunks: Array<{ content: string; indexRole?: string; parentOrdinal?: number | null }> = [];
    const base = {
      id: 'kb_strat_1',
      slug: 'kb-strat-1',
      name: 'Strategy KB',
      description: '',
      status: 'active' as const,
      serverId: 'srv_1',
      ownerBusinessId: 'biz_1',
      embeddingProfileId: 'kmp_1',
      rerankProfileId: null,
      asrProfileId: null,
      settings: baseSettings({
        chunkTokens: 800,
        chunkOverlap: 100,
        chunkStrategy: 'heading',
        parentChildEnabled: true,
        parentChunkTokens: 2048,
      }),
      createdAt: now,
      updatedAt: now,
    };
    const doc = {
      id: 'kdoc_strat_1',
      baseId: base.id,
      folderId: null,
      title: 'Recursive Doc',
      sourceType: 'upload' as const,
      contentKind: 'document' as const,
      sourceId: null,
      sourceConnectionId: null,
      sourceUrl: null,
      sourcePath: null,
      mimeType: 'text/markdown',
      sizeBytes: 600,
      currentVersionId: null,
      summary: null,
      summaryStatus: 'none' as const,
      summaryVersionId: null,
      summaryGeneratedAt: null,
      summaryError: null,
      contentHash: null,
      status: 'processing' as const,
      disabledReason: null,
      lastSyncedAt: null,
      metadata: {
        originalFilename: 'recursive.md',
        processOverrides: {
          chunkTokens: 220,
          chunkOverlap: 20,
          chunkStrategy: 'recursive',
          chunkSeparators: ['===', '\n'],
          parentChildEnabled: true,
        },
      },
      customMetadata: {},
      createdAt: now,
      updatedAt: now,
    };

    const db = {
      select: () => ({
        from: (table: unknown) =>
          table === schema.knowledgeBases
            ? makeSelectChain([base])
            : makeSelectChain([{ id: 'kjob_s1', status: 'running' }]),
      }),
      insert: () => ({
        values: (vals: unknown) => {
          if (Array.isArray(vals)) {
            for (const v of vals) {
              if (v && typeof v === 'object' && 'content' in v && typeof v.content === 'string') {
                const row = v as { content: string; indexRole?: string; parentOrdinal?: number | null };
                insertedChunks.push(row);
              }
            }
          }
          return {
            returning: async () => [{ id: 'kver_s1', version: 1, documentId: doc.id }],
            onConflictDoNothing: async () => [],
          };
        },
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [{ ...doc, currentVersionId: 'kver_s1', status: 'ready' }],
          }),
        }),
      }),
    } as unknown as Database;

    const spans = createSpanRecorder(async () => undefined);
    const markdown = `${'第一部分内容测试。'.repeat(22)}===${'第二部分内容测试。'.repeat(22)}`;
    const data = Buffer.from(markdown, 'utf8');

    // Job override disables parentChild while inheriting doc.metadata.processOverrides recursive strategy & separators
    await ingestContent(
      {
        db,
        logger: silentLogger,
        knowledgeDir: dir,
        decrypt: () => ({}),
        enqueue: async () => undefined,
        anthropicBaseUrl: undefined,
      },
      doc,
      {
        filename: 'recursive.md',
        mimeType: 'text/markdown',
        data,
        contentHash: core.sha256Hex(data),
        sourceRevision: null,
        origin: 'manual',
        publish: 'draft',
        expectedCurrentVersionId: null,
        base,
        client: {
          profileId: 'kmp_1',
          imageVectors: false,
          embed: async (texts) => texts.map(() => Array.from({ length: 1024 }, () => 0.1)),
          embedImage: async () => Array.from({ length: 1024 }, () => 0.1),
        },
        overrides: { parentChildEnabled: false },
        spans,
        signal: new AbortController().signal,
        jobId: 'kjob_s1',
      },
    );

    const chunkSpan = spans.getSpans().find((s) => s.stage === 'chunk');
    expect(chunkSpan?.detail).toContain('strategy=recursive');
    expect(chunkSpan?.detail).toContain('parentChild=false');
    expect(insertedChunks.length).toBeGreaterThanOrEqual(2);
    expect(insertedChunks.every((c) => c.indexRole === 'leaf' && c.parentOrdinal === null)).toBe(true);
  });
});
