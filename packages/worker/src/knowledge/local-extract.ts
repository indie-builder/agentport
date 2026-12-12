import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import * as core from '@agentport/core';

import { resolveTmpDir } from '../tmp.js';
import * as K from './connector-kit.js';

export type OoxmlFormat = 'docx' | 'xlsx' | 'pptx';

const MAX_OOXML_ENTRIES = 2_000;
const MAX_OOXML_ENTRY_BYTES = 20 * 1024 * 1024;
const MAX_OOXML_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_XLSX_COLS = 256;
const MIN_TEXT_WITH_MEDIA = 20;

const PDF_FAST_TIMEOUT_MS = 30_000;
const PDF_FAST_MAX_STDOUT_BYTES = 20 * 1024 * 1024;
const PDF_MIN_TOTAL_CHARS = 40;
const PDF_MIN_AVG_CHARS_PER_PAGE = 40;
const PDF_MIN_PAGE_CHARS = 20;
const PDF_MIN_TEXT_PAGE_RATIO = 0.6;
const PDF_MAX_REPLACEMENT_RATIO = 0.05;

const utf8 = new TextDecoder('utf-8');
const utf8Strict = new TextDecoder('utf-8', { fatal: true });

interface ZipEntryMeta {
  compMethod: number;
  compSize: number;
  uncompSize: number;
  crc32: number;
  localHeaderOffset: number;
}

interface ZipArchive {
  buf: Buffer;
  entries: Map<string, ZipEntryMeta>;
  usedBytes: number;
}

const u16 = (b: Buffer, o: number) => b.readUInt16LE(o);
const u32 = (b: Buffer, o: number) => b.readUInt32LE(o);

function openZip(bytes: Uint8Array): ZipArchive | null {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 22) return null;
  let eocd = -1;
  const minOff = Math.max(0, buf.length - 65_557);
  for (let o = buf.length - 22; o >= minOff; o -= 1) {
    if (u32(buf, o) !== 0x06054b50 || u16(buf, o + 20) !== buf.length - o - 22) continue;
    eocd = o;
    if (u32(buf, o + 16) + u32(buf, o + 12) === o) break;
  }
  if (eocd === -1) return null;
  const [diskNo, cdDisk, onDisk, count, cdSize, cdOff] = [
    u16(buf, eocd + 4),
    u16(buf, eocd + 6),
    u16(buf, eocd + 8),
    u16(buf, eocd + 10),
    u32(buf, eocd + 12),
    u32(buf, eocd + 16),
  ];
  if (diskNo !== 0 || cdDisk !== 0 || onDisk !== count || count === 0 || count > MAX_OOXML_ENTRIES) return null;
  if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) return null;
  if (eocd >= 20 && u32(buf, eocd - 20) === 0x07064b50) return null;
  const cdEnd = cdOff + cdSize;
  if (cdEnd > eocd) return null;

  const entries = new Map<string, ZipEntryMeta>();
  let cur = cdOff;
  for (let i = 0; i < count; i += 1) {
    if (cur + 46 > cdEnd || u32(buf, cur) !== 0x02014b50) return null;
    const [flags, compMethod, crc32, compSize, uncompSize, nameLen, extraLen, commentLen, localHeaderOffset] = [
      u16(buf, cur + 8),
      u16(buf, cur + 10),
      u32(buf, cur + 16),
      u32(buf, cur + 20),
      u32(buf, cur + 24),
      u16(buf, cur + 28),
      u16(buf, cur + 30),
      u16(buf, cur + 32),
      u32(buf, cur + 42),
    ];
    const next = cur + 46 + nameLen + extraLen + commentLen;
    if (next > cdEnd) return null;
    if (flags & 0x1) return null;
    const nameBytes = buf.subarray(cur + 46, cur + 46 + nameLen);
    cur = next;
    let rawName: string;
    try {
      rawName = flags & 0x800 ? utf8Strict.decode(nameBytes) : nameBytes.toString('latin1');
    } catch {
      return null;
    }
    const name = rawName.replace(/^\/+/, '');
    if (!name || name.endsWith('/')) continue;
    entries.set(name, { compMethod, compSize, uncompSize, crc32, localHeaderOffset });
  }
  return cur === cdEnd ? { buf, entries, usedBytes: 0 } : null;
}

