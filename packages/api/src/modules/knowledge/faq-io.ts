import { fail, isAppError, sha256Hex } from '@agentport/core';
import type * as S from '@agentport/shared';
import { FAQ_ANSWER_REQUIRED_MESSAGE } from '@agentport/shared';
import { parse as parseCsv } from 'csv-parse/sync';
import { Converter } from 'opencc-js';
import type { z } from 'zod';
import { decodeZipEntries, strictUtf8, type ZipFileEntry } from '../../lib/package-zip.js';

const MAX_ITEMS = 500;
export const FAQ_MAX_BYTES = 2 * 1024 * 1024;
const XLSX_LIM = { maxEntries: 100, maxUncompressedBytes: 32 * 1024 * 1024 };
const XLSX_ERR = 'FAQ xlsx 无法解析';
const CELL_ERR = '只支持字符串或布尔常量单元格';
const COLS = [
  'question',
  'similarQuestions',
  'negativeQuestions',
  'answers',
  'answerStrategy',
  'isRecommended',
  'enabled',
] as const;

export type FaqTransferEntry = S.KnowledgeFaqTransferEntry;
export type FaqInput = z.infer<typeof S.knowledgeFaqInputSchema>;
export interface FaqExistingEntry {
  documentId: string;
  faq: S.KnowledgeFaq;
  enabled: boolean;
  latestDraftVersionId: string | null;
  publishedVersionId: string | null;
  updatedAt: string;
}

