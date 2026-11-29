import { randomInt } from 'node:crypto';
import {
  AppError,
  decryptSecrets,
  embedTexts,
  KNOWLEDGE_BASE_DISABLED_MESSAGE,
  KNOWLEDGE_BASE_NOT_FOUND_MESSAGE,
  rerankDocuments,
  segmentForSearch,
} from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import type {
  KnowledgeSearchDiagnostics,
  KnowledgeSearchResult,
  KnowledgeSearchWarning,
} from '@agentport/shared';
import { KNOWLEDGE_EMBEDDING_DIMENSIONS, supportsKnowledgeImageVectors } from '@agentport/shared';
import { sql } from 'drizzle-orm';
import {
  answerStrategyOf,
  dedupeFaqDocuments,
  type FaqAnswers,
  faqFirst,
  filterFaqCandidates,
  fuse,
  hitOf,
  QUOTE_LIMIT,
  selectDirectAnswer,
} from './retrieval-rank.js';
import {
  ALL_KINDS,
  countPendingWikiIndex,
  keywordSearch,
  loadFaqData,
  loadParents,
  type SearchQuery,
  type SearchRow,
  type SearchScope,
  vectorSearchRows,
} from './retrieval-sql.js';

export { QUOTE_LIMIT };
export type SearchKnowledgeResult = KnowledgeSearchResult;

const DEFAULT_MIN_VECTOR_SCORE = 0.3;

