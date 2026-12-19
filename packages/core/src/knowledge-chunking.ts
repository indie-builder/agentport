import type { KnowledgeAudioMetadata, KnowledgeChunkStrategy, KnowledgeDocumentSummaryStatus } from '@agentport/shared';

export const DEFAULT_RECURSIVE_SEPARATORS = ['\n\n', '\n', '。', '. ', ' '] as const;
export const DEFAULT_PARENT_CHUNK_TOKENS = 2048;

export type ResolvedChunkStrategy = Exclude<KnowledgeChunkStrategy, 'auto'>;
export type ChunkOptions = {
  chunkSize: number;
  chunkOverlap: number;
  strategy?: KnowledgeChunkStrategy | undefined;
  separators?: readonly string[] | undefined;
};
export type ChunkMarkdownOptions = {
  chunkSize?: number | undefined;
  chunkOverlap?: number | undefined;
  strategy?: KnowledgeChunkStrategy | undefined;
  separators?: readonly string[] | undefined;
  parentChildEnabled?: boolean | undefined;
  parentChunkTokens?: number | undefined;
  blocks?: ParsedBlock[] | undefined;
  locator?: ((line: number, startOffset?: number, endOffset?: number) => Record<string, unknown>) | undefined;
};
export type StructuredChunk = ParsedBlock & {
  ordinal: number;
  parentOrdinal: number | null;
  indexRole: 'leaf' | 'parent';
  estimatedTokens: number;
};
export type ChunkMarkdownStats = {
  totalChunks: number;
  leafCount: number;
  parentCount: number;
  avgChars: number;
  minChars: number;
  maxChars: number;
  avgTokens: number;
  minTokens: number;
  maxTokens: number;
};
export type ChunkMarkdownResult = {
  strategyUsed: ResolvedChunkStrategy;
  chunks: StructuredChunk[];
  stats: ChunkMarkdownStats;
};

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
const ATX_HEADING = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;
const CJK_SENTENCE_END = new Set(['。', '！', '？', '；']);
const ASCII_SENTENCE_END = new Set(['.', '!', '?', ';']);
const KEEP_TRAILING_SEP = new Set(['。', '！', '？', '；', '. ', '! ', '? ', '; ']);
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

function scanAtomicBlock(lines: string[], start: number): { end: number; kind: 'code' | 'table' } | null {
  const line = lines[start] ?? '';
  const fence = FENCE.exec(line);
  if (!fence && !(line.includes('|') && isTableDelimiterLine(lines[start + 1] ?? ''))) return null;
  let i = start + 1;
  if (fence) {
    const closer = fenceCloser(fence[1] ?? '```');
    while (i < lines.length && !closer.test(lines[i] ?? '')) i++;
    if (i < lines.length) i++;
  } else while (i < lines.length && (lines[i] ?? '').trim() !== '' && (lines[i] ?? '').includes('|')) i++;
  return { end: i, kind: fence ? 'code' : 'table' };
}