function readZipText(zip: ZipArchive, name: string): string | null {
  const meta = zip.entries.get(name);
  if (!meta) return null;
  if (meta.compMethod !== 0 && meta.compMethod !== 8) return null;
  if (meta.uncompSize > MAX_OOXML_ENTRY_BYTES || zip.usedBytes + meta.uncompSize > MAX_OOXML_TOTAL_BYTES) return null;
  const off = meta.localHeaderOffset;
  if (off + 30 > zip.buf.length || u32(zip.buf, off) !== 0x04034b50) return null;
  const dataStart = off + 30 + u16(zip.buf, off + 26) + u16(zip.buf, off + 28);
  const dataEnd = dataStart + meta.compSize;
  if (dataEnd > zip.buf.length) return null;
  const raw = zip.buf.subarray(dataStart, dataEnd);
  let out: Uint8Array;
  try {
    out = meta.compMethod === 0 ? raw : Bun.inflateSync(new Uint8Array(raw));
  } catch {
    return null;
  }
  if (out.byteLength > MAX_OOXML_ENTRY_BYTES || zip.usedBytes + out.byteLength > MAX_OOXML_TOTAL_BYTES) return null;
  if (meta.uncompSize > 0 && out.byteLength !== meta.uncompSize) return null;
  if (Bun.hash.crc32(out) >>> 0 !== meta.crc32) return null;
  zip.usedBytes += out.byteLength;
  return utf8.decode(out);
}

const XML_ENTITY_RE = /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g;
const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(XML_ENTITY_RE, (full, hex?: string, dec?: string, named?: string) => {
    if (named) return NAMED_ENTITIES[named] ?? full;
    const cp = hex ? Number.parseInt(hex, 16) : dec ? Number.parseInt(dec, 10) : -1;
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return full;
    try {
      return String.fromCodePoint(cp);
    } catch {
      return full;
    }
  });
}

function xmlAttr(attrs: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  const val = m?.[1] ?? m?.[2];
  return val === undefined ? undefined : decodeXmlEntities(val);
}

interface XmlElement {
  tag: string;
  attrs: string;
  inner: string;
}

function extractDirectElements(xml: string, targetTags: ReadonlySet<string>): XmlElement[] {
  const out: XmlElement[] = [];
  const tagRe = /<(\/?)([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>/g;
  let depth = 0;
  let capture: { tag: string; attrs: string; innerStart: number; depth: number } | null = null;
  for (let m = tagRe.exec(xml); m !== null; m = tagRe.exec(xml)) {
    const [, closing, tag = '', attrs = '', selfClose] = m;
    const isClose = closing === '/';
    const isSelf = selfClose === '/';
    if (capture) {
      if (isClose) {
        depth -= 1;
        if (depth === capture.depth - 1 && tag === capture.tag) {
          out.push({ tag: capture.tag, attrs: capture.attrs, inner: xml.slice(capture.innerStart, m.index) });
          capture = null;
        }
      } else if (!isSelf) {
        depth += 1;
      }
      continue;
    }
    if (isClose) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && targetTags.has(tag)) {
      if (isSelf) out.push({ tag, attrs, inner: '' });
      else {
        depth += 1;
        capture = { tag, attrs, innerStart: m.index + m[0].length, depth };
      }
      continue;
    }
    if (!isSelf) depth += 1;
  }
  return out;
}

function findFirstElementInner(xml: string, tag: string): string | null {
  const openRe = new RegExp(`<${tag}(?:\\s[^>]*)?>`);
  const m = openRe.exec(xml);
  if (!m) return null;
  const start = m.index + m[0].length;
  const close = `</${tag}>`;
  const end = xml.lastIndexOf(close);
  return end >= start ? xml.slice(start, end) : null;
}

function resolveRelTarget(baseDir: string, target: string): string {
  const clean = target.replace(/\\/g, '/');
  if (clean.startsWith('/')) return clean.replace(/^\/+/, '');
  const parts = [...baseDir.split('/').filter(Boolean), ...clean.split('/')];
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') resolved.pop();
    else resolved.push(part);
  }
  return resolved.join('/');
}

