import type { KnowledgeAudioMetadata } from '@agentport/shared';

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

export const emptyHeading = (heading: string[]): string => heading.filter(Boolean).join(' > ');
const FENCE = /^\s*(`{3,}|~{3,})/;
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const SETEXT = /^ {0,3}(=+|-+)\s*$/;

export const isFenceStart = (value: string): boolean => FENCE.test(value);
export const fenceStartMarker = (line: string): string | null => FENCE.exec(line)?.[1] ?? null;
export const fenceCloser = (marker: string): RegExp =>
  new RegExp(`^\\s*${marker[0] ?? '`'}{${marker.length},}\\s*$`);
export const isTableDelimiterLine = (line: string): boolean =>
  line.includes('|') && TABLE_DELIMITER.test(line);
export const isTableBlock = (content: string): boolean =>
  !isFenceStart(content) && content.split('\n').some(isTableDelimiterLine);

export function splitLines(markdown: string): { lines: string[]; offsets: number[] } {
  const lines: string[] = [];
  const offsets: number[] = [];
  for (let index = 0, start = 0; index <= markdown.length; index += 1) {
    const char = markdown[index];
    if (index === markdown.length || char === '\n' || char === '\r') {
      lines.push(markdown.slice(start, index));
      offsets.push(start);
      if (char === '\r' && markdown[index + 1] === '\n') index += 1;
      start = index + 1;
    }
  }
  return { lines, offsets };
}

export function lineAtOffset(lineStarts: number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((lineStarts[middle] ?? 0) <= offset) low = middle;
    else high = middle - 1;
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
  let paragraph: string[] = [];
  let paragraphIndex = 0;
  let paragraphEnd = 0;

  const contentStart = (i: number) =>
    (offsets[i] ?? 0) + (lines[i] ?? '').length - (lines[i] ?? '').trimStart().length;
  const contentEnd = (i: number) => (offsets[i] ?? 0) + (lines[i] ?? '').trimEnd().length;
  const setHeading = (level: number, title: string) => {
    headings.length = Math.min(headings.length, level - 1);
    headings[level - 1] = title;
  };
  const drainPending = (flushAtLevel?: number) => {
    if (pending.length === 0) return;
    const emit = flushAtLevel !== undefined && pending.some((e) => e.level >= flushAtLevel);
    if (flushAtLevel !== undefined && !emit) return;
    for (const e of pending) {
      setHeading(e.level, e.title);
      if (emit) {
        blocks.push({
          content: e.title,
          heading: emptyHeading(headings),
          locator: locator(e.line + 1, e.startOffset, e.endOffset),
        });
      }
    }
    pending = [];
  };
  const pushSpan = (start: number, end: number) =>
    blocks.push({
      content: lines.slice(start, end).join('\n').trim(),
      heading: emptyHeading(headings),
      locator: locator(start + 1, contentStart(start), contentEnd(end - 1)),
    });
  const flush = () => {
    if (paragraph.length === 0) return;
    blocks.push({
      content: paragraph.join('\n').trim(),
      heading: emptyHeading(headings),
      locator: locator(paragraphIndex + 1, contentStart(paragraphIndex), contentEnd(paragraphEnd)),
    });
    paragraph = [];
  };
  const scanSpan = (index: number, stopAt: (row: string) => boolean, includeStop: boolean) => {
    drainPending();
    flush();
    const start = index++;
    while (index < lines.length && !stopAt(lines[index] ?? '')) index += 1;
    if (includeStop && index < lines.length) index += 1;
    pushSpan(start, index);
    return index;
  };

  for (let index = 0; index < lines.length; ) {
    const line = lines[index] ?? '';
    const fence = FENCE.exec(line);
    if (fence) {
      const closer = fenceCloser(fence[1] ?? '```');
      index = scanSpan(index, (row) => closer.test(row), true);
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
      const startOffset = titleAt === -1 ? contentStart(lineNo) : (offsets[lineNo] ?? 0) + titleAt;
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
