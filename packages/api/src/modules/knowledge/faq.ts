import { fail } from '@agentport/core';
import type { KnowledgeFaqImportIssue } from '@agentport/shared';
import { FAQ_ANSWER_REQUIRED_MESSAGE } from '@agentport/shared';
import { parse as parseCsv } from 'csv-parse/sync';
import type { ZipReadLimits } from '../../lib/package-zip.js';
import { readXlsxSheets } from '../../lib/xlsx.js';
import {
  FAQ_COLUMNS,
  FAQ_MAX_BYTES,
  FAQ_MAX_ITEMS,
  type FaqParsedRow,
  type FaqTransferEntry,
  normalizeFaqQuestion,
} from './faq-core.js';

export * from './faq-core.js';
export { planFaqImport } from './faq-plan.js';

const FAQ_XLSX_LIMITS: ZipReadLimits = { maxEntries: 100, maxUncompressedBytes: 32 * 1024 * 1024 };
const issue = (field: string, code: string, message: string): KnowledgeFaqImportIssue => ({
  field,
  code,
  message,
});
const isBlank = (v: unknown) =>
  v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const rawText = (v: unknown) =>
  v === undefined || v === null
    ? ''
    : typeof v === 'string'
      ? v
      : typeof v === 'boolean'
        ? String(v)
        : null;

function parseBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  const text = rawText(value)?.trim().toLowerCase();
  return text === 'true' ? true : text === 'false' ? false : undefined;
}

function parseStringArray(
  value: unknown,
  field: string,
  issues: KnowledgeFaqImportIssue[],
): string[] | null {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    if (value.trim().length === 0) return [];
    try {
      parsed = JSON.parse(value);
    } catch {
      issues.push(issue(field, 'INVALID_JSON_ARRAY', `${field} 不是合法 JSON 数组`));
      return null;
    }
  }
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
    issues.push(issue(field, 'INVALID_JSON_ARRAY', `${field} 必须是字符串数组`));
    return null;
  }
  return (parsed as string[]).map((v) => v.trim()).filter(Boolean);
}

const ARRAY_RULES = [
  {
    field: 'similarQuestions' as const,
    maxLen: 500,
    maxCount: 50,
    kind: '相似问',
    keyOf: normalizeFaqQuestion,
  },
  {
    field: 'negativeQuestions' as const,
    maxLen: 500,
    maxCount: 50,
    kind: '反例',
    keyOf: normalizeFaqQuestion,
  },
  {
    field: 'answers' as const,
    maxLen: 20_000,
    maxCount: Infinity,
    kind: '答案',
    keyOf: (v: string) => v,
  },
];