function parseRelsMap(relsXml: string | null, baseDir: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!relsXml) return map;
  const re = /<Relationship\b([^>]*?)\/?>/g;
  for (let m = re.exec(relsXml); m !== null; m = re.exec(relsXml)) {
    const attrs = m[1] ?? '';
    const id = xmlAttr(attrs, 'Id');
    const target = xmlAttr(attrs, 'Target');
    if (id && target && xmlAttr(attrs, 'TargetMode') !== 'External') map.set(id, resolveRelTarget(baseDir, target));
  }
  return map;
}

function countEffectiveChars(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 0x20 && code !== 0x7f && code !== 0x00a0 && code !== 0x3000) count += 1;
  }
  return count;
}

function hasMediaEntries(zip: ZipArchive, prefix: string): boolean {
  for (const name of zip.entries.keys()) {
    if (name.startsWith(prefix) && /\.(?:png|jpe?g|gif|webp|bmp|tiff?|emf|wmf)$/i.test(name)) return true;
  }
  return false;
}

function parseDocxStyles(stylesXml: string | null): Map<string, number> {
  const levels = new Map<string, number>();
  if (!stylesXml) return levels;
  const styleRe = /<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g;
  for (let m = styleRe.exec(stylesXml); m !== null; m = styleRe.exec(stylesXml)) {
    const id = xmlAttr(m[1] ?? '', 'w:styleId');
    if (!id) continue;
    const body = m[2] ?? '';
    const outline = /<w:outlineLvl\b[^>]*w:val="(\d+)"/.exec(body);
    if (outline?.[1]) {
      const lv = Number.parseInt(outline[1], 10) + 1;
      if (lv >= 1 && lv <= 6) levels.set(id, lv);
      continue;
    }
    const nameMatch = /<w:name\b[^>]*w:val="([^"]+)"/.exec(body);
    const name = nameMatch?.[1]?.toLowerCase() ?? '';
    const hm = /^heading\s*([1-6])$/.exec(name);
    if (hm?.[1]) levels.set(id, Number.parseInt(hm[1], 10));
    else if (name === 'title') levels.set(id, 1);
    else if (name === 'subtitle') levels.set(id, 2);
  }
  return levels;
}

function docxHeadingLevel(pPr: string, styles: ReadonlyMap<string, number>): number | null {
  const outline = /<w:outlineLvl\b[^>]*w:val="(\d+)"/.exec(pPr);
  if (outline?.[1]) {
    const lv = Number.parseInt(outline[1], 10) + 1;
    if (lv >= 1 && lv <= 6) return lv;
  }
  const styleId = /<w:pStyle\b[^>]*w:val="([^"]+)"/.exec(pPr)?.[1];
  if (!styleId) return null;
  const mapped = styles.get(styleId);
  if (mapped !== undefined) return mapped;
  const hm = /^(?:Heading|标题)\s*([1-6])$/i.exec(styleId);
  if (hm?.[1]) return Number.parseInt(hm[1], 10);
  if (/^title$/i.test(styleId)) return 1;
  if (/^subtitle$/i.test(styleId)) return 2;
  return null;
}

