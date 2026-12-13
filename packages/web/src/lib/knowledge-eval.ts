import type { KnowledgeSearchHit, KnowledgeTarget } from '@agentport/shared';
import { create } from 'zustand';

import { readJsonStorage, writeJsonStorage } from './storage.js';

export const MAX_EVAL_CASES = 100;
const MAX_TARGETS_PER_CASE = 50;
const MAX_CHUNKS_PER_CASE = 100;
const STORAGE_KEY_PREFIX = 'agentport:kb-eval-state:';

interface KnowledgeEvalDraftCase {
  id: string;
  q: string;
  expectedTargets: KnowledgeTarget[];
  expectedChunkIds: string[];
  labels: string[];
}

export interface KnowledgeEvalParams {
  limit: number;
  rerank: boolean;
  minVectorScore: number;
}

interface KnowledgeEvalSummary {
  hitRate: number;
  hitCount: number;
  totalCount: number;
  recallAtK: number;
  mrr: number;
  chunkRecallAtK: number | null;
  avgElapsedMs: number;
}

interface KnowledgeEvalRunSnapshot {
  params: KnowledgeEvalParams;
  summary: KnowledgeEvalSummary;
  caseCount: number;
  ranAt: number;
}

interface KnowledgeEvalDelta {
  hitRateDelta: number;
  recallAtKDelta: number;
  mrrDelta: number;
  chunkRecallAtKDelta: number | null;
  avgElapsedMsDelta: number;
}

interface KnowledgeEvalReportLike {
  results: ReadonlyArray<{ hit: boolean; elapsedMs: number }>;
  recallAtK: number;
  mrr: number;
  chunkRecallAtK: number | null;
}

interface KnowledgeEvalBaseState {
  cases: KnowledgeEvalDraftCase[];
  currentRun: KnowledgeEvalRunSnapshot | null;
  previousRun: KnowledgeEvalRunSnapshot | null;
}

const EMPTY_BASE_STATE: KnowledgeEvalBaseState = {
  cases: [],
  currentRun: null,
  previousRun: null,
};

let caseSeq = 0;
const nextCaseId = () => `eval_case_${Date.now()}_${++caseSeq}`;
const targetKey = (t: KnowledgeTarget) => `${t.kind}:${t.id}`;

function resolveHitTarget(hit: Pick<KnowledgeSearchHit, 'target' | 'documentId'>): KnowledgeTarget {
  return hit.target ?? { kind: 'document', id: hit.documentId };
}

export function addHitToEvalCases(
  cases: readonly KnowledgeEvalDraftCase[],
  query: string,
  hit: Pick<KnowledgeSearchHit, 'target' | 'documentId' | 'chunkId' | 'title'>,
): { cases: KnowledgeEvalDraftCase[]; added: boolean; merged: boolean } {
  const q = query.trim();
  if (!q) return { cases: [...cases], added: false, merged: false };
  const target = resolveHitTarget(hit);
  const tKey = targetKey(target);
  const existingIdx = cases.findIndex((c) => c.q === q);

  if (existingIdx >= 0) {
    const cur = cases[existingIdx];
    if (!cur) return { cases: [...cases], added: false, merged: false };
    const hasTarget = cur.expectedTargets.some((t) => targetKey(t) === tKey);
    const hasChunk = hit.chunkId ? cur.expectedChunkIds.includes(hit.chunkId) : true;
    if (hasTarget && hasChunk) return { cases: [...cases], added: false, merged: false };

    const nextTargets =
      hasTarget || cur.expectedTargets.length >= MAX_TARGETS_PER_CASE
        ? cur.expectedTargets
        : [...cur.expectedTargets, target];
    const nextChunks =
      !hit.chunkId || hasChunk || cur.expectedChunkIds.length >= MAX_CHUNKS_PER_CASE
        ? cur.expectedChunkIds
        : [...cur.expectedChunkIds, hit.chunkId];
    const nextLabels = hit.title && !cur.labels.includes(hit.title) ? [...cur.labels, hit.title] : cur.labels;
    const next = [...cases];
    next[existingIdx] = {
      ...cur,
      expectedTargets: nextTargets,
      expectedChunkIds: nextChunks,
      labels: nextLabels,
    };
    return { cases: next, added: true, merged: true };
  }

  if (cases.length >= MAX_EVAL_CASES) return { cases: [...cases], added: false, merged: false };

  return {
    cases: [
      ...cases,
      {
        id: nextCaseId(),
        q,
        expectedTargets: [target],
        expectedChunkIds: hit.chunkId ? [hit.chunkId] : [],
        labels: hit.title ? [hit.title] : [],
      },
    ],
    added: true,
    merged: false,
  };
}

