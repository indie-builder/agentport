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
export type ParseErrorCode =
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
  readonly code: ParseErrorCode;
  constructor(code: ParseErrorCode, message: string) {
    super(message);
    this.name = 'KnowledgeParseError';
    this.code = code;
  }
}

export const emptyHeading = (heading: string[]) => heading.filter(Boolean).join(' > ');
const FENCE = /^\s*(`{3,}|~{3,})/;
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const SETEXT = /^ {0,3}(=+|-+)\s*$/;

export const isFenceStart = (value: string) => FENCE.test(value);
export const fenceStartMarker = (line: string) => FENCE.exec(line)?.[1] ?? null;
export const fenceCloser = (marker: string) =>
  new RegExp(`^\\s*${marker[0] ?? '`'}{${marker.length},}\\s*$`);
export const isTableDelimiterLine = (line: string) =>
  line.includes('|') && TABLE_DELIMITER.test(line);
export const isTableBlock = (content: string) =>
  !isFenceStart(content) && content.split('\n').some(isTableDelimiterLine);

export function splitLines(markdown: string) {
  const [lines, offsets]: [string[], number[]] = [[], []];
  for (let i = 0, start = 0; i <= markdown.length; i += 1) {
    const ch = markdown[i];
    if (i === markdown.length || ch === '\n' || ch === '\r') {
      lines.push(markdown.slice(start, i));
      offsets.push(start);
      if (ch === '\r' && markdown[i + 1] === '\n') i += 1;
      start = i + 1;
    }
  }
  return { lines, offsets };
}

export function lineAtOffset(lineStarts: number[], offset: number) {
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
  const [blocks, headings]: [ParsedBlock[], string[]] = [[], []];
  let pending: Array<{
    level: number;
    title: string;
    line: number;
    startOffset: number;
    endOffset: number;
  }> = [];
  let paragraph: string[] = [];
  let [paragraphIndex, paragraphEnd] = [0, 0];

  const cStart = (i: number) =>
    (offsets[i] ?? 0) + (lines[i] ?? '').length - (lines[i] ?? '').trimStart().length;
  const cEnd = (i: number) => (offsets[i] ?? 0) + (lines[i] ?? '').trimEnd().length;
  const pushBlock = (content: string, line: number, start: number, end: number) =>
    blocks.push({ content, heading: emptyHeading(headings), locator: locator(line, start, end) });
  const drainPending = (flushAtLevel?: number) => {
    if (pending.length === 0) return;
    const emit = flushAtLevel !== undefined && pending.some((e) => e.level >= flushAtLevel);
    if (flushAtLevel !== undefined && !emit) return;
    for (const e of pending) {
      headings.length = Math.min(headings.length, e.level - 1);
      headings[e.level - 1] = e.title;
      if (emit) pushBlock(e.title, e.line + 1, e.startOffset, e.endOffset);
    }
    pending = [];
  };
  const flush = () => {
    if (paragraph.length === 0) return;
    pushBlock(
      paragraph.join('\n').trim(),
      paragraphIndex + 1,
      cStart(paragraphIndex),
      cEnd(paragraphEnd),
    );
    paragraph = [];
  };
  const scanSpan = (index: number, stopAt: (row: string) => boolean, includeStop: boolean) => {
    drainPending();
    flush();
    const start = index++;
    while (index < lines.length && !stopAt(lines[index] ?? '')) index += 1;
    if (includeStop && index < lines.length) index += 1;
    pushBlock(
      lines.slice(start, index).join('\n').trim(),
      start + 1,
      cStart(start),
      cEnd(index - 1),
    );
    return index;
  };

  for (let index = 0; index < lines.length; ) {
    const line = lines[index] ?? '';
    const fence = FENCE.exec(line);
    if (fence) {
      index = scanSpan(index, (row) => fenceCloser(fence[1] ?? '```').test(row), true);
      continue;
    }
    if (line.includes('|') && isTableDelimiterLine(lines[index + 1] ?? '')) {
      index = scanSpan(index, (row) => row.trim() === '' || !row.includes('|'), false);
      continue;
    }
    const heading = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    const setext = SETEXT.exec(line);
    if (heading || (setext && paragraph.length === 1)) {
      const level = heading ? (heading[1] ?? '#').length : setext?.[1]?.startsWith('=') ? 1 : 2;
      const title = heading ? (heading[2] ?? '').trim() : (paragraph[0] ?? '').trim();
      const lineNo = heading ? index : paragraphIndex;
      const titleAt = heading ? line.indexOf(title) : -1;
      const startOffset = titleAt === -1 ? cStart(lineNo) : (offsets[lineNo] ?? 0) + titleAt;
      if (heading) flush();
      else paragraph = [];
      drainPending(level);
      pending.push({
        level,
        title,
        line: lineNo,
        startOffset,
        endOffset: startOffset + title.length,
      });
      index += 1;
      continue;
    }
    if (line.trim() === '') {
      flush();
      index += 1;
      continue;
    }
    if (paragraph.length > 0 || !SETEXT.test(lines[index + 1] ?? '')) drainPending();
    if (paragraph.length === 0) paragraphIndex = index;
    paragraphEnd = index++;
    paragraph.push(line);
  }
  drainPending(1);
  flush();
  return blocks;
}