function docxParagraphText(inner: string): string {
  const cleaned = inner.replace(/<w:del\b[^>]*>[\s\S]*?<\/w:del>/g, '');
  const parts: string[] = [];
  const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/>/g;
  for (let m = tokenRe.exec(cleaned); m !== null; m = tokenRe.exec(cleaned)) {
    if (m[1] !== undefined) parts.push(decodeXmlEntities(m[1]));
    else if (m[2] === 'tab') parts.push('\t');
    else parts.push('\n');
  }
  return parts
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function renderDocxTable(inner: string): string {
  const rows: string[][] = [];
  for (const tr of extractDirectElements(inner, new Set(['w:tr']))) {
    const cells = extractDirectElements(tr.inner, new Set(['w:tc'])).map((tc) =>
      extractDirectElements(tc.inner, new Set(['w:p']))
        .map((p) => docxParagraphText(p.inner))
        .filter(Boolean)
        .join(' '),
    );
    if (cells.some((c) => c !== '')) rows.push(cells);
  }
  return rows.length ? K.renderMarkdownTable(rows) : '';
}

function collectDocxBlocks(xml: string, styles: ReadonlyMap<string, number>, out: string[]): void {
  const targets = new Set(['w:p', 'w:tbl', 'w:sdt']);
  for (const el of extractDirectElements(xml, targets)) {
    if (el.tag === 'w:sdt') {
      const content = findFirstElementInner(el.inner, 'w:sdtContent');
      if (content) collectDocxBlocks(content, styles, out);
      continue;
    }
    if (el.tag === 'w:tbl') {
      const table = renderDocxTable(el.inner);
      if (table) out.push(table);
      continue;
    }
    const text = docxParagraphText(el.inner);
    if (!text) continue;
    const pPr = findFirstElementInner(el.inner, 'w:pPr') ?? '';
    const lv = pPr ? docxHeadingLevel(pPr, styles) : null;
    if (lv !== null) out.push(`${'#'.repeat(lv)} ${text.replace(/\s*\n\s*/g, ' ')}`);
    else if (pPr.includes('<w:numPr')) out.push(`- ${text}`);
    else out.push(text);
  }
}

function extractDocx(zip: ZipArchive): core.ParsedDocument | null {
  const docXml = readZipText(zip, 'word/document.xml');
  if (!docXml) return null;
  const body = findFirstElementInner(docXml, 'w:body');
  if (!body) return null;
  const styles = parseDocxStyles(readZipText(zip, 'word/styles.xml'));
  const parts: string[] = [];
  collectDocxBlocks(body, styles, parts);
  const markdown = K.normMd(parts.join('\n\n'));
  if (!markdown) return null;
  if (countEffectiveChars(markdown) < MIN_TEXT_WITH_MEDIA && hasMediaEntries(zip, 'word/media/')) return null;
  const blocks = core.markdownBlocks(markdown, (line, startOffset = 0, endOffset = startOffset) => ({
    page: 'unknown',
    kind: 'docx',
    line,
    startOffset,
    endOffset,
  }));
  return { markdown, images: [], pageMap: [], blocks };
}

function parseSharedStrings(xml: string | null): string[] {
  if (!xml) return [];
  const items: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  for (let m = siRe.exec(xml); m !== null; m = siRe.exec(xml)) {
    const body = (m[1] ?? '').replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '');
    const segs: string[] = [];
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    for (let tm = tRe.exec(body); tm !== null; tm = tRe.exec(body)) segs.push(decodeXmlEntities(tm[1] ?? ''));
    items.push(segs.join(''));
  }
  return items;
}

function colRefToIndex(ref: string): number {
  const letters = /^([A-Za-z]+)/.exec(ref)?.[1]?.toUpperCase();
  if (!letters) return -1;
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) idx = idx * 26 + (letters.charCodeAt(i) - 64);
  return idx - 1;
}

function parseXlsxSheetRows(xml: string, sharedStrings: readonly string[]): string[][] {
  const sheetData = findFirstElementInner(xml, 'sheetData') ?? xml;
  const rows: string[][] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
  for (let rm = rowRe.exec(sheetData); rm !== null; rm = rowRe.exec(sheetData)) {
    const rowInner = rm[1] ?? '';
    const cells: string[] = [];
    let fallbackCol = 0;
    cellRe.lastIndex = 0;
    for (let cm = cellRe.exec(rowInner); cm !== null; cm = cellRe.exec(rowInner)) {
      const attrs = cm[1] ?? '';
      const inner = cm[2] ?? '';
      const ref = xmlAttr(attrs, 'r');
      const colIdx = ref ? colRefToIndex(ref) : fallbackCol;
      if (colIdx < 0 || colIdx >= MAX_XLSX_COLS) continue;
      fallbackCol = colIdx + 1;
      const cellType = xmlAttr(attrs, 't') ?? '';
      let val = '';
      if (cellType === 'inlineStr') {
        const segs: string[] = [];
        const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
        for (let tm = tRe.exec(inner); tm !== null; tm = tRe.exec(inner)) segs.push(decodeXmlEntities(tm[1] ?? ''));
        val = segs.join('');
      } else {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        const rawVal = vMatch ? decodeXmlEntities(vMatch[1] ?? '') : '';
        if (cellType === 's') {
          const idx = Number.parseInt(rawVal, 10);
          val = Number.isInteger(idx) && idx >= 0 ? (sharedStrings[idx] ?? '') : '';
        } else if (cellType === 'b') {
          val = rawVal === '1' ? 'TRUE' : rawVal === '0' ? 'FALSE' : rawVal;
        } else {
          val = rawVal;
        }
      }
      while (cells.length < colIdx) cells.push('');
      cells[colIdx] = val.trim();
    }
    while (cells.length > 0 && cells.at(-1) === '') cells.pop();
    if (cells.some((c) => c !== '')) rows.push(cells);
  }
  return rows;
}

