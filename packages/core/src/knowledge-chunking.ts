import type { KnowledgeAudioMetadata, KnowledgeDocumentSummaryStatus } from '@agentport/shared';

export type ParsedBlockKind = 'text' | 'table' | 'code';
export type ParsedBlock = {
  content: string;
  heading: string;
  locator: Record<string, unknown>;
  kind?: ParsedBlockKind;
};
export type ParsedImage = { name: string; data: Uint8Array; mimeType: string; page: number };
export type PageRange = { page: number; startOffset: number; endOffset: number };
export type ParsedDocument = {
  markdown: string;
  blocks: ParsedBlock[];
  images: ParsedImage[];
  pageMap: PageRange[];
  audio?: KnowledgeAudioMetadata;
};
type ParseErrorCode =
  | 'invalid_input'
  | 'parser_unavailable'
  | 'upstream_http'
  | 'redirect'
  | 'invalid_response'
  | 'partial_success'
  | 'upstream_failure'
  | 'unsupported'
  | 'aborted';

export class KnowledgeParseError extends Error {
  constructor(
    readonly code: ParseErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'KnowledgeParseError';
  }
}

const FENCE = /^\s*(`{3,}|~{3,})/;
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const SETEXT = /^ {0,3}(=+|-+)\s*$/;
export const emptyHeading = (heading: string[]) => heading.filter(Boolean).join(' > ');
export const isFenceStart = (value: string) => FENCE.test(value);
export const fenceStartMarker = (line: string) => FENCE.exec(line)?.[1] ?? null;
export const fenceCloser = (marker: string) => new RegExp(`^\\s*${marker[0] ?? '`'}{${marker.length},}\\s*$`);
export const isTableDelimiterLine = (line: string) => line.includes('|') && TABLE_DELIMITER.test(line);
export const isTableBlock = (content: string) =>
  !isFenceStart(content) && content.split('\n').some(isTableDelimiterLine);
const blockKind = (block: ParsedBlock): ParsedBlockKind =>
  block.kind ?? (isFenceStart(block.content) ? 'code' : isTableBlock(block.content) ? 'table' : 'text');
const isAtomicBlock = (block: ParsedBlock) => blockKind(block) !== 'text';

export function splitLines(markdown: string): { lines: string[]; offsets: number[] } {
  if (!markdown.includes('\r')) {
    const lines = markdown.split('\n');
    const offsets = new Array<number>(lines.length);
    for (let off = 0, i = 0; i < lines.length; i++) {
      offsets[i] = off;
      off += (lines[i]?.length ?? 0) + 1;
    }
    return { lines, offsets };
  }
  const [lines, offsets]: [string[], number[]] = [[], []];
  for (let start = 0, i = 0; i <= markdown.length; i++) {
    const ch = markdown[i];
    if (i === markdown.length || ch === '\n' || ch === '\r') {
      lines.push(markdown.slice(start, i));
      offsets.push(start);
      if (ch === '\r' && markdown[i + 1] === '\n') i++;
      start = i + 1;
    }
  }
  return { lines, offsets };
}
export function lineAtOffset(lineStarts: number[], offset: number): number {
  let [low, high] = [0, lineStarts.length - 1];
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if ((lineStarts[mid] ?? 0) <= offset) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

export function markdownBlocks(
  markdown: string,
  locator: (line: number, offset?: number, endOffset?: number) => Record<string, unknown>,
): ParsedBlock[] {
  const { lines, offsets } = splitLines(markdown);
  const blocks: ParsedBlock[] = [];
  const headings: string[] = [];
  let headingStr = '';
  let pending: Array<{ level: number; title: string; line: number; startOffset: number }> = [];
  let para: string[] = [];
  let [paraStart, paraEnd] = [0, 0];
  const lineStart = (i: number) => (offsets[i] ?? 0) + (lines[i] ?? '').length - (lines[i] ?? '').trimStart().length;
  const lineEnd = (i: number) => (offsets[i] ?? 0) + (lines[i] ?? '').trimEnd().length;
  const emit = (content: string, line: number, sOff: number, eOff: number, kind: ParsedBlockKind = 'text') =>
    blocks.push({ content, heading: headingStr, locator: locator(line, sOff, eOff), kind });
  const drainPending = (emitHeadings: boolean, minLevel = 0) => {
    if (!pending.length) return;
    if (emitHeadings && !pending.some((e) => e.level >= minLevel)) return;
    for (const e of pending) {
      headings.length = Math.min(headings.length, e.level - 1);
      headings[e.level - 1] = e.title;
      headingStr = emptyHeading(headings);
      if (emitHeadings) emit(e.title, e.line + 1, e.startOffset, e.startOffset + e.title.length);
    }
    pending = [];
  };
  const pushH = (level: number, title: string, line: number, startOffset: number) => {
    drainPending(true, level);
    pending.push({ level, title, line, startOffset });
  };
  const flush = () => {
    if (!para.length) return;
    emit(para.join('\n').trim(), paraStart + 1, lineStart(paraStart), lineEnd(paraEnd));
    para = [];
  };

  for (let i = 0; i < lines.length;) {
    const line = lines[i] ?? '';
    const fence = FENCE.exec(line);
    if (fence || (line.includes('|') && isTableDelimiterLine(lines[i + 1] ?? ''))) {
      drainPending(false);
      flush();
      const start = i++;
      if (fence) {
        const closer = fenceCloser(fence[1] ?? '```');
        while (i < lines.length && !closer.test(lines[i] ?? '')) i++;
        if (i < lines.length) i++;
      } else while (i < lines.length && (lines[i] ?? '').trim() !== '' && (lines[i] ?? '').includes('|')) i++;
      emit(
        lines.slice(start, i).join('\n').trim(),
        start + 1,
        lineStart(start),
        lineEnd(i - 1),
        fence ? 'code' : 'table',
      );
      continue;
    }
    const heading = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    const setext = !heading && para.length === 1 ? SETEXT.exec(line) : null;
    if (heading) {
      flush();
      const title = (heading[2] ?? '').trim();
      const at = line.indexOf(title);
      pushH((heading[1] ?? '#').length, title, i, at === -1 ? lineStart(i) : (offsets[i] ?? 0) + at);
    } else if (setext) {
      pushH(setext[1]?.startsWith('=') ? 1 : 2, (para[0] ?? '').trim(), paraStart, lineStart(paraStart));
      para = [];
    } else if (!line.trim()) flush();
    else {
      if (para.length > 0 || !SETEXT.test(lines[i + 1] ?? '')) drainPending(false);
      if (!para.length) paraStart = i;
      paraEnd = i;
      para.push(line);
    }
    i++;
  }
  drainPending(true, 1);
  flush();
  return blocks;
}

