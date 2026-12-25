import { randomInt } from 'node:crypto';

import * as C from '@agentport/core';
import { type Database, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, desc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';

import type { RequestContext as Ctx } from '../../http/context.js';
import type { BaseRow } from './common.js';
import { normalizeFaqQuestion } from './faq-io.js';

export const QUOTE_LIMIT = 1200;
const ALL_KINDS = ['document', 'faq', 'wiki'] as const;
const DEFAULT_RRF_K = 60;
const MULTI_BASE_MAX_BASES = 20;
const MULTI_BASE_CONCURRENCY = 6;
const K = repo.knowledge;

export type SearchQueryInput = {
  q: string;
  kinds?: readonly (typeof ALL_KINDS)[number][] | undefined;
  folders?: string[] | undefined;
  tags?: string[] | undefined;
  limit?: number | undefined;
  rerank?: boolean | undefined;
  rrfK?: number | undefined;
  minVectorScore?: number | undefined;
  diagnostics?: boolean | undefined;
  onlyRecommended?: boolean | undefined;
  faqPriority?: boolean | undefined;
  faqDirectAnswerThreshold?: number | undefined;
  imageVectorMinScore?: number | undefined;
};

export type ResolvedSearchQuery = {
  q: string;
  kinds: readonly (typeof ALL_KINDS)[number][];
  folders: string[];
  tags: string[];
  limit: number;
  rerank: boolean;
  rrfK: number;
  minVectorScore: number;
  diagnostics: boolean;
  onlyRecommended: boolean;
  faqPriority: boolean;
  faqDirectAnswerThreshold: number;
  imageVectorMinScore: number;
};

export function resolveRetrievalQuery(
  query: SearchQueryInput,
  settings: Pick<S.KnowledgeBaseSettings, 'retrievalDefaults' | 'imageProcessing'>,
): ResolvedSearchQuery {
  const d = settings.retrievalDefaults;
  return {
    q: query.q,
    kinds: query.kinds ?? d?.kinds ?? ALL_KINDS,
    folders: query.folders ?? [],
    tags: query.tags ?? [],
    limit: query.limit ?? d?.topK ?? 10,
    rerank: query.rerank ?? d?.rerank ?? true,
    rrfK: query.rrfK ?? d?.rrfK ?? DEFAULT_RRF_K,
    minVectorScore: query.minVectorScore ?? d?.minVectorScore ?? 0.3,
    diagnostics: query.diagnostics ?? false,
    onlyRecommended: query.onlyRecommended ?? d?.onlyRecommended ?? false,
    faqPriority: query.faqPriority ?? d?.faqPriority ?? false,
    faqDirectAnswerThreshold: query.faqDirectAnswerThreshold ?? d?.faqDirectAnswerThreshold ?? 0.9,
    imageVectorMinScore:
      query.imageVectorMinScore ?? d?.imageVectorMinScore ?? settings.imageProcessing?.imageVectorMinScore ?? 0.3,
  };
}

type Scope = { baseId: string; query: ResolvedSearchQuery; imgOn: boolean; profileId: string };

const [str, num] = [z.string(), z.number()];
const [strN, numN] = [str.nullable(), num.nullable()];
const rowSchema = z.object({
  chunk_id: str,
  document_id: str,
  version_id: str,
  heading: strN,
  content: str,
  page_from: numN,
  page_to: numN,
  title: str,
  source_url: strN,
  metadata: z.record(str, z.unknown()),
  content_kind: str,
  locator: S.knowledgeLocatorSchema.nullable(),
  parent_ordinal: numN,
  wiki_page_id: strN,
  wiki_version_id: strN,
  rank: num,
});
type Row = z.infer<typeof rowSchema>;
type Cand = { row: Row; rrf: number; keyword: number | null; vector: number | null };

const pgArr = (vs: readonly (string | number | null)[], type: 'text' | 'int') =>
  sql`array[${sql.join(
    vs.map((v) => sql`${v}`),
    sql`, `,
  )}]::${sql.raw(type)}[]`;

function folderTagSql(alias: string, q: ResolvedSearchQuery): SQL {
  const a = sql.raw(alias);
  const f = q.folders.length ? sql`and ${a}.folder_id = any(${pgArr(q.folders, 'text')})` : sql``;
  const t = q.tags.length
    ? sql`and (select count(distinct t.name) from knowledge_document_tags dt join knowledge_tags t on t.id = dt.tag_id where dt.document_id = ${a}.id and t.name = any(${pgArr(q.tags, 'text')})) = ${q.tags.length}`
    : sql``;
  return sql`${f} ${t}`;
}

function scopeSql(s: Scope): SQL {
  const { baseId, query: q } = s;
  const wf =
    q.folders.length || q.tags.length
      ? sql`and exists (select 1 from knowledge_wiki_sources wf join knowledge_documents df on df.id = wf.document_id where wf.page_id = d.metadata ->> 'wikiPageId' ${folderTagSql('df', q)})`
      : sql``;
  const wr = sql`exists (select 1 from knowledge_wiki_pages p where p.id = d.metadata ->> 'wikiPageId' and p.current_version_id = v.metadata ->> 'wikiVersionId' and ${K.readableWikiPageSql('p', baseId)})`;
  return sql`c.base_id = ${baseId} and c.enabled and c.is_current_version and d.current_version_id = c.version_id
    and ${K.readableDocumentSql('d')} and d.content_kind = any(${pgArr(q.kinds ?? ALL_KINDS, 'text')})
    and c.index_role = 'leaf' and (d.content_kind = 'wiki' or (1 = 1 ${folderTagSql('d', q)}))
    and (d.content_kind <> 'wiki' or (${wr} ${wf})) ${s.imgOn ? sql`` : sql`and c.metadata -> 'image' is null`}`;
}

const COLS = sql`c.id as chunk_id, c.document_id, c.version_id, c.heading, c.content, c.page_from, c.page_to, c.metadata, c.locator, c.parent_ordinal, d.title, d.source_url, d.content_kind, d.metadata ->> 'wikiPageId' as wiki_page_id, v.metadata ->> 'wikiVersionId' as wiki_version_id`;
const JOIN = sql`from knowledge_chunks c join knowledge_documents d on d.id = c.document_id join knowledge_document_versions v on v.id = c.version_id`;

const VEC_DIM = sql.raw(String(S.KNOWLEDGE_EMBEDDING_DIMENSIONS));

async function vecRows(db: Database, s: Scope, vec: number[], min: number, role: SQL) {
  const lit = `[${vec.join(',')}]`;
  const rows = await db.transaction(async (tx) => {
    await tx.execute(sql`set local hnsw.iterative_scan = 'relaxed_order'`);
    // PG underestimates join+jsonb selectivity and picks Seq Scan over HNSW; bias planner to HNSW+PK Nested Loop.
    await tx.execute(sql`set local enable_seqscan = off`);
    return tx.execute(sql`
      with coarse as materialized (
        select ${COLS}, (c.embedding <=> ${lit}::halfvec(${VEC_DIM})) as dist ${JOIN}
        where ${scopeSql(s)} and v.embedding_profile_id = ${s.profileId} and ${role}
          and c.embedding is not null
        order by binary_quantize(c.embedding)::bit(${VEC_DIM}) <~> binary_quantize(${lit}::halfvec(${VEC_DIM}))::bit(${VEC_DIM})
        limit 200
      )
      select chunk_id, document_id, version_id, heading, content, page_from, page_to, metadata, locator,
             parent_ordinal, title, source_url, content_kind, wiki_page_id, wiki_version_id, 1 - dist as rank
      from coarse
      where dist <= ${1 - min}
      order by dist, chunk_id
      limit 50`);
  });
  return z.array(rowSchema).parse(rows);
}

type LoadedProfile = Awaited<ReturnType<typeof loadProfile>>;

type SearchPreloaded = {
  base?: BaseRow;
  seg?: string;
  embeddingProfile?: LoadedProfile;
  rerankProfile?: LoadedProfile;
  queryVector?: number[] | null;
  wikiPendingCount?: number;
};

async function loadProfile(db: Database, id: string | null, kind: 'embedding' | 'rerank', secretKey: string) {
  const p = id ? await K.getModelProfileWithSecret(db, id) : null;
  if (!p?.enabled || p.kind !== kind) return null;
  const apiKey = p.secretsEncrypted ? (await C.decryptSecrets(p.secretsEncrypted, secretKey)).apiKey : undefined;
  return { ...p, ...(apiKey && { apiKey }) };
}

const strat = (d: S.KnowledgeFaq) => (d.answerStrategy === 'random' ? 'random' : 'all');

const WIKI_PENDING_CACHE_TTL_MS = 10_000;
const WIKI_PENDING_CACHE_MAX = 512;
const wikiPendingCaches = new WeakMap<Database, C.LRUCache<string, number>>();

function pendingWikiCacheFor(db: Database): C.LRUCache<string, number> {
  let cache = wikiPendingCaches.get(db);
  if (!cache) {
    cache = new C.LRUCache<string, number>({ max: WIKI_PENDING_CACHE_MAX, ttl: WIKI_PENDING_CACHE_TTL_MS });
    wikiPendingCaches.set(db, cache);
  }
  return cache;
}

export function invalidatePendingWikiCount(db: Database, baseId: string): void {
  wikiPendingCaches.get(db)?.delete(baseId);
}

async function countPendingWikiPages(db: Database, baseId: string): Promise<number> {
  const cache = pendingWikiCacheFor(db);
  const cached = cache.get(baseId);
  if (cached !== undefined) return cached;
  const [pRow] = await db.execute<{ count: number }>(sql`
    select count(*)::int as count from knowledge_wiki_pages p where p.base_id = ${baseId} and p.status = 'published'
      and not exists (select 1 from knowledge_documents d join knowledge_document_versions v on v.id = d.current_version_id
        where d.base_id = p.base_id and d.content_kind = 'wiki' and d.status = 'ready'
          and d.metadata ->> 'wikiPageId' = p.id and v.metadata ->> 'wikiVersionId' = p.current_version_id)`);
  const count = pRow?.count ?? 0;
  cache.set(baseId, count);
  return count;
}

export async function searchKnowledge(
  db: Database,
  baseId: string,
  rawQuery: SearchQueryInput,
  opts: { secretKey: string; signal?: AbortSignal },
  pre?: SearchPreloaded,
): Promise<S.KnowledgeSearchResult> {
  const t0 = Date.now();
  const base = pre?.base ?? (await K.getBase(db, baseId)) ?? C.fail('NOT_FOUND', C.KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
  if (base.status !== 'active') C.fail('CONFLICT', C.KNOWLEDGE_BASE_DISABLED_MESSAGE);

  const query = resolveRetrievalQuery(rawQuery, base.settings);
  const imgP = base.settings.imageProcessing;
  const scope: Scope = { baseId, query, imgOn: imgP?.enabled === true, profileId: base.embeddingProfileId };
  const [warnings, seg] = [[] as S.KnowledgeSearchWarning[], pre?.seg ?? C.segmentForSearch(query.q)];
  const [keyword, prof] = await Promise.all([
    seg
      ? db
          .execute(
            sql`select ${COLS}, ts_rank_cd(c.search_vector, tsq.q) as rank ${JOIN}
            cross join lateral (select plainto_tsquery('simple', ${seg}) as q) tsq
            where ${scopeSql(scope)} and coalesce(c.metadata ->> 'imageRole', '') <> 'vector'
              and c.search_vector @@ tsq.q order by rank desc, c.id limit 50`,
          )
          .then((r) => z.array(rowSchema).parse(r))
          .catch((cause) => C.fail('INTERNAL_ERROR', '关键词检索失败', { cause }))
      : Promise.resolve([] as Row[]),
    pre && 'embeddingProfile' in pre
      ? Promise.resolve(pre.embeddingProfile ?? null)
      : loadProfile(db, base.embeddingProfileId, 'embedding', opts.secretKey),
  ]);

  let [vector, imageVector, degraded]: [Row[], Row[], boolean] = [[], [], true];
  if (prof) {
    try {
      const vec =
        pre && 'queryVector' in pre
          ? (pre.queryVector ?? undefined)
          : (
              await C.embedTexts(
                { ...prof, dimensions: S.KNOWLEDGE_EMBEDDING_DIMENSIONS },
                [seg || query.q],
                opts.signal,
                'search_query',
              )
            )[0];
      if (vec) {
        const imgVecOn =
          imgP?.imageVectorEnabled &&
          imgP.enabled &&
          S.supportsKnowledgeImageVectors({
            protocol: prof.embeddingProtocol,
            model: prof.model,
            supportsImageInput: prof.imageInputEnabled,
          });
        [vector, imageVector] = await Promise.all([
          vecRows(db, scope, vec, query.minVectorScore, sql`coalesce(c.metadata ->> 'imageRole', '') <> 'vector'`),
          imgVecOn
            ? vecRows(db, scope, vec, query.imageVectorMinScore, sql`c.metadata ->> 'imageRole' = 'vector'`).catch(
                () => [] as Row[],
              )
            : Promise.resolve([] as Row[]),
        ]);
        degraded = false;
      }
    } catch {
      degraded = true;
    }
  }
  if (degraded) warnings.push({ code: 'embedding_unavailable', message: '向量检索不可用，结果仅来自关键词匹配' });

  const merged = new Map<string, Cand>();
  [keyword, vector, imageVector].forEach((rows, pIdx) =>
    rows.forEach((row, idx) => {
      const cur = merged.get(row.chunk_id) ?? { row, rrf: 0, keyword: null, vector: null };
      cur.rrf += 1 / (query.rrfK + 1 + idx);
      if (pIdx === 0) cur.keyword = Number(row.rank);
      else cur.vector = Math.max(cur.vector ?? Number.NEGATIVE_INFINITY, Number(row.rank));
      merged.set(row.chunk_id, cur);
    }),
  );
  const fused = [...merged.values()].sort((a, b) => b.rrf - a.rrf).slice(0, 30);

  const faqVerIds = [
    ...new Set(fused.filter(({ row }) => row.content_kind === 'faq').map(({ row }) => row.version_id)),
  ];
  const faq = new Map<string, S.KnowledgeFaq>(
    faqVerIds.length
      ? (
          await db.execute<{ id: string; faq: S.KnowledgeFaq | null }>(
            sql`select id, faq from knowledge_document_versions where id = any(${pgArr(faqVerIds, 'text')})`,
          )
        ).flatMap((r) => (r.faq ? [[r.id, r.faq] as const] : []))
      : [],
  );
  let cands = fused;
  if (faq.size) {
    const negs = new Map(
      [...faq].map(([id, d]) => [id, new Set(d.negativeQuestions.map(normalizeFaqQuestion).filter(Boolean))]),
    );
    const hasNegs = [...negs.values()].some((s) => s.size > 0);
    const qKey = hasNegs ? normalizeFaqQuestion(query.q) : '';
    cands = fused.filter(({ row }) => {
      if (row.content_kind !== 'faq') return true;
      const b = negs.get(row.version_id);
      return (
        !(b?.size && qKey && b.has(qKey)) &&
        !(query.onlyRecommended && faq.get(row.version_id)?.isRecommended === false)
      );
    });
  }

  const pickedAns = new Map<string, string[]>();
  const ansOf = (vId: string, d: S.KnowledgeFaq) => {
    let chosen = pickedAns.get(vId);
    if (!chosen) {
      const p = d.answers[randomInt(Math.max(d.answers.length, 1))];
      chosen = strat(d) === 'random' && d.answers.length > 1 && p !== undefined ? [p] : d.answers;
      pickedAns.set(vId, chosen);
    }
    return chosen;
  };

  let ordered = cands;
  let rerankScores: Map<string, number> | null = null;
  let rerankState: S.KnowledgeSearchDiagnostics['rerank'] = 'off';
  if (query.rerank && cands.length) {
    rerankState = 'unavailable';
    const rp =
      pre && 'rerankProfile' in pre
        ? (pre.rerankProfile ?? null)
        : await loadProfile(db, base.rerankProfileId, 'rerank', opts.secretKey);
    if (rp) {
      try {
        const scores = await C.rerankDocuments(
          rp,
          query.q,
          cands.map(({ row }) => row.content),
          opts.signal,
        );
        const byChunk = new Map<string, number>(
          scores.map((e) => [
            cands[e.index]?.row.chunk_id ??
              (() => {
                throw new Error('rerank 返回了越界的候选索引');
              })(),
            e.score,
          ]),
        );
        rerankScores = byChunk;
        ordered = [...cands].sort(
          (a, b) => (byChunk.get(b.row.chunk_id) ?? NaN) - (byChunk.get(a.row.chunk_id) ?? NaN),
        );
        rerankState = 'applied';
      } catch {
        [rerankScores, ordered, rerankState] = [null, cands, 'unavailable'];
      }
    }
    if (rerankState === 'unavailable')
      warnings.push({ code: 'rerank_unavailable', message: '重排不可用，结果保留 RRF 融合顺序' });
  }

  if ((query.kinds ?? ALL_KINDS).includes('wiki')) {
    const pendingCount =
      pre?.wikiPendingCount !== undefined ? pre.wikiPendingCount : await countPendingWikiPages(db, baseId);
    if (pendingCount)
      warnings.push({
        code: 'wiki_index_pending',
        message: `${pendingCount} 个已发布 Wiki 页面的索引尚未追上线上版本，暂不参与检索`,
      });
  }

  const seenFaq = new Set<string>();
  ordered = ordered.filter(
    ({ row }) => row.content_kind !== 'faq' || (!seenFaq.has(row.document_id) && Boolean(seenFaq.add(row.document_id))),
  );
  if (query.faqPriority) {
    const faqs = ordered.filter(({ row }) => row.content_kind === 'faq');
    if (faqs.length && faqs.length < ordered.length)
      ordered = [...faqs, ...ordered.filter(({ row }) => row.content_kind !== 'faq')];
  }

  const [limited, parents] = [ordered.slice(0, query.limit), new Map<string, string>()];
  const wanted = limited.map(({ row }) => row).filter((r) => r.parent_ordinal !== null && r.content_kind !== 'faq');
  if (wanted.length) {
    const pRows = await db.execute<{ version_id: string; parent_ordinal: number; content: string }>(sql`
      select c.version_id, c.parent_ordinal, c.content from knowledge_chunks c
      where c.version_id = any(${pgArr([...new Set(wanted.map((r) => r.version_id))], 'text')})
        and c.parent_ordinal = any(${pgArr([...new Set(wanted.map((r) => r.parent_ordinal))], 'int')})
        and c.enabled and c.index_role = 'leaf' order by c.version_id, c.parent_ordinal, c.ordinal, c.id`);
    for (const r of pRows) {
      const k = `${r.version_id}:${r.parent_ordinal}`;
      parents.set(k, parents.has(k) ? `${parents.get(k)}\n\n${r.content}` : r.content);
    }
  }

  const hits: S.KnowledgeSearchHit[] = limited.map((c) => {
    const { row } = c;
    const rScore = rerankScores?.get(row.chunk_id) ?? null;
    const target: S.KnowledgeTarget =
      row.content_kind === 'wiki'
        ? { kind: 'wiki', id: row.wiki_page_id ?? row.document_id }
        : { kind: row.content_kind === 'faq' ? 'faq' : 'document', id: row.document_id };
    const fd = row.content_kind === 'faq' ? faq.get(row.version_id) : undefined;
    const imgP = S.knowledgeImageChunkMetadataSchema.safeParse(row.metadata);
    const ans = fd ? ansOf(row.version_id, fd) : [];
    const quoteText = fd
      ? `${ans[0] ? `${fd.question}\n\n${ans[0]}` : fd.question}${strat(fd) === 'all' && fd.answers.length > 1 ? `\n（共 ${fd.answers.length} 个答案）` : ''}`
      : row.content;
    return {
      chunkId: row.chunk_id,
      documentId: row.document_id,
      versionId: row.version_id,
      title: row.title,
      heading: row.heading,
      quote: Array.from(quoteText).slice(0, QUOTE_LIMIT).join(''),
      pageFrom: row.page_from,
      pageTo: row.page_to,
      sourceUrl: row.source_url,
      score: rScore ?? c.rrf,
      scoreKind: rScore === null ? 'rrf' : 'rerank',
      image: imgP.success ? imgP.data.image : null,
      target,
      targetVersionId: row.content_kind === 'wiki' ? (row.wiki_version_id ?? row.version_id) : row.version_id,
      locator: row.locator,
      parentContent: fd
        ? ans.join('\n\n')
        : row.parent_ordinal === null
          ? null
          : (parents.get(`${row.version_id}:${row.parent_ordinal}`) ?? null),
      scores: { keyword: c.keyword, vector: c.vector, rrf: c.rrf, rerank: rScore },
      faq: fd
        ? {
            answers: ans,
            answerStrategy: strat(fd),
            isRecommended: fd.isRecommended !== false,
            matchedQuestion:
              typeof row.metadata.matchedQuestion === 'string' ? row.metadata.matchedQuestion : row.content,
            questionKind: row.metadata.questionKind === 'similar' ? 'similar' : 'standard',
          }
        : null,
    };
  });

  let directAnswer: S.KnowledgeSearchDirectAnswer | null = null;
  if (query.faqPriority && !degraded) {
    const th = query.faqDirectAnswerThreshold ?? 0.9;
    for (const h of hits) {
      if (h.target.kind !== 'faq' || !h.faq || h.scores.vector === null || h.scores.vector < th) continue;
      if (
        !directAnswer ||
        h.scores.vector > directAnswer.vectorScore ||
        (h.scores.vector === directAnswer.vectorScore && h.target.id < directAnswer.target.id)
      )
        directAnswer = {
          target: h.target,
          versionId: h.targetVersionId,
          answers: h.faq.answers,
          vectorScore: h.scores.vector,
        };
    }
  }
  const result: S.KnowledgeSearchResult = { hits, degraded, warnings, directAnswer };
  if (query.diagnostics) {
    result.diagnostics = {
      paths: { keyword: keyword.length, vector: vector.length, imageVector: imageVector.length },
      fused: cands.length,
      returned: hits.length,
      rerank: rerankState,
      elapsedMs: Date.now() - t0,
      candidates: ordered.map((c) => ({
        chunkId: c.row.chunk_id,
        scores: { keyword: c.keyword, vector: c.vector, rrf: c.rrf, rerank: rerankScores?.get(c.row.chunk_id) ?? null },
      })),
    };
  }
  return result;
}

const mean = (vs: number[]) => (vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : 0);

const EVAL_EMBED_BATCH = 32;
const EVAL_CONCURRENCY = 8;

export async function evaluateBase(
  c: Ctx,
  base: BaseRow,
  body: {
    cases: Array<{ q: string; expectedTargets: S.KnowledgeTarget[]; expectedChunkIds?: string[] | undefined }>;
    limit: number;
    rerank: boolean;
    minVectorScore: number;
  },
) {
  const id = base.id;
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > 1024 * 1024)
    C.fail('PAYLOAD_TOO_LARGE', '评估内容超过 1MiB 上限');
  if (!body.cases.length) C.fail('INVALID_INPUT', '评估至少需要一条样本');
  if (body.cases.length > 100) C.fail('PAYLOAD_TOO_LARGE', '评估最多 100 条样本');

  const [wikiIds, docIds, chunkIds] = [new Set<string>(), new Set<string>(), new Set<string>()];
  for (const tc of body.cases) {
    for (const t of tc.expectedTargets) (t.kind === 'wiki' ? wikiIds : docIds).add(t.id);
    for (const cid of tc.expectedChunkIds ?? []) chunkIds.add(cid);
  }
  const [wikiRows, docRows, chunkRows] = await Promise.all([
    wikiIds.size
      ? c.db.execute<{ id: string; base_id: string }>(
          sql`select id, base_id from knowledge_wiki_pages where id = any(${pgArr([...wikiIds], 'text')})`,
        )
      : Promise.resolve([]),
    docIds.size
      ? c.db.execute<{ id: string; base_id: string; content_kind: string }>(
          sql`select id, base_id, content_kind from knowledge_documents where id = any(${pgArr([...docIds], 'text')})`,
        )
      : Promise.resolve([]),
    chunkIds.size
      ? c.db.execute<{ id: string; base_id: string }>(
          sql`select id, base_id from knowledge_chunks where id = any(${pgArr([...chunkIds], 'text')})`,
        )
      : Promise.resolve([]),
  ]);
  const wikiById = new Map(wikiRows.map((r) => [r.id, r]));
  const docById = new Map(docRows.map((r) => [r.id, r]));
  const chunkById = new Map(chunkRows.map((r) => [r.id, r]));

  for (const tc of body.cases) {
    for (const t of tc.expectedTargets) {
      if (t.kind === 'wiki') {
        const p = wikiById.get(t.id);
        if (!p || p.base_id !== id) C.fail('INVALID_INPUT', `期望 Wiki 页面不属于该知识库：${t.id}`);
      } else {
        const doc = docById.get(t.id);
        if (!doc || doc.base_id !== id || doc.content_kind !== (t.kind === 'faq' ? 'faq' : 'document'))
          C.fail('INVALID_INPUT', `期望目标不属于该知识库：${t.id}`);
      }
    }
    for (const cid of tc.expectedChunkIds ?? []) {
      const ch = chunkById.get(cid);
      if (!ch || ch.base_id !== id) C.fail('INVALID_INPUT', `期望分块不属于该知识库：${cid}`);
    }
  }
  for (const tc of body.cases) {
    if (!tc.expectedTargets.length) C.fail('INVALID_INPUT', `样本「${tc.q}」没有期望目标`);
  }
  if (base.status !== 'active') C.fail('CONFLICT', C.KNOWLEDGE_BASE_DISABLED_MESSAGE);

  const segs = body.cases.map((tc) => C.segmentForSearch(tc.q));
  const [embeddingProfile, rerankProfile, wikiPendingCount] = await Promise.all([
    loadProfile(c.db, base.embeddingProfileId, 'embedding', c.config.APP_SECRET_KEY),
    body.rerank ? loadProfile(c.db, base.rerankProfileId, 'rerank', c.config.APP_SECRET_KEY) : Promise.resolve(null),
    countPendingWikiPages(c.db, id),
  ]);

  const queryVectors: Array<number[] | null> = Array.from({ length: body.cases.length }, () => null);
  if (embeddingProfile) {
    const embedInputs = body.cases.map((tc, i) => segs[i] || tc.q);
    const embedProfile = { ...embeddingProfile, dimensions: S.KNOWLEDGE_EMBEDDING_DIMENSIONS };
    for (let offset = 0; offset < embedInputs.length; offset += EVAL_EMBED_BATCH) {
      const slice = embedInputs.slice(offset, offset + EVAL_EMBED_BATCH);
      try {
        const vecs = await C.embedTexts(embedProfile, slice, undefined, 'search_query');
        for (let j = 0; j < vecs.length; j += 1) queryVectors[offset + j] = vecs[j] ?? null;
      } catch {
        // Leave this batch as null so cases degrade cleanly like single-query failures.
      }
    }
  }

  const limitRun = C.createConcurrencyLimit(EVAL_CONCURRENCY);
  const { limit, rerank, minVectorScore } = body;
  const results = await Promise.all(
    body.cases.map((tc, idx) =>
      limitRun(async () => {
        const [expKeys, expChunks, t0] = [
          new Set(tc.expectedTargets.map((t) => `${t.kind}:${t.id}`)),
          tc.expectedChunkIds ? [...new Set(tc.expectedChunkIds)] : null,
          Date.now(),
        ];
        const res = await searchKnowledge(
          c.db,
          id,
          { q: tc.q, folders: [], tags: [], limit, rerank, minVectorScore },
          { secretKey: c.config.APP_SECRET_KEY },
          {
            base,
            seg: segs[idx] ?? '',
            embeddingProfile,
            rerankProfile,
            queryVector: queryVectors[idx] ?? null,
            wikiPendingCount,
          },
        );
        const [elapsedMs, matched, hitChunks] = [
          Math.max(0, Date.now() - t0),
          new Set<string>(),
          new Set(res.hits.map((h) => h.chunkId)),
        ];
        let firstRank: number | null = null;
        res.hits.forEach((h, i) => {
          const k = `${h.target.kind}:${h.target.id}`;
          if (expKeys.has(k)) {
            matched.add(k);
            firstRank ??= i + 1;
          }
        });
        return {
          q: tc.q,
          hit: matched.size > 0,
          recallAtK: matched.size / expKeys.size,
          reciprocalRank: firstRank === null ? 0 : 1 / firstRank,
          chunkRecallAtK: expChunks?.length
            ? expChunks.filter((cid) => hitChunks.has(cid)).length / expChunks.length
            : null,
          elapsedMs,
          degraded: res.degraded,
          warnings: res.warnings,
        };
      }),
    ),
  );
  const chunkVals = results.flatMap((r) => (r.chunkRecallAtK === null ? [] : [r.chunkRecallAtK]));
  return {
    results,
    recallAtK: mean(results.map((r) => r.recallAtK)),
    mrr: mean(results.map((r) => r.reciprocalRank)),
    chunkRecallAtK: chunkVals.length ? mean(chunkVals) : null,
  };
}

export function aggregateMultiBaseResults(
  perBase: ReadonlyArray<{ base: Pick<BaseRow, 'id' | 'name' | 'settings'>; result: S.KnowledgeSearchResult }>,
  topK: number,
): S.MultiBaseSearchResult {
  const warningsByKey = new Map<string, S.KnowledgeSearchWarning>();
  let degraded = false;
  const ranked: Array<{ hit: S.MultiBaseSearchHit; rawScore: number }> = [];

  for (const { base, result } of perBase) {
    if (result.degraded) degraded = true;
    for (const w of result.warnings) {
      const key = `${w.code}\0${w.message}`;
      if (!warningsByKey.has(key)) warningsByKey.set(key, w);
    }
    const rrfK = base.settings.retrievalDefaults?.rrfK ?? DEFAULT_RRF_K;
    const needsSigmoid = result.hits.some((h) => h.scoreKind === 'rerank' && (h.score < 0 || h.score > 1));
    for (const h of result.hits) {
      const score =
        h.scoreKind === 'rerank'
          ? needsSigmoid
            ? 1 / (1 + Math.exp(-h.score))
            : h.score
          : Math.min(1, (h.scores.rrf * (rrfK + 1)) / 2);
      ranked.push({
        rawScore: h.score,
        hit: {
          baseId: base.id,
          baseName: base.name,
          documentId: h.documentId,
          documentTitle: h.title,
          chunkId: h.chunkId,
          content: h.quote,
          score,
          locator: h.locator,
          kind: h.target.kind,
        },
      });
    }
  }

  ranked.sort(
    (a, b) =>
      b.hit.score - a.hit.score ||
      b.rawScore - a.rawScore ||
      a.hit.baseId.localeCompare(b.hit.baseId) ||
      a.hit.chunkId.localeCompare(b.hit.chunkId),
  );
  const seen = new Set<string>();
  const hits: S.MultiBaseSearchHit[] = [];
  for (const { hit } of ranked) {
    if (seen.has(hit.chunkId)) continue;
    seen.add(hit.chunkId);
    hits.push(hit);
    if (hits.length >= topK) break;
  }
  return { degraded, hits, warnings: [...warningsByKey.values()] };
}

export async function searchMultiBase(
  db: Database,
  input: Partial<Omit<S.MultiBaseSearchInput, 'query'>> & { query: string },
  opts: {
    secretKey: string;
    access?: S.ResourceAccessFilter | undefined;
    bases?: readonly BaseRow[] | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<S.MultiBaseSearchResult> {
  let targets: BaseRow[];
  if (opts.bases) {
    targets = opts.bases.filter((b) => b.status === 'active');
  } else {
    const B = schema.knowledgeBases;
    const scope = opts.access ? repo.access.resourceScopeWhere(opts.access, B.id, B.ownerBusinessId) : undefined;
    if (input.baseIds?.length) {
      const uniqueIds = [...new Set(input.baseIds)];
      const rows = await db
        .select()
        .from(B)
        .where(and(inArray(B.id, uniqueIds), scope));
      if (rows.length !== uniqueIds.length) C.fail('NOT_FOUND', C.KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
      const byId = new Map(rows.map((r) => [r.id, r]));
      targets = uniqueIds.flatMap((id) => {
        const b = byId.get(id);
        return b && b.status === 'active' ? [b] : [];
      });
    } else {
      targets = await db
        .select()
        .from(B)
        .where(and(eq(B.status, 'active'), scope))
        .orderBy(desc(B.updatedAt), desc(B.id))
        .limit(MULTI_BASE_MAX_BASES);
    }
  }
  if (!targets.length) return { degraded: false, hits: [], warnings: [] };

  const seg = C.segmentForSearch(input.query);
  const limitRun = C.createConcurrencyLimit(MULTI_BASE_CONCURRENCY);
  const perBase = await Promise.all(
    targets.map((base) =>
      limitRun(async () => {
        try {
          return {
            base,
            result: await searchKnowledge(
              db,
              base.id,
              {
                q: input.query,
                folders: [],
                tags: [],
                diagnostics: false,
                ...(input.topK !== undefined && { limit: input.topK }),
                ...(input.rerank !== undefined && { rerank: input.rerank }),
                ...(input.minVectorScore !== undefined && { minVectorScore: input.minVectorScore }),
                ...(input.kinds !== undefined && { kinds: input.kinds }),
                ...(input.onlyRecommended !== undefined && { onlyRecommended: input.onlyRecommended }),
              },
              { secretKey: opts.secretKey, ...(opts.signal && { signal: opts.signal }) },
              { base, seg },
            ),
          };
        } catch (err) {
          if (opts.signal?.aborted) throw err;
          return {
            base,
            result: {
              hits: [],
              degraded: true,
              warnings: [
                {
                  code: 'embedding_unavailable' as const,
                  message: `知识库「${base.name}」检索失败，已跳过：${C.isAppError(err) ? err.message : S.errorText(err)}`,
                },
              ],
              directAnswer: null,
            } satisfies S.KnowledgeSearchResult,
          };
        }
      }),
    ),
  );
  return aggregateMultiBaseResults(perBase, input.topK ?? 10);
}
