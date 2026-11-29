import {
  fenceCloser,
  fenceStartMarker,
  isFenceStart,
  isTableBlock,
  isTableDelimiterLine,
  lineAtOffset,
  markdownBlocks,
  type PageRange,
  type ParsedBlock,
  splitLines,
} from '@agentport/core';
import { fromMarkdown } from 'mdast-util-from-markdown';

type SourceRange = { start: number; end: number };
type DisplayRange = { start: number | null; end: number | null };
type DisplaySource = { text: string; ranges: DisplayRange[] };

type MarkdownRegion = SourceRange & {
  content: string;
  heading: string;
  kind: 'text' | 'table' | 'code' | 'image';
  display: DisplaySource;
  claims: Array<SourceRange & { locator: ParsedBlock['locator'] }>;
};

const normalizeText = (value: string): string => value.replace(/\s+/g, ' ').trim();

const classifyBlock = (content: string): 'text' | 'table' | 'code' =>
  isTableBlock(content) ? 'table' : isFenceStart(content) ? 'code' : 'text';

function fingerprint(content: string): string {
  if (isTableBlock(content)) {
    return JSON.stringify(
      content
        .split('\n')
        .filter((line) => !isTableDelimiterLine(line))
        .map((line) =>
          line
            .trim()
            .replace(/^\||(?<!\\)\|$/g, '')
            .split(/(?<!\\)\|/)
            .map((cell) => normalizeText(markdownDisplaySource(cell).text)),
        ),
    );
  }
  const lines = content.split('\n');
  const opener = fenceStartMarker(lines[0] ?? '');
  if (opener && lines.length > 1 && fenceCloser(opener).test(lines.at(-1) ?? '')) {
    lines.shift();
    lines.pop();
    return normalizeText(lines.join(' '));
  }
  return normalizeText(content);
}

function hasWordBoundary(text: string, start: number, end: number, needle: string): boolean {
  const isWord = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}_]/u.test(char);
  return (
    !(isWord(needle[0]) && isWord(text[start - 1])) && !(isWord(needle.at(-1)) && isWord(text[end]))
  );
}