function mergeLocators(blocks: ParsedBlock[]): Record<string, unknown> {
  const nums = (k: string) => blocks.map((b) => b.locator[k]).filter((v): v is number => typeof v === 'number');
  const loc: Record<string, unknown> = {};
  const pages = nums('page');
  if (pages.length) {
    const [min, max] = [Math.min(...pages), Math.max(...pages)];
    loc.page = min;
    if (max > min) loc.pageTo = max;
  }
  if (blocks.every((b) => typeof b.locator.startOffset === 'number' && typeof b.locator.endOffset === 'number')) {
    const [ls, starts, ends] = [nums('line'), nums('startOffset'), nums('endOffset')];
    if (ls.length) loc.line = Math.min(...ls);
    if (starts.length) loc.startOffset = Math.min(...starts);
    if (ends.length) loc.endOffset = Math.max(...ends);
  }
  if (blocks.every((b) => typeof b.locator.timeFromMs === 'number' && typeof b.locator.timeToMs === 'number')) {
    Object.assign(loc, { timeFromMs: Math.min(...nums('timeFromMs')), timeToMs: Math.max(...nums('timeToMs')) });
  }
  const only = blocks.length === 1 ? blocks[0]?.locator : undefined;
  if (typeof only?.ref === 'string') loc.ref = only.ref;
  if (only?.bbox !== undefined) loc.bbox = only.bbox;
  return Object.keys(loc).length ? loc : { page: 'unknown' };
}

