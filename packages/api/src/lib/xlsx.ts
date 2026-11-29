import { fail, isAppError } from '@agentport/core';
import { decodeZipEntries, type ZipFileEntry, type ZipReadLimits } from './package-zip.js';

const PARSE_ERR = 'xlsx 无法解析';
const BAD_CELL = { problem: '只支持字符串或布尔常量单元格' } as const;
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
type Xml = Record<string, unknown>;
type SharedString = { text: string } | { rich: true };
interface XlsxMergedRange {
  startRow: number;
  endRow: number;
  startCol: number;
  endCol: number;
}
type XlsxCellResult = { text: string } | { problem: string };
export interface XlsxSheetData {
  name: string;
  hasNonEmptyCell: boolean;
  header: string[];
  headerProblem: boolean;
  mergedRanges: readonly XlsxMergedRange[];
  rowNumbers: readonly number[];
  cellValue: (rowNumber: number, colNumber: number, merged?: boolean) => XlsxCellResult;
}

const rec = (v: unknown): Xml | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Xml) : null;
const recs = (v: unknown): Xml[] =>
  (Array.isArray(v) ? v : v === undefined ? [] : [v]).map(rec).filter((x): x is Xml => x !== null);
const local = (k: string): string => k.slice(k.indexOf(':') + 1);
const txt = (v: unknown): string =>
  typeof v === 'string' ? v : ((rec(v)?.['#text'] as string | undefined) ?? '');
const child = (n: Xml | null, name: string): unknown =>
  n
    ? Object.entries(n).find(
        ([k]) => !k.startsWith('@') && !k.startsWith('?') && k !== '#text' && local(k) === name,
      )?.[1]
    : undefined;