function markdownDisplaySource(content: string, sourceStart = 0): DisplaySource {
  const tree = fromMarkdown(content);
  const display: DisplaySource = { text: '', ranges: [] };
  const append = (value: string, ranges: DisplayRange[]) => {
    for (let index = 0; index < value.length; index += 1) {
      const char = /\s/.test(value[index] ?? '') ? ' ' : (value[index] ?? '');
      const range = ranges[index] ?? { start: null, end: null };
      if (char === ' ' && display.text.endsWith(' ')) {
        const previous = display.ranges.at(-1);
        if (previous) previous.end = range.end;
        continue;
      }
      display.text += char;
      display.ranges.push(range);
    }
  };
  const visit = (node: (typeof tree.children)[number]) => {
    if (node.type === 'image' || node.type === 'imageReference') return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    const before = display.text.length;
    if ('children' in node) {
      for (const child of node.children) visit(child);
    } else if ('value' in node) {
      const value = node.value.replace(/\r\n?/g, '\n');
      let at = start ?? 0;
      const ranges: DisplayRange[] = [];
      for (let index = 0; index < value.length; ) {
        const from = at;
        let decoded = content[at] ?? '';
        if (content[at] === '\r') {
          decoded = '\n';
          at += content[at + 1] === '\n' ? 2 : 1;
        } else if (content[at] === '\\' && /[!-/:-@[-`{-~]/.test(content[at + 1] ?? '')) {
          decoded = content[at + 1] ?? '';
          at += 2;
        } else {
          const entity =
            content[at] === '&' ? /^&(?:#\d+|#x[\da-f]+|[a-z]+);/i.exec(content.slice(at)) : null;
          const paragraph = entity ? fromMarkdown(entity[0]).children[0] : undefined;
          const text = paragraph?.type === 'paragraph' ? paragraph.children[0] : undefined;
          if (entity && text?.type === 'text') {
            decoded = text.value;
            at += entity[0].length;
          } else at += 1;
        }
        if (
          start === undefined ||
          end === undefined ||
          at > end ||
          !value.startsWith(decoded, index) ||
          decoded === ''
        ) {
          for (let rest = index; rest < value.length; rest += 1) {
            ranges.push({ start: null, end: null });
          }
          break;
        }
        for (let part = 0; part < decoded.length; part += 1) {
          ranges.push({
            start: part === 0 ? sourceStart + from : null,
            end: part === decoded.length - 1 ? sourceStart + at : null,
          });
        }
        index += decoded.length;
      }
      append(value, node.type === 'inlineCode' ? [] : ranges);
    } else if (node.type === 'break') {
      append('\n', [
        {
          start: start === undefined ? null : sourceStart + start,
          end: end === undefined ? null : sourceStart + end,
        },
      ]);
    }
    const first = display.ranges[before];
    const last = display.ranges.at(-1);
    if (display.text.length > before && start !== undefined && end !== undefined) {
      if (first) first.start = sourceStart + start;
      if (last) last.end = sourceStart + end;
    }
  };
  for (const [index, node] of tree.children.entries()) {
    if (index > 0) append('\n', []);
    visit(node);
  }
  const leading = display.text.length - display.text.trimStart().length;
  const trailing = display.text.trimEnd().length;
  return {
    text: display.text.slice(leading, trailing),
    ranges: display.ranges.slice(leading, trailing),
  };
}

function markdownRegions(markdown: string): MarkdownRegion[] {
  return markdownBlocks(markdown, (_line, start = 0, end = start) => ({ start, end })).map(
    (block) => {
      const { start, end } = block.locator as SourceRange;
      const kind = /^!\[[^\]]*\]\([^)]*\)$/.test(block.content)
        ? 'image'
        : classifyBlock(block.content);
      return {
        content: block.content,
        heading: block.heading,
        kind,
        start,
        end,
        display:
          kind === 'text'
            ? markdownDisplaySource(markdown.slice(start, end), start)
            : { text: '', ranges: [] },
        claims: [],
      };
    },
  );
}

function locateBlock(region: MarkdownRegion, content: string): SourceRange | null {
  const needle = normalizeText(content);
  if (needle === '') return null;
  const { text, ranges } = region.display;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    const first = ranges[at];
    const last = ranges[end - 1];
    if (first?.start == null || last?.end == null || !hasWordBoundary(text, at, end, needle)) {
      continue;
    }
    const range = { start: first.start, end: last.end };
    if (!region.claims.some((claim) => range.start < claim.end && claim.start < range.end)) {
      return range;
    }
  }
  return null;
}

export function anchorParsedBlocks(
  blocks: ParsedBlock[],
  markdown: string,
  readingOrder: string[],
): { blocks: ParsedBlock[]; pageMap: PageRange[] } {
  const regions = markdownRegions(markdown);
  const lineStarts = splitLines(markdown).offsets;
  const unlocated: ParsedBlock[] = [];
  const matches = new Map<string, SourceRange>();

  for (const block of blocks) {
    const kind = classifyBlock(block.content);
    let matched = false;
    for (const region of regions) {
      if (region.kind !== kind) continue;
      const range =
        kind === 'text'
          ? locateBlock(region, block.content)
          : region.claims.length === 0 && fingerprint(region.content) === fingerprint(block.content)
            ? { start: region.start, end: region.end }
            : null;
      if (!range) continue;
      region.claims.push({ ...range, locator: block.locator });
      if (typeof block.locator.ref === 'string') matches.set(block.locator.ref, range);
      matched = true;
      break;
    }
    if (!matched) unlocated.push(block);
  }

  const anchored: ParsedBlock[] = [];
  const pageMap: PageRange[] = [];
  const emit = (
    region: MarkdownRegion,
    start: number,
    end: number,
    metadata: ParsedBlock['locator'] = { page: 'unknown' },
  ) => {
    const raw = markdown.slice(start, end);
    const from = start + raw.length - raw.trimStart().length;
    const to = start + raw.trimEnd().length;
    if (from >= to) return;
    anchored.push({
      content: markdown.slice(from, to).replace(/\r\n?/g, '\n'),
      heading: region.heading,
      locator: {
        ...metadata,
        startOffset: from,
        endOffset: to,
        line: lineAtOffset(lineStarts, from),
      },
    });
    if (typeof metadata.page === 'number') {
      pageMap.push({ page: metadata.page, startOffset: from, endOffset: to });
    }
  };

  for (const region of regions) {
    let cursor = region.start;
    for (const claim of region.claims.sort((left, right) => left.start - right.start)) {
      if (cursor < claim.start) emit(region, cursor, claim.start);
      emit(region, claim.start, claim.end, claim.locator);
      cursor = claim.end;
    }
    if (cursor < region.end) emit(region, cursor, region.end);
  }

  const between = new Map<string, ParsedBlock[]>();
  const trailing: ParsedBlock[] = [];
  for (const block of unlocated) {
    const order =
      typeof block.locator.ref === 'string' ? readingOrder.indexOf(block.locator.ref) : -1;
    const before = readingOrder.slice(0, Math.max(0, order)).findLast((ref) => matches.has(ref));
    const after =
      order < 0 ? undefined : readingOrder.slice(order + 1).find((ref) => matches.has(ref));
    const left = before ? matches.get(before) : undefined;
    const right = after ? matches.get(after) : undefined;
    if (after && left && right && left.end <= right.start) {
      const entries = between.get(after) ?? [];
      entries.push(block);
      between.set(after, entries);
    } else trailing.push(block);
  }

  return {
    blocks: [
      ...anchored.flatMap((block) => [
        ...(typeof block.locator.ref === 'string' ? (between.get(block.locator.ref) ?? []) : []),
        block,
      ]),
      ...trailing,
    ],
    pageMap,
  };
}