const isAtomicBlock = (content: string) => isTableBlock(content) || isFenceStart(content);
const nums = (blocks: ParsedBlock[], key: string) =>
  blocks.map((b) => b.locator[key]).filter((v): v is number => typeof v === 'number');
function mergeRange(
  blocks: ParsedBlock[],
  fromKey: string,
  toKey: string,
): [number, number] | null {
  const [froms, tos] = [nums(blocks, fromKey), nums(blocks, toKey)];
  return froms.length === blocks.length && tos.length === blocks.length && froms.length > 0
    ? [Math.min(...froms), Math.max(...tos)]
    : null;
}

function mergeLocators(blocks: ParsedBlock[]) {
  const locator: Record<string, unknown> = {};
  const pages = nums(blocks, 'page');
  if (pages.length > 0) {
    const [page, pageTo] = [Math.min(...pages), Math.max(...pages)];
    locator.page = page;
    if (pageTo > page) locator.pageTo = pageTo;
  }
  const offsets = mergeRange(blocks, 'startOffset', 'endOffset');
  if (offsets) {
    const lines = nums(blocks, 'line');
    if (lines.length > 0) locator.line = Math.min(...lines);
    [locator.startOffset, locator.endOffset] = offsets;
  }
  const times = mergeRange(blocks, 'timeFromMs', 'timeToMs');
  if (times) [locator.timeFromMs, locator.timeToMs] = times;
  const only = blocks.length === 1 ? blocks[0]?.locator : undefined;
  if (typeof only?.ref === 'string') locator.ref = only.ref;
  if (only?.bbox !== undefined) locator.bbox = only.bbox;
  return Object.keys(locator).length === 0 ? { page: 'unknown' } : locator;
}