export function normalizeFaqEntry(input: unknown): {
  entry: FaqTransferEntry | null;
  issues: KnowledgeFaqImportIssue[];
} {
  const issues: KnowledgeFaqImportIssue[] = [];
  if (typeof input !== 'object' || input === null) {
    return { entry: null, issues: [issue('faq', 'INVALID_ITEM', 'FAQ 必须是对象')] };
  }
  const raw = input as Record<string, unknown>;
  const question = rawText(raw.question)?.trim() ?? '';
  if (!question) issues.push(issue('question', 'QUESTION_REQUIRED', '标准问不能为空'));
  else if (question.length > 500)
    issues.push(issue('question', 'QUESTION_TOO_LONG', '标准问不能超过 500 字'));

  const qKey = normalizeFaqQuestion(question);
  const positives = new Set([qKey]);
  const cleaned: Record<'similarQuestions' | 'negativeQuestions' | 'answers', string[]> = {
    similarQuestions: [],
    negativeQuestions: [],
    answers: [],
  };
  let rawAnswersEmpty = false;

  for (const rule of ARRAY_RULES) {
    const items = parseStringArray(
      raw[rule.field] === undefined && rule.field !== 'answers' ? [] : raw[rule.field],
      rule.field,
      issues,
    );
    if (rule.field === 'answers' && (!items || items.length === 0)) {
      rawAnswersEmpty = true;
      issues.push(issue('answers', 'ANSWER_REQUIRED', FAQ_ANSWER_REQUIRED_MESSAGE));
      continue;
    }
    if (!items) continue;
    const seen = new Set<string>();
    for (const val of items) {
      if (val.length > rule.maxLen) {
        issues.push(
          issue(
            rule.field,
            'DROPPED_INVALID',
            rule.field === 'answers'
              ? '超过 20000 字的答案已忽略'
              : `${rule.kind}超过 ${rule.maxLen} 字已忽略：${val.slice(0, 30)}`,
          ),
        );
        continue;
      }
      const key = rule.keyOf(val);
      if (rule.field === 'similarQuestions' && key === qKey) {
        issues.push(issue(rule.field, 'DROPPED_DUPLICATE', `相似问与标准问相同已忽略：${val}`));
        continue;
      }
      if (rule.field === 'similarQuestions' && positives.has(key)) {
        issues.push(issue(rule.field, 'DROPPED_DUPLICATE', `相似问重复已忽略：${val}`));
        continue;
      }
      if (rule.field === 'negativeQuestions' && positives.has(key)) {
        issues.push(issue(rule.field, 'DROPPED_OVERLAP', `反例与正向问相同已忽略：${val}`));
        continue;
      }
      if (seen.has(key)) {
        issues.push(
          issue(
            rule.field,
            'DROPPED_DUPLICATE',
            `${rule.kind}重复已忽略：${rule.field === 'answers' ? val.slice(0, 30) : val}`,
          ),
        );
        continue;
      }
      seen.add(key);
      if (rule.field === 'similarQuestions') positives.add(key);
      cleaned[rule.field].push(val);
    }
    if (cleaned[rule.field].length > rule.maxCount) {
      issues.push(
        issue(rule.field, 'TOO_MANY_QUESTIONS', `${rule.kind}不能超过 ${rule.maxCount} 条`),
      );
    }
  }
  if (
    !rawAnswersEmpty &&
    cleaned.answers.length === 0 &&
    !issues.some((e) => e.field === 'answers')
  ) {
    issues.push(issue('answers', 'ANSWER_REQUIRED', FAQ_ANSWER_REQUIRED_MESSAGE));
  }

  const stratText = isBlank(raw.answerStrategy)
    ? 'all'
    : rawText(raw.answerStrategy)?.trim().toLowerCase();
  const answerStrategy = stratText === 'all' || stratText === 'random' ? stratText : null;
  if (!answerStrategy)
    issues.push(issue('answerStrategy', 'INVALID_STRATEGY', 'answerStrategy 只能是 all 或 random'));
  const isRecommended = isBlank(raw.isRecommended) ? true : parseBoolean(raw.isRecommended);
  if (isRecommended === undefined)
    issues.push(issue('isRecommended', 'INVALID_BOOLEAN', 'isRecommended 只能是 true 或 false'));
  const enabled = isBlank(raw.enabled) ? true : parseBoolean(raw.enabled);
  if (enabled === undefined)
    issues.push(issue('enabled', 'INVALID_BOOLEAN', 'enabled 只能是 true 或 false'));

  if (
    !question ||
    question.length > 500 ||
    rawAnswersEmpty ||
    !cleaned.answers.length ||
    cleaned.similarQuestions.length > 50 ||
    cleaned.negativeQuestions.length > 50 ||
    !answerStrategy ||
    isRecommended === undefined ||
    enabled === undefined
  ) {
    return { entry: null, issues };
  }
  return { entry: { question, ...cleaned, answerStrategy, isRecommended, enabled }, issues };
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
    payload === null ||
    !Array.isArray((payload as { items?: unknown }).items)
  ) {
    fail('INVALID_INPUT', 'FAQ JSON 必须是 { items: [...] }');
  }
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
    const missing = FAQ_COLUMNS.filter((c) => !header.includes(c));
    if (missing.length > 0) fail('INVALID_INPUT', `FAQ 缺少列：${missing.join(', ')}`);
    const unknown = header.filter((c) => !(FAQ_COLUMNS as readonly string[]).includes(c));
    if (unknown.length > 0) fail('INVALID_INPUT', `FAQ 包含未知列：${unknown.join(', ')}`);
    return (
      parseCsv(content, { bom: true, columns: true, skip_empty_lines: true }) as Array<
        Record<string, string>
      >
    ).map((value, i) => ({ row: i + 1, value }));
  } catch (err) {
    if (err instanceof Error && 'code' in err) throw err;
    fail('INVALID_INPUT', 'FAQ CSV 无法解析');
  }
}