function mapContentOffsets(markdown: string, start: number, end: number, content: string) {
  if (start < 0 || end > markdown.length || end < start) return null;
  const [starts, ends] = [new Array<number>(content.length), new Array<number>(content.length)];
  for (let i = 0, at = start; i < content.length; i++) {
    const before = at;
    if (content[i] === '\n') {
      if (markdown[at] === '\r' && markdown[at + 1] === '\n') at += 2;
      else if (markdown[at] === '\r' || markdown[at] === '\n') at += 1;
      else return null;
    } else if (markdown[at] !== content[i]) return null;
    else at += 1;
    if (at > end) return null;
    [starts[i], ends[i]] = [before, at];
  }
  return { starts, ends };
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
const cpBoundary = (t: string, i: number) =>
  i > 0 && i < t.length && isLow(t.charCodeAt(i)) && isHigh(t.charCodeAt(i - 1)) ? i - 1 : i;
const cpLen = (t: string, i: number) => (isHigh(t.charCodeAt(i)) && isLow(t.charCodeAt(i + 1)) ? 2 : 1);

function clampChunk(block: ParsedBlock, maxChars: number): ParsedBlock[] {
  if (block.content.length <= maxChars) return [block];
  const kind = blockKind(block);
  if (kind === 'text') return [block];
  const lines = block.content.split('\n');
  let frame: [string[], string[], string[]];
  if (kind === 'table') {
    const head = lines[1] !== undefined && isTableDelimiterLine(lines[1]) ? lines.slice(0, 2) : [lines[0] ?? ''];
    frame = [head, [], lines.slice(head.length)];
  } else {
    const opener = lines[0] ?? '';
    const marker = fenceStartMarker(opener) ?? '```';
    const closed = lines.length > 1 && fenceCloser(marker).test(lines.at(-1) ?? '');
    frame = [[opener], [closed ? (lines.at(-1) ?? '') : marker], closed ? lines.slice(1, -1) : lines.slice(1)];
  }
  const [head, tail, body] = frame;
  const baseSize = [...head, ...tail].join('\n').length;
  const { startOffset: _1, endOffset: _2, line: _3, charStart: _4, charEnd: _5, ...cleanLoc } = block.locator;
  const parts: ParsedBlock[] = [];
  let [cur, size]: [string[], number] = [[], baseSize];
  const flush = () => {
    if (!cur.length) return;
    parts.push({ ...block, kind, locator: { ...cleanLoc }, content: [...head, ...cur, ...tail].join('\n') });
    [cur, size] = [[], baseSize];
  };
  for (const line of body) {
    if (cur.length && size + line.length + 1 > maxChars) flush();
    cur.push(line);
    size += line.length + 1;
  }
  flush();
  return parts.length ? parts : [block];
}

export function chunkBlocks(
  blocks: ParsedBlock[],
  markdown: string,
  options: { chunkSize: number; chunkOverlap: number },
): ParsedBlock[] {
  const maxChars = Math.max(200, options.chunkSize);
  const overlap = Math.max(0, Math.min(options.chunkOverlap, maxChars - 1));
  let lineStarts: number[] | null = null;
  const getLineStarts = () => (lineStarts ??= splitLines(markdown).offsets);
  const out: ParsedBlock[] = [];
  let textGroup: ParsedBlock[] = [];
  const flushGroup = () => {
    if (!textGroup.length) return;
    out.push(
      ...chunkDocumentWithLines(
        { markdown, blocks: textGroup, images: [], pageMap: [] },
        { chunkSize: maxChars, chunkOverlap: overlap },
        getLineStarts,
      ),
    );
    textGroup = [];
  };
  const pushOne = (block: ParsedBlock) => {
    if (!isAtomicBlock(block)) {
      textGroup.push(block);
      return;
    }
    flushGroup();
    if (block.content.trim()) out.push({ ...block, kind: blockKind(block) });
  };
  for (const b of blocks) {
    if (b.content.length <= maxChars) pushOne(b);
    else for (const part of clampChunk(b, maxChars)) pushOne(part);
  }
  flushGroup();
  return out;
}
export const chunkDocument = (
  parsed: ParsedDocument,
  options?: { chunkSize?: number; chunkOverlap?: number },
): ParsedBlock[] => chunkDocumentWithLines(parsed, options);

function chunkDocumentWithLines(
  parsed: ParsedDocument,
  options?: { chunkSize?: number; chunkOverlap?: number },
  getLineStarts?: () => number[],
): ParsedBlock[] {
  const [chunkSize, chunkOverlap] = [options?.chunkSize ?? 1200, options?.chunkOverlap ?? 200];
  if (!Number.isInteger(chunkSize) || chunkSize <= 0)
    throw new KnowledgeParseError('invalid_input', `chunkSize 必须是正整数，收到 ${chunkSize}`);
  if (!Number.isInteger(chunkOverlap) || chunkOverlap < 0 || chunkOverlap >= chunkSize)
    throw new KnowledgeParseError(
      'invalid_input',
      `chunkOverlap 必须满足 0 <= overlap < chunkSize，收到 ${chunkOverlap}`,
    );
  let cachedLines: number[] | null = null;
  const resolveLines = getLineStarts ?? (() => (cachedLines ??= splitLines(parsed.markdown).offsets));
  const chunks: ParsedBlock[] = [];
  let [pending, pendingSize]: [ParsedBlock[], number] = [[], 0];
  const flush = () => {
    if (!pending.length) return;
    const only = pending.length === 1 ? pending[0] : undefined;
    chunks.push({
      content: pending.map((b) => b.content).join('\n\n'),
      heading: pending[0]?.heading ?? '',
      locator: mergeLocators(pending),
      kind: only ? blockKind(only) : 'text',
    });
    [pending, pendingSize] = [[], 0];
  };
  const splitLong = ({ content, heading, locator }: ParsedBlock) => {
    const mapped =
      typeof locator.startOffset === 'number' && typeof locator.endOffset === 'number'
        ? mapContentOffsets(parsed.markdown, locator.startOffset, locator.endOffset, content)
        : null;
    const lineStarts = mapped ? resolveLines() : [];
    const { startOffset: _s, endOffset: _e, line: _l, ...restLoc } = locator;
    for (let start = 0; start < content.length;) {
      let end = cpBoundary(content, Math.min(start + chunkSize, content.length));
      if (end <= start) end = start + cpLen(content, start);
      const chunkLoc: Record<string, unknown> = { ...(mapped ? locator : restLoc), charStart: start, charEnd: end };
      if (mapped) {
        const s = mapped.starts[start] ?? (locator.startOffset as number);
        Object.assign(chunkLoc, {
          startOffset: s,
          endOffset: mapped.ends[end - 1] ?? s,
          line: lineAtOffset(lineStarts, s),
        });
      }
      chunks.push({ content: content.slice(start, end), heading, locator: chunkLoc, kind: 'text' });
      if (end === content.length) break;
      const next = cpBoundary(content, end - chunkOverlap);
      start = next > start ? next : start + cpLen(content, start);
    }
  };
  for (const block of parsed.blocks) {
    if (!block.content.trim()) continue;
    if (block.content.length > chunkSize) {
      flush();
      if (isAtomicBlock(block)) chunks.push({ ...block, kind: blockKind(block) });
      else splitLong(block);
      continue;
    }
    if (pending.length && (pending[0]?.heading !== block.heading || pendingSize + block.content.length + 2 > chunkSize))
      flush();
    pending.push(block);
    pendingSize += block.content.length + (pending.length > 1 ? 2 : 0);
  }
  flush();
  return chunks;
}

export function diffLines(from: string, to: string): { added: string[]; removed: string[] } {
  const sub = (src: string[], dst: string[]) => {
    const counts = new Map<string, number>();
    for (const l of dst) counts.set(l, (counts.get(l) ?? 0) + 1);
    return src.filter((l) => {
      const c = counts.get(l) ?? 0;
      return c ? (counts.set(l, c - 1), false) : true;
    });
  };
  const [a, b] = [from.split('\n'), to.split('\n')];
  return { added: sub(b, a), removed: sub(a, b) };
}
export function diffLinesOrdered(from: string, to: string): { added: string[]; removed: string[] } {
  const [aAll, bAll] = [from.split('\n'), to.split('\n')];
  let start = 0;
  const minLen = Math.min(aAll.length, bAll.length);
  while (start < minLen && aAll[start] === bAll[start]) start++;
  let [aEnd, bEnd] = [aAll.length, bAll.length];
  while (aEnd > start && bEnd > start && aAll[aEnd - 1] === bAll[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }
  const [a, b] = [aAll.slice(start, aEnd), bAll.slice(start, bEnd)];
  if (!a.length) return { added: b, removed: [] };
  if (!b.length) return { added: [], removed: a };
  if (a.length * b.length > 4_000_000) return diffLines(a.join('\n'), b.join('\n'));
  const w = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i * w + j] =
        a[i] === b[j]
          ? (lcs[(i + 1) * w + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * w + j] ?? 0, lcs[i * w + j + 1] ?? 0);
  const [added, removed]: [string[], string[]] = [[], []];
  let [i, j] = [0, 0];
  while (i < a.length && j < b.length)
    if (a[i] === b[j]) [i, j] = [i + 1, j + 1];
    else if ((lcs[(i + 1) * w + j] ?? 0) >= (lcs[i * w + j + 1] ?? 0)) removed.push(a[i++] ?? '');
    else added.push(b[j++] ?? '');
  return { added: [...added, ...b.slice(j)], removed: [...removed, ...a.slice(i)] };
}

export const composeChunkIndexText = (content: string, generatedQuestions?: readonly string[] | null): string => {
  const qs = generatedQuestions?.map((q) => q.trim()).filter(Boolean) ?? [];
  return qs.length ? `${content}\n${qs.join('\n')}` : content;
};

export const visibleDocumentSummary = (row: {
  currentVersionId: string | null;
  summary: string | null;
  summaryStatus: KnowledgeDocumentSummaryStatus;
  summaryVersionId: string | null;
  summaryGeneratedAt: Date | null;
  summaryError: string | null;
}) =>
  row.currentVersionId === null || row.summaryVersionId !== row.currentVersionId
    ? { summary: null, summaryStatus: 'none' as const, summaryGeneratedAt: null, summaryError: null }
    : {
        summary: row.summary,
        summaryStatus: row.summaryStatus,
        summaryGeneratedAt: row.summaryGeneratedAt?.toISOString() ?? null,
        summaryError: row.summaryError,
      };