export function markdownBlocks(
  markdown: string,
  locator: (line: number, offset?: number, endOffset?: number) => Record<string, unknown>,
  inlineHeadings = false,
): ParsedBlock[] {
  const { lines, offsets } = splitLines(markdown);
  const blocks: ParsedBlock[] = [];
  const headings: string[] = [];
  let [headingStr, paraHeading] = ['', ''];
  let pending: Array<{ level: number; title: string; line: number; startOffset: number }> = [];
  let para: string[] = [];
  let [paraStart, paraEnd] = [0, 0];
  const lineStart = (i: number) => (offsets[i] ?? 0) + (lines[i] ?? '').length - (lines[i] ?? '').trimStart().length;
  const lineEnd = (i: number) => (offsets[i] ?? 0) + (lines[i] ?? '').trimEnd().length;
  const emit = (
    content: string,
    line: number,
    sOff: number,
    eOff: number,
    kind: ParsedBlockKind = 'text',
    h = headingStr,
  ) => blocks.push({ content, heading: h, locator: locator(line, sOff, eOff), kind });
  const setHeading = (level: number, title: string) => {
    headings.length = Math.min(headings.length, level - 1);
    headings[level - 1] = title;
    headingStr = emptyHeading(headings);
  };
  const drainPending = (emitHeadings: boolean, minLevel = 0) => {
    if (!pending.length) return;
    if (emitHeadings && !pending.some((e) => e.level >= minLevel)) return;
    for (const e of pending) {
      setHeading(e.level, e.title);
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
    emit(
      para.join('\n').trim(),
      paraStart + 1,
      lineStart(paraStart),
      lineEnd(paraEnd),
      'text',
      inlineHeadings ? paraHeading : headingStr,
    );
    para = [];
  };

  for (let i = 0; i < lines.length;) {
    const line = lines[i] ?? '';
    const atomic = scanAtomicBlock(lines, i);
    if (atomic) {
      drainPending(false);
      flush();
      emit(lines.slice(i, atomic.end).join('\n').trim(), i + 1, lineStart(i), lineEnd(atomic.end - 1), atomic.kind);
      i = atomic.end;
      continue;
    }
    const heading = ATX_HEADING.exec(line);
    const setext = !inlineHeadings && !heading && para.length === 1 ? SETEXT.exec(line) : null;
    if (heading && !inlineHeadings) {
      flush();
      const title = (heading[2] ?? '').trim();
      const at = line.indexOf(title);
      pushH((heading[1] ?? '#').length, title, i, at === -1 ? lineStart(i) : (offsets[i] ?? 0) + at);
    } else if (setext) {
      pushH(setext[1]?.startsWith('=') ? 1 : 2, (para[0] ?? '').trim(), paraStart, lineStart(paraStart));
      para = [];
    } else if (!line.trim()) flush();
    else {
      if (heading) setHeading((heading[1] ?? '#').length, (heading[2] ?? '').trim());
      if (!inlineHeadings && (para.length > 0 || !SETEXT.test(lines[i + 1] ?? ''))) drainPending(false);
      if (!para.length) [paraStart, paraHeading] = [i, headingStr];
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

export function estimateChunkTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let [cjk, other] = [0, 0];
  for (const ch of trimmed) {
    const cp = ch.codePointAt(0) ?? 0;
    if ((cp >= 0x3000 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xffef)) cjk++;
    else other++;
  }
  return Math.max(1, cjk + Math.ceil(other / 4));
}

export function resolveChunkStrategy(markdown: string, strategy?: KnowledgeChunkStrategy): ResolvedChunkStrategy {
  if (strategy && strategy !== 'auto') return strategy;
  const { lines } = splitLines(markdown);
  let [headingCount, inFence, prevNonEmpty]: [number, RegExp | null, boolean] = [0, null, false];
  for (const line of lines) {
    if (inFence) {
      if (inFence.test(line)) inFence = null;
      prevNonEmpty = false;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      inFence = fenceCloser(fence[1] ?? '```');
      prevNonEmpty = false;
      continue;
    }
    if (ATX_HEADING.test(line) || (prevNonEmpty && SETEXT.test(line))) {
      headingCount++;
      prevNonEmpty = false;
      if (headingCount >= 2) return 'heading';
      continue;
    }
    prevNonEmpty = line.trim().length > 0;
  }
  return 'heuristic';
}

function findNaturalBreak(content: string, start: number, chunkSize: number): number {
  const hardEnd = cpBoundary(content, Math.min(start + chunkSize, content.length));
  if (hardEnd >= content.length) return content.length;
  const minEnd = start + Math.floor(chunkSize * 0.5);
  const para = content.lastIndexOf('\n\n', hardEnd - 2);
  if (para >= minEnd) return cpBoundary(content, para + 2);
  const nl = content.lastIndexOf('\n', hardEnd - 1);
  if (nl >= minEnd) return cpBoundary(content, nl + 1);
  for (let i = hardEnd - 1; i >= minEnd; i--) {
    const ch = content[i] ?? '';
    if (CJK_SENTENCE_END.has(ch)) return cpBoundary(content, i + 1);
    if (ASCII_SENTENCE_END.has(ch)) {
      const next = content[i + 1];
      if (next === undefined || next === ' ' || next === '\n' || next === '\t')
        return cpBoundary(content, next === ' ' ? i + 2 : i + 1);
    }
  }
  for (let i = hardEnd - 1; i >= minEnd; i--) {
    if (content[i] === ' ' || content[i] === '\t') return cpBoundary(content, i + 1);
  }
  return hardEnd > start ? hardEnd : start + cpLen(content, start);
}

function hardSliceText(text: string, chunkSize: number, chunkOverlap: number): string[] {
  const out: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = cpBoundary(text, Math.min(start + chunkSize, text.length));
    if (end <= start) end = start + cpLen(text, start);
    const piece = text.slice(start, end).trim();
    if (piece) out.push(piece);
    if (end === text.length) break;
    const next = cpBoundary(text, end - chunkOverlap);
    start = next > start ? next : start + cpLen(text, start);
  }
  return out;
}

function splitRecursiveSegments(
  text: string,
  chunkSize: number,
  chunkOverlap: number,
  separators: readonly string[],
): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= chunkSize) return [trimmed];
  const sepIdx = separators.findIndex((candidate) => candidate.length > 0 && trimmed.includes(candidate));
  const sep = sepIdx >= 0 ? separators[sepIdx] : undefined;
  if (sep === undefined) return hardSliceText(trimmed, chunkSize, chunkOverlap);

  const keepTrailing = KEEP_TRAILING_SEP.has(sep);
  const rawParts = trimmed.split(sep);
  const parts: string[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const seg = keepTrailing && i < rawParts.length - 1 ? `${rawParts[i] ?? ''}${sep}` : (rawParts[i] ?? '');
    if (seg.trim()) parts.push(seg);
  }
  const restSeps = separators.slice(sepIdx + 1);
  if (parts.length <= 1)
    return restSeps.length
      ? splitRecursiveSegments(trimmed, chunkSize, chunkOverlap, restSeps)
      : hardSliceText(trimmed, chunkSize, chunkOverlap);

  const atomicPieces: string[] = [];
  for (const part of parts) {
    if (part.length <= chunkSize) atomicPieces.push(part);
    else atomicPieces.push(...splitRecursiveSegments(part, chunkSize, chunkOverlap, restSeps));
  }
  const joiner = keepTrailing ? '' : sep;
  const out: string[] = [];
  let [cur, curLen]: [string[], number] = [[], 0];
  const flush = () => {
    const joined = cur.join(joiner).trim();
    if (joined) out.push(joined);
  };
  for (const piece of atomicPieces) {
    const addLen = cur.length ? joiner.length + piece.length : piece.length;
    if (cur.length && curLen + addLen > chunkSize) {
      flush();
      const nextCur: string[] = [];
      let nextLen = 0;
      if (chunkOverlap > 0) {
        for (let i = cur.length - 1; i >= 0; i--) {
          const prev = cur[i];
          if (prev === undefined) continue;
          const prevAdd = nextCur.length ? joiner.length + prev.length : prev.length;
          if (nextLen + prevAdd > chunkOverlap || nextLen + prevAdd + joiner.length + piece.length > chunkSize) break;
          nextCur.unshift(prev);
          nextLen += prevAdd;
        }
      }
      [cur, curLen] = [nextCur, nextLen];
    }
    cur.push(piece);
    curLen += cur.length > 1 ? joiner.length + piece.length : piece.length;
  }
  flush();
  return out;
}