export function isHitInEvalCases(
  cases: readonly KnowledgeEvalDraftCase[],
  query: string,
  hit: Pick<KnowledgeSearchHit, 'target' | 'documentId' | 'chunkId'>,
): boolean {
  const q = query.trim();
  if (!q) return false;
  const cur = cases.find((c) => c.q === q);
  if (!cur) return false;
  const tKey = targetKey(resolveHitTarget(hit));
  const hasTarget = cur.expectedTargets.some((t) => targetKey(t) === tKey);
  const hasChunk = hit.chunkId ? cur.expectedChunkIds.includes(hit.chunkId) : true;
  return hasTarget && hasChunk;
}

export function summarizeEvalReport(report: KnowledgeEvalReportLike): KnowledgeEvalSummary {
  const totalCount = report.results.length;
  const hitCount = report.results.filter((r) => r.hit).length;
  const hitRate = totalCount > 0 ? hitCount / totalCount : 0;
  const avgElapsedMs =
    totalCount > 0 ? Math.round(report.results.reduce((sum, r) => sum + r.elapsedMs, 0) / totalCount) : 0;
  return {
    hitRate,
    hitCount,
    totalCount,
    recallAtK: report.recallAtK,
    mrr: report.mrr,
    chunkRecallAtK: report.chunkRecallAtK,
    avgElapsedMs,
  };
}

export function computeEvalDelta(
  current: KnowledgeEvalSummary,
  previous: KnowledgeEvalSummary | null | undefined,
): KnowledgeEvalDelta | null {
  if (!previous) return null;
  return {
    hitRateDelta: current.hitRate - previous.hitRate,
    recallAtKDelta: current.recallAtK - previous.recallAtK,
    mrrDelta: current.mrr - previous.mrr,
    chunkRecallAtKDelta:
      current.chunkRecallAtK !== null && previous.chunkRecallAtK !== null
        ? current.chunkRecallAtK - previous.chunkRecallAtK
        : null,
    avgElapsedMsDelta: current.avgElapsedMs - previous.avgElapsedMs,
  };
}

export function formatEvalDelta(
  delta: number | null,
  kind: 'percent' | 'score' | 'ms',
): { text: string; tone: 'positive' | 'negative' | 'neutral' } | null {
  if (delta === null || !Number.isFinite(delta)) return null;
  const eps = kind === 'ms' ? 0.5 : 0.0005;
  const sign = delta > eps ? '+' : delta < -eps ? '-' : '';
  const abs = Math.abs(delta);
  const text =
    kind === 'percent'
      ? `${sign}${(abs * 100).toFixed(1)}%`
      : kind === 'score'
        ? `${sign}${abs.toFixed(3)}`
        : `${sign}${Math.round(abs)} ms`;
  if (Math.abs(delta) <= eps) return { text, tone: 'neutral' };
  const improved = kind === 'ms' ? delta < 0 : delta > 0;
  return { text, tone: improved ? 'positive' : 'negative' };
}