function listXlsxSheets(zip: ZipArchive): Array<{ name: string; path: string }> {
  const wbXml = readZipText(zip, 'xl/workbook.xml');
  const rels = parseRelsMap(readZipText(zip, 'xl/_rels/workbook.xml.rels'), 'xl');
  const sheets: Array<{ name: string; path: string }> = [];
  if (wbXml) {
    const sheetRe = /<sheet\b([^>]*?)\/?>/g;
    for (let m = sheetRe.exec(wbXml); m !== null; m = sheetRe.exec(wbXml)) {
      const attrs = m[1] ?? '';
      const name = xmlAttr(attrs, 'name') ?? `Sheet ${sheets.length + 1}`;
      const rid = xmlAttr(attrs, 'r:id') ?? xmlAttr(attrs, 'id');
      const target = rid ? rels.get(rid) : undefined;
      if (target && zip.entries.has(target)) sheets.push({ name, path: target });
    }
  }
  if (sheets.length) return sheets;
  return [...zip.entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0))
    .map((path, i) => ({ name: `Sheet ${i + 1}`, path }));
}

function extractXlsx(zip: ZipArchive): core.ParsedDocument | null {
  const sheets = listXlsxSheets(zip);
  if (!sheets.length) return null;
  const sharedStrings = parseSharedStrings(readZipText(zip, 'xl/sharedStrings.xml'));
  const sections: string[] = [];
  for (const sheet of sheets) {
    const xml = readZipText(zip, sheet.path);
    if (!xml) continue;
    const rows = parseXlsxSheetRows(xml, sharedStrings);
    if (!rows.length) continue;
    const table = K.renderMarkdownTable(rows);
    if (table) sections.push(`## ${sheet.name}\n\n${table}`);
  }
  const markdown = K.normMd(sections.join('\n\n'));
  if (!markdown) return null;
  const blocks = core.markdownBlocks(markdown, (line, startOffset = 0, endOffset = startOffset) => ({
    page: 'unknown',
    kind: 'xlsx',
    line,
    startOffset,
    endOffset,
  }));
  return { markdown, images: [], pageMap: [], blocks };
}

function drawingParagraphText(xml: string): string {
  const parts: string[] = [];
  const tokenRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>/g;
  for (let m = tokenRe.exec(xml); m !== null; m = tokenRe.exec(xml)) {
    if (m[1] !== undefined) parts.push(decodeXmlEntities(m[1]));
    else parts.push('\n');
  }
  return parts
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function extractDrawingParagraphs(xml: string): string[] {
  const out: string[] = [];
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  for (let m = pRe.exec(xml); m !== null; m = pRe.exec(xml)) {
    const text = drawingParagraphText(m[1] ?? '');
    if (text) out.push(text);
  }
  return out;
}

function renderPptxTable(xml: string): string {
  const rows: string[][] = [];
  for (const tr of extractDirectElements(xml, new Set(['a:tr']))) {
    const cells = extractDirectElements(tr.inner, new Set(['a:tc'])).map((tc) =>
      extractDrawingParagraphs(tc.inner).join(' '),
    );
    if (cells.some((c) => c !== '')) rows.push(cells);
  }
  return rows.length ? K.renderMarkdownTable(rows) : '';
}

function collectPptxShapes(xml: string, out: { title: string | null; blocks: string[] }): void {
  for (const el of extractDirectElements(xml, new Set(['p:sp', 'p:graphicFrame', 'p:grpSp']))) {
    if (el.tag === 'p:grpSp') {
      collectPptxShapes(el.inner, out);
      continue;
    }
    if (el.tag === 'p:graphicFrame') {
      const tbl = findFirstElementInner(el.inner, 'a:tbl');
      if (tbl) {
        const md = renderPptxTable(tbl);
        if (md) out.blocks.push(md);
      }
      continue;
    }
    const phType = /<p:ph\b[^>]*type="([^"]+)"/.exec(el.inner)?.[1] ?? '';
    if (phType === 'sldNum' || phType === 'dt' || phType === 'ftr') continue;
    const txBody = findFirstElementInner(el.inner, 'p:txBody');
    if (!txBody) continue;
    const paras = extractDrawingParagraphs(txBody);
    if (!paras.length) continue;
    if ((phType === 'title' || phType === 'ctrTitle') && !out.title) {
      out.title = paras.join(' ');
    } else {
      out.blocks.push(paras.join('\n\n'));
    }
  }
}