function recursiveBlocks(
  markdown: string,
  chunkSize: number,
  chunkOverlap: number,
  separators: readonly string[],
  locator: (line: number, offset?: number, endOffset?: number) => Record<string, unknown>,
): ParsedBlock[] {
  const activeSeps = separators.filter((s) => s.length > 0);
  const pieces = splitRecursiveSegments(
    markdown,
    chunkSize,
    chunkOverlap,
    activeSeps.length ? activeSeps : DEFAULT_RECURSIVE_SEPARATORS,
  );
  if (!pieces.length) return [];
  const lineStarts = splitLines(markdown).offsets;
  const blocks: ParsedBlock[] = [];
  let searchFrom = 0;
  for (const content of pieces) {
    const idx = markdown.indexOf(content, searchFrom);
    const startOffset = idx >= 0 ? idx : searchFrom;
    const endOffset = idx >= 0 ? idx + content.length : Math.min(markdown.length, startOffset + content.length);
    if (idx >= 0) searchFrom = Math.max(0, endOffset - chunkOverlap);
    blocks.push({
      content,
      heading: '',
      locator: locator(lineAtOffset(lineStarts, startOffset), startOffset, endOffset),
      kind: 'text',
    });
  }
  return blocks;
}

function assertValidChunkArgs(chunkSize: number, chunkOverlap: number) {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0)
    throw new KnowledgeParseError('invalid_input', `chunkSize 必须是正整数，收到 ${chunkSize}`);
  if (!Number.isInteger(chunkOverlap) || chunkOverlap < 0 || chunkOverlap >= chunkSize)
    throw new KnowledgeParseError(
      'invalid_input',
      `chunkOverlap 必须满足 0 <= overlap < chunkSize，收到 ${chunkOverlap}`,
    );
}

