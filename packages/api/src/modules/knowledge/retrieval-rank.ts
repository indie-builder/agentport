import type {
  KnowledgeFaq,
  KnowledgeFaqHit,
  KnowledgeSearchDirectAnswer,
  KnowledgeSearchHit,
  KnowledgeTarget,
} from '@agentport/shared';
import { knowledgeImageChunkMetadataSchema } from '@agentport/shared';
import { normalizeFaqQuestion } from './faq.js';
import type { SearchRow } from './retrieval-sql.js';

const RRF_K = 60;
const FUSED = 30;
export const QUOTE_LIMIT = 1200;

export interface Candidate {
  row: SearchRow;
  rrf: number;
  keyword: number | null;
  vector: number | null;
}

export type FaqAnswers = (versionId: string, data: KnowledgeFaq) => string[];

export const answerStrategyOf = (data: KnowledgeFaq): 'all' | 'random' =>
  data.answerStrategy === 'random' ? 'random' : 'all';

export function fuse(paths: SearchRow[][]): Candidate[] {
  const merged = new Map<string, Candidate>();
  paths.forEach((rows, pathIndex) => {
    rows.forEach((row, index) => {
      const current = merged.get(row.chunk_id) ?? {
        row,
        rrf: 0,
        keyword: null,
        vector: null,
      };
      current.rrf += 1 / (RRF_K + index + 1);
      if (pathIndex === 0) current.keyword = Number(row.rank);
      else current.vector = Math.max(current.vector ?? Number.NEGATIVE_INFINITY, Number(row.rank));
      merged.set(row.chunk_id, current);
    });
  });
  return [...merged.values()].sort((a, b) => b.rrf - a.rrf).slice(0, FUSED);
}

export function filterFaqCandidates(
  candidates: Candidate[],
  faq: Map<string, KnowledgeFaq>,
  queryText: string,
  onlyRecommended: boolean,
): Candidate[] {
  if (faq.size === 0) return candidates;
  const negatives = new Map(
    [...faq].map(([id, data]) => [
      id,
      new Set(data.negativeQuestions.map(normalizeFaqQuestion).filter((v) => v !== '')),
    ]),
  );
  const queryKey = normalizeFaqQuestion(queryText);
  return candidates.filter(({ row }) => {
    if (row.content_kind !== 'faq') return true;
    const blocked = negatives.get(row.version_id);
    if (blocked && blocked.size > 0 && queryKey !== '' && blocked.has(queryKey)) return false;
    if (onlyRecommended && faq.get(row.version_id)?.isRecommended === false) return false;
    return true;
  });
}

export function dedupeFaqDocuments(candidates: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  return candidates.filter(({ row }) => {
    if (row.content_kind !== 'faq') return true;
    if (seen.has(row.document_id)) return false;
    seen.add(row.document_id);
    return true;
  });
}

export function faqFirst(candidates: Candidate[]): Candidate[] {
  const faqs = candidates.filter(({ row }) => row.content_kind === 'faq');
  if (faqs.length === 0 || faqs.length === candidates.length) return candidates;
  return [...faqs, ...candidates.filter(({ row }) => row.content_kind !== 'faq')];
}

function targetOf(row: SearchRow): { target: KnowledgeTarget; targetVersionId: string } {
  if (row.content_kind === 'wiki') {
    return {
      target: { kind: 'wiki', id: row.wiki_page_id ?? row.document_id },
      targetVersionId: row.wiki_version_id ?? row.version_id,
    };
  }
  return {
    target: { kind: row.content_kind === 'faq' ? 'faq' : 'document', id: row.document_id },
    targetVersionId: row.version_id,
  };
}

function quoteOf(row: SearchRow, faq: Map<string, KnowledgeFaq>, answersOf: FaqAnswers): string {
  const data = row.content_kind === 'faq' ? faq.get(row.version_id) : undefined;
  if (!data) return Array.from(row.content).slice(0, QUOTE_LIMIT).join('');
  const [firstAnswer] = answersOf(row.version_id, data);
  const body = firstAnswer ? `${data.question}\n\n${firstAnswer}` : data.question;
  const marker =
    answerStrategyOf(data) === 'all' && data.answers.length > 1
      ? `\n（共 ${data.answers.length} 个答案）`
      : '';
  return Array.from(`${body}${marker}`).slice(0, QUOTE_LIMIT).join('');
}

function faqInfoOf(
  row: SearchRow,
  faq: Map<string, KnowledgeFaq>,
  answersOf: FaqAnswers,
): KnowledgeFaqHit | null {
  if (row.content_kind !== 'faq') return null;
  const data = faq.get(row.version_id);
  if (!data) return null;
  return {
    answers: answersOf(row.version_id, data),
    answerStrategy: answerStrategyOf(data),
    isRecommended: data.isRecommended !== false,
    matchedQuestion:
      typeof row.metadata.matchedQuestion === 'string' ? row.metadata.matchedQuestion : row.content,
    questionKind: row.metadata.questionKind === 'similar' ? 'similar' : 'standard',
  };
}

export function hitOf(
  candidate: Candidate,
  parents: Map<string, string>,
  faq: Map<string, KnowledgeFaq>,
  answersOf: FaqAnswers,
  rerankScore: number | null,
): KnowledgeSearchHit {
  const { row } = candidate;
  const { target, targetVersionId } = targetOf(row);
  const imageParsed = knowledgeImageChunkMetadataSchema.safeParse(row.metadata);
  const parentContent =
    row.content_kind === 'faq'
      ? faq.get(row.version_id)
        ? answersOf(row.version_id, faq.get(row.version_id) as KnowledgeFaq).join('\n\n')
        : null
      : row.parent_ordinal === null
        ? null
        : (parents.get(`${row.version_id}:${row.parent_ordinal}`) ?? null);

  return {
    chunkId: row.chunk_id,
    documentId: row.document_id,
    versionId: row.version_id,
    title: row.title,
    heading: row.heading,
    quote: quoteOf(row, faq, answersOf),
    pageFrom: row.page_from,
    pageTo: row.page_to,
    sourceUrl: row.source_url,
    score: rerankScore ?? candidate.rrf,
    scoreKind: rerankScore === null ? 'rrf' : 'rerank',
    image: imageParsed.success ? imageParsed.data.image : null,
    target,
    targetVersionId,
    locator: row.locator,
    parentContent,
    scores: {
      keyword: candidate.keyword,
      vector: candidate.vector,
      rrf: candidate.rrf,
      rerank: rerankScore,
    },
    faq: faqInfoOf(row, faq, answersOf),
  };
}

export function selectDirectAnswer(
  hits: KnowledgeSearchHit[],
  threshold: number,
): KnowledgeSearchDirectAnswer | null {
  let best: {
    target: KnowledgeTarget;
    versionId: string;
    answers: string[];
    vectorScore: number;
  } | null = null;
  for (const hit of hits) {
    if (hit.target.kind !== 'faq' || !hit.faq) continue;
    const cosine = hit.scores.vector;
    if (cosine === null || cosine < threshold) continue;
    if (
      best === null ||
      cosine > best.vectorScore ||
      (cosine === best.vectorScore && hit.target.id < best.target.id)
    ) {
      best = {
        target: hit.target,
        versionId: hit.targetVersionId,
        answers: hit.faq.answers,
        vectorScore: cosine,
      };
    }
  }
  return best;
}
