import {
  emptyHeading,
  fenceCloser,
  fenceStartMarker,
  isFenceStart,
  isTableBlock,
  isTableDelimiterLine,
  KnowledgeParseError,
  lineAtOffset,
  markdownBlocks,
  type PageRange,
  type ParsedBlock,
  type ParsedDocument,
  type ParsedImage,
  splitLines,
} from './knowledge-markdown.js';

export {
  emptyHeading,
  fenceCloser,
  fenceStartMarker,
  isFenceStart,
  isTableBlock,
  isTableDelimiterLine,
  KnowledgeParseError,
  lineAtOffset,
  markdownBlocks,
  type PageRange,
  type ParsedBlock,
  type ParsedDocument,
  type ParsedImage,
  splitLines,
};

const isAtomicBlock = (content: string): boolean => isTableBlock(content) || isFenceStart(content);

const numericValues = (blocks: ParsedBlock[], key: string): number[] =>
  blocks.map((block) => block.locator[key]).filter((v): v is number => typeof v === 'number');

function mergeRange(
  blocks: ParsedBlock[],
  fromKey: string,
  toKey: string,
): [number, number] | null {
  const froms = numericValues(blocks, fromKey);
  const tos = numericValues(blocks, toKey);
  return froms.length === blocks.length && tos.length === blocks.length && froms.length > 0
    ? [Math.min(...froms), Math.max(...tos)]
    : null;
}

function mergeLocators(blocks: ParsedBlock[]): Record<string, unknown> {
  const locator: Record<string, unknown> = {};
  const pages = numericValues(blocks, 'page');
  if (pages.length > 0) {
    const page = Math.min(...pages);
    const pageTo = Math.max(...pages);
    locator.page = page;
    if (pageTo > page) locator.pageTo = pageTo;
  }
  const offsets = mergeRange(blocks, 'startOffset', 'endOffset');
  if (offsets) {
    const lines = numericValues(blocks, 'line');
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
  const starts = new Array<number>(content.length);
  const ends = new Array<number>(content.length);
  for (let index = 0, at = start; index < content.length; index += 1) {
    const before = at;
    if (content[index] === '\n') {
      if (markdown[at] === '\r' && markdown[at + 1] === '\n') at += 2;
      else if (markdown[at] === '\r' || markdown[at] === '\n') at += 1;
      else return null;
    } else if (markdown[at] === content[index]) at += 1;
    else return null;
    if (at > end) return null;
    starts[index] = before;
    ends[index] = at;
  }
  return { starts, ends };
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
const codePointBoundary = (t: string, i: number) =>
  i > 0 && i < t.length && isLow(t.charCodeAt(i)) && isHigh(t.charCodeAt(i - 1)) ? i - 1 : i;
const codePointLength = (t: string, i: number) =>
  isHigh(t.charCodeAt(i)) && isLow(t.charCodeAt(i + 1)) ? 2 : 1;

function splitFramedLines(
  block: ParsedBlock,
  maxChars: number,
  head: string[],
  tail: string[],
  body: string[],
) {
  const {
    startOffset: _s,
    endOffset: _e,
    line: _l,
    charStart: _cs,
    charEnd: _ce,
    ...cleanLocator
  } = block.locator;
  const frameSize = [...head, ...tail].join('\n').length;
  const parts: ParsedBlock[] = [];
  let current: string[] = [];
  let size = frameSize;
  const flush = () => {
    if (current.length === 0) return;
    parts.push({
      ...block,
      locator: { ...cleanLocator },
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
): Array<{ content: string; heading: string; locator: Record<string, unknown> }> {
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
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new KnowledgeParseError('invalid_input', `chunkSize 必须是正整数，收到 ${chunkSize}`);
  }
  if (!Number.isInteger(chunkOverlap) || chunkOverlap < 0 || chunkOverlap >= chunkSize) {
    throw new KnowledgeParseError(
      'invalid_input',
      `chunkOverlap 必须满足 0 <= overlap < chunkSize，收到 ${chunkOverlap}`,
    );
  }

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
      const sourceStart = locator.startOffset;
      const sourceEnd = locator.endOffset;
      const mapped =
        typeof sourceStart === 'number' && typeof sourceEnd === 'number'
          ? mapContentOffsets(parsed.markdown, sourceStart, sourceEnd, content)
          : null;
      const lineStarts = mapped ? splitLines(parsed.markdown).offsets : [];
      for (let start = 0; start < content.length; ) {
        let end = codePointBoundary(content, Math.min(start + chunkSize, content.length));
        if (end <= start) end = start + codePointLength(content, start);
        const { startOffset: _s, endOffset: _e, line: _l, ...baseLocator } = locator;
        const chunkLocator: Record<string, unknown> =
          mapped && typeof sourceStart === 'number'
            ? {
                ...baseLocator,
                charStart: start,
                charEnd: end,
                startOffset: mapped.starts[start] ?? sourceStart,
                endOffset: mapped.ends[end - 1] ?? mapped.starts[start] ?? sourceStart,
                line: lineAtOffset(lineStarts, mapped.starts[start] ?? sourceStart),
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
