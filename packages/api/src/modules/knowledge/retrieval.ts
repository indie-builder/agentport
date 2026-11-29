import { randomInt } from 'node:crypto';
import * as core from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import * as sp from '@agentport/shared';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { normalizeFaqQuestion } from './faq.js';

export const QUOTE_LIMIT = 1200;
const PER_PATH = 50;
const RRF_K = 60;
const FUSED = 30;
const DEFAULT_MIN_VECTOR_SCORE = 0.3;
const ALL_KINDS = ['document', 'faq', 'wiki'] as const;
const rk = repo.knowledge;

type SearchQuery = Pick<sp.KnowledgeSearchQuery, 'q' | 'folders' | 'tags' | 'limit' | 'rerank'> &
  Partial<sp.KnowledgeSearchQuery>;
type SearchScope = {
  baseId: string;
  query: SearchQuery;
  imageProcessingEnabled: boolean;
  profileId: string;
};
type BaseRow = NonNullable<Awaited<ReturnType<typeof rk.getBase>>>;

const zs = z.string();
const zsn = zs.nullable();
const zn = z.number().nullable();
const searchRowSchema = z.object({
  chunk_id: zs,
  document_id: zs,
  version_id: zs,
  heading: zsn,
  content: zs,
  page_from: zn,
  page_to: zn,
  title: zs,
  source_url: zsn,
  metadata: z.record(zs, z.unknown()),
  content_kind: zs,
  locator: sp.knowledgeLocatorSchema.nullable(),
  parent_ordinal: zn,
  wiki_page_id: zsn,
  wiki_version_id: zsn,
  rank: z.number(),
});
type SearchRow = z.infer<typeof searchRowSchema>;
type Candidate = { row: SearchRow; rrf: number; keyword: number | null; vector: number | null };

const sqlArr = (vals: readonly (string | number | null)[], cast: 'text' | 'int') =>
  sql`array[${sql.join(
    vals.map((v) => sql`${v}`),
    sql`, `,
  )}]::${sql.raw(cast)}[]`;

function folderTagFilter(alias: string, query: SearchQuery): SQL {
  const a = sql.raw(alias);
  const folders = query.folders.length
    ? sql`and ${a}.folder_id = any(${sqlArr(query.folders, 'text')})`
    : sql``;
  const tags = query.tags.length
    ? sql`and (select count(distinct t.name) from knowledge_document_tags dt join knowledge_tags t on t.id = dt.tag_id where dt.document_id = ${a}.id and t.name = any(${sqlArr(query.tags, 'text')})) = ${query.tags.length}`
    : sql``;
  return sql`${folders} ${tags}`;
}

function scopeFilter({ baseId, query, imageProcessingEnabled }: SearchScope): SQL {
  const wikiSrc =
    query.folders.length > 0 || query.tags.length > 0
      ? sql`and exists (select 1 from knowledge_wiki_sources wf join knowledge_documents df on df.id = wf.document_id where wf.page_id = d.metadata ->> 'wikiPageId' ${folderTagFilter('df', query)})`
      : sql``;
  const imgs = imageProcessingEnabled ? sql`` : sql`and c.metadata -> 'image' is null`;
  return sql`c.base_id = ${baseId} and c.enabled and d.current_version_id = c.version_id
    and ${rk.readableDocumentSql('d')} and d.content_kind = any(${sqlArr(query.kinds ?? ALL_KINDS, 'text')})
    and coalesce(c.index_role, 'leaf') = 'leaf' and (d.content_kind = 'wiki' or (1 = 1 ${folderTagFilter('d', query)}))
    and (d.content_kind <> 'wiki' or (exists (
      select 1 from knowledge_wiki_pages p where p.id = d.metadata ->> 'wikiPageId' and p.current_version_id = v.metadata ->> 'wikiVersionId' and ${rk.readableWikiPageSql('p', baseId)}
    ) ${wikiSrc})) ${imgs}`;
}

const cols = sql`c.id as chunk_id, c.document_id, c.version_id, c.heading, c.content, c.page_from, c.page_to, c.metadata, c.locator, c.parent_ordinal, d.title, d.source_url, d.content_kind, d.metadata ->> 'wikiPageId' as wiki_page_id, v.metadata ->> 'wikiVersionId' as wiki_version_id`;