function loadBaseState(baseId: string): KnowledgeEvalBaseState {
  const raw = readJsonStorage<unknown>(`${STORAGE_KEY_PREFIX}${baseId}`, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return EMPTY_BASE_STATE;
  const r = raw as Partial<KnowledgeEvalBaseState>;
  const cases = Array.isArray(r.cases)
    ? r.cases.filter(
        (c): c is KnowledgeEvalDraftCase =>
          typeof c === 'object' &&
          c !== null &&
          typeof c.id === 'string' &&
          typeof c.q === 'string' &&
          Array.isArray(c.expectedTargets) &&
          Array.isArray(c.expectedChunkIds) &&
          Array.isArray(c.labels),
      )
    : [];
  return {
    cases,
    currentRun: r.currentRun && typeof r.currentRun === 'object' ? r.currentRun : null,
    previousRun: r.previousRun && typeof r.previousRun === 'object' ? r.previousRun : null,
  };
}

function persistBaseState(baseId: string, state: KnowledgeEvalBaseState): void {
  writeJsonStorage(`${STORAGE_KEY_PREFIX}${baseId}`, state);
}

interface KnowledgeEvalStoreState {
  byBase: Record<string, KnowledgeEvalBaseState>;
  ensureBase: (baseId: string) => KnowledgeEvalBaseState;
  addHit: (
    baseId: string,
    query: string,
    hit: Pick<KnowledgeSearchHit, 'target' | 'documentId' | 'chunkId' | 'title'>,
  ) => { added: boolean; merged: boolean; total: number };
  addManualCase: (
    baseId: string,
    entry: { q: string; expectedTargets: KnowledgeTarget[]; expectedChunkIds: string[] },
  ) => boolean;
  removeCase: (baseId: string, caseId: string) => void;
  clearCases: (baseId: string) => void;
  recordRun: (baseId: string, params: KnowledgeEvalParams, report: KnowledgeEvalReportLike, ranAt?: number) => void;
  resetAll: () => void;
}

export const useKnowledgeEvalStore = create<KnowledgeEvalStoreState>()((set, get) => {
  const getBase = (baseId: string): KnowledgeEvalBaseState => get().byBase[baseId] ?? loadBaseState(baseId);

  const setBase = (baseId: string, next: KnowledgeEvalBaseState) => {
    persistBaseState(baseId, next);
    set((s) => ({ byBase: { ...s.byBase, [baseId]: next } }));
  };

  return {
    byBase: {},
    ensureBase: (baseId) => {
      const existing = get().byBase[baseId];
      if (existing) return existing;
      const loaded = loadBaseState(baseId);
      set((s) => ({ byBase: { ...s.byBase, [baseId]: loaded } }));
      return loaded;
    },
    addHit: (baseId, query, hit) => {
      const cur = getBase(baseId);
      const res = addHitToEvalCases(cur.cases, query, hit);
      if (res.added) setBase(baseId, { ...cur, cases: res.cases });
      return { added: res.added, merged: res.merged, total: res.cases.length };
    },
    addManualCase: (baseId, entry) => {
      const cur = getBase(baseId);
      const q = entry.q.trim();
      if (!q || !entry.expectedTargets.length || cur.cases.length >= MAX_EVAL_CASES) return false;
      const nextCase: KnowledgeEvalDraftCase = {
        id: nextCaseId(),
        q,
        expectedTargets: entry.expectedTargets,
        expectedChunkIds: entry.expectedChunkIds,
        labels: entry.expectedTargets.map((t) => `${t.kind}:${t.id}`),
      };
      setBase(baseId, { ...cur, cases: [...cur.cases, nextCase] });
      return true;
    },
    removeCase: (baseId, caseId) => {
      const cur = getBase(baseId);
      setBase(baseId, { ...cur, cases: cur.cases.filter((c) => c.id !== caseId) });
    },
    clearCases: (baseId) => {
      const cur = getBase(baseId);
      setBase(baseId, { ...cur, cases: [] });
    },
    recordRun: (baseId, params, report, ranAt = Date.now()) => {
      const cur = getBase(baseId);
      const snapshot: KnowledgeEvalRunSnapshot = {
        params,
        summary: summarizeEvalReport(report),
        caseCount: report.results.length,
        ranAt,
      };
      setBase(baseId, {
        ...cur,
        previousRun: cur.currentRun,
        currentRun: snapshot,
      });
    },
    resetAll: () => set({ byBase: {} }),
  };
});

export function selectKnowledgeEvalBase(state: KnowledgeEvalStoreState, baseId: string): KnowledgeEvalBaseState {
  return state.byBase[baseId] ?? EMPTY_BASE_STATE;
}