export async function searchKnowledge(
  db: Database,
  baseId: string,
  query: SearchQuery,
  options: { secretKey: string; signal?: AbortSignal },
): Promise<SearchKnowledgeResult> {
  const startedAt = Date.now();
  const base = await repo.knowledge.getBase(db, baseId);
  if (!base) throw new AppError('NOT_FOUND', KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
  if (base.status !== 'active') throw new AppError('CONFLICT', KNOWLEDGE_BASE_DISABLED_MESSAGE);

  const imageProcessing = base.settings.imageProcessing;
  const scope: SearchScope = {
    baseId,
    query,
    imageProcessingEnabled: imageProcessing?.enabled === true,
    profileId: base.embeddingProfileId,
  };
  const warnings: KnowledgeSearchWarning[] = [];
  const segmented = segmentForSearch(query.q);
  const keyword = await keywordSearch(db, scope, segmented).catch((err: unknown) => {
    throw new AppError('INTERNAL_ERROR', '关键词检索失败', { cause: err });
  });

  let vector: SearchRow[] = [];
  let imageVector: SearchRow[] = [];
  let degraded = true;
  const profile = base.embeddingProfileId
    ? await repo.knowledge.getModelProfileWithSecret(db, base.embeddingProfileId)
    : null;
  if (profile?.enabled && profile.kind === 'embedding') {
    const embeddingProfile = {
      endpointUrl: profile.endpointUrl,
      model: profile.model,
      dimensions: KNOWLEDGE_EMBEDDING_DIMENSIONS,
      embeddingProtocol: profile.embeddingProtocol,
      imageInputEnabled: profile.imageInputEnabled,
      ...(profile.secretsEncrypted
        ? { apiKey: (await decryptSecrets(profile.secretsEncrypted, options.secretKey)).apiKey }
        : {}),
    };
    try {
      const [embedding] = await embedTexts(
        embeddingProfile,
        [segmented.length > 0 ? segmented : query.q],
        options.signal,
        'search_query',
      );
      if (embedding) {
        vector = await vectorSearchRows(
          db,
          scope,
          embedding,
          query.minVectorScore ?? DEFAULT_MIN_VECTOR_SCORE,
          sql`coalesce(c.metadata ->> 'imageRole', '') <> 'vector'`,
        );
        degraded = false;
        if (
          imageProcessing?.imageVectorEnabled === true &&
          imageProcessing.enabled &&
          supportsKnowledgeImageVectors({
            protocol: embeddingProfile.embeddingProtocol,
            model: embeddingProfile.model,
            supportsImageInput: embeddingProfile.imageInputEnabled,
          })
        ) {
          imageVector = await vectorSearchRows(
            db,
            scope,
            embedding,
            imageProcessing.imageVectorMinScore,
            sql`c.metadata ->> 'imageRole' = 'vector'`,
          ).catch(() => []);
        }
      }
    } catch {
      degraded = true;
    }
  }
  if (degraded) {
    warnings.push({
      code: 'embedding_unavailable',
      message: '向量检索不可用，结果仅来自关键词匹配',
    });
  }

  const fused = fuse([keyword, vector, imageVector]);
  const faq = await loadFaqData(db, [
    ...new Set(
      fused.filter(({ row }) => row.content_kind === 'faq').map(({ row }) => row.version_id),
    ),
  ]);
  const candidates = filterFaqCandidates(fused, faq, query.q, query.onlyRecommended === true);

  const selectedAnswers = new Map<string, string[]>();
  const answersOf: FaqAnswers = (versionId, data) => {
    const cached = selectedAnswers.get(versionId);
    if (cached) return cached;
    const picked = data.answers[randomInt(Math.max(data.answers.length, 1))];
    const chosen =
      answerStrategyOf(data) === 'random' && data.answers.length > 1 && picked !== undefined
        ? [picked]
        : data.answers;
    selectedAnswers.set(versionId, chosen);
    return chosen;
  };

  let ordered = candidates;
  let rerankScores: Map<string, number> | null = null;
  let rerankState: KnowledgeSearchDiagnostics['rerank'] = 'off';

  if (query.rerank && candidates.length > 0) {
    rerankState = 'unavailable';
    const rerankProfile = base.rerankProfileId
      ? await repo.knowledge.getModelProfileWithSecret(db, base.rerankProfileId)
      : null;
    if (rerankProfile?.enabled && rerankProfile.kind === 'rerank') {
      try {
        const apiKey = rerankProfile.secretsEncrypted
          ? (await decryptSecrets(rerankProfile.secretsEncrypted, options.secretKey)).apiKey
          : undefined;
        const scores = await rerankDocuments(
          {
            endpointUrl: rerankProfile.endpointUrl,
            model: rerankProfile.model,
            ...(apiKey ? { apiKey } : {}),
          },
          query.q,
          candidates.map(({ row }) => row.content),
          options.signal,
        );
        const scoresByChunk = new Map<string, number>(
          scores.map((entry) => {
            const candidate = candidates[entry.index];
            if (!candidate) throw new Error('rerank 返回了越界的候选索引');
            return [candidate.row.chunk_id, entry.score];
          }),
        );
        rerankScores = scoresByChunk;
        ordered = [...candidates].sort(
          (a, b) =>
            (scoresByChunk.get(b.row.chunk_id) ?? NaN) - (scoresByChunk.get(a.row.chunk_id) ?? NaN),
        );
        rerankState = 'applied';
      } catch {
        rerankScores = null;
        ordered = candidates;
        rerankState = 'unavailable';
      }
    }
    if (rerankState === 'unavailable') {
      warnings.push({ code: 'rerank_unavailable', message: '重排不可用，结果保留 RRF 融合顺序' });
    }
  }

  if ((query.kinds ?? ALL_KINDS).includes('wiki')) {
    const pending = await countPendingWikiIndex(db, baseId);
    if (pending > 0) {
      warnings.push({
        code: 'wiki_index_pending',
        message: `${pending} 个已发布 Wiki 页面的索引尚未追上线上版本，暂不参与检索`,
      });
    }
  }

  ordered = dedupeFaqDocuments(ordered);
  if (query.faqPriority === true) ordered = faqFirst(ordered);

  const limited = ordered.slice(0, query.limit);
  const parents = await loadParents(
    db,
    limited.map(({ row }) => row),
  );
  const hits = limited.map((c) =>
    hitOf(c, parents, faq, answersOf, rerankScores?.get(c.row.chunk_id) ?? null),
  );
  const directAnswer =
    query.faqPriority === true && !degraded
      ? selectDirectAnswer(hits, query.faqDirectAnswerThreshold ?? 0.9)
      : null;

  const result: SearchKnowledgeResult = { hits, degraded, warnings, directAnswer };
  if (query.diagnostics) {
    result.diagnostics = {
      paths: { keyword: keyword.length, vector: vector.length, imageVector: imageVector.length },
      fused: candidates.length,
      returned: hits.length,
      rerank: rerankState,
      elapsedMs: Date.now() - startedAt,
      candidates: ordered.map((c) => ({
        chunkId: c.row.chunk_id,
        scores: {
          keyword: c.keyword,
          vector: c.vector,
          rrf: c.rrf,
          rerank: rerankScores?.get(c.row.chunk_id) ?? null,
        },
      })),
    };
  }
  return result;
}