async function queryChunks(
  db: Database,
  scope: SearchScope,
  rankExpr: SQL,
  whereExtra: SQL,
  orderExpr: SQL,
) {
  return z.array(searchRowSchema).parse(
    await db.execute<SearchRow>(sql`
      select ${cols}, ${rankExpr} as rank
      from knowledge_chunks c join knowledge_documents d on d.id = c.document_id join knowledge_document_versions v on v.id = c.version_id
      where ${scopeFilter(scope)} and ${whereExtra} order by ${orderExpr} limit ${PER_PATH}
    `),
  );
}

const vectorSearchRows = (
  db: Database,
  scope: SearchScope,
  vec: number[],
  minScore: number,
  roleClause: SQL,
) => {
  const lit = `[${vec.join(',')}]`;
  return queryChunks(
    db,
    scope,
    sql`1 - (c.embedding <=> ${lit}::vector)`,
    sql`v.embedding_profile_id = ${scope.profileId} and ${roleClause} and c.embedding is not null and 1 - (c.embedding <=> ${lit}::vector) >= ${minScore}`,
    sql`c.embedding <=> ${lit}::vector`,
  );
};

async function loadFaqData(db: Database, versionIds: string[]) {
  if (!versionIds.length) return new Map<string, sp.KnowledgeFaq>();
  const res = await db.execute<{ id: string; faq: sp.KnowledgeFaq | null }>(
    sql`select id, faq from knowledge_document_versions where id = any(${sqlArr(versionIds, 'text')})`,
  );
  return new Map(res.flatMap((r) => (r.faq === null ? [] : [[r.id, r.faq] as const])));
}

async function loadParents(db: Database, hits: SearchRow[]) {
  const wanted = hits.filter((r) => r.parent_ordinal !== null && r.content_kind !== 'faq');
  if (!wanted.length) return new Map<string, string>();
  const verIds = [...new Set(wanted.map((r) => r.version_id))];
  const ordIds = [...new Set(wanted.map((r) => r.parent_ordinal))];
  const res = await db.execute<{ version_id: string; parent_ordinal: number; content: string }>(sql`
    select c.version_id, c.parent_ordinal, c.content from knowledge_chunks c
    where c.version_id = any(${sqlArr(verIds, 'text')})
      and c.parent_ordinal = any(${sqlArr(ordIds, 'int')})
      and c.enabled and coalesce(c.index_role, 'leaf') = 'leaf'
    order by c.version_id, c.parent_ordinal, c.ordinal, c.id
  `);
  const contexts = new Map<string, string>();
  for (const r of res) {
    const k = `${r.version_id}:${r.parent_ordinal}`;
    const cur = contexts.get(k);
    contexts.set(k, cur === undefined ? r.content : `${cur}\n\n${r.content}`);
  }
  return contexts;
}

const answerStrategyOf = (data: sp.KnowledgeFaq): 'all' | 'random' =>
  data.answerStrategy === 'random' ? 'random' : 'all';

function fuse(paths: SearchRow[][]): Candidate[] {
  const merged = new Map<string, Candidate>();
  paths.forEach((rows, pi) => {
    rows.forEach((row, idx) => {
      const cur = merged.get(row.chunk_id) ?? { row, rrf: 0, keyword: null, vector: null };
      cur.rrf += 1 / (RRF_K + idx + 1);
      if (pi === 0) cur.keyword = Number(row.rank);
      else cur.vector = Math.max(cur.vector ?? Number.NEGATIVE_INFINITY, Number(row.rank));
      merged.set(row.chunk_id, cur);
    });
  });
  return [...merged.values()].sort((a, b) => b.rrf - a.rrf).slice(0, FUSED);
}

