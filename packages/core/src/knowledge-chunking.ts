import type { KnowledgeAudioMetadata, KnowledgeDocumentSummaryStatus } from '@agentport/shared';

export type ParsedBlock = { content: string; heading: string; locator: Record<string, unknown> };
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

export const emptyHeading = (heading: string[]): string => heading.filter(Boolean).join(' > ');
export const isFenceStart = (value: string): boolean => FENCE.test(value);
export const fenceStartMarker = (line: string): string | null => FENCE.exec(line)?.[1] ?? null;
export const fenceCloser = (marker: string): RegExp => new RegExp(`^\\s*${marker[0] ?? '`'}{${marker.length},}\\s*$`);
export const isTableDelimiterLine = (line: string): boolean => line.includes('|') && TABLE_DELIMITER.test(line);
export const isTableBlock = (content: string): boolean =>
  !isFenceStart(content) && content.split('\n').some(isTableDelimiterLine);
const isAtomicBlock = (content: string) => isTableBlock(content) || isFenceStart(content);

export function splitLines(markdown: string): { lines: string[]; offsets: number[] } {
  const lines: string[] = [];
  const offsets: number[] = [];
  let start = 0;
  for (let i = 0; i <= markdown.length; i++) {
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
  let low = 0;
  let high = lineStarts.length - 1;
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
  let pending: Array<{
    level: number;
    title: string;
    line: number;
    startOffset: number;
    endOffset: number;
  }> = [];
  let para: string[] = [];
  let paraStart = 0;
  let paraEnd = 0;

  const lineStart = (i: number) => (offsets[i] ?? 0) + (lines[i] ?? '').length - (lines[i] ?? '').trimStart().length;
  const lineEnd = (i: number) => (offsets[i] ?? 0) + (lines[i] ?? '').trimEnd().length;
  const setHeading = (level: number, title: string) => {
    headings.length = Math.min(headings.length, level - 1);
    headings[level - 1] = title;
  };
  const commitPending = () => {
    for (const e of pending) setHeading(e.level, e.title);
    pending = [];
  };
  const flushPending = (level: number) => {
    if (!pending.some((e) => e.level >= level)) return;
    for (const e of pending) {
      setHeading(e.level, e.title);
      blocks.push({
        content: e.title,
        heading: emptyHeading(headings),
        locator: locator(e.line + 1, e.startOffset, e.endOffset),
      });
    }
    pending = [];
  };
  const flush = () => {
    if (para.length === 0) return;
    blocks.push({
      content: para.join('\n').trim(),
      heading: emptyHeading(headings),
      locator: locator(paraStart + 1, lineStart(paraStart), lineEnd(paraEnd)),
    });
    para = [];
  };
  const pushHeading = (level: number, title: string, line: number, startOffset: number) => {
    flushPending(level);
    pending.push({ level, title, line, startOffset, endOffset: startOffset + title.length });
  };

  for (let i = 0; i < lines.length;) {
    const line = lines[i] ?? '';
    const fence = FENCE.exec(line);
    if (fence) {
      commitPending();
      flush();
      const closer = fenceCloser(fence[1] ?? '```');
      const start = i++;
      while (i < lines.length && !closer.test(lines[i] ?? '')) i++;
      if (i < lines.length) i++;
      blocks.push({
        content: lines.slice(start, i).join('\n').trim(),
        heading: emptyHeading(headings),
        locator: locator(start + 1, lineStart(start), lineEnd(i - 1)),
      });
      continue;
    }
    if (line.includes('|') && isTableDelimiterLine(lines[i + 1] ?? '')) {
      commitPending();
      flush();
      const start = i++;
      while (i < lines.length && (lines[i] ?? '').trim() !== '' && (lines[i] ?? '').includes('|')) i++;
      blocks.push({
        content: lines.slice(start, i).join('\n').trim(),
        heading: emptyHeading(headings),
        locator: locator(start + 1, lineStart(start), lineEnd(i - 1)),
      });
      continue;
    }
    const heading = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (heading) {
      flush();
      const title = (heading[2] ?? '').trim();
      const at = line.indexOf(title);
      pushHeading((heading[1] ?? '#').length, title, i, at === -1 ? lineStart(i) : (offsets[i] ?? 0) + at);
      i++;
      continue;
    }
    const setext = SETEXT.exec(line);
    if (setext && para.length === 1) {
      pushHeading(setext[1]?.startsWith('=') ? 1 : 2, (para[0] ?? '').trim(), paraStart, lineStart(paraStart));
      para = [];
      i++;
      continue;
    }
    if (line.trim() === '') {
      flush();
      i++;
      continue;
    }
    if (para.length > 0 || !SETEXT.test(lines[i + 1] ?? '')) commitPending();
    if (para.length === 0) paraStart = i;
    paraEnd = i;
    para.push(line);
    i++;
  }
  flushPending(1);
  flush();
  return blocks;
}

function mergeLocators(blocks: ParsedBlock[]): Record<string, unknown> {
  const nums = (key: string) => blocks.map((b) => b.locator[key]).filter((v): v is number => typeof v === 'number');
  const loc: Record<string, unknown> = {};
  const pages = nums('page');
  if (pages.length > 0) {
    const min = Math.min(...pages);
    const max = Math.max(...pages);
    loc.page = min;
    if (max > min) loc.pageTo = max;
  }
  const located = blocks.every(
    (b) => typeof b.locator.startOffset === 'number' && typeof b.locator.endOffset === 'number',
  );
  if (located) {
    const ls = nums('line');
    if (ls.length > 0) loc.line = Math.min(...ls);
    const starts = nums('startOffset');
    const ends = nums('endOffset');
    if (starts.length > 0) loc.startOffset = Math.min(...starts);
    if (ends.length > 0) loc.endOffset = Math.max(...ends);
  }
  if (blocks.every((b) => typeof b.locator.timeFromMs === 'number' && typeof b.locator.timeToMs === 'number')) {
    loc.timeFromMs = Math.min(...nums('timeFromMs'));
    loc.timeToMs = Math.max(...nums('timeToMs'));
  }
  const only = blocks.length === 1 ? blocks[0]?.locator : undefined;
  if (typeof only?.ref === 'string') loc.ref = only.ref;
  if (only?.bbox !== undefined) loc.bbox = only.bbox;
  return Object.keys(loc).length === 0 ? { page: 'unknown' } : loc;
}

function mapContentOffsets(markdown: string, start: number, end: number, content: string) {
  if (start < 0 || end > markdown.length || end < start) return null;
  const starts = new Array<number>(content.length);
  const ends = new Array<number>(content.length);
  let at = start;
  for (let i = 0; i < content.length; i++) {
    const before = at;
    if (content[i] === '\n') {
      if (markdown[at] === '\r' && markdown[at + 1] === '\n') at += 2;
      else if (markdown[at] === '\r' || markdown[at] === '\n') at += 1;
      else return null;
    } else if (markdown[at] !== content[i]) {
      return null;
    } else {
      at += 1;
    }
    if (at > end) return null;
    starts[i] = before;
    ends[i] = at;
  }
  return { starts, ends };
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
const cpBoundary = (t: string, i: number) =>
  i > 0 && i < t.length && isLow(t.charCodeAt(i)) && isHigh(t.charCodeAt(i - 1)) ? i - 1 : i;
const cpLen = (t: string, i: number) => (isHigh(t.charCodeAt(i)) && isLow(t.charCodeAt(i + 1)) ? 2 : 1);

function splitFramedLines(
  block: ParsedBlock,
  maxChars: number,
  head: string[],
  tail: string[],
  body: string[],
): ParsedBlock[] {
  const baseSize = [...head, ...tail].join('\n').length;
  const { startOffset: _1, endOffset: _2, line: _3, charStart: _4, charEnd: _5, ...cleanLoc } = block.locator;
  const parts: ParsedBlock[] = [];
  let cur: string[] = [];
  let size = baseSize;
  const flush = () => {
    if (cur.length === 0) return;
    parts.push({
      ...block,
      locator: { ...cleanLoc },
      content: [...head, ...cur, ...tail].join('\n'),
    });
    cur = [];
    size = baseSize;
  };
  for (const line of body) {
    if (cur.length > 0 && size + line.length + 1 > maxChars) flush();
    cur.push(line);
    size += line.length + 1;
  }
  flush();
  return parts.length === 0 ? [block] : parts;
}

function clampChunk(block: ParsedBlock, maxChars: number): ParsedBlock[] {
  if (block.content.length <= maxChars) return [block];
  const lines = block.content.split('\n');
  if (isTableBlock(block.content)) {
    const head = lines[1] !== undefined && isTableDelimiterLine(lines[1]) ? lines.slice(0, 2) : [lines[0] ?? ''];
    return splitFramedLines(block, maxChars, head, [], lines.slice(head.length));
  }
  if (isFenceStart(block.content)) {
    const opener = lines[0] ?? '';
    const marker = fenceStartMarker(opener) ?? '```';
    const closed = lines.length > 1 && fenceCloser(marker).test(lines.at(-1) ?? '');
    return splitFramedLines(
      block,
      maxChars,
      [opener],
      [closed ? (lines.at(-1) ?? '') : marker],
      closed ? lines.slice(1, -1) : lines.slice(1),
    );
  }
  return [block];
}

export function chunkBlocks(
  blocks: ParsedBlock[],
  markdown: string,
  options: { chunkSize: number; chunkOverlap: number },
): ParsedBlock[] {
  const maxChars = Math.max(200, options.chunkSize);
  const overlap = Math.max(0, Math.min(options.chunkOverlap, maxChars - 1));
  const groups: ParsedBlock[][] = [];
  let atomicGroup = false;
  for (const block of blocks.flatMap((b) => clampChunk(b, maxChars))) {
    const atomic = isAtomicBlock(block.content);
    const last = groups.at(-1);
    if (!atomic && last && !atomicGroup) {
      last.push(block);
    } else {
      groups.push([block]);
      atomicGroup = atomic;
    }
  }
  let lineStarts: number[] | null = null;
  const getLineStarts = () => (lineStarts ??= splitLines(markdown).offsets);
  return groups.flatMap((group) =>
    chunkDocumentWithLines(
      { markdown, blocks: group, images: [], pageMap: [] },
      { chunkSize: maxChars, chunkOverlap: overlap },
      getLineStarts,
    ),
  );
}

export function chunkDocument(
  parsed: ParsedDocument,
  options?: { chunkSize?: number; chunkOverlap?: number },
): ParsedBlock[] {
  let lineStarts: number[] | null = null;
  return chunkDocumentWithLines(parsed, options, () => (lineStarts ??= splitLines(parsed.markdown).offsets));
}

function chunkDocumentWithLines(
  parsed: ParsedDocument,
  options: { chunkSize?: number; chunkOverlap?: number } | undefined,
  getLineStarts: () => number[],
): ParsedBlock[] {
  const chunkSize = options?.chunkSize ?? 1200;
  const chunkOverlap = options?.chunkOverlap ?? 200;
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new KnowledgeParseError('invalid_input', `chunkSize 必须是正整数，收到 ${chunkSize}`);
  }
  if (!Number.isInteger(chunkOverlap) || chunkOverlap < 0 || chunkOverlap >= chunkSize) {
    throw new KnowledgeParseError(
      'invalid_input',
      `chunkOverlap 必须满足 0 <= overlap < chunkSize，收到 ${chunkOverlap}`,
    );
  }
  const chunks: ParsedBlock[] = [];
  let pending: ParsedBlock[] = [];
  let pendingSize = 0;
  const flush = () => {
    if (pending.length === 0) return;
    chunks.push({
      content: pending.map((b) => b.content).join('\n\n'),
      heading: pending[0]?.heading ?? '',
      locator: mergeLocators(pending),
    });
    pending = [];
    pendingSize = 0;
  };
  const splitLong = (block: ParsedBlock) => {
    const { content, heading, locator } = block;
    const mapped =
      typeof locator.startOffset === 'number' && typeof locator.endOffset === 'number'
        ? mapContentOffsets(parsed.markdown, locator.startOffset, locator.endOffset, content)
        : null;
    const lineStarts = mapped ? getLineStarts() : [];
    for (let start = 0; start < content.length;) {
      let end = cpBoundary(content, Math.min(start + chunkSize, content.length));
      if (end <= start) end = start + cpLen(content, start);
      const chunkLoc: Record<string, unknown> = { ...locator, charStart: start, charEnd: end };
      if (mapped) {
        const s = mapped.starts[start] ?? (locator.startOffset as number);
        chunkLoc.startOffset = s;
        chunkLoc.endOffset = mapped.ends[end - 1] ?? s;
        chunkLoc.line = lineAtOffset(lineStarts, s);
      } else if (typeof locator.startOffset === 'number' || typeof locator.endOffset === 'number') {
        delete chunkLoc.startOffset;
        delete chunkLoc.endOffset;
        delete chunkLoc.line;
      }
      chunks.push({ content: content.slice(start, end), heading, locator: chunkLoc });
      if (end === content.length) break;
      const next = cpBoundary(content, end - chunkOverlap);
      start = next > start ? next : start + cpLen(content, start);
    }
  };

  for (const block of parsed.blocks) {
    if (block.content.trim() === '') continue;
    if (block.content.length > chunkSize) {
      flush();
      if (isAtomicBlock(block.content)) chunks.push({ ...block });
      else splitLong(block);
      continue;
    }
    if (
      pending.length > 0 &&
      (pending[0]?.heading !== block.heading || pendingSize + block.content.length + 2 > chunkSize)
    ) {
      flush();
    }
    pending.push(block);
    pendingSize += block.content.length + (pending.length > 1 ? 2 : 0);
  }
  flush();
  return chunks;
}

export function diffLines(from: string, to: string): { added: string[]; removed: string[] } {
  const diffSide = (source: string[], target: string[]) => {
    const counts = new Map<string, number>();
    for (const l of target) counts.set(l, (counts.get(l) ?? 0) + 1);
    return source.filter((l) => {
      const c = counts.get(l) ?? 0;
      if (c > 0) {
        counts.set(l, c - 1);
        return false;
      }
      return true;
    });
  };
  const fromLines = from.split('\n');
  const toLines = to.split('\n');
  return { added: diffSide(toLines, fromLines), removed: diffSide(fromLines, toLines) };
}

export function diffLinesOrdered(from: string, to: string): { added: string[]; removed: string[] } {
  const a = from.split('\n');
  const b = to.split('\n');
  if (a.length * b.length > 4_000_000) return diffLines(from, to);
  const w = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * w + j] =
        a[i] === b[j]
          ? (lcs[(i + 1) * w + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * w + j] ?? 0, lcs[i * w + j + 1] ?? 0);
    }
  }
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if ((lcs[(i + 1) * w + j] ?? 0) >= (lcs[i * w + j + 1] ?? 0)) {
      removed.push(a[i++] ?? '');
    } else {
      added.push(b[j++] ?? '');
    }
  }
  while (i < a.length) removed.push(a[i++] ?? '');
  while (j < b.length) added.push(b[j++] ?? '');
  return { added, removed };
}

export function visibleDocumentSummary(row: {
  currentVersionId: string | null;
  summary: string | null;
  summaryStatus: KnowledgeDocumentSummaryStatus;
  summaryVersionId: string | null;
  summaryGeneratedAt: Date | null;
  summaryError: string | null;
}) {
  if (row.currentVersionId === null || row.summaryVersionId !== row.currentVersionId) {
    return {
      summary: null,
      summaryStatus: 'none' as const,
      summaryGeneratedAt: null,
      summaryError: null,
    };
  }
  return {
    summary: row.summary,
    summaryStatus: row.summaryStatus,
    summaryGeneratedAt: row.summaryGeneratedAt?.toISOString() ?? null,
    summaryError: row.summaryError,
  };
}
