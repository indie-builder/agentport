import { createRequire } from 'node:module';

import { fail, isAppError, sha256Hex } from '@agentport/core';
import type * as S from '@agentport/shared';
import { FAQ_ANSWER_REQUIRED_MESSAGE } from '@agentport/shared';
import { parse as parseCsv } from 'csv-parse/sync';
import type * as OpenCC from 'opencc-js/t2cn';
import type { z } from 'zod';

import * as Z from '../../lib/package-zip.js';

const MAX_ITEMS = 500;
export const FAQ_MAX_BYTES = 2 * 1024 * 1024;
const XLSX_LIM = { maxEntries: 100, maxUncompressedBytes: 32 * 1024 * 1024 };
const [XLSX_ERR, CELL_ERR] = ['FAQ xlsx 无法解析', '只支持字符串或布尔常量单元格'];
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
const requireFromHere = createRequire(import.meta.url);
let toSimpFn: ((text: string) => string) | undefined;
const toSimp = (text: string) => {
  const fn = (toSimpFn ??= (requireFromHere('opencc-js/t2cn') as typeof OpenCC).Converter({ from: 't', to: 'cn' }));
  return fn(text);
};
const bad: typeof Z.invalid = Z.invalid;
const tooBig = (m: string): never => fail('PAYLOAD_TOO_LARGE', m);
const iss = (field: string, code: string, message: string): S.KnowledgeFaqImportIssue => ({ field, code, message });
const blank = (v: unknown) => v == null || (typeof v === 'string' && !v.trim());
const rawStr = (v: unknown) => (v == null ? '' : typeof v === 'string' ? v : typeof v === 'boolean' ? String(v) : null);

export const normalizeFaqQuestion = (v: string) =>
  toSimp(v.trim().replace(URL_RE, ' ').toLowerCase())
    .replace(PUNCT_RE, '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .replace(HAN_SP, '')
    .trim();

const uniqSorted = (vs: string[], f: (s: string) => string) => [...new Set(vs.map(f).filter(Boolean))].sort();
const faqHash = (f: S.KnowledgeFaq) =>
  sha256Hex(
    JSON.stringify([
      normalizeFaqQuestion(f.question),
      uniqSorted(f.similarQuestions, normalizeFaqQuestion),
      uniqSorted(f.negativeQuestions, normalizeFaqQuestion),
      uniqSorted(f.answers, (s) => s.trim()),
    ]),
  );

function parseArr(v: unknown, field: string, out: S.KnowledgeFaqImportIssue[]): string[] {
  let p: unknown = v;
  if (typeof v === 'string') {
    if (!v.trim()) return [];
    try {
      p = JSON.parse(v);
    } catch {
      out.push(iss(field, 'INVALID_JSON_ARRAY', `${field} 不是合法 JSON 数组`));
      return [];
    }
  }
  if (!Array.isArray(p) || p.some((e) => typeof e !== 'string')) {
    out.push(iss(field, 'INVALID_JSON_ARRAY', `${field} 必须是字符串数组`));
    return [];
  }
  return (p as string[]).map((s) => s.trim()).filter(Boolean);
}

export function normalizeFaqEntry(input: unknown): {
  entry: FaqTransferEntry | null;
  issues: S.KnowledgeFaqImportIssue[];
} {
  if (!Z.isRec(input)) return { entry: null, issues: [iss('faq', 'INVALID_ITEM', 'FAQ 必须是对象')] };
  const issues: S.KnowledgeFaqImportIssue[] = [];
  const push = (f: string, c: string, m: string) => issues.push(iss(f, c, m));
  const q = rawStr(input.question)?.trim() ?? '';
  if (!q) push('question', 'QUESTION_REQUIRED', '标准问不能为空');
  else if (q.length > 500) push('question', 'QUESTION_TOO_LONG', '标准问不能超过 500 字');
  const [simRaw, negRaw, ansRaw] = [
    parseArr(input.similarQuestions ?? [], 'similarQuestions', issues),
    parseArr(input.negativeQuestions ?? [], 'negativeQuestions', issues),
    parseArr(input.answers, 'answers', issues),
  ];
  if (!ansRaw.length) push('answers', 'ANSWER_REQUIRED', FAQ_ANSWER_REQUIRED_MESSAGE);
  const st = blank(input.answerStrategy) ? 'all' : rawStr(input.answerStrategy)?.trim().toLowerCase();
  const answerStrategy = st === 'all' || st === 'random' ? st : null;
  if (!answerStrategy) push('answerStrategy', 'INVALID_STRATEGY', 'answerStrategy 只能是 all 或 random');
  const flags: Partial<Record<'isRecommended' | 'enabled', boolean>> = {};
  for (const f of ['isRecommended', 'enabled'] as const) {
    const t = blank(input[f]) ? 'true' : rawStr(input[f])?.trim().toLowerCase();
    if (t === 'true' || t === 'false') flags[f] = t === 'true';
    else push(f, 'INVALID_BOOLEAN', `${f} 只能是 true 或 false`);
  }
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
      if (v.length > 500) {
        push(field, 'DROPPED_INVALID', `${label}超过 500 字已忽略：${v.slice(0, 30)}`);
        continue;
      }
      const k = normalizeFaqQuestion(v);
      if (overlap?.has(k)) push(field, 'DROPPED_OVERLAP', `${label}与正向问相同已忽略：${v}`);
      else if (seen.has(k))
        push(field, 'DROPPED_DUPLICATE', `${label}${!overlap && k === qKey ? '与标准问相同' : '重复'}已忽略：${v}`);
      else {
        seen.add(k);
        out.push(v);
      }
    }
    if (out.length > 50) push(field, 'TOO_MANY_QUESTIONS', `${label}不能超过 50 条`);
    return out;
  };
  const [sim, neg] = [
    filterQ(simRaw, 'similarQuestions', '相似问', pos),
    filterQ(negRaw, 'negativeQuestions', '反例', new Set(), pos),
  ];
  const [ans, ansKeys] = [[] as string[], new Set<string>()];
  for (const v of ansRaw) {
    if (v.length > 20_000) push('answers', 'DROPPED_INVALID', '超过 20000 字的答案已忽略');
    else if (ansKeys.has(v)) push('answers', 'DROPPED_DUPLICATE', `答案重复已忽略：${v.slice(0, 30)}`);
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
    ans.length > 0 &&
    sim.length <= 50 &&
    neg.length <= 50 &&
    answerStrategy !== null &&
    flags.isRecommended !== undefined &&
    flags.enabled !== undefined;
  return {
    entry: ok
      ? {
          question: q,
          similarQuestions: sim,
          negativeQuestions: neg,
          answers: ans,
          answerStrategy,
          isRecommended: flags.isRecommended as boolean,
          enabled: flags.enabled as boolean,
        }
      : null,
    issues,
  };
}