function filterFaqCandidates(
  candidates: Candidate[],
  faq: Map<string, sp.KnowledgeFaq>,
  queryText: string,
  onlyRec: boolean,
) {
  if (!faq.size) return candidates;
  const neg = new Map(
    [...faq].map(([id, d]) => [
      id,
      new Set(d.negativeQuestions.map(normalizeFaqQuestion).filter(Boolean)),
    ]),
  );
  const qKey = normalizeFaqQuestion(queryText);
  return candidates.filter(({ row }) => {
    if (row.content_kind !== 'faq') return true;
    const blocked = neg.get(row.version_id);
    if (blocked?.size && qKey && blocked.has(qKey)) return false;
    return !(onlyRec && faq.get(row.version_id)?.isRecommended === false);
  });
}

function hitOf(
  c: Candidate,
  parents: Map<string, string>,
  faq: Map<string, sp.KnowledgeFaq>,
  answersOf: (versionId: string, data: sp.KnowledgeFaq) => string[],
  rerank: number | null,
): sp.KnowledgeSearchHit {
  const { row } = c;
  const isWiki = row.content_kind === 'wiki';
  const target: sp.KnowledgeTarget = isWiki
    ? { kind: 'wiki', id: row.wiki_page_id ?? row.document_id }
    : { kind: row.content_kind === 'faq' ? 'faq' : 'document', id: row.document_id };
  const targetVersionId = isWiki ? (row.wiki_version_id ?? row.version_id) : row.version_id;
  const faqData = row.content_kind === 'faq' ? faq.get(row.version_id) : undefined;
  let quote = Array.from(row.content).slice(0, QUOTE_LIMIT).join('');
  if (faqData) {
    const [first] = answersOf(row.version_id, faqData);
    const body = first ? `${faqData.question}\n\n${first}` : faqData.question;
    const marker =
      answerStrategyOf(faqData) === 'all' && faqData.answers.length > 1
        ? `\n（共 ${faqData.answers.length} 个答案）`
        : '';
    quote = Array.from(`${body}${marker}`).slice(0, QUOTE_LIMIT).join('');
  }
  const imgParsed = sp.knowledgeImageChunkMetadataSchema.safeParse(row.metadata);
  const faqBlock = faqData
    ? {
        answers: answersOf(row.version_id, faqData),
        answerStrategy: answerStrategyOf(faqData),
        isRecommended: faqData.isRecommended !== false,
        matchedQuestion:
          typeof row.metadata.matchedQuestion === 'string'
            ? row.metadata.matchedQuestion
            : row.content,
        questionKind:
          row.metadata.questionKind === 'similar' ? ('similar' as const) : ('standard' as const),
      }
    : null;
  const parentContent = faqData
    ? answersOf(row.version_id, faqData).join('\n\n')
    : row.parent_ordinal === null
      ? null
      : (parents.get(`${row.version_id}:${row.parent_ordinal}`) ?? null);
  return {
    chunkId: row.chunk_id,
    documentId: row.document_id,
    versionId: row.version_id,
    title: row.title,
    heading: row.heading,
    quote,
    pageFrom: row.page_from,
    pageTo: row.page_to,
    sourceUrl: row.source_url,
    score: rerank ?? c.rrf,
    scoreKind: rerank === null ? 'rrf' : 'rerank',
    image: imgParsed.success ? imgParsed.data.image : null,
    target,
    targetVersionId,
    locator: row.locator,
    parentContent,
    scores: { keyword: c.keyword, vector: c.vector, rrf: c.rrf, rerank },
    faq: faqBlock,
  };
}

const decryptKey = async (encrypted: string | null, secretKey: string) =>
  encrypted ? (await core.decryptSecrets(encrypted, secretKey)).apiKey : undefined;