function listPptxSlides(zip: ZipArchive): string[] {
  const presXml = readZipText(zip, 'ppt/presentation.xml');
  const rels = parseRelsMap(readZipText(zip, 'ppt/_rels/presentation.xml.rels'), 'ppt');
  const ordered: string[] = [];
  if (presXml) {
    const sldRe = /<p:sldId\b([^>]*?)\/?>/g;
    for (let m = sldRe.exec(presXml); m !== null; m = sldRe.exec(presXml)) {
      const rid = xmlAttr(m[1] ?? '', 'r:id') ?? xmlAttr(m[1] ?? '', 'id');
      const target = rid ? rels.get(rid) : undefined;
      if (target && zip.entries.has(target)) ordered.push(target);
    }
  }
  if (ordered.length) return ordered;
  return [...zip.entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0));
}

function readPptxSlideNotes(zip: ZipArchive, slidePath: string): string {
  const slash = slidePath.lastIndexOf('/');
  const dir = slash >= 0 ? slidePath.slice(0, slash) : '';
  const file = slash >= 0 ? slidePath.slice(slash + 1) : slidePath;
  const relsPath = dir ? `${dir}/_rels/${file}.rels` : `_rels/${file}.rels`;
  const rels = parseRelsMap(readZipText(zip, relsPath), dir);
  for (const target of rels.values()) {
    if (!target.includes('notesSlides/')) continue;
    const notesXml = readZipText(zip, target);
    if (!notesXml) continue;
    const spTree = findFirstElementInner(notesXml, 'p:spTree');
    if (!spTree) continue;
    const collected = { title: null as string | null, blocks: [] as string[] };
    collectPptxShapes(spTree, collected);
    const text = K.normMd(collected.blocks.join('\n\n'));
    if (text) return text;
  }
  return '';
}

function extractPptx(zip: ZipArchive): core.ParsedDocument | null {
  const slides = listPptxSlides(zip);
  if (!slides.length) return null;
  const parts: string[] = [];
  const pageMap: core.PageRange[] = [];
  let cursor = 0;
  for (const [idx, slidePath] of slides.entries()) {
    const slideXml = readZipText(zip, slidePath);
    if (!slideXml) continue;
    const spTree = findFirstElementInner(slideXml, 'p:spTree');
    if (!spTree) continue;
    const collected = { title: null as string | null, blocks: [] as string[] };
    collectPptxShapes(spTree, collected);
    const notes = readPptxSlideNotes(zip, slidePath);
    if (!collected.title && !collected.blocks.length && !notes) continue;
    const page = idx + 1;
    const heading = collected.title ? `## Slide ${page}: ${collected.title}` : `## Slide ${page}`;
    const section = K.normMd(
      [heading, ...collected.blocks, ...(notes ? [`> ${notes.replace(/\n/g, '\n> ')}`] : [])].join('\n\n'),
    );
    if (!section) continue;
    if (parts.length > 0) cursor += 2;
    const startOffset = cursor;
    cursor += section.length;
    parts.push(section);
    pageMap.push({ page, startOffset, endOffset: cursor });
  }
  const markdown = parts.join('\n\n');
  if (!markdown) return null;
  if (countEffectiveChars(markdown) < MIN_TEXT_WITH_MEDIA && hasMediaEntries(zip, 'ppt/media/')) return null;
  const blocks = core.markdownBlocks(markdown, (line, startOffset = 0, endOffset = startOffset) => {
    const hit = pageMap.find((p) => startOffset >= p.startOffset && startOffset < p.endOffset);
    return {
      page: hit ? hit.page : 'unknown',
      kind: 'pptx',
      line,
      startOffset,
      endOffset,
    };
  });
  return { markdown, images: [], pageMap, blocks };
}