const attr = (n: Xml | null, name: string, ns = false): string | undefined => {
  if (!n) return undefined;
  if (!ns) return typeof n[`@${name}`] === 'string' ? (n[`@${name}`] as string) : undefined;
  if (typeof n[`@r:${name}`] === 'string') return n[`@r:${name}`] as string;
  return Object.entries(n).find(
    ([k, v]) =>
      k.startsWith('@') &&
      !k.startsWith('@xmlns') &&
      local(k.slice(1)) === name &&
      typeof v === 'string',
  )?.[1] as string | undefined;
};
function parseFail(): never {
  fail('INVALID_INPUT', PARSE_ERR);
}
function parseXml(entry: ZipFileEntry): Xml {
  let raw: string;
  try {
    raw = strictUtf8.decode(entry.data);
  } catch {
    parseFail();
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(raw)) parseFail();
  try {
    return rec(Bun.XML.parse(raw)) ?? parseFail();
  } catch (e) {
    if (isAppError(e)) throw e;
    parseFail();
  }
}
function cellAddr(ref: string): { row: number; col: number } | null {
  const m = /^([A-Za-z]+)(\d+)$/.exec(ref);
  if (!m?.[1] || !m[2]) return null;
  let col = 0;
  for (const ch of m[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  const row = Number(m[2]);
  return Number.isSafeInteger(row) && row >= 1 && Number.isSafeInteger(col) && col >= 1
    ? { row, col }
    : null;
}
function readCell(
  cell: Xml | undefined,
  merged: boolean,
  ss: readonly SharedString[],
): XlsxCellResult {
  if (merged) return { problem: '合并单元格' };
  if (!cell) return { text: '' };
  if (child(cell, 'f') !== undefined) return BAD_CELL;
  const [v, inline] = [child(cell, 'v'), child(cell, 'is')];
  if (v === undefined && inline === undefined) return { text: '' };
  switch (attr(cell, 't')) {
    case 's': {
      if (v === undefined) return { text: '' };
      const idx = txt(v).trim();
      const entry = /^\d+$/.test(idx) ? ss[Number(idx)] : undefined;
      return !entry || 'rich' in entry ? BAD_CELL : { text: entry.text };
    }
    case 'inlineStr': {
      const isNode = rec(inline);
      if (!isNode) return { text: typeof inline === 'string' ? inline : '' };
      return child(isNode, 'r') !== undefined ? BAD_CELL : { text: txt(child(isNode, 't')) };
    }
    case 'str':
      return { text: txt(v) };
    case 'b': {
      if (v === undefined) return { text: '' };
      const raw = txt(v).trim();
      return raw === '1' || raw === 'true'
        ? { text: 'true' }
        : raw === '0' || raw === 'false'
          ? { text: 'false' }
          : BAD_CELL;
    }
    default:
      return BAD_CELL;
  }
}

export async function readXlsxSheets(
  data: Buffer,
  limits: ZipReadLimits,
): Promise<XlsxSheetData[]> {
  let entries: Map<string, ZipFileEntry>;
  try {
    entries = await decodeZipEntries(data, limits);
  } catch (err) {
    if (isAppError(err)) {
      if (err.message.includes('解压后总大小'))
        fail('PAYLOAD_TOO_LARGE', 'xlsx 解压后超过大小上限');
      throw err;
    }
    fail('INVALID_INPUT', 'xlsx 无法解压');
  }
  const wbEntry = entries.get('xl/workbook.xml');
  if (!wbEntry) fail('INVALID_INPUT', 'xlsx 没有工作表');
  const wb = rec(child(parseXml(wbEntry), 'workbook')) ?? parseFail();
  const sheetRefs = recs(child(rec(child(wb, 'sheets')), 'sheet')).map((x) => ({
    name: attr(x, 'name') ?? '',
    relId: attr(x, 'id', true),
  }));
  if (sheetRefs.length === 0) fail('INVALID_INPUT', 'xlsx 没有工作表');

  const relsEntry = entries.get('xl/_rels/workbook.xml.rels');
  const rels = relsEntry ? rec(child(parseXml(relsEntry), 'Relationships')) : null;
  if (!rels) parseFail();
  const relTargets = new Map<string, string>();
  let sharedTarget = 'xl/sharedStrings.xml';
  for (const rel of recs(child(rels, 'Relationship'))) {
    const [id, target] = [attr(rel, 'Id'), attr(rel, 'Target')];
    if (!id || !target) continue;
    const norm = target.replace(/\\/g, '/');
    const parts: string[] = [];
    for (const seg of (norm.startsWith('/') ? norm.slice(1) : `xl/${norm}`).split('/')) {
      if (seg === '..') {
        if (parts.length === 0) parseFail();
        parts.pop();
      } else if (seg && seg !== '.') parts.push(seg);
    }
    const resolved = parts.join('/');
    relTargets.set(id, resolved);
    if (attr(rel, 'Type')?.endsWith('/sharedStrings')) sharedTarget = resolved;
  }

  const sstEntry = entries.get(sharedTarget);
  const rawSst = sstEntry ? child(parseXml(sstEntry), 'sst') : undefined;
  const sst =
    rawSst === undefined || (typeof rawSst === 'string' && !rawSst.trim()) ? null : rec(rawSst);
  if (rawSst !== undefined && typeof rawSst !== 'string' && !sst) parseFail();
  const ss: SharedString[] = sst
    ? recs(child(sst, 'si')).map((si) =>
        child(si, 'r') !== undefined ? { rich: true } : { text: txt(child(si, 't')) },
      )
    : [];

  return sheetRefs.map((ref) => {
    const sheetEntry = ref.relId ? entries.get(relTargets.get(ref.relId) ?? '') : undefined;
    const ws = sheetEntry ? rec(child(parseXml(sheetEntry), 'worksheet')) : null;
    if (!ws) parseFail();
    const rowsByNumber = new Map<number, Map<number, Xml>>();
    let nextRow = 1;
    for (const rNode of recs(child(rec(child(ws, 'sheetData')), 'row'))) {
      const rAttr = attr(rNode, 'r');
      if (rAttr !== undefined && !/^\d+$/.test(rAttr)) parseFail();
      const rowNum = rAttr !== undefined ? Number(rAttr) : nextRow;
      if (!Number.isSafeInteger(rowNum) || rowNum < 1) parseFail();
      nextRow = rowNum + 1;
      const cells = rowsByNumber.get(rowNum) ?? new Map<number, Xml>();
      rowsByNumber.set(rowNum, cells);
      let nextCol = 1;
      for (const cNode of recs(child(rNode, 'c'))) {
        const cRef = attr(cNode, 'r');
        const addr = cRef !== undefined ? cellAddr(cRef) : null;
        if (cRef !== undefined && !addr) parseFail();
        const colNum = addr?.col ?? nextCol;
        nextCol = colNum + 1;
        cells.set(colNum, cNode);
      }
    }
    const mergedRanges = recs(child(rec(child(ws, 'mergeCells')), 'mergeCell')).flatMap((m) => {
      const mRef = attr(m, 'ref');
      if (!mRef) return [];
      const [sRef, eRef = sRef] = mRef.split(':');
      const [s, e] = [sRef ? cellAddr(sRef) : null, eRef ? cellAddr(eRef) : null];
      if (!s || !e) parseFail();
      return [
        {
          startRow: Math.min(s.row, e.row),
          endRow: Math.max(s.row, e.row),
          startCol: Math.min(s.col, e.col),
          endCol: Math.max(s.col, e.col),
        },
      ];
    });
    const header: string[] = [];
    let headerProblem = mergedRanges.some((r) => r.startRow <= 1 && r.endRow >= 1);
    const headerCells = rowsByNumber.get(1);
    if (headerCells && !headerProblem) {
      for (const col of [...headerCells.keys()].sort((a, b) => a - b)) {
        const cell = headerCells.get(col);
        if (
          !cell ||
          (child(cell, 'f') === undefined &&
            child(cell, 'v') === undefined &&
            child(cell, 'is') === undefined)
        )
          continue;
        const parsed = readCell(cell, false, ss);
        if ('problem' in parsed) {
          headerProblem = true;
          break;
        }
        header.push(parsed.text.trim());
      }
    }
    const hasNonEmptyCell = [...rowsByNumber.values()].some((cells) =>
      [...cells.values()].some(
        (c) =>
          child(c, 'f') !== undefined ||
          txt(child(c, 'v')) !== '' ||
          (() => {
            const n = rec(child(c, 'is'));
            return Boolean(n && (child(n, 'r') !== undefined || txt(child(n, 't')) !== ''));
          })(),
      ),
    );
    return {
      name: ref.name,
      hasNonEmptyCell,
      header,
      headerProblem,
      mergedRanges,
      rowNumbers: [...rowsByNumber.keys()].sort((a, b) => a - b),
      cellValue: (rowNumber, colNumber, merged = false) =>
        readCell(rowsByNumber.get(rowNumber)?.get(colNumber), merged, ss),
    };
  });
}