async function parseXlsxRows(content: string): Promise<RawRow[]> {
  const compact = content.replace(/\s+/g, '');
  const data = Buffer.from(compact, 'base64');
  if (!data.length || data.toString('base64').replace(/=+$/u, '') !== compact.replace(/=+$/u, '')) {
    fail('INVALID_INPUT', 'FAQ xlsx content 必须是 base64');
  }
  if (data.length > FAQ_MAX_BYTES) fail('PAYLOAD_TOO_LARGE', 'FAQ xlsx 文件超过 2MiB 上限');

  const [first, ...rest] = await readXlsxSheets(data, FAQ_XLSX_LIMITS);
  if (!first) fail('INVALID_INPUT', 'FAQ xlsx 没有工作表');
  const extras = rest.filter((s) => s.hasNonEmptyCell).map((s) => s.name);
  if (extras.length > 0)
    fail('INVALID_INPUT', `FAQ xlsx 只允许第一张工作表，额外非空工作表：${extras.join(', ')}`);
  if (first.headerProblem) fail('INVALID_INPUT', 'FAQ xlsx 表头不允许公式、富文本或合并单元格');
  if (
    first.header.length !== FAQ_COLUMNS.length ||
    first.header.some((c, i) => c !== FAQ_COLUMNS[i])
  ) {
    fail('INVALID_INPUT', `FAQ xlsx 表头必须依次为：${FAQ_COLUMNS.join(', ')}`);
  }

  const rowNums = new Set(first.rowNumbers.filter((n) => n >= 2));
  const mergedMasks = new Map<number, number>();
  for (const r of first.mergedRanges) {
    if (r.endRow < 2 || r.startCol > FAQ_COLUMNS.length || r.endCol < 1) continue;
    const c1 = Math.max(1, r.startCol);
    const mask = ((1 << (Math.min(FAQ_COLUMNS.length, r.endCol) - c1 + 1)) - 1) << (c1 - 1);
    for (let rn = Math.max(2, r.startRow); rn <= r.endRow; rn += 1) {
      mergedMasks.set(rn, (mergedMasks.get(rn) ?? 0) | mask);
      rowNums.add(rn);
      if (mergedMasks.size > FAQ_MAX_ITEMS)
        fail('PAYLOAD_TOO_LARGE', `FAQ 导入最多 ${FAQ_MAX_ITEMS} 条`);
    }
  }

  const rows: RawRow[] = [];
  for (const rn of [...rowNums].sort((a, b) => a - b)) {
    const mask = mergedMasks.get(rn) ?? 0;
    const value: Record<string, unknown> = {};
    const problems: string[] = [];
    let nonEmpty = false;
    for (const [idx, col] of FAQ_COLUMNS.entries()) {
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
    if (rows.length > FAQ_MAX_ITEMS) break;
  }
  return rows;
}

const PARSERS = { json: parseJsonRows, csv: parseCsvRows, xlsx: parseXlsxRows };

export async function parseFaqImport(input: {
  format: 'json' | 'csv' | 'xlsx';
  content: string;
}): Promise<FaqParsedRow[]> {
  if (input.format !== 'xlsx' && Buffer.byteLength(input.content, 'utf8') > FAQ_MAX_BYTES) {
    fail('PAYLOAD_TOO_LARGE', 'FAQ 导入内容超过 2MiB 上限');
  }
  const rawRows = await PARSERS[input.format](input.content);
  if (!rawRows.length) fail('INVALID_INPUT', 'FAQ 导入内容为空');
  if (rawRows.length > FAQ_MAX_ITEMS) fail('PAYLOAD_TOO_LARGE', `FAQ 导入最多 ${FAQ_MAX_ITEMS} 条`);

  const parsed = rawRows.map((raw) => {
    const problems = raw.value.__problems;
    const norm = normalizeFaqEntry(raw.value);
    return Array.isArray(problems) && problems.length > 0
      ? {
          row: raw.row,
          entry: null,
          issues: [
            issue('row', 'INVALID_CELL', `单元格不合法：${problems.join('；')}`),
            ...norm.issues,
          ],
        }
      : { row: raw.row, ...norm };
  });
  const totalBytes = parsed.reduce(
    (sum, r) =>
      r.entry
        ? sum +
          [
            r.entry.question,
            ...r.entry.similarQuestions,
            ...r.entry.negativeQuestions,
            ...r.entry.answers,
          ].reduce((s, v) => s + Buffer.byteLength(v, 'utf8'), 0)
        : sum,
    0,
  );
  if (totalBytes > FAQ_MAX_BYTES) fail('PAYLOAD_TOO_LARGE', 'FAQ 导入归一化后正文超过 2MiB 上限');
  return parsed;
}

export const newFaqImportBatchId = () => `kfib_${crypto.randomUUID()}`;
const csvCell = (v: string) => (/[",\r\n]|^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function serializeFaqExport(format: 'json' | 'csv', items: FaqTransferEntry[]): string {
  if (items.length > FAQ_MAX_ITEMS)
    fail('PAYLOAD_TOO_LARGE', `FAQ 导出最多 ${FAQ_MAX_ITEMS} 条，请缩小范围`);
  if (format === 'json') return JSON.stringify({ items }, null, 2);
  const lines = [
    FAQ_COLUMNS.join(','),
    ...items.map((item) =>
      [
        item.question,
        JSON.stringify(item.similarQuestions),
        JSON.stringify(item.negativeQuestions),
        JSON.stringify(item.answers),
        item.answerStrategy,
        String(item.isRecommended),
        String(item.enabled),
      ]
        .map(csvCell)
        .join(','),
    ),
  ];
  return `\uFEFF${lines.join('\n')}\n`;
}