export function extractOoxmlLocal(format: OoxmlFormat, bytes: Uint8Array): core.ParsedDocument | null {
  const zip = openZip(bytes);
  if (!zip) return null;
  if (format === 'docx') return extractDocx(zip);
  if (format === 'xlsx') return extractXlsx(zip);
  return extractPptx(zip);
}

export interface PdfFastPathOptions {
  signal?: AbortSignal | undefined;
  pdftotextPath?: string | undefined;
  timeoutMs?: number | undefined;
  maxStdoutBytes?: number | undefined;
}

function cleanPdfPage(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function buildPdfFastDocument(rawStdout: string): core.ParsedDocument | null {
  const rawPages = rawStdout.split('\f');
  if (rawPages.length > 1 && (rawPages.at(-1)?.trim() ?? '') === '') rawPages.pop();
  if (!rawPages.length) return null;

  let totalChars = 0;
  let densePages = 0;
  let replacementChars = 0;
  const cleanedPages = rawPages.map((raw) => {
    const text = cleanPdfPage(raw);
    const eff = countEffectiveChars(text);
    totalChars += eff;
    if (eff >= PDF_MIN_PAGE_CHARS) densePages += 1;
    for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 0xfffd) replacementChars += 1;
    return text;
  });

  if (totalChars < PDF_MIN_TOTAL_CHARS) return null;
  if (totalChars / rawPages.length < PDF_MIN_AVG_CHARS_PER_PAGE) return null;
  if (densePages / rawPages.length < PDF_MIN_TEXT_PAGE_RATIO) return null;
  if (replacementChars / totalChars > PDF_MAX_REPLACEMENT_RATIO) return null;

  const parts: string[] = [];
  const pageMap: core.PageRange[] = [];
  let cursor = 0;
  for (const [idx, pageText] of cleanedPages.entries()) {
    if (!pageText) continue;
    if (parts.length > 0) cursor += 2;
    const startOffset = cursor;
    cursor += pageText.length;
    parts.push(pageText);
    pageMap.push({ page: idx + 1, startOffset, endOffset: cursor });
  }
  const markdown = parts.join('\n\n');
  if (!markdown) return null;
  const blocks = core.markdownBlocks(markdown, (line, startOffset = 0, endOffset = startOffset) => {
    const hit = pageMap.find((p) => startOffset >= p.startOffset && startOffset < p.endOffset);
    return {
      page: hit ? hit.page : 'unknown',
      kind: 'pdf_text',
      line,
      startOffset,
      endOffset,
    };
  });
  return { markdown, images: [], pageMap, blocks };
}

async function readStreamCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onOverflow: () => void,
): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        onOverflow();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) {
    merged.set(chunk, off);
    off += chunk.byteLength;
  }
  return merged;
}

export async function extractPdfLocal(
  bytes: Uint8Array,
  opts: PdfFastPathOptions = {},
): Promise<core.ParsedDocument | null> {
  if (opts.signal?.aborted) return null;
  const bin = opts.pdftotextPath ?? Bun.which('pdftotext');
  if (!bin) return null;

  const timeoutMs = opts.timeoutMs ?? PDF_FAST_TIMEOUT_MS;
  const maxStdoutBytes = opts.maxStdoutBytes ?? PDF_FAST_MAX_STDOUT_BYTES;
  const dir = await mkdtemp(join(resolveTmpDir(), 'pdf-fast-'));
  const inputPath = join(dir, 'input.pdf');
  try {
    await Bun.write(inputPath, bytes);
    if (opts.signal?.aborted) return null;
    const proc = Bun.spawn([bin, '-enc', 'UTF-8', inputPath, '-'], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    });
    let killed = false;
    const killProc = () => {
      if (killed) return;
      killed = true;
      try {
        proc.kill('SIGKILL');
      } catch {}
    };
    const timer = setTimeout(killProc, timeoutMs);
    timer.unref();
    const onAbort = () => killProc();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const [outBytes, exitCode] = await Promise.all([
        readStreamCapped(proc.stdout, maxStdoutBytes, killProc),
        proc.exited,
      ]);
      if (killed || opts.signal?.aborted || exitCode !== 0 || !outBytes) return null;
      return buildPdfFastDocument(utf8.decode(outBytes));
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