function mapContentOffsets(markdown: string, start: number, end: number, content: string) {
  if (start < 0 || end > markdown.length || end < start) return null;
  const [starts, ends] = [new Array<number>(content.length), new Array<number>(content.length)];
  for (let i = 0, at = start; i < content.length; i += 1) {
    const before = at;
    if (content[i] === '\n') {
      if (markdown[at] === '\r' && markdown[at + 1] === '\n') at += 2;
      else if (markdown[at] === '\r' || markdown[at] === '\n') at += 1;
      else return null;
    } else if (markdown[at] === content[i]) at += 1;
    else return null;
    if (at > end) return null;
    starts[i] = before;
    ends[i] = at;
  }
  return { starts, ends };
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
const codePointBoundary = (t: string, i: number) =>
  i > 0 && i < t.length && isLow(t.charCodeAt(i)) && isHigh(t.charCodeAt(i - 1)) ? i - 1 : i;
const codePointLength = (t: string, i: number) =>
  isHigh(t.charCodeAt(i)) && isLow(t.charCodeAt(i + 1)) ? 2 : 1;

const stripOffsets = (loc: Record<string, unknown>) => {
  const { startOffset: _s, endOffset: _e, line: _l, charStart: _cs, charEnd: _ce, ...rest } = loc;
  return rest;
};

function splitFramedLines(
  block: ParsedBlock,
  maxChars: number,
  head: string[],
  tail: string[],
  body: string[],
) {
  const clean = stripOffsets(block.locator);
  const frameSize = [...head, ...tail].join('\n').length;
  const parts: ParsedBlock[] = [];
  let current: string[] = [];
  let size = frameSize;
  const flush = () => {
    if (current.length === 0) return;
    parts.push({
      ...block,
      locator: { ...clean },
      content: [...head, ...current, ...tail].join('\n'),
    });
    current = [];
    size = frameSize;
  };
  for (const line of body) {
    if (current.length > 0 && size + line.length + 1 > maxChars) flush();
    current.push(line);
    size += line.length + 1;
  }
  flush();
  return parts.length === 0 ? [block] : parts;
}

function clampChunk(block: ParsedBlock, maxChars: number): ParsedBlock[] {
  if (block.content.length <= maxChars) return [block];
  const lines = block.content.split('\n');
  if (isTableBlock(block.content)) {
    const headCount = lines[1] !== undefined && isTableDelimiterLine(lines[1]) ? 2 : 1;
    return splitFramedLines(block, maxChars, lines.slice(0, headCount), [], lines.slice(headCount));
  }
  if (!isFenceStart(block.content)) return [block];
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

export function chunkBlocks(
  blocks: ParsedBlock[],
  markdown: string,
  options: { chunkSize: number; chunkOverlap: number },
) {
  const maxChars = Math.max(200, options.chunkSize);
  const overlap = Math.max(0, Math.min(options.chunkOverlap, maxChars - 1));
  const groups: ParsedBlock[][] = [];
  let atomicGroup = false;
  for (const block of blocks.flatMap((item) => clampChunk(item, maxChars))) {
    const atomic = isAtomicBlock(block.content);
    const last = groups.at(-1);
    if (!atomic && last && !atomicGroup) last.push(block);
    else {
      groups.push([block]);
      atomicGroup = atomic;
    }
  }
  return groups.flatMap((group) =>
    chunkDocument(
      { markdown, blocks: group, images: [], pageMap: [] },
      { chunkSize: maxChars, chunkOverlap: overlap },
    ),
  );
}

export function chunkDocument(
  parsed: ParsedDocument,
  options?: { chunkSize?: number; chunkOverlap?: number },
): Array<{ content: string; heading: string; locator: Record<string, unknown> }> {
  const chunkSize = options?.chunkSize ?? 1200;
  const chunkOverlap = options?.chunkOverlap ?? 200;
  if (!Number.isInteger(chunkSize) || chunkSize <= 0)
    throw new KnowledgeParseError('invalid_input', `chunkSize 必须是正整数，收到 ${chunkSize}`);
  if (!Number.isInteger(chunkOverlap) || chunkOverlap < 0 || chunkOverlap >= chunkSize)
    throw new KnowledgeParseError(
      'invalid_input',
      `chunkOverlap 必须满足 0 <= overlap < chunkSize，收到 ${chunkOverlap}`,
    );
  const chunks: Array<{ content: string; heading: string; locator: Record<string, unknown> }> = [];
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
  for (const block of parsed.blocks) {
    if (block.content.trim() === '') continue;
    if (block.content.length > chunkSize) {
      flush();
      if (isAtomicBlock(block.content)) {
        chunks.push({ content: block.content, heading: block.heading, locator: block.locator });
        continue;
      }
      const { content, heading, locator } = block;
      const { startOffset: sOff, endOffset: eOff } = locator;
      const mapped =
        typeof sOff === 'number' && typeof eOff === 'number'
          ? mapContentOffsets(parsed.markdown, sOff, eOff, content)
          : null;
      const lineStarts = mapped ? splitLines(parsed.markdown).offsets : [];
      for (let start = 0; start < content.length; ) {
        let end = codePointBoundary(content, Math.min(start + chunkSize, content.length));
        if (end <= start) end = start + codePointLength(content, start);
        const baseLocator = stripOffsets(locator);
        const startPos =
          mapped && typeof sOff === 'number' ? (mapped.starts[start] ?? sOff) : undefined;
        const chunkLocator: Record<string, unknown> =
          mapped && startPos !== undefined
            ? {
                ...baseLocator,
                charStart: start,
                charEnd: end,
                startOffset: startPos,
                endOffset: mapped.ends[end - 1] ?? startPos,
                line: lineAtOffset(lineStarts, startPos),
              }
            : { ...baseLocator, charStart: start, charEnd: end };
        chunks.push({ content: content.slice(start, end), heading, locator: chunkLocator });
        if (end === content.length) break;
        const next = codePointBoundary(content, end - chunkOverlap);
        start = next > start ? next : start + codePointLength(content, start);
      }
      continue;
    }
    if (
      pending.length > 0 &&
      (pending[0]?.heading !== block.heading || pendingSize + block.content.length + 2 > chunkSize)
    )
      flush();
    pending.push(block);
    pendingSize += block.content.length + (pending.length > 1 ? 2 : 0);
  }
  flush();
  return chunks;
}

function unmatchedLines(base: string[], target: string[]) {
  const counts = new Map<string, number>();
  for (const line of base) counts.set(line, (counts.get(line) ?? 0) + 1);
  const diff: string[] = [];
  for (const line of target) {
    const count = counts.get(line) ?? 0;
    if (count > 0) counts.set(line, count - 1);
    else diff.push(line);
  }
  return diff;
}
export const diffLines = (from: string, to: string) => {
  const [f, t] = [from.split('\n'), to.split('\n')];
  return { added: unmatchedLines(f, t), removed: unmatchedLines(t, f) };
};

export function diffLinesOrdered(from: string, to: string): { added: string[]; removed: string[] } {
  const [fromLines, toLines] = [from.split('\n'), to.split('\n')];
  if (fromLines.length * toLines.length > 4_000_000) return diffLines(from, to);
  const [rows, cols] = [fromLines.length, toLines.length];
  const w = cols + 1;
  const lcs = new Uint32Array((rows + 1) * w);
  for (let i = rows - 1; i >= 0; i -= 1)
    for (let j = cols - 1; j >= 0; j -= 1)
      lcs[i * w + j] =
        fromLines[i] === toLines[j]
          ? (lcs[(i + 1) * w + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * w + j] ?? 0, lcs[i * w + j + 1] ?? 0);
  const [added, removed]: [string[], string[]] = [[], []];
  for (let i = 0, j = 0; i < rows || j < cols; ) {
    if (i < rows && j < cols && fromLines[i] === toLines[j]) {
      i += 1;
      j += 1;
    } else if (j >= cols || (i < rows && (lcs[(i + 1) * w + j] ?? 0) >= (lcs[i * w + j + 1] ?? 0)))
      removed.push(fromLines[i++] ?? '');
    else added.push(toLines[j++] ?? '');
  }
  return { added, removed };
}

export const visibleDocumentSummary = (row: {
  currentVersionId: string | null;
  summary: string | null;
  summaryStatus: KnowledgeDocumentSummaryStatus;
  summaryVersionId: string | null;
  summaryGeneratedAt: Date | null;
  summaryError: string | null;
}) =>
  row.currentVersionId === null || row.summaryVersionId !== row.currentVersionId
    ? {
        summary: null,
        summaryStatus: 'none' as const,
        summaryGeneratedAt: null,
        summaryError: null,
      }
    : {
        summary: row.summary,
        summaryStatus: row.summaryStatus,
        summaryGeneratedAt: row.summaryGeneratedAt?.toISOString() ?? null,
        summaryError: row.summaryError,
      };