async function runVectorPaths(
  db: Database,
  base: BaseRow,
  scope: SearchScope,
  queryText: string,
  segmented: string,
  minVectorScore: number | undefined,
  options: { secretKey: string; signal?: AbortSignal },
) {
  let vector: SearchRow[] = [];
  let imageVector: SearchRow[] = [];
  const profile = base.embeddingProfileId
    ? await rk.getModelProfileWithSecret(db, base.embeddingProfileId)
    : null;
  if (!profile?.enabled || profile.kind !== 'embedding')
    return { vector, imageVector, degraded: true };
  const apiKey = await decryptKey(profile.secretsEncrypted, options.secretKey);
  const embProfile = {
    endpointUrl: profile.endpointUrl,
    model: profile.model,
    dimensions: sp.KNOWLEDGE_EMBEDDING_DIMENSIONS,
    embeddingProtocol: profile.embeddingProtocol,
    imageInputEnabled: profile.imageInputEnabled,
    ...(apiKey ? { apiKey } : {}),
  };
  try {
    const qInput = [segmented.length > 0 ? segmented : queryText];
    const [emb] = await core.embedTexts(embProfile, qInput, options.signal, 'search_query');
    if (!emb) return { vector, imageVector, degraded: true };
    const vecClause = sql`coalesce(c.metadata ->> 'imageRole', '') <> 'vector'`;
    vector = await vectorSearchRows(
      db,
      scope,
      emb,
      minVectorScore ?? DEFAULT_MIN_VECTOR_SCORE,
      vecClause,
    );
    const imgProc = base.settings.imageProcessing;
    const canImgVec = sp.supportsKnowledgeImageVectors({
      protocol: embProfile.embeddingProtocol,
      model: embProfile.model,
      supportsImageInput: embProfile.imageInputEnabled,
    });
    if (imgProc?.imageVectorEnabled === true && imgProc.enabled && canImgVec)
      imageVector = await vectorSearchRows(
        db,
        scope,
        emb,
        imgProc.imageVectorMinScore,
        sql`c.metadata ->> 'imageRole' = 'vector'`,
      ).catch(() => []);
    return { vector, imageVector, degraded: false };
  } catch {
    return { vector: [], imageVector: [], degraded: true };
  }
}

async function runRerank(
  db: Database,
  base: BaseRow,
  candidates: Candidate[],
  queryText: string,
  options: { secretKey: string; signal?: AbortSignal },
) {
  const rp = base.rerankProfileId
    ? await rk.getModelProfileWithSecret(db, base.rerankProfileId)
    : null;
  if (!rp?.enabled || rp.kind !== 'rerank')
    return { ordered: candidates, rerankScores: null, rerankState: 'unavailable' as const };
  try {
    const apiKey = await decryptKey(rp.secretsEncrypted, options.secretKey);
    const prof = { endpointUrl: rp.endpointUrl, model: rp.model, ...(apiKey ? { apiKey } : {}) };
    const scores = await core.rerankDocuments(
      prof,
      queryText,
      candidates.map(({ row }) => row.content),
      options.signal,
    );
    const byChunk = new Map(
      scores.map((e) => {
        const c = candidates[e.index];
        if (!c) throw new Error('rerank 返回了越界的候选索引');
        return [c.row.chunk_id, e.score] as const;
      }),
    );
    const ordered = [...candidates].sort(
      (a, b) => (byChunk.get(b.row.chunk_id) ?? NaN) - (byChunk.get(a.row.chunk_id) ?? NaN),
    );
    return { ordered, rerankScores: byChunk, rerankState: 'applied' as const };
  } catch {
    return { ordered: candidates, rerankScores: null, rerankState: 'unavailable' as const };
  }
}

