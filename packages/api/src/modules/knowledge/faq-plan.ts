import type {
  KnowledgeFaq,
  KnowledgeFaqImportIssue,
  KnowledgeFaqImportResult,
} from '@agentport/shared';
import {
  type FaqExistingEntry,
  type FaqParsedRow,
  faqContentHash,
  normalizeFaqQuestion,
} from './faq-core.js';

const positiveKeys = (e: KnowledgeFaq) =>
  [e.question, ...e.similarQuestions].map(normalizeFaqQuestion);

function mergeQuestions(base: KnowledgeFaq, row: KnowledgeFaq) {
  const issues: KnowledgeFaqImportIssue[] = [];
  const allPositives = new Set(
    positiveKeys({
      ...base,
      similarQuestions: [...base.similarQuestions, ...row.similarQuestions],
    }),
  );
  const dedupe = (field: 'similarQuestions' | 'negativeQuestions') => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const val of [...base[field], ...row[field]]) {
      const key = normalizeFaqQuestion(val);
      if (seen.has(key)) continue;
      seen.add(key);
      if (field === 'negativeQuestions' && allPositives.has(key)) {
        issues.push({ field, code: 'DROPPED_OVERLAP', message: `反例与正向问相同已忽略：${val}` });
      } else out.push(val);
    }
    return out;
  };
  return {
    similarQuestions: dedupe('similarQuestions'),
    negativeQuestions: dedupe('negativeQuestions'),
    issues,
  };
}

export function planFaqImport(input: {
  mode: 'append' | 'replace';
  rows: FaqParsedRow[];
  existing: FaqExistingEntry[];
  newDocumentId: () => string;
}) {
  const results: KnowledgeFaqImportResult[] = [];
  const drafts: Array<{
    operation: 'add' | 'merge';
    documentId: string;
    faq: KnowledgeFaq;
    enabled: boolean;
  }> = [];
  const byHash = new Map(input.existing.map((e) => [faqContentHash(e.faq), e]));
  const existingPos = new Set(input.existing.flatMap((e) => positiveKeys(e.faq)));
  const seen = new Map<string, string>();
  const seenPos = new Set<string>();

  for (const row of input.rows) {
    if (!row.entry) {
      results.push({ row: row.row, status: 'failed', operation: null, issues: row.issues });
      continue;
    }
    const entry = row.entry;
    const hash = faqContentHash(entry);
    const flags = `${entry.answerStrategy}|${entry.isRecommended}|${entry.enabled}`;
    const positives = positiveKeys(entry);
    const reject = (code: string, message: string) =>
      results.push({
        row: row.row,
        status: 'failed',
        operation: null,
        issues: [...row.issues, { field: 'faq', code, message }],
      });

    const dup = seen.get(hash);
    if (dup !== undefined) {
      if (dup === flags)
        results.push({ row: row.row, status: 'skipped', operation: 'skip', issues: row.issues });
      else reject('BATCH_CONFLICT', '批内同一正文但运营标记不同，后者不覆盖');
      continue;
    }
    if (positives.some((k) => seenPos.has(k))) {
      reject('QUESTION_CONFLICT', '批内正向问重复，后者不覆盖');
      continue;
    }

    const existing = input.mode === 'append' ? byHash.get(hash) : undefined;
    if (existing) {
      if (
        existing.enabled === entry.enabled &&
        existing.faq.answerStrategy === entry.answerStrategy &&
        existing.faq.isRecommended === entry.isRecommended
      ) {
        results.push({
          row: row.row,
          status: 'skipped',
          operation: 'skip',
          documentId: existing.documentId,
          issues: row.issues,
        });
      } else {
        const merged = mergeQuestions(existing.faq, entry);
        drafts.push({
          operation: 'merge',
          documentId: existing.documentId,
          faq: {
            ...entry,
            question: existing.faq.question,
            similarQuestions: merged.similarQuestions,
            negativeQuestions: merged.negativeQuestions,
          },
          enabled: entry.enabled,
        });
        const mergedIssues = [...row.issues, ...merged.issues];
        results.push({
          row: row.row,
          status: mergedIssues.length > 0 ? 'partial_failed' : 'success',
          operation: 'merge',
          documentId: existing.documentId,
          expectedVersionId: existing.publishedVersionId,
          issues: mergedIssues,
        });
      }
    } else if (input.mode === 'append' && positives.some((k) => existingPos.has(k))) {
      reject('QUESTION_CONFLICT', '正向问与库内已有 FAQ 重复；修改答案请走逐条编辑');
    } else {
      const documentId = input.newDocumentId();
      drafts.push({ operation: 'add', documentId, faq: entry, enabled: entry.enabled });
      results.push({
        row: row.row,
        status: row.issues.length > 0 ? 'partial_failed' : 'success',
        operation: 'add',
        documentId,
        expectedVersionId: null,
        issues: row.issues,
      });
    }
    seen.set(hash, flags);
    for (const k of positives) seenPos.add(k);
  }

  return {
    counts: {
      total: input.rows.length,
      success: results.filter((r) => r.status === 'success').length,
      failed: results.filter((r) => r.status === 'failed').length,
      partialFailed: results.filter((r) => r.status === 'partial_failed').length,
      skipped: results.filter((r) => r.status === 'skipped').length,
      added: results.filter((r) => r.operation === 'add').length,
      merged: results.filter((r) => r.operation === 'merge').length,
    },
    results,
    drafts,
  };
}
