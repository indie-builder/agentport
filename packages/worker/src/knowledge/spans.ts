import * as core from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';

export interface SpanRecorder {
  recordSpan: <T>(
    stage: string,
    fn: () => Promise<T>,
    opts?: { detail?: (value: T) => string | undefined },
  ) => Promise<T>;
  recordSkipped: (stage: string, detail?: string) => Promise<void>;
  getSpans: () => S.KnowledgeJobSpan[];
}

export function createSpanRecorder(
  persist: (spans: S.KnowledgeJobSpan[]) => Promise<unknown>,
  now: () => number = Date.now,
): SpanRecorder {
  const spans: S.KnowledgeJobSpan[] = [];
  const flush = async () => {
    try {
      await persist(spans.map((s) => ({ ...s })));
    } catch {
      // Best-effort span persistence must never break job execution.
    }
  };
  return {
    async recordSpan<T>(
      stage: string,
      fn: () => Promise<T>,
      opts?: { detail?: (value: T) => string | undefined },
    ): Promise<T> {
      const t0 = now();
      const span: S.KnowledgeJobSpan = {
        stage,
        status: 'running',
        startedAt: new Date(t0).toISOString(),
        finishedAt: null,
        durationMs: null,
      };
      spans.push(span);
      await flush();
      try {
        const result = await fn();
        const t1 = now();
        span.status = 'completed';
        span.finishedAt = new Date(t1).toISOString();
        span.durationMs = Math.max(0, t1 - t0);
        const detail = opts?.detail?.(result);
        if (detail !== undefined) span.detail = detail;
        await flush();
        return result;
      } catch (err) {
        const t1 = now();
        span.status = 'failed';
        span.finishedAt = new Date(t1).toISOString();
        span.durationMs = Math.max(0, t1 - t0);
        span.error = S.errorText(err).slice(0, 500);
        await flush();
        throw err;
      }
    },
    async recordSkipped(stage: string, detail?: string): Promise<void> {
      const ts = new Date(now()).toISOString();
      spans.push({
        stage,
        status: 'skipped',
        startedAt: ts,
        finishedAt: ts,
        durationMs: 0,
        ...(detail !== undefined && { detail }),
      });
      await flush();
    },
    getSpans: () => spans.map((s) => ({ ...s })),
  };
}

export const createJobSpanRecorder = (db: Database, jobId: string): SpanRecorder =>
  createSpanRecorder((spans) => repo.knowledge.updateJobSpans(db, jobId, spans));

export function extractProcessOverrides(
  jobOverrides: S.KnowledgeProcessOverrides | undefined,
  docMetadata: Record<string, unknown> | undefined,
): S.KnowledgeProcessOverrides | undefined {
  const fromDoc =
    isRecord(docMetadata) && isRecord(docMetadata.processOverrides)
      ? S.knowledgeProcessOverridesSchema.safeParse(docMetadata.processOverrides).data
      : undefined;
  const fromJob = jobOverrides
    ? (Object.fromEntries(
        Object.entries(jobOverrides).filter(([, v]) => v !== undefined),
      ) as S.KnowledgeProcessOverrides)
    : undefined;
  if (!fromDoc && !fromJob) return undefined;
  const merged: S.KnowledgeProcessOverrides = { ...fromDoc, ...fromJob };
  return Object.keys(merged).length ? merged : undefined;
}

export interface EffectiveProcessOptions {
  chunkTokens: number;
  chunkOverlap: number;
  chunkStrategy: S.KnowledgeChunkStrategy;
  chunkSeparators: string[] | undefined;
  parentChildEnabled: boolean;
  parentChunkTokens: number;
  forceDocling: boolean;
  autoSummary: boolean;
  autoTag: boolean;
  autoQuestions: boolean;
}

export function resolveEffectiveProcessOptions(
  settings: S.KnowledgeBaseSettings,
  overrides?: S.KnowledgeProcessOverrides,
): EffectiveProcessOptions {
  const chunkTokens = overrides?.chunkTokens ?? settings.chunkTokens;
  const rawOverlap = overrides?.chunkOverlap ?? settings.chunkOverlap;
  const chunkOverlap = Math.min(rawOverlap, Math.max(0, chunkTokens - 1));
  return {
    chunkTokens,
    chunkOverlap,
    chunkStrategy: overrides?.chunkStrategy ?? settings.chunkStrategy ?? 'auto',
    chunkSeparators: overrides?.chunkSeparators ?? settings.chunkSeparators,
    parentChildEnabled: overrides?.parentChildEnabled ?? settings.parentChildEnabled ?? true,
    parentChunkTokens: overrides?.parentChunkTokens ?? settings.parentChunkTokens ?? core.DEFAULT_PARENT_CHUNK_TOKENS,
    forceDocling: overrides?.forceDocling === true,
    autoSummary: overrides?.autoSummary ?? settings.autoSummary === true,
    autoTag: overrides?.autoTag ?? settings.autoTag === true,
    autoQuestions: overrides?.autoQuestions ?? settings.autoQuestions === true,
  };
}

const nonEmpty = (v: string | null | undefined): string | null => {
  const trimmed = v?.trim();
  return trimmed ? trimmed : null;
};

export async function resolveSummaryModel(
  db: Database,
  baseSummaryModel: string | null | undefined,
  envSummaryModel: string | null | undefined,
): Promise<string | null> {
  const fromBase = nonEmpty(baseSummaryModel);
  if (fromBase) return fromBase;
  const sys = await repo.governance.getSystemSettings(db).catch(() => null);
  return nonEmpty(sys?.defaultSummaryModel) ?? nonEmpty(envSummaryModel);
}

export async function resolveVisionModel(
  db: Database,
  imageProcessingModel: string | null | undefined,
  baseVisionModel: string | null | undefined,
): Promise<string | null> {
  const direct = nonEmpty(imageProcessingModel) ?? nonEmpty(baseVisionModel);
  if (direct) return direct;
  const sys = await repo.governance.getSystemSettings(db).catch(() => null);
  return nonEmpty(sys?.defaultVisionModel);
}