export async function searchKnowledge(
  db: Database,
  baseId: string,
  query: SearchQuery,
  options: { secretKey: string; signal?: AbortSignal },
): Promise<sp.KnowledgeSearchResult> {
  const startedAt = Date.now();
  const base = await rk.getBase(db, baseId);
  if (!base) core.fail('NOT_FOUND', core.KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
  if (base.status !== 'active') core.fail('CONFLICT', core.KNOWLEDGE_BASE_DISABLED_MESSAGE);

  const scope: SearchScope = {
    baseId,
    query,
    imageProcessingEnabled: base.settings.imageProcessing?.enabled === true,
    profileId: base.embeddingProfileId,
  };
  const warnings: sp.KnowledgeSearchWarning[] = [];
  const segmented = core.segmentForSearch(query.q);
  const keyword = !segmented
    ? []
    : await queryChunks(
        db,
        scope,
        sql`ts_rank_cd(c.search_vector, plainto_tsquery('simple', ${segmented}))`,
        sql`coalesce(c.metadata ->> 'imageRole', '') <> 'vector' and c.search_vector @@ plainto_tsquery('simple', ${segmented})`,
        sql`rank desc, c.id`,
      ).catch((err: unknown) => {
        throw new core.AppError('INTERNAL_ERROR', '关键词检索失败', { cause: err });
      });
  const { vector, imageVector, degraded } = await runVectorPaths(
    db,
    base,
    scope,
    query.q,
    segmented,
    query.minVectorScore,
    options,
  );
  if (degraded)
    warnings.push({
      code: 'embedding_unavailable',
      message: '向量检索不可用，结果仅来自关键词匹配',
    });

  const fused = fuse([keyword, vector, imageVector]);
  const faqIds = [
    ...new Set(
      fused.filter(({ row }) => row.content_kind === 'faq').map(({ row }) => row.version_id),
    ),
  ];
  const faq = await loadFaqData(db, faqIds);
  const candidates = filterFaqCandidates(fused, faq, query.q, query.onlyRecommended === true);

  const selectedAnswers = new Map<string, string[]>();
  const answersOf = (versionId: string, data: sp.KnowledgeFaq) => {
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
  let rerankState: sp.KnowledgeSearchDiagnostics['rerank'] = 'off';
  if (query.rerank && candidates.length > 0) {
    ({ ordered, rerankScores, rerankState } = await runRerank(
      db,
      base,
      candidates,
      query.q,
      options,
    ));
    if (rerankState === 'unavailable')
      warnings.push({ code: 'rerank_unavailable', message: '重排不可用，结果保留 RRF 融合顺序' });
  }

  if ((query.kinds ?? ALL_KINDS).includes('wiki')) {
    const [{ count: pending } = { count: 0 }] = await db.execute<{ count: number }>(sql`
      select count(*)::int as count from knowledge_wiki_pages p where p.base_id = ${baseId} and p.status = 'published'
        and not exists (
          select 1 from knowledge_documents d join knowledge_document_versions v on v.id = d.current_version_id
          where d.base_id = p.base_id and d.content_kind = 'wiki' and d.status = 'ready' and d.metadata ->> 'wikiPageId' = p.id and v.metadata ->> 'wikiVersionId' = p.current_version_id
        )
    `);
    if (pending > 0)
      warnings.push({
        code: 'wiki_index_pending',
        message: `${pending} 个已发布 Wiki 页面的索引尚未追上线上版本，暂不参与检索`,
      });
  }

  const seenFaqDocs = new Set<string>();
  ordered = ordered.filter(
    ({ row }) =>
      row.content_kind !== 'faq' ||
      (!seenFaqDocs.has(row.document_id) && Boolean(seenFaqDocs.add(row.document_id))),
  );
  if (query.faqPriority === true) {
    const faqs = ordered.filter(({ row }) => row.content_kind === 'faq');
    if (faqs.length > 0 && faqs.length < ordered.length)
      ordered = [...faqs, ...ordered.filter(({ row }) => row.content_kind !== 'faq')];
  }

  const limited = ordered.slice(0, query.limit);
  const parents = await loadParents(
    db,
    limited.map(({ row }) => row),
  );
  const hits = limited.map((c) =>
    hitOf(c, parents, faq, answersOf, rerankScores?.get(c.row.chunk_id) ?? null),
  );
  let directAnswer: sp.KnowledgeSearchResult['directAnswer'] = null;
  if (query.faqPriority === true && !degraded) {
    const threshold = query.faqDirectAnswerThreshold ?? 0.9;
    for (const h of hits) {
      const cos = h.scores.vector;
      if (h.target.kind !== 'faq' || !h.faq || cos === null || cos < threshold) continue;
      if (
        !directAnswer ||
        cos > directAnswer.vectorScore ||
        (cos === directAnswer.vectorScore && h.target.id < directAnswer.target.id)
      )
        directAnswer = {
          target: h.target,
          versionId: h.targetVersionId,
          answers: h.faq.answers,
          vectorScore: cos,
        };
    }
  }

  const result: sp.KnowledgeSearchResult = { hits, degraded, warnings, directAnswer };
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