const URL_RE = /(?:https?:\/\/|www\.)\S+/gi;
const PUNCT_RE =
  /^[\s?.!,;:'"()[\]{}<>，。！？；：、（）【】《》“”‘’]+|[\s?.!,;:'"()[\]{}<>，。！？；：、（）【】《》“”‘’]+$/g;
const HAN_SP = /(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu;
const toSimp = Converter({ from: 't', to: 'cn' });
function bad(m: string): never {
  fail('INVALID_INPUT', m);
}
function tooBig(m: string): never {
  fail('PAYLOAD_TOO_LARGE', m);
}

export const normalizeFaqQuestion = (v: string) =>
  toSimp(v.trim().replace(URL_RE, ' ').toLowerCase())
    .replace(PUNCT_RE, '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .replace(HAN_SP, '')
    .trim();

const uniqSorted = (vs: string[], f: (s: string) => string) =>
  [...new Set(vs.map(f).filter(Boolean))].sort();
const faqHash = (f: S.KnowledgeFaq) =>
  sha256Hex(
    JSON.stringify([
      normalizeFaqQuestion(f.question),
      uniqSorted(f.similarQuestions, normalizeFaqQuestion),
      uniqSorted(f.negativeQuestions, normalizeFaqQuestion),
      uniqSorted(f.answers, (s) => s.trim()),
    ]),
  );

const iss = (field: string, code: string, message: string): S.KnowledgeFaqImportIssue => ({
  field,
  code,
  message,
});
const blank = (v: unknown) => v == null || (typeof v === 'string' && !v.trim());
const rawStr = (v: unknown) =>
  v == null ? '' : typeof v === 'string' ? v : typeof v === 'boolean' ? String(v) : null;
const toBool = (v: unknown) => {
  if (typeof v === 'boolean') return v;
  const t = rawStr(v)?.trim().toLowerCase();
  return t === 'true' ? true : t === 'false' ? false : undefined;
};

function parseArr(v: unknown, field: string, out: S.KnowledgeFaqImportIssue[]): string[] | null {
  let p: unknown = v;
  if (typeof v === 'string') {
    if (!v.trim()) return [];
    try {
      p = JSON.parse(v);
    } catch {
      out.push(iss(field, 'INVALID_JSON_ARRAY', `${field} 不是合法 JSON 数组`));
      return null;
    }
  }
  if (!Array.isArray(p) || p.some((e) => typeof e !== 'string')) {
    out.push(iss(field, 'INVALID_JSON_ARRAY', `${field} 必须是字符串数组`));
    return null;
  }
  return p as string[];
}

export function normalizeFaqEntry(input: unknown): {
  entry: FaqTransferEntry | null;
  issues: S.KnowledgeFaqImportIssue[];
} {
  if (typeof input !== 'object' || input === null)
    return { entry: null, issues: [iss('faq', 'INVALID_ITEM', 'FAQ 必须是对象')] };
  const issues: S.KnowledgeFaqImportIssue[] = [];
  const push = (f: string, c: string, m: string) => issues.push(iss(f, c, m));
  const raw = input as Record<string, unknown>;
  const q = rawStr(raw.question)?.trim() ?? '';
  if (!q) push('question', 'QUESTION_REQUIRED', '标准问不能为空');
  else if (q.length > 500) push('question', 'QUESTION_TOO_LONG', '标准问不能超过 500 字');

  const arrs = {
    similarQuestions: [] as string[],
    negativeQuestions: [] as string[],
    answers: [] as string[],
  };
  for (const f of ['similarQuestions', 'negativeQuestions', 'answers'] as const) {
    const p = parseArr(raw[f] === undefined && f !== 'answers' ? [] : raw[f], f, issues);
    if (p) arrs[f] = p.map((s) => s.trim()).filter(Boolean);
  }
  if (!arrs.answers.length) push('answers', 'ANSWER_REQUIRED', FAQ_ANSWER_REQUIRED_MESSAGE);

  const st = blank(raw.answerStrategy) ? 'all' : rawStr(raw.answerStrategy)?.trim().toLowerCase();
  const answerStrategy = st === 'all' || st === 'random' ? st : null;
  if (!answerStrategy)
    push('answerStrategy', 'INVALID_STRATEGY', 'answerStrategy 只能是 all 或 random');
  const isRecommended = blank(raw.isRecommended) ? true : toBool(raw.isRecommended);
  if (isRecommended === undefined)
    push('isRecommended', 'INVALID_BOOLEAN', 'isRecommended 只能是 true 或 false');
  const enabled = blank(raw.enabled) ? true : toBool(raw.enabled);
  if (enabled === undefined) push('enabled', 'INVALID_BOOLEAN', 'enabled 只能是 true 或 false');

  const qKey = normalizeFaqQuestion(q);
  const pos = new Set<string>([qKey]);
  const filterQ = (
    list: string[],
    field: 'similarQuestions' | 'negativeQuestions',
    label: string,
    seen: Set<string>,
    overlap?: Set<string>,
  ) => {
    const out: string[] = [];
    for (const v of list) {
      if (v.length > 500)
        push(field, 'DROPPED_INVALID', `${label}超过 500 字已忽略：${v.slice(0, 30)}`);
      else {
        const k = normalizeFaqQuestion(v);
        if (overlap?.has(k)) push(field, 'DROPPED_OVERLAP', `${label}与正向问相同已忽略：${v}`);
        else if (!overlap && k === qKey)
          push(field, 'DROPPED_DUPLICATE', `${label}与标准问相同已忽略：${v}`);
        else if (seen.has(k)) push(field, 'DROPPED_DUPLICATE', `${label}重复已忽略：${v}`);
        else {
          seen.add(k);
          out.push(v);
        }
      }
    }
    if (out.length > 50) push(field, 'TOO_MANY_QUESTIONS', `${label}不能超过 50 条`);
    return out;
  };
  const sim = filterQ(arrs.similarQuestions, 'similarQuestions', '相似问', pos);
  const neg = filterQ(arrs.negativeQuestions, 'negativeQuestions', '反例', new Set(), pos);
  const ans: string[] = [];
  const ansKeys = new Set<string>();
  for (const v of arrs.answers) {
    if (v.length > 20_000) push('answers', 'DROPPED_INVALID', '超过 20000 字的答案已忽略');
    else if (ansKeys.has(v))
      push('answers', 'DROPPED_DUPLICATE', `答案重复已忽略：${v.slice(0, 30)}`);
    else {
      ansKeys.add(v);
      ans.push(v);
    }
  }
  if (!ans.length && !issues.some((e) => e.field === 'answers'))
    push('answers', 'ANSWER_REQUIRED', FAQ_ANSWER_REQUIRED_MESSAGE);

  const ok =
    q.length > 0 &&
    q.length <= 500 &&
    arrs.answers.length > 0 &&
    ans.length > 0 &&
    sim.length <= 50 &&
    neg.length <= 50 &&
    answerStrategy !== null &&
    isRecommended !== undefined &&
    enabled !== undefined;
  return {
    entry: ok
      ? {
          question: q,
          similarQuestions: sim,
          negativeQuestions: neg,
          answers: ans,
          answerStrategy,
          isRecommended,
          enabled,
        }
      : null,
    issues,
  };
}

type RawRow = { row: number; value: Record<string, unknown> };
type XRec = Record<string, unknown>;
type SharedStr = { text: string } | { rich: true };
type Merge = { r1: number; r2: number; c1: number; c2: number };

const asRec = (v: unknown): XRec | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as XRec) : null;
const loc = (k: string) => k.slice(k.indexOf(':') + 1);
const xChild = (n: XRec, name: string) =>
  Object.entries(n).find(
    ([k]) => !k.startsWith('@') && !k.startsWith('?') && k !== '#text' && loc(k) === name,
  )?.[1];
const xRec = (n: XRec | null, name: string) => (n ? asRec(xChild(n, name)) : null);
const xList = (n: XRec | null, name: string): XRec[] => {
  const v = n ? xChild(n, name) : undefined;
  return (Array.isArray(v) ? v : v === undefined ? [] : [v])
    .map(asRec)
    .filter((r): r is XRec => r !== null);
};
const xAttr = (n: XRec, name: string, ns = false): string | undefined => {
  if (!ns) return typeof n[`@${name}`] === 'string' ? (n[`@${name}`] as string) : undefined;
  if (typeof n[`@r:${name}`] === 'string') return n[`@r:${name}`] as string;
  return Object.entries(n).find(
    ([k, v]) =>
      k.startsWith('@') &&
      !k.startsWith('@xmlns') &&
      loc(k.slice(1)) === name &&
      typeof v === 'string',
  )?.[1] as string | undefined;
};
const xText = (v: unknown) =>
  typeof v === 'string'
    ? v
    : typeof asRec(v)?.['#text'] === 'string'
      ? (asRec(v)?.['#text'] as string)
      : '';

function parseXml(e: ZipFileEntry): XRec {
  let raw: string;
  try {
    raw = strictUtf8.decode(e.data);
  } catch {
    bad(XLSX_ERR);
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(raw)) bad(XLSX_ERR);
  try {
    const r = asRec(Bun.XML.parse(raw));
    if (!r) bad(XLSX_ERR);
    return r;
  } catch (err) {
    if (isAppError(err)) throw err;
    bad(XLSX_ERR);
  }
}

function resolveTarget(t: string) {
  const norm = t.replace(/\\/g, '/');
  const parts: string[] = [];
  for (const s of (norm.startsWith('/') ? norm.slice(1) : `xl/${norm}`).split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') {
      if (!parts.length) bad(XLSX_ERR);
      parts.pop();
    } else parts.push(s);
  }
  return parts.join('/');
}

function parseAddr(ref: string) {
  const m = /^([A-Za-z]+)(\d+)$/.exec(ref);
  if (!m?.[1] || !m[2]) return null;
  let col = 0;
  for (const ch of m[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  const row = Number(m[2]);
  return Number.isSafeInteger(row) && row >= 1 && Number.isSafeInteger(col) && col >= 1
    ? { row, col }
    : null;
}

function parseSheet(entry: ZipFileEntry) {
  const ws = xRec(parseXml(entry), 'worksheet');
  if (!ws) bad(XLSX_ERR);
  const rows = new Map<number, Map<number, XRec>>();
  let nextRow = 1;
  for (const rn of xList(xRec(ws, 'sheetData'), 'row')) {
    const ra = xAttr(rn, 'r');
    if (ra !== undefined && !/^\d+$/.test(ra)) bad(XLSX_ERR);
    const rNum = ra !== undefined ? Number(ra) : nextRow;
    if (!Number.isSafeInteger(rNum) || rNum < 1) bad(XLSX_ERR);
    nextRow = rNum + 1;
    const cells = rows.get(rNum) ?? new Map<number, XRec>();
    rows.set(rNum, cells);
    let nextCol = 1;
    for (const cn of xList(rn, 'c')) {
      const ref = xAttr(cn, 'r');
      const a = ref === undefined ? null : parseAddr(ref);
      if (ref !== undefined && !a) bad(XLSX_ERR);
      const cNum = a ? a.col : nextCol;
      nextCol = cNum + 1;
      cells.set(cNum, cn);
    }
  }
  const merges: Merge[] = [];
  for (const item of xList(xRec(ws, 'mergeCells'), 'mergeCell')) {
    const ref = xAttr(item, 'ref');
    if (!ref) continue;
    const [aRef, bRef = aRef] = ref.split(':');
    const [a, b] = [aRef ? parseAddr(aRef) : null, bRef ? parseAddr(bRef) : null];
    if (!a || !b) bad(XLSX_ERR);
    merges.push({
      r1: Math.min(a.row, b.row),
      r2: Math.max(a.row, b.row),
      c1: Math.min(a.col, b.col),
      c2: Math.max(a.col, b.col),
    });
  }
  return { rows, merges };
}

function cellText(cell: XRec | undefined, merged: boolean, shared: readonly SharedStr[]) {
  if (merged) return { problem: '合并单元格' };
  if (!cell) return { text: '' };
  if (xChild(cell, 'f') !== undefined) return { problem: CELL_ERR };
  const [v, inl, t] = [xChild(cell, 'v'), xChild(cell, 'is'), xAttr(cell, 't')];
  if (v === undefined && inl === undefined) return { text: '' };
  if (t === 's') {
    if (v === undefined) return { text: '' };
    const idx = xText(v).trim();
    const e = /^\d+$/.test(idx) ? shared[Number(idx)] : undefined;
    return e && !('rich' in e) ? { text: e.text } : { problem: CELL_ERR };
  }
  if (t === 'inlineStr') {
    const n = asRec(inl);
    if (!n) return { text: typeof inl === 'string' ? inl : '' };
    if (xChild(n, 'r') !== undefined) return { problem: CELL_ERR };
    const tv = xChild(n, 't');
    return { text: tv === undefined ? '' : xText(tv) };
  }
  if (t === 'str') return { text: v === undefined ? '' : xText(v) };
  if (t === 'b') {
    if (v === undefined) return { text: '' };
    const r = xText(v).trim();
    if (r === '1' || r === 'true') return { text: 'true' };
    if (r === '0' || r === 'false') return { text: 'false' };
  }
  return { problem: CELL_ERR };
}

async function parseXlsxRows(content: string): Promise<RawRow[]> {
  const compact = content.replace(/\s+/g, '');
  const data = Buffer.from(compact, 'base64');
  if (!data.length || data.toString('base64').replace(/=+$/u, '') !== compact.replace(/=+$/u, ''))
    bad('FAQ xlsx content 必须是 base64');
  if (data.length > FAQ_MAX_BYTES) tooBig('FAQ xlsx 文件超过 2MiB 上限');

  let entries: Map<string, ZipFileEntry>;
  try {
    entries = await decodeZipEntries(data, XLSX_LIM);
  } catch (err) {
    if (isAppError(err)) {
      if (err.message.includes('解压后总大小')) tooBig('FAQ xlsx 解压后超过 32MiB 上限');
      throw err;
    }
    bad('FAQ xlsx 无法解压');
  }
  const wbE = entries.get('xl/workbook.xml');
  if (!wbE) bad('FAQ xlsx 没有工作表');
  const wb = xRec(parseXml(wbE), 'workbook');
  if (!wb) bad(XLSX_ERR);
  const refs = xList(xRec(wb, 'sheets'), 'sheet').map((i) => ({
    name: xAttr(i, 'name') ?? '',
    relId: xAttr(i, 'id', true),
  }));
  if (!refs.length) bad('FAQ xlsx 没有工作表');

  const relsE = entries.get('xl/_rels/workbook.xml.rels');
  const rels = relsE ? xRec(parseXml(relsE), 'Relationships') : null;
  if (!rels) bad(XLSX_ERR);
  const relMap = new Map<string, string>();
  let sstPath = 'xl/sharedStrings.xml';
  for (const r of xList(rels, 'Relationship')) {
    const [id, tgt] = [xAttr(r, 'Id'), xAttr(r, 'Target')];
    if (!id || !tgt) continue;
    const res = resolveTarget(tgt);
    relMap.set(id, res);
    if (xAttr(r, 'Type')?.endsWith('/sharedStrings')) sstPath = res;
  }

  const [first, ...rest] = refs.map((ref) => {
    const e = ref.relId ? entries.get(relMap.get(ref.relId) ?? '') : undefined;
    if (!e) bad(XLSX_ERR);
    return { name: ref.name, sheet: parseSheet(e) };
  });
  if (!first) bad('FAQ xlsx 没有工作表');
  const extras = rest
    .filter(({ sheet }) =>
      [...sheet.rows.values()].some((r) =>
        [...r.values()].some((c) => {
          const n = xRec(c, 'is');
          return (
            xChild(c, 'f') !== undefined ||
            xText(xChild(c, 'v')) !== '' ||
            Boolean(n && (xChild(n, 'r') !== undefined || xText(xChild(n, 't')) !== ''))
          );
        }),
      ),
    )
    .map((s) => s.name);
  if (extras.length) bad(`FAQ xlsx 只允许第一张工作表，额外非空工作表：${extras.join(', ')}`);

  const sstE = entries.get(sstPath);
  const shared: SharedStr[] = (() => {
    if (!sstE) return [];
    const raw = xChild(parseXml(sstE), 'sst');
    if (typeof raw === 'string' && !raw.trim()) return [];
    const sst = asRec(raw);
    if (!sst) bad(XLSX_ERR);
    return xList(sst, 'si').map(
      (si): SharedStr =>
        xChild(si, 'r') !== undefined
          ? { rich: true }
          : { text: xChild(si, 't') === undefined ? '' : xText(xChild(si, 't')) },
    );
  })();

  const fs = first.sheet;
  const hCells = fs.rows.get(1);
  const header: string[] = [];
  let hProb = fs.merges.some((r) => r.r1 <= 1 && r.r2 >= 1);
  if (hCells && !hProb) {
    for (const col of [...hCells.keys()].sort((a, b) => a - b)) {
      const c = hCells.get(col);
      if (
        !c ||
        (xChild(c, 'f') === undefined &&
          xChild(c, 'v') === undefined &&
          xChild(c, 'is') === undefined)
      )
        continue;
      const p = cellText(c, false, shared);
      if ('problem' in p) {
        hProb = true;
        break;
      }
      header.push(p.text.trim());
    }
  }
  if (hProb) bad('FAQ xlsx 表头不允许公式、富文本或合并单元格');
  if (header.length !== COLS.length || header.some((c, i) => c !== COLS[i]))
    bad(`FAQ xlsx 表头必须依次为：${COLS.join(', ')}`);

  const rowNums = new Set<number>([...fs.rows.keys()].filter((n) => n >= 2));
  const [seenM, maskByRow] = [new Set<string>(), new Map<number, number>()];
  for (const r of fs.merges) {
    if (r.r2 < 2 || r.c1 > COLS.length || r.c2 < 1) continue;
    const c1 = Math.max(1, r.c1);
    const mask = ((1 << (Math.min(COLS.length, r.c2) - c1 + 1)) - 1) << (c1 - 1);
    const sRow = Math.max(2, r.r1);
    const key = `${sRow}:${r.r2}:${mask}`;
    if (seenM.has(key)) continue;
    seenM.add(key);
    for (let n = sRow; n <= r.r2; n += 1) {
      maskByRow.set(n, (maskByRow.get(n) ?? 0) | mask);
      rowNums.add(n);
      if (maskByRow.size > MAX_ITEMS) tooBig(`FAQ 导入最多 ${MAX_ITEMS} 条`);
    }
  }

  const out: RawRow[] = [];
  for (const rn of [...rowNums].sort((a, b) => a - b)) {
    const [cells, mask] = [fs.rows.get(rn), maskByRow.get(rn) ?? 0];
    const val: Record<string, unknown> = {};
    const probs: string[] = [];
    let nonEmpty = false;
    for (const [idx, col] of COLS.entries()) {
      const c = cellText(cells?.get(idx + 1), (mask & (1 << idx)) !== 0, shared);
      if ('problem' in c) probs.push(`${col}: ${c.problem}`);
      else {
        if (c.text.trim()) nonEmpty = true;
        val[col] = c.text;
      }
    }
    if (!nonEmpty && !probs.length) continue;
    if (probs.length) val.__problems = probs;
    out.push({ row: out.length + 1, value: val });
    if (out.length > MAX_ITEMS) break;
  }
  return out;
}

function parseJsonRows(content: string): RawRow[] {
  let payload: unknown;
  try {
    payload = JSON.parse(content);
  } catch {
    bad('FAQ JSON 无法解析');
  }
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !Array.isArray((payload as { items?: unknown }).items)
  )
    bad('FAQ JSON 必须是 { items: [...] }');
  return (payload as { items: unknown[] }).items.map((v, i) => ({
    row: i + 1,
    value: typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : { question: v },
  }));
}

function parseCsvRows(content: string): RawRow[] {
  let header: string[];
  try {
    header =
      (parseCsv(content, { bom: true, to_line: 1, skip_empty_lines: true }) as string[][])[0] ?? [];
  } catch {
    bad('FAQ CSV 无法解析');
  }
  const missing = COLS.filter((c) => !header.includes(c));
  if (missing.length) bad(`FAQ 缺少列：${missing.join(', ')}`);
  const unknown = header.filter((c) => !(COLS as readonly string[]).includes(c));
  if (unknown.length) bad(`FAQ 包含未知列：${unknown.join(', ')}`);
  try {
    return (
      parseCsv(content, { bom: true, columns: true, skip_empty_lines: true }) as Array<
        Record<string, string>
      >
    ).map((value, i) => ({ row: i + 1, value }));
  } catch {
    bad('FAQ CSV 无法解析');
  }
}

export async function parseFaqImport(input: { format: 'json' | 'csv' | 'xlsx'; content: string }) {
  if (input.format !== 'xlsx' && Buffer.byteLength(input.content, 'utf8') > FAQ_MAX_BYTES)
    tooBig('FAQ 导入内容超过 2MiB 上限');
  const raw =
    input.format === 'json'
      ? parseJsonRows(input.content)
      : input.format === 'csv'
        ? parseCsvRows(input.content)
        : await parseXlsxRows(input.content);
  if (!raw.length) bad('FAQ 导入内容为空');
  if (raw.length > MAX_ITEMS) tooBig(`FAQ 导入最多 ${MAX_ITEMS} 条`);
  const parsed = raw.map((r) => {
    const probs = r.value.__problems;
    const norm = normalizeFaqEntry(r.value);
    return Array.isArray(probs) && probs.length
      ? {
          row: r.row,
          entry: null,
          issues: [iss('row', 'INVALID_CELL', `单元格不合法：${probs.join('；')}`), ...norm.issues],
        }
      : { row: r.row, entry: norm.entry, issues: norm.issues };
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
          ].reduce((n, v) => n + Buffer.byteLength(v, 'utf8'), 0)
        : sum,
    0,
  );
  if (totalBytes > FAQ_MAX_BYTES) tooBig('FAQ 导入归一化后正文超过 2MiB 上限');
  return parsed;
}

const posKeys = (e: S.KnowledgeFaq) =>
  [e.question, ...e.similarQuestions].map(normalizeFaqQuestion);

export function planFaqImport(input: {
  mode: 'append' | 'replace';
  rows: Awaited<ReturnType<typeof parseFaqImport>>;
  existing: FaqExistingEntry[];
  newDocumentId: () => string;
}) {
  const results: S.KnowledgeFaqImportResult[] = [];
  const drafts: Array<{
    operation: 'add' | 'merge';
    documentId: string;
    faq: S.KnowledgeFaq;
    enabled: boolean;
  }> = [];
  const byHash = new Map(input.existing.map((s) => [faqHash(s.faq), s]));
  const exPos = new Set(input.existing.flatMap((s) => posKeys(s.faq)));
  const [seen, seenPos] = [new Map<string, string>(), new Set<string>()];

  for (const row of input.rows) {
    const push = (
      status: S.KnowledgeFaqImportResult['status'],
      operation: S.KnowledgeFaqImportResult['operation'],
      extra?: Partial<S.KnowledgeFaqImportResult>,
    ) => results.push({ row: row.row, status, operation, issues: row.issues, ...extra });
    if (!row.entry) {
      push('failed', null);
      continue;
    }
    const e = row.entry;
    const hash = faqHash(e);
    const flags = `${e.answerStrategy}|${e.isRecommended}|${e.enabled}`;
    const pos = posKeys(e);
    const reject = (code: string, msg: string) =>
      push('failed', null, { issues: [...row.issues, iss('faq', code, msg)] });
    const addNew = () => {
      const documentId = input.newDocumentId();
      drafts.push({ operation: 'add', documentId, faq: e, enabled: e.enabled });
      push(row.issues.length ? 'partial_failed' : 'success', 'add', {
        documentId,
        expectedVersionId: null,
      });
    };

    const dup = seen.get(hash);
    if (dup !== undefined) {
      if (dup === flags) push('skipped', 'skip');
      else reject('BATCH_CONFLICT', '批内同一正文但运营标记不同，后者不覆盖');
      continue;
    }
    if (pos.some((k) => seenPos.has(k))) {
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
        push('skipped', 'skip', { documentId: ex.documentId });
      } else {
        const allPos = new Set(
          posKeys({
            ...ex.faq,
            similarQuestions: [...ex.faq.similarQuestions, ...e.similarQuestions],
          }),
        );
        const mIssues: S.KnowledgeFaqImportIssue[] = [];
        const mergeF = (f: 'similarQuestions' | 'negativeQuestions') => {
          const out: string[] = [];
          const s = new Set<string>();
          for (const v of [...ex.faq[f], ...e[f]]) {
            const k = normalizeFaqQuestion(v);
            if (s.has(k)) continue;
            s.add(k);
            if (f === 'negativeQuestions' && allPos.has(k))
              mIssues.push(iss(f, 'DROPPED_OVERLAP', `反例与正向问相同已忽略：${v}`));
            else out.push(v);
          }
          return out;
        };
        drafts.push({
          operation: 'merge',
          documentId: ex.documentId,
          enabled: e.enabled,
          faq: {
            ...e,
            question: ex.faq.question,
            similarQuestions: mergeF('similarQuestions'),
            negativeQuestions: mergeF('negativeQuestions'),
          },
        });
        const issues = [...row.issues, ...mIssues];
        push(issues.length ? 'partial_failed' : 'success', 'merge', {
          documentId: ex.documentId,
          expectedVersionId: ex.publishedVersionId,
          issues,
        });
      }
    } else if (input.mode === 'append' && pos.some((k) => exPos.has(k))) {
      reject('QUESTION_CONFLICT', '正向问与库内已有 FAQ 重复；修改答案请走逐条编辑');
    } else addNew();
    seen.set(hash, flags);
    for (const k of pos) seenPos.add(k);
  }

  const count = (fn: (r: S.KnowledgeFaqImportResult) => boolean) => results.filter(fn).length;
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

export function serializeFaqExport(format: 'json' | 'csv', items: FaqTransferEntry[]): string {
  if (items.length > MAX_ITEMS) tooBig(`FAQ 导出最多 ${MAX_ITEMS} 条，请缩小范围`);
  if (format === 'json') return JSON.stringify({ items }, null, 2);
  const lines = [
    COLS.join(','),
    ...items.map((i) =>
      [
        i.question,
        JSON.stringify(i.similarQuestions),
        JSON.stringify(i.negativeQuestions),
        JSON.stringify(i.answers),
        i.answerStrategy,
        String(i.isRecommended),
        String(i.enabled),
      ]
        .map(csvCell)
        .join(','),
    ),
  ];
  return `\uFEFF${lines.join('\n')}\n`;
}