type RawRow = { row: number; value: Record<string, unknown> };
type XRec = Record<string, unknown>;
type SharedStr = { text: string } | { rich: true };
const loc = (k: string) => k.slice(k.indexOf(':') + 1);
const xVal = (n: XRec | null, name: string) =>
  n
    ? Object.entries(n).find(([k]) => !k.startsWith('@') && !k.startsWith('?') && k !== '#text' && loc(k) === name)?.[1]
    : undefined;
const xRec = (n: XRec | null, name: string): XRec | null => {
  const v = xVal(n, name);
  return Z.isObj(v) ? v : null;
};
const xList = (n: XRec | null, name: string): XRec[] => {
  const v = xVal(n, name);
  return (Array.isArray(v) ? v : v === undefined ? [] : [v]).filter(Z.isObj);
};
const xAttr = (n: XRec, name: string, ns = false): string | undefined => {
  const direct = n[ns ? `@r:${name}` : `@${name}`];
  if (typeof direct === 'string') return direct;
  return ns
    ? (Object.entries(n).find(
        ([k, v]) => k.startsWith('@') && !k.startsWith('@xmlns') && loc(k.slice(1)) === name && typeof v === 'string',
      )?.[1] as string | undefined)
    : undefined;
};
const xText = (v: unknown) =>
  typeof v === 'string' ? v : Z.isObj(v) && typeof v['#text'] === 'string' ? v['#text'] : '';

