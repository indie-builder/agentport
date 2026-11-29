import { fail, sha256Hex } from '@agentport/core';
import type * as sp from '@agentport/shared';
import { FAQ_ANSWER_REQUIRED_MESSAGE } from '@agentport/shared';
import { parse as parseCsv } from 'csv-parse/sync';
import { Converter } from 'opencc-js';
import type { z } from 'zod';
import { readXlsxSheets } from '../../lib/xlsx.js';

const MAX_ITEMS = 500;
export const FAQ_MAX_BYTES = 2 * 1024 * 1024;
const COLS = [
  'question',
  'similarQuestions',
  'negativeQuestions',
  'answers',
  'answerStrategy',
  'isRecommended',
  'enabled',
] as const;
export type FaqInput = z.infer<typeof sp.knowledgeFaqInputSchema>;
type ExistingFaq = {
  documentId: string;
  faq: sp.KnowledgeFaq;
  enabled: boolean;
  latestDraftVersionId: string | null;
  publishedVersionId: string | null;
  updatedAt: string;
};

const URL_RE = /(?:https?:\/\/|www\.)\S+/gi;
const PUNCT_RE =
  /^[\s?.!,;:'"()[\]{}<>，。！？；：、（）【】《》“”‘’]+|[\s?.!,;:'"()[\]{}<>，。！？；：、（）【】《》“”‘’]+$/g;
const HAN_SPACE_RE = /(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu;
const toSimplified = Converter({ from: 't', to: 'cn' });
const XLSX_LIMITS = { maxEntries: 100, maxUncompressedBytes: 32 * 1024 * 1024 };

export const normalizeFaqQuestion = (value: string) =>
  toSimplified(value.trim().replace(URL_RE, ' ').toLowerCase())
    .replace(PUNCT_RE, '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .replace(HAN_SPACE_RE, '')
    .trim();

const faqHash = (faq: sp.KnowledgeFaq) => {
  const clean = (vals: string[], norm: (v: string) => string) =>
    [...new Set(vals.map(norm).filter(Boolean))].sort();
  return sha256Hex(
    JSON.stringify([
      normalizeFaqQuestion(faq.question),
      clean(faq.similarQuestions, normalizeFaqQuestion),
      clean(faq.negativeQuestions, normalizeFaqQuestion),
      clean(faq.answers, (v) => v.trim()),
    ]),
  );
};

const mkIssue = (field: string, code: string, message: string): sp.KnowledgeFaqImportIssue => ({
  field,
  code,
  message,
});
const isBlank = (v: unknown) => v == null || (typeof v === 'string' && v.trim() === '');
const rawText = (v: unknown) =>
  v == null ? '' : typeof v === 'string' ? v : typeof v === 'boolean' ? String(v) : null;
const parseBool = (v: unknown) => {
  if (typeof v === 'boolean') return v;
  const s = rawText(v)?.trim().toLowerCase();
  return s === 'true' ? true : s === 'false' ? false : undefined;
};

function parseStrings(value: unknown, field: string, issues: sp.KnowledgeFaqImportIssue[]) {
  let parsed = value;
  if (typeof value === 'string') {
    if (!value.trim()) return [];
    try {
      parsed = JSON.parse(value);
    } catch {
      issues.push(mkIssue(field, 'INVALID_JSON_ARRAY', `${field} 不是合法 JSON 数组`));
      return null;
    }
  }
  if (!Array.isArray(parsed) || parsed.some((e) => typeof e !== 'string')) {
    issues.push(mkIssue(field, 'INVALID_JSON_ARRAY', `${field} 必须是字符串数组`));
    return null;
  }
  return (parsed as string[]).map((v) => v.trim()).filter(Boolean);
}

const RULES = [
  {
    field: 'similarQuestions',
    maxLen: 500,
    maxCount: 50,
    kind: '相似问',
    norm: normalizeFaqQuestion,
  },
  {
    field: 'negativeQuestions',
    maxLen: 500,
    maxCount: 50,
    kind: '反例',
    norm: normalizeFaqQuestion,
  },
  { field: 'answers', maxLen: 20_000, maxCount: Infinity, kind: '答案', norm: (v: string) => v },
] as const;

export function normalizeFaqEntry(input: unknown): {
  entry: sp.KnowledgeFaqTransferEntry | null;
  issues: sp.KnowledgeFaqImportIssue[];
} {
  if (typeof input !== 'object' || !input)
    return { entry: null, issues: [mkIssue('faq', 'INVALID_ITEM', 'FAQ 必须是对象')] };
  const issues: sp.KnowledgeFaqImportIssue[] = [];
  const push = (f: string, c: string, m: string) => issues.push({ field: f, code: c, message: m });
  const raw = input as Record<string, unknown>;
  const question = rawText(raw.question)?.trim() ?? '';
  if (!question) push('question', 'QUESTION_REQUIRED', '标准问不能为空');
  else if (question.length > 500) push('question', 'QUESTION_TOO_LONG', '标准问不能超过 500 字');

  const qKey = normalizeFaqQuestion(question);
  const positives = new Set([qKey]);
  const cleaned: Record<'similarQuestions' | 'negativeQuestions' | 'answers', string[]> = {
    similarQuestions: [],
    negativeQuestions: [],
    answers: [],
  };
  let rawAnswersEmpty = false;

  for (const r of RULES) {
    const valRaw = raw[r.field] === undefined && r.field !== 'answers' ? [] : raw[r.field];
    const items = parseStrings(valRaw, r.field, issues);
    if (r.field === 'answers' && !items?.length) {
      rawAnswersEmpty = true;
      push('answers', 'ANSWER_REQUIRED', FAQ_ANSWER_REQUIRED_MESSAGE);
      continue;
    }
    if (!items) continue;
    const seen = new Set<string>();
    for (const val of items) {
      if (val.length > r.maxLen) {
        const m =
          r.field === 'answers'
            ? '超过 20000 字的答案已忽略'
            : `${r.kind}超过 ${r.maxLen} 字已忽略：${val.slice(0, 30)}`;
        push(r.field, 'DROPPED_INVALID', m);
        continue;
      }
      const key = r.norm(val);
      if (r.field === 'similarQuestions' && positives.has(key)) {
        const m = key === qKey ? `相似问与标准问相同已忽略：${val}` : `相似问重复已忽略：${val}`;
        push(r.field, 'DROPPED_DUPLICATE', m);
        continue;
      }
      if (r.field === 'negativeQuestions' && positives.has(key)) {
        push(r.field, 'DROPPED_OVERLAP', `反例与正向问相同已忽略：${val}`);
        continue;
      }
      if (seen.has(key)) {
        push(
          r.field,
          'DROPPED_DUPLICATE',
          `${r.kind}重复已忽略：${r.field === 'answers' ? val.slice(0, 30) : val}`,
        );
        continue;
      }
      seen.add(key);
      if (r.field === 'similarQuestions') positives.add(key);
      cleaned[r.field].push(val);
    }
    if (cleaned[r.field].length > r.maxCount)
      push(r.field, 'TOO_MANY_QUESTIONS', `${r.kind}不能超过 ${r.maxCount} 条`);
  }
  if (!rawAnswersEmpty && !cleaned.answers.length && !issues.some((e) => e.field === 'answers'))
    push('answers', 'ANSWER_REQUIRED', FAQ_ANSWER_REQUIRED_MESSAGE);
  const strat = isBlank(raw.answerStrategy)
    ? 'all'
    : rawText(raw.answerStrategy)?.trim().toLowerCase();
  const answerStrategy = strat === 'all' || strat === 'random' ? strat : null;
  if (!answerStrategy)
    push('answerStrategy', 'INVALID_STRATEGY', 'answerStrategy 只能是 all 或 random');
  const parseFlag = (field: 'isRecommended' | 'enabled') => {
    const val = isBlank(raw[field]) ? true : parseBool(raw[field]);
    if (val === undefined) push(field, 'INVALID_BOOLEAN', `${field} 只能是 true 或 false`);
    return val;
  };
  const isRecommended = parseFlag('isRecommended');
  const enabled = parseFlag('enabled');
  const ok =
    question &&
    question.length <= 500 &&
    !rawAnswersEmpty &&
    cleaned.answers.length > 0 &&
    cleaned.similarQuestions.length <= 50 &&
    cleaned.negativeQuestions.length <= 50 &&
    answerStrategy !== null &&
    isRecommended !== undefined &&
    enabled !== undefined;
  return ok
    ? { entry: { question, ...cleaned, answerStrategy, isRecommended, enabled }, issues }
    : { entry: null, issues };
}

type RawRow = { row: number; value: Record<string, unknown> };

function parseJsonRows(content: string): RawRow[] {
  let payload: unknown;
  try {
    payload = JSON.parse(content);
  } catch {
    fail('INVALID_INPUT', 'FAQ JSON 无法解析');
  }
  if (
    typeof payload !== 'object' ||
    !payload ||
    !Array.isArray((payload as { items?: unknown }).items)
  )
    fail('INVALID_INPUT', 'FAQ JSON 必须是 { items: [...] }');
  return (payload as { items: unknown[] }).items.map((v, i) => ({
    row: i + 1,
    value: typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : { question: v },
  }));
}

function parseCsvRows(content: string): RawRow[] {
  try {
    const [first] = parseCsv(content, {
      bom: true,
      to_line: 1,
      skip_empty_lines: true,
    }) as string[][];
    const header = first ?? [];
    const missing = COLS.filter((c) => !header.includes(c));
    if (missing.length > 0) fail('INVALID_INPUT', `FAQ 缺少列：${missing.join(', ')}`);
    const unknown = header.filter((c) => !(COLS as readonly string[]).includes(c));
    if (unknown.length > 0) fail('INVALID_INPUT', `FAQ 包含未知列：${unknown.join(', ')}`);
    const records = parseCsv(content, {
      bom: true,
      columns: true,
      skip_empty_lines: true,
    }) as Record<string, string>[];
    return records.map((value, i) => ({ row: i + 1, value }));
  } catch (err) {
    if (err instanceof Error && 'code' in err) throw err;
    fail('INVALID_INPUT', 'FAQ CSV 无法解析');
  }
}

async function parseXlsxRows(content: string): Promise<RawRow[]> {
  const compact = content.replace(/\s+/g, '');
  const data = Buffer.from(compact, 'base64');
  if (!data.length || data.toString('base64').replace(/=+$/u, '') !== compact.replace(/=+$/u, ''))
    fail('INVALID_INPUT', 'FAQ xlsx content 必须是 base64');
  if (data.length > FAQ_MAX_BYTES) fail('PAYLOAD_TOO_LARGE', 'FAQ xlsx 文件超过 2MiB 上限');
  const [first, ...rest] = await readXlsxSheets(data, XLSX_LIMITS);
  if (!first) fail('INVALID_INPUT', 'FAQ xlsx 没有工作表');
  const extras = rest.filter((s) => s.hasNonEmptyCell).map((s) => s.name);
  if (extras.length > 0)
    fail('INVALID_INPUT', `FAQ xlsx 只允许第一张工作表，额外非空工作表：${extras.join(', ')}`);
  if (first.headerProblem) fail('INVALID_INPUT', 'FAQ xlsx 表头不允许公式、富文本或合并单元格');
  if (first.header.length !== COLS.length || first.header.some((c, i) => c !== COLS[i]))
    fail('INVALID_INPUT', `FAQ xlsx 表头必须依次为：${COLS.join(', ')}`);

  const rowNums = new Set(first.rowNumbers.filter((n) => n >= 2));
  const masks = new Map<number, number>();
  for (const r of first.mergedRanges) {
    if (r.endRow < 2 || r.startCol > COLS.length || r.endCol < 1) continue;
    const c1 = Math.max(1, r.startCol);
    const mask = ((1 << (Math.min(COLS.length, r.endCol) - c1 + 1)) - 1) << (c1 - 1);
    for (let rn = Math.max(2, r.startRow); rn <= r.endRow; rn += 1) {
      masks.set(rn, (masks.get(rn) ?? 0) | mask);
      rowNums.add(rn);
      if (masks.size > MAX_ITEMS) fail('PAYLOAD_TOO_LARGE', `FAQ 导入最多 ${MAX_ITEMS} 条`);
    }
  }
  const rows: RawRow[] = [];
  for (const rn of [...rowNums].sort((a, b) => a - b)) {
    const mask = masks.get(rn) ?? 0;
    const value: Record<string, unknown> = {};
    const problems: string[] = [];
    let nonEmpty = false;
    for (const [idx, col] of COLS.entries()) {
      const cell = first.cellValue(rn, idx + 1, (mask & (1 << idx)) !== 0);
      if ('problem' in cell) problems.push(`${col}: ${cell.problem}`);
      else {
        if (cell.text.trim().length > 0) nonEmpty = true;
        value[col] = cell.text;
      }
    }
    if (!nonEmpty && !problems.length) continue;
    if (problems.length > 0) value.__problems = problems;
    rows.push({ row: rows.length + 1, value });
    if (rows.length > MAX_ITEMS) break;
  }
  return rows;
}

const PARSERS = { json: parseJsonRows, csv: parseCsvRows, xlsx: parseXlsxRows };

export async function parseFaqImport(input: { format: 'json' | 'csv' | 'xlsx'; content: string }) {
  if (input.format !== 'xlsx' && Buffer.byteLength(input.content, 'utf8') > FAQ_MAX_BYTES)
    fail('PAYLOAD_TOO_LARGE', 'FAQ 导入内容超过 2MiB 上限');
  const rawRows = await PARSERS[input.format](input.content);
  if (!rawRows.length) fail('INVALID_INPUT', 'FAQ 导入内容为空');
  if (rawRows.length > MAX_ITEMS) fail('PAYLOAD_TOO_LARGE', `FAQ 导入最多 ${MAX_ITEMS} 条`);
  const parsed = rawRows.map((raw) => {
    const probs = raw.value.__problems;
    const norm = normalizeFaqEntry(raw.value);
    if (!Array.isArray(probs) || !probs.length) return { row: raw.row, ...norm };
    const cellErr = mkIssue('row', 'INVALID_CELL', `单元格不合法：${probs.join('；')}`);
    return { row: raw.row, entry: null, issues: [cellErr, ...norm.issues] };
  });
  let totalBytes = 0;
  for (const r of parsed) {
    if (!r.entry) continue;
    const e = r.entry;
    for (const v of [e.question, ...e.similarQuestions, ...e.negativeQuestions, ...e.answers])
      totalBytes += Buffer.byteLength(v, 'utf8');
  }
  if (totalBytes > FAQ_MAX_BYTES) fail('PAYLOAD_TOO_LARGE', 'FAQ 导入归一化后正文超过 2MiB 上限');
  return parsed;
}

const positiveKeys = (e: sp.KnowledgeFaq) =>
  [e.question, ...e.similarQuestions].map(normalizeFaqQuestion);

function mergeQuestions(base: sp.KnowledgeFaq, row: sp.KnowledgeFaq) {
  const issues: sp.KnowledgeFaqImportIssue[] = [];
  const sim = [...base.similarQuestions, ...row.similarQuestions];
  const pos = new Set(positiveKeys({ ...base, similarQuestions: sim }));
  const dedupe = (field: 'similarQuestions' | 'negativeQuestions') => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const val of [...base[field], ...row[field]]) {
      const key = normalizeFaqQuestion(val);
      if (seen.has(key)) continue;
      seen.add(key);
      if (field === 'negativeQuestions' && pos.has(key))
        issues.push(mkIssue(field, 'DROPPED_OVERLAP', `反例与正向问相同已忽略：${val}`));
      else out.push(val);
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
  rows: Awaited<ReturnType<typeof parseFaqImport>>;
  existing: ExistingFaq[];
  newDocumentId: () => string;
}) {
  const results: sp.KnowledgeFaqImportResult[] = [];
  const drafts: Array<{
    operation: 'add' | 'merge';
    documentId: string;
    faq: sp.KnowledgeFaq;
    enabled: boolean;
  }> = [];
  const byHash = new Map(input.existing.map((e) => [faqHash(e.faq), e]));
  const existingPos = new Set(input.existing.flatMap((e) => positiveKeys(e.faq)));
  const seen = new Map<string, string>();
  const seenPos = new Set<string>();

  for (const r of input.rows) {
    const out = (
      status: sp.KnowledgeFaqImportResult['status'],
      operation: sp.KnowledgeFaqImportResult['operation'],
      extra: Partial<sp.KnowledgeFaqImportResult> = {},
    ) => results.push({ row: r.row, status, operation, issues: r.issues, ...extra });
    const reject = (code: string, msg: string) =>
      out('failed', null, { issues: [...r.issues, mkIssue('faq', code, msg)] });
    if (!r.entry) {
      out('failed', null);
      continue;
    }
    const e = r.entry;
    const hash = faqHash(e);
    const flags = `${e.answerStrategy}|${e.isRecommended}|${e.enabled}`;
    const positives = positiveKeys(e);
    const dup = seen.get(hash);
    if (dup !== undefined) {
      if (dup === flags) out('skipped', 'skip');
      else reject('BATCH_CONFLICT', '批内同一正文但运营标记不同，后者不覆盖');
      continue;
    }
    if (positives.some((k) => seenPos.has(k))) {
      reject('QUESTION_CONFLICT', '批内正向问重复，后者不覆盖');
      continue;
    }
    const ex = input.mode === 'append' ? byHash.get(hash) : undefined;
    if (ex) {
      if (
        ex.enabled === e.enabled &&
        ex.faq.answerStrategy === e.answerStrategy &&
        ex.faq.isRecommended === e.isRecommended
      ) {
        out('skipped', 'skip', { documentId: ex.documentId });
      } else {
        const merged = mergeQuestions(ex.faq, e);
        const faq = {
          ...e,
          question: ex.faq.question,
          similarQuestions: merged.similarQuestions,
          negativeQuestions: merged.negativeQuestions,
        };
        drafts.push({ operation: 'merge', documentId: ex.documentId, faq, enabled: e.enabled });
        const issues = [...r.issues, ...merged.issues];
        out(issues.length > 0 ? 'partial_failed' : 'success', 'merge', {
          documentId: ex.documentId,
          expectedVersionId: ex.publishedVersionId,
          issues,
        });
      }
    } else if (input.mode === 'append' && positives.some((k) => existingPos.has(k))) {
      reject('QUESTION_CONFLICT', '正向问与库内已有 FAQ 重复；修改答案请走逐条编辑');
    } else {
      const documentId = input.newDocumentId();
      drafts.push({ operation: 'add', documentId, faq: e, enabled: e.enabled });
      out(r.issues.length > 0 ? 'partial_failed' : 'success', 'add', {
        documentId,
        expectedVersionId: null,
      });
    }
    seen.set(hash, flags);
    for (const k of positives) seenPos.add(k);
  }
  const count = (fn: (r: sp.KnowledgeFaqImportResult) => boolean) => results.filter(fn).length;
  return {
    counts: {
      total: input.rows.length,
      success: count((r) => r.status === 'success'),
      failed: count((r) => r.status === 'failed'),
      partialFailed: count((r) => r.status === 'partial_failed'),
      skipped: count((r) => r.status === 'skipped'),
      added: count((r) => r.operation === 'add'),
      merged: count((r) => r.operation === 'merge'),
    },
    results,
    drafts,
  };
}

export const newFaqImportBatchId = () => `kfib_${crypto.randomUUID()}`;
const csvCell = (v: string) => (/[",\r\n]|^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function serializeFaqExport(format: 'json' | 'csv', items: sp.KnowledgeFaqTransferEntry[]) {
  if (items.length > MAX_ITEMS)
    fail('PAYLOAD_TOO_LARGE', `FAQ 导出最多 ${MAX_ITEMS} 条，请缩小范围`);
  if (format === 'json') return JSON.stringify({ items }, null, 2);
  const row = (e: sp.KnowledgeFaqTransferEntry) =>
    [
      e.question,
      JSON.stringify(e.similarQuestions),
      JSON.stringify(e.negativeQuestions),
      JSON.stringify(e.answers),
      e.answerStrategy,
      String(e.isRecommended),
      String(e.enabled),
    ]
      .map(csvCell)
      .join(',');
  return `\uFEFF${[COLS.join(','), ...items.map(row)].join('\n')}\n`;
}