const defaultBlockLoc = (line: number, startOffset = 0, endOffset = startOffset) => ({
  page: 'unknown',
  line,
  startOffset,
  endOffset,
});

function chunkParsedBlocks(
  blocks: ParsedBlock[],
  markdown: string,
  maxChars: number,
  overlap: number,
  splitByHeading: boolean,
): ParsedBlock[] {
  let lineStarts: number[] | null = null;
  const getLineStarts = () => (lineStarts ??= splitLines(markdown).offsets);
  const out: ParsedBlock[] = [];
  let textGroup: ParsedBlock[] = [];
  const flushGroup = () => {
    if (!textGroup.length) return;
    out.push(
      ...chunkDocumentWithLines(
        { markdown, blocks: textGroup, images: [], pageMap: [] },
        { chunkSize: maxChars, chunkOverlap: overlap, splitByHeading, naturalBreaks: true },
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

export function chunkBlocks(blocks: ParsedBlock[], markdown: string, options: ChunkOptions): ParsedBlock[] {
  const maxChars = Math.max(200, options.chunkSize);
  const overlap = Math.max(0, Math.min(options.chunkOverlap, maxChars - 1));
  const resolved = options.strategy ? resolveChunkStrategy(markdown, options.strategy) : 'heading';
  if (resolved === 'recursive')
    return recursiveBlocks(
      markdown,
      maxChars,
      overlap,
      options.separators ?? DEFAULT_RECURSIVE_SEPARATORS,
      defaultBlockLoc,
    );
  return chunkParsedBlocks(blocks, markdown, maxChars, overlap, resolved === 'heading');
}

export const chunkDocument = (
  parsed: ParsedDocument,
  options?: { chunkSize?: number; chunkOverlap?: number },
): ParsedBlock[] => chunkDocumentWithLines(parsed, options);

function chunkDocumentWithLines(
  parsed: ParsedDocument,
  options?: { chunkSize?: number; chunkOverlap?: number; splitByHeading?: boolean; naturalBreaks?: boolean },
  getLineStarts?: () => number[],
): ParsedBlock[] {
  const [chunkSize, chunkOverlap] = [options?.chunkSize ?? 1200, options?.chunkOverlap ?? 200];
  assertValidChunkArgs(chunkSize, chunkOverlap);
  const splitByHeading = options?.splitByHeading ?? true;
  const naturalBreaks = options?.naturalBreaks ?? false;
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
      let end = naturalBreaks
        ? findNaturalBreak(content, start, chunkSize)
        : cpBoundary(content, Math.min(start + chunkSize, content.length));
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
      const slice = content.slice(start, end);
      if (slice.trim()) chunks.push({ content: slice, heading, locator: chunkLoc, kind: 'text' });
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
    const headingChanged = splitByHeading && pending[0]?.heading !== block.heading;
    if (pending.length && (headingChanged || pendingSize + block.content.length + 2 > chunkSize)) flush();
    pending.push(block);
    pendingSize += block.content.length + (pending.length > 1 ? 2 : 0);
  }
  flush();
  return chunks;
}

export function buildParentChildChunks(
  leafBlocks: ParsedBlock[],
  options?: { parentChildEnabled?: boolean | undefined; parentChunkTokens?: number | undefined },
): StructuredChunk[] {
  const mkLeaf = (b: ParsedBlock, ordinal: number, parentOrdinal: number | null): StructuredChunk => ({
    ...b,
    ordinal,
    parentOrdinal,
    indexRole: 'leaf',
    estimatedTokens: estimateChunkTokens(b.content),
  });
  if (options?.parentChildEnabled === false) return leafBlocks.map((b, i) => mkLeaf(b, i, null));
  const maxParentSize = Math.max(200, options?.parentChunkTokens ?? DEFAULT_PARENT_CHUNK_TOKENS);
  const groups: Array<{ heading: string; size: number; items: ParsedBlock[] }> = [];
  for (const b of leafBlocks) {
    const last = groups.at(-1);
    const nextSize = last ? last.size + 2 + b.content.length : b.content.length;
    if (last && last.heading === b.heading && nextSize <= maxParentSize) {
      last.items.push(b);
      last.size = nextSize;
    } else groups.push({ heading: b.heading, size: b.content.length, items: [b] });
  }
  const out: StructuredChunk[] = [];
  for (const g of groups) {
    const first = g.items[0];
    if (!first) continue;
    if (g.items.length === 1) {
      out.push(mkLeaf(first, out.length, null));
      continue;
    }
    const parentOrdinal = out.length;
    const content = g.items.map((x) => x.content).join('\n\n');
    out.push({
      content,
      heading: g.heading,
      locator: mergeLocators(g.items),
      kind: 'text',
      ordinal: parentOrdinal,
      parentOrdinal: null,
      indexRole: 'parent',
      estimatedTokens: estimateChunkTokens(content),
    });
    for (const child of g.items) out.push(mkLeaf(child, out.length, parentOrdinal));
  }
  return out;
}

export function chunkMarkdownWithStrategy(markdown: string, options?: ChunkMarkdownOptions): ChunkMarkdownResult {
  const [chunkSize, chunkOverlap] = [options?.chunkSize ?? 800, options?.chunkOverlap ?? 120];
  assertValidChunkArgs(chunkSize, chunkOverlap);
  const strategyUsed = resolveChunkStrategy(markdown, options?.strategy);
  const loc = options?.locator ?? defaultBlockLoc;
  const leafBlocks =
    strategyUsed === 'recursive'
      ? recursiveBlocks(markdown, chunkSize, chunkOverlap, options?.separators ?? DEFAULT_RECURSIVE_SEPARATORS, loc)
      : chunkParsedBlocks(
          options?.blocks?.length ? options.blocks : markdownBlocks(markdown, loc, strategyUsed === 'heuristic'),
          markdown,
          chunkSize,
          chunkOverlap,
          strategyUsed === 'heading',
        );
  const chunks = buildParentChildChunks(leafBlocks, {
    parentChildEnabled: options?.parentChildEnabled,
    parentChunkTokens: options?.parentChunkTokens,
  });
  const leaves = chunks.filter((c) => c.indexRole === 'leaf');
  const [charLens, tokLens] = [leaves.map((c) => c.content.length), leaves.map((c) => c.estimatedTokens)];
  const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);
  return {
    strategyUsed,
    chunks,
    stats: {
      totalChunks: leaves.length,
      leafCount: leaves.length,
      parentCount: chunks.length - leaves.length,
      avgChars: avg(charLens),
      minChars: charLens.length ? Math.min(...charLens) : 0,
      maxChars: charLens.length ? Math.max(...charLens) : 0,
      avgTokens: avg(tokLens),
      minTokens: tokLens.length ? Math.min(...tokLens) : 0,
      maxTokens: tokLens.length ? Math.max(...tokLens) : 0,
    },
  };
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