function parseXml(e: Z.ZipFileEntry): XRec {
  const raw = Z.decodeUtf8(e.data, XLSX_ERR);
  if (/<!DOCTYPE|<!ENTITY/i.test(raw)) bad(XLSX_ERR);
  try {
    const r = Bun.XML.parse(raw);
    return Z.isObj(r) ? r : bad(XLSX_ERR);
  } catch (err) {
    if (isAppError(err)) throw err;
    bad(XLSX_ERR);
  }
}
function resolveTarget(t: string) {
  const parts: string[] = [];
  const norm = t.replace(/\\/g, '/');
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
  return Number.isSafeInteger(row) && row >= 1 && Number.isSafeInteger(col) && col >= 1 ? { row, col } : null;
}
const cellHasData = (c: XRec) => {
  const n = xRec(c, 'is');
  return (
    xVal(c, 'f') !== undefined ||
    xText(xVal(c, 'v')) !== '' ||
    Boolean(n && (xVal(n, 'r') !== undefined || xText(xVal(n, 't')) !== ''))
  );
};
function cellText(cell: XRec | undefined, merged: boolean, shared: readonly SharedStr[]) {
  if (merged) return { problem: '合并单元格' };
  if (!cell) return { text: '' };
  if (xVal(cell, 'f') !== undefined) return { problem: CELL_ERR };
  const [v, inl, t] = [xVal(cell, 'v'), xVal(cell, 'is'), xAttr(cell, 't')];
  if (v === undefined && inl === undefined) return { text: '' };
  if (t === 's') {
    if (v === undefined) return { text: '' };
    const idx = xText(v).trim();
    const e = /^\d+$/.test(idx) ? shared[Number(idx)] : undefined;
    return e && !('rich' in e) ? { text: e.text } : { problem: CELL_ERR };
  }
  if (t === 'inlineStr')
    return !Z.isObj(inl)
      ? { text: typeof inl === 'string' ? inl : '' }
      : xVal(inl, 'r') !== undefined
        ? { problem: CELL_ERR }
        : { text: xText(xVal(inl, 't')) };
  if (t === 'str') return { text: xText(v) };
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
  let entries: Map<string, Z.ZipFileEntry>;
  try {
    entries = await Z.decodeZipEntries(data, XLSX_LIM);
  } catch (err) {
    if (isAppError(err)) {
      if (err.message.includes('解压后总大小')) tooBig('FAQ xlsx 解压后超过 32MiB 上限');
      throw err;
    }
    bad('FAQ xlsx 无法解压');
  }
  const wb = xRec(parseXml(entries.get('xl/workbook.xml') ?? bad('FAQ xlsx 没有工作表')), 'workbook') ?? bad(XLSX_ERR);
  const refs = xList(xRec(wb, 'sheets'), 'sheet').map((i) => ({
    name: xAttr(i, 'name') ?? '',
    relId: xAttr(i, 'id', true),
  }));
  const [firstRef, ...restRefs] = refs;
  if (!firstRef) bad('FAQ xlsx 没有工作表');
  const rels =
    xRec(parseXml(entries.get('xl/_rels/workbook.xml.rels') ?? bad(XLSX_ERR)), 'Relationships') ?? bad(XLSX_ERR);
  const relMap = new Map<string, string>();
  let sstPath = 'xl/sharedStrings.xml';
  for (const r of xList(rels, 'Relationship')) {
    const [id, tgt] = [xAttr(r, 'Id'), xAttr(r, 'Target')];
    if (!id || !tgt) continue;
    const res = resolveTarget(tgt);
    relMap.set(id, res);
    if (xAttr(r, 'Type')?.endsWith('/sharedStrings')) sstPath = res;
  }
  const sheetXml = (relId: string | undefined) =>
    xRec(parseXml((relId ? entries.get(relMap.get(relId) ?? '') : undefined) ?? bad(XLSX_ERR)), 'worksheet') ??
    bad(XLSX_ERR);
  const ws = sheetXml(firstRef.relId);
  const extras = restRefs
    .filter((ref) =>
      xList(xRec(sheetXml(ref.relId), 'sheetData'), 'row').some((rn) => xList(rn, 'c').some(cellHasData)),
    )
    .map((s) => s.name);
  if (extras.length) bad(`FAQ xlsx 只允许第一张工作表，额外非空工作表：${extras.join(', ')}`);
  const sstE = entries.get(sstPath);
  const sstRaw = sstE ? xVal(parseXml(sstE), 'sst') : undefined;
  const shared: SharedStr[] =
    !sstE || (typeof sstRaw === 'string' && !sstRaw.trim())
      ? []
      : xList(Z.isObj(sstRaw) ? sstRaw : bad(XLSX_ERR), 'si').map((si): SharedStr =>
          xVal(si, 'r') !== undefined ? { rich: true } : { text: xText(xVal(si, 't')) },
        );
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
  let hProb = false;
  const rowNums = new Set<number>([...rows.keys()].filter((n) => n >= 2));
  const [seenM, maskByRow] = [new Set<string>(), new Map<number, number>()];
  for (const item of xList(xRec(ws, 'mergeCells'), 'mergeCell')) {
    const ref = xAttr(item, 'ref');
    if (!ref) continue;
    const [aRef, bRef = aRef] = ref.split(':');
    const [a, b] = [aRef ? parseAddr(aRef) : null, bRef ? parseAddr(bRef) : null];
    if (!a || !b) bad(XLSX_ERR);
    const [r1, r2, c1, c2] = [
      Math.min(a.row, b.row),
      Math.max(a.row, b.row),
      Math.min(a.col, b.col),
      Math.max(a.col, b.col),
    ];
    if (r1 <= 1 && r2 >= 1) hProb = true;
    if (r2 < 2 || c1 > COLS.length || c2 < 1) continue;
    const [sc1, sRow] = [Math.max(1, c1), Math.max(2, r1)];
    const mask = ((1 << (Math.min(COLS.length, c2) - sc1 + 1)) - 1) << (sc1 - 1);
    const key = `${sRow}:${r2}:${mask}`;
    if (seenM.has(key)) continue;
    seenM.add(key);
    for (let n = sRow; n <= r2; n += 1) {
      maskByRow.set(n, (maskByRow.get(n) ?? 0) | mask);
      rowNums.add(n);
      if (maskByRow.size > MAX_ITEMS) tooBig(`FAQ 导入最多 ${MAX_ITEMS} 条`);
    }
  }
  const [hCells, header] = [rows.get(1), [] as string[]];
  if (hCells && !hProb) {
    for (const col of [...hCells.keys()].sort((a, b) => a - b)) {
      const c = hCells.get(col);
      if (!c || (xVal(c, 'f') === undefined && xVal(c, 'v') === undefined && xVal(c, 'is') === undefined)) continue;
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
  const out: RawRow[] = [];
  for (const rn of [...rowNums].sort((a, b) => a - b)) {
    const [cells, mask, val, probs] = [
      rows.get(rn),
      maskByRow.get(rn) ?? 0,
      {} as Record<string, unknown>,
      [] as string[],
    ];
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

function parseCsvRows(content: string): RawRow[] {
  let rows: string[][];
  try {
    rows = parseCsv(content, { bom: true, skip_empty_lines: true }) as string[][];
  } catch {
    bad('FAQ CSV 无法解析');
  }
  const [header = [], ...body] = rows;
  const missing = COLS.filter((c) => !header.includes(c));
  if (missing.length) bad(`FAQ 缺少列：${missing.join(', ')}`);
  const unknown = header.filter((c) => !(COLS as readonly string[]).includes(c));
  if (unknown.length) bad(`FAQ 包含未知列：${unknown.join(', ')}`);
  return body.map((r, i) => ({ row: i + 1, value: Object.fromEntries(header.map((h, j) => [h, r[j] ?? ''])) }));
}

export async function parseFaqImport(input: { format: 'json' | 'csv' | 'xlsx'; content: string }) {
  if (input.format !== 'xlsx' && Buffer.byteLength(input.content, 'utf8') > FAQ_MAX_BYTES)
    tooBig('FAQ 导入内容超过 2MiB 上限');
  let raw: RawRow[];
  if (input.format === 'json') {
    const payload = Z.parseJsonStrict(input.content, 'FAQ JSON 无法解析');
    if (!Z.isRec(payload) || !Array.isArray(payload.items)) bad('FAQ JSON 必须是 { items: [...] }');
    raw = payload.items.map((v, i) => ({ row: i + 1, value: Z.isRec(v) ? v : { question: v } }));
  } else raw = input.format === 'csv' ? parseCsvRows(input.content) : await parseXlsxRows(input.content);
  if (!raw.length) bad('FAQ 导入内容为空');
  if (raw.length > MAX_ITEMS) tooBig(`FAQ 导入最多 ${MAX_ITEMS} 条`);
  const parsed = raw.map((r) => {
    const [probs, norm] = [r.value.__problems, normalizeFaqEntry(r.value)];
    return Array.isArray(probs) && probs.length
      ? {
          row: r.row,
          entry: null,
          issues: [iss('row', 'INVALID_CELL', `单元格不合法：${probs.join('；')}`), ...norm.issues],
        }
      : { row: r.row, entry: norm.entry, issues: norm.issues };
  });
  const totalBytes = parsed.reduce(
    (sum, { entry: e }) =>
      sum +
      (e
        ? Buffer.byteLength([e.question, ...e.similarQuestions, ...e.negativeQuestions, ...e.answers].join(''), 'utf8')
        : 0),
    0,
  );
  if (totalBytes > FAQ_MAX_BYTES) tooBig('FAQ 导入归一化后正文超过 2MiB 上限');
  return parsed;
}

const posKeys = (e: S.KnowledgeFaq) => [e.question, ...e.similarQuestions].map(normalizeFaqQuestion);
const flagKey = (e: { answerStrategy: string; isRecommended: boolean }, enabled: boolean) =>
  `${e.answerStrategy}|${e.isRecommended}|${enabled}`;

export function planFaqImport(input: {
  mode: 'append' | 'replace';
  rows: Awaited<ReturnType<typeof parseFaqImport>>;
  existing: FaqExistingEntry[];
  newDocumentId: () => string;
}) {
  const [results, drafts] = [
    [] as S.KnowledgeFaqImportResult[],
    [] as Array<{ operation: 'add' | 'merge'; documentId: string; faq: S.KnowledgeFaq; enabled: boolean }>,
  ];
  const [byHash, exPos] = [
    new Map(input.existing.map((s) => [faqHash(s.faq), s])),
    new Set(input.existing.flatMap((s) => posKeys(s.faq))),
  ];
  const [seen, seenPos] = [new Map<string, string>(), new Set<string>()];
  const counts = { total: input.rows.length, success: 0, failed: 0, partialFailed: 0, skipped: 0, added: 0, merged: 0 };
  for (const row of input.rows) {
    const push = (
      status: S.KnowledgeFaqImportResult['status'],
      operation: S.KnowledgeFaqImportResult['operation'],
      extra?: Partial<S.KnowledgeFaqImportResult>,
    ) => {
      counts[status === 'partial_failed' ? 'partialFailed' : status] += 1;
      if (operation === 'add') counts.added += 1;
      else if (operation === 'merge') counts.merged += 1;
      results.push({ row: row.row, status, operation, issues: row.issues, ...extra });
    };
    if (!row.entry) {
      push('failed', null);
      continue;
    }
    const e = row.entry;
    const [hash, flags, pos] = [faqHash(e), flagKey(e, e.enabled), posKeys(e)];
    const reject = (code: string, msg: string) =>
      push('failed', null, { issues: [...row.issues, iss('faq', code, msg)] });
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
      if (flagKey(ex.faq, ex.enabled) === flags) push('skipped', 'skip', { documentId: ex.documentId });
      else {
        const allPos = new Set(
          posKeys({ ...ex.faq, similarQuestions: [...ex.faq.similarQuestions, ...e.similarQuestions] }),
        );
        const mIssues: S.KnowledgeFaqImportIssue[] = [];
        const mergeF = (f: 'similarQuestions' | 'negativeQuestions') => {
          const [out, s] = [[] as string[], new Set<string>()];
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
        const faq = {
          ...e,
          question: ex.faq.question,
          similarQuestions: mergeF('similarQuestions'),
          negativeQuestions: mergeF('negativeQuestions'),
        };
        drafts.push({ operation: 'merge', documentId: ex.documentId, enabled: e.enabled, faq });
        const issues = [...row.issues, ...mIssues];
        push(issues.length ? 'partial_failed' : 'success', 'merge', {
          documentId: ex.documentId,
          expectedVersionId: ex.publishedVersionId,
          issues,
        });
      }
    } else if (input.mode === 'append' && pos.some((k) => exPos.has(k)))
      reject('QUESTION_CONFLICT', '正向问与库内已有 FAQ 重复；修改答案请走逐条编辑');
    else {
      const documentId = input.newDocumentId();
      drafts.push({ operation: 'add', documentId, faq: e, enabled: e.enabled });
      push(row.issues.length ? 'partial_failed' : 'success', 'add', { documentId, expectedVersionId: null });
    }
    seen.set(hash, flags);
    for (const k of pos) seenPos.add(k);
  }
  return { counts, results, drafts };
}

export const newFaqImportBatchId = () => `kfib_${crypto.randomUUID()}`;
const csvCell = (v: string) => (/[",\r\n]|^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
export function serializeFaqExport(format: 'json' | 'csv', items: FaqTransferEntry[]): string {
  if (items.length > MAX_ITEMS) tooBig(`FAQ 导出最多 ${MAX_ITEMS} 条，请缩小范围`);
  if (format === 'json') return JSON.stringify({ items }, null, 2);
  const row = (i: FaqTransferEntry) =>
    COLS.map((c) => csvCell(Array.isArray(i[c]) ? JSON.stringify(i[c]) : String(i[c]))).join(',');
  return `\uFEFF${[COLS.join(','), ...items.map(row)].join('\n')}\n`;
}
