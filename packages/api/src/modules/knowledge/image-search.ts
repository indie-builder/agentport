import * as C from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

import type { BaseRow } from './common.js';

const K = repo.knowledge;
export const IMAGE_SEARCH_MAX_BYTES = 10 * 1024 * 1024;
const VEC_DIM = sql.raw(String(S.KNOWLEDGE_EMBEDDING_DIMENSIONS));

const pgTextArr = (vs: readonly string[]) =>
  sql`array[${sql.join(
    vs.map((v) => sql`${v}`),
    sql`, `,
  )}]::text[]`;

const imageHitRowSchema = z.object({
  chunk_id: z.string(),
  document_id: z.string(),
  version_id: z.string(),
  document_title: z.string(),
  asset_key: z.string().nullable(),
  locator: S.knowledgeLocatorSchema.nullable(),
  score: z.coerce.number(),
});

const siblingRowSchema = z.object({
  version_id: z.string(),
  asset_key: z.string(),
  caption: z.string().nullable(),
  ocr_text: z.string().nullable(),
});

export interface ImageSearchOptions {
  secretKey: string;
  topK?: number;
  minScore?: number;
  signal?: AbortSignal;
}

export async function searchKnowledgeByImage(
  db: Database,
  base: BaseRow,
  file: { data: Uint8Array },
  opts: ImageSearchOptions,
): Promise<S.KnowledgeImageSearchResult> {
  const t0 = Date.now();
  if (base.status !== 'active') C.fail('CONFLICT', C.KNOWLEDGE_BASE_DISABLED_MESSAGE);

  const inspected = await C.inspectKnowledgeImage(file.data, IMAGE_SEARCH_MAX_BYTES);
  const imgP = base.settings.imageProcessing;
  if (!imgP?.enabled) C.fail('INVALID_INPUT', '知识库未开启图片处理，无法执行以图搜图');

  const prof = await K.getModelProfileWithSecret(db, base.embeddingProfileId);
  const supportsImgVec =
    prof?.enabled === true &&
    prof.kind === 'embedding' &&
    S.supportsKnowledgeImageVectors({
      protocol: prof.embeddingProtocol,
      model: prof.model,
      supportsImageInput: prof.imageInputEnabled,
    });
  if (!prof || !supportsImgVec) {
    C.fail(
      'INVALID_INPUT',
      '知识库未配置支持图片向量的多模态 Embedding 模型（需使用 cohere_v2 + embed-v4.0 并开启图片输入）',
    );
  }

  const warnings: string[] = [];
  if (!imgP.imageVectorEnabled) {
    warnings.push('知识库未开启图片向量索引，检索结果可能为空');
  }

  const apiKey = prof.secretsEncrypted
    ? (await C.decryptSecrets(prof.secretsEncrypted, opts.secretKey)).apiKey
    : undefined;
  const dataBase64 = Buffer.from(file.data).toString('base64');

  let vec: number[] | undefined;
  try {
    [vec] = await C.embedImages(
      {
        endpointUrl: prof.endpointUrl,
        model: prof.model,
        dimensions: S.KNOWLEDGE_EMBEDDING_DIMENSIONS,
        embeddingProtocol: prof.embeddingProtocol,
        imageInputEnabled: prof.imageInputEnabled,
        ...(apiKey ? { apiKey } : {}),
      },
      [{ mimeType: inspected.mimeType, dataBase64 }],
      opts.signal,
    );
  } catch (err) {
    if (err instanceof C.KnowledgeModelError) {
      C.fail('UPSTREAM_FAILED', `图片向量计算失败（${err.kind}）：${err.message}`, { cause: err });
    }
    throw err;
  }
  if (!vec?.length) C.fail('UPSTREAM_FAILED', '图片向量计算返回为空');

  const topK = Math.min(Math.max(opts.topK ?? base.settings.retrievalDefaults?.topK ?? 10, 1), 50);
  const minScore =
    opts.minScore ?? base.settings.retrievalDefaults?.imageVectorMinScore ?? imgP.imageVectorMinScore ?? 0.3;
  const lit = `[${vec.join(',')}]`;

  const rawRows = await db.transaction(async (tx) => {
    await tx.execute(sql`set local hnsw.iterative_scan = 'relaxed_order'`);
    await tx.execute(sql`set local enable_seqscan = off`);
    return tx.execute(sql`
      with coarse as materialized (
        select
          c.id as chunk_id,
          c.document_id,
          c.version_id,
          d.title as document_title,
          c.metadata -> 'image' ->> 'name' as asset_key,
          c.locator,
          (c.embedding <=> ${lit}::halfvec(${VEC_DIM})) as dist
        from knowledge_chunks c
        join knowledge_documents d on d.id = c.document_id
        join knowledge_document_versions v on v.id = c.version_id
        where c.base_id = ${base.id}
          and c.enabled
          and c.is_current_version
          and d.current_version_id = c.version_id
          and ${K.readableDocumentSql('d')}
          and c.kind = 'image'
          and c.index_role = 'leaf'
          and c.metadata ->> 'imageRole' = 'vector'
          and v.embedding_profile_id = ${base.embeddingProfileId}
          and c.embedding is not null
        order by binary_quantize(c.embedding)::bit(${VEC_DIM}) <~> binary_quantize(${lit}::halfvec(${VEC_DIM}))::bit(${VEC_DIM})
        limit 200
      )
      select chunk_id, document_id, version_id, document_title, asset_key, locator, 1 - dist as score
      from coarse
      where dist <= ${1 - minScore}
      order by dist, chunk_id
      limit ${topK}`);
  });
  const rows = z.array(imageHitRowSchema).parse(rawRows);

  const siblings = new Map<string, { caption: string | null; ocrText: string | null }>();
  const verIds = [...new Set(rows.map((r) => r.version_id))];
  if (verIds.length) {
    const rawSibs = await db.execute(sql`
      select
        c.version_id,
        c.metadata -> 'image' ->> 'name' as asset_key,
        string_agg(c.content, E'\n' order by c.ordinal) filter (where c.metadata ->> 'imageRole' = 'caption') as caption,
        string_agg(c.content, E'\n' order by c.ordinal) filter (where c.metadata ->> 'imageRole' = 'ocr') as ocr_text
      from knowledge_chunks c
      where c.version_id = any(${pgTextArr(verIds)})
        and c.kind = 'image'
        and c.enabled
        and c.metadata ->> 'imageRole' in ('caption', 'ocr')
        and c.metadata -> 'image' ->> 'name' is not null
      group by c.version_id, c.metadata -> 'image' ->> 'name'`);
    for (const s of z.array(siblingRowSchema).parse(rawSibs)) {
      siblings.set(`${s.version_id}\0${s.asset_key}`, { caption: s.caption, ocrText: s.ocr_text });
    }
  }

  const hits: S.KnowledgeImageSearchHit[] = rows
    .filter((r): r is typeof r & { asset_key: string } => typeof r.asset_key === 'string' && r.asset_key.length > 0)
    .map((r) => {
      const sib = siblings.get(`${r.version_id}\0${r.asset_key}`);
      return {
        documentId: r.document_id,
        documentTitle: r.document_title,
        chunkId: r.chunk_id,
        assetKey: r.asset_key,
        score: r.score,
        caption: sib?.caption ?? null,
        ocrText: sib?.ocrText ?? null,
        locator: r.locator,
      };
    });

  return S.knowledgeImageSearchResultSchema.parse({
    hits,
    latencyMs: Math.max(0, Date.now() - t0),
    warnings,
  });
}
