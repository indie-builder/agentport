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
} from '@agentport/core';
import { errorText } from '@agentport/shared';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { z } from 'zod';

const DOCLING_TIMEOUT_MS = 10 * 60 * 1000;
const DATA_URI = /^data:([a-z0-9.+/-]+);base64,([a-z0-9+/=\s]+)$/i;
const MARKDOWN_DATA_IMAGE = /!\[[^\]]*\]\(data:[^,)]*,([a-z0-9+/=\s]+)\)/gi;
const escapeCell = (v: string) =>
  v
    .trim()
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\|/g, '\\|');

export function renderTable(rows: string[][]): string {
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const format = (row: string[]) => `| ${row.join(' | ')} |`;
  const [header = [], ...body] = rows.map((row) =>
    Array.from({ length: width }, (_, index) => escapeCell(row[index] ?? '')),
  );
  return [
    format(header),
    format(Array.from({ length: width }, () => '---')),
    ...body.map(format),
  ].join('\n');
}

const optNum = z.number().optional();
const optStr = z.string().optional();
const refList = z.array(z.looseObject({ $ref: z.string() })).default([]);
const bboxSchema = z.looseObject({
  l: z.number(),
  t: z.number(),
  r: z.number(),
  b: z.number(),
  coord_origin: optStr,
});
const provList = z
  .array(z.looseObject({ page_no: optNum, bbox: bboxSchema.optional() }))
  .default([]);
const cellSchema = z.looseObject({
  text: z.string(),
  start_row_offset_idx: z.number(),
  start_col_offset_idx: z.number(),
});
const tableDataSchema = z.looseObject({
  num_rows: optNum,
  num_cols: optNum,
  table_cells: z.array(cellSchema).default([]),
});
const doclingJsonSchema = z.looseObject({
  body: z.looseObject({ children: refList }).optional(),
  texts: z
    .array(
      z.looseObject({
        self_ref: optStr,
        label: optStr,
        text: optStr,
        level: optNum,
        code_language: optStr,
        prov: provList,
      }),
    )
    .default([]),
  tables: z
    .array(z.looseObject({ self_ref: optStr, prov: provList, data: tableDataSchema.optional() }))
    .default([]),
  pictures: z
    .array(
      z.looseObject({
        self_ref: optStr,
        prov: provList,
        image: z.looseObject({ mimetype: optStr, uri: optStr }).nullish(),
      }),
    )
    .default([]),
  groups: z.array(z.looseObject({ children: refList })).default([]),
});
const doclingResponseSchema = z.looseObject({
  status: z.enum(['success', 'partial_success', 'failure', 'skipped']),
  errors: z.array(z.looseObject({ error_message: z.string() })).default([]),
  document: z
    .looseObject({ md_content: z.string().nullish(), json_content: doclingJsonSchema.nullish() })
    .optional(),
});
type DoclingJson = z.infer<typeof doclingJsonSchema>;

const DOCLING_STATUS_ERRORS: Partial<
  Record<
    z.infer<typeof doclingResponseSchema>['status'],
    { code: 'partial_success' | 'unsupported' | 'upstream_failure'; label: string }
  >
> = {
  partial_success: { code: 'partial_success', label: 'Docling 部分成功' },
  skipped: { code: 'unsupported', label: 'Docling 跳过了该文件' },
  failure: { code: 'upstream_failure', label: 'Docling 解析失败' },
};

function doclingLocator(item: {
  self_ref?: string | undefined;
  prov: z.infer<typeof provList>;
}): Record<string, unknown> {
  const first = item.prov[0];
  return {
    ...(item.self_ref ? { ref: item.self_ref } : {}),
    page: typeof first?.page_no === 'number' ? first.page_no : 'unknown',
    ...(first?.bbox
      ? {
          bbox: {
            l: first.bbox.l,
            t: first.bbox.t,
            r: first.bbox.r,
            b: first.bbox.b,
            ...(first.bbox.coord_origin ? { coord_origin: first.bbox.coord_origin } : {}),
          },
        }
      : {}),
  };
}

function orderedRefs(json: DoclingJson, includeUnreferenced = true): string[] {
  const refs: string[] = [];
  const visit = (children: Array<{ $ref: string }>, depth = 0) => {
    if (depth > 100) return;
    for (const { $ref: ref } of children) {
      const group = /^#\/groups\/(\d+)$/.exec(ref);
      const groupItem = group ? json.groups[Number(group[1])] : undefined;
      if (group && groupItem) visit(groupItem.children, depth + 1);
      else if (!group) refs.push(ref);
    }
  };
  if (json.body) visit(json.body.children);
  if (!includeUnreferenced) return refs;
  const seen = new Set(refs);
  for (const [prefix, list] of [
    ['texts', json.texts],
    ['tables', json.tables],
  ] as const) {
    list.forEach((_item, index) => {
      const ref = `#/${prefix}/${index}`;
      if (!seen.has(ref)) refs.push(ref);
    });
  }
  return refs;
}

function doclingBlocks(json: DoclingJson): ParsedBlock[] {
  const blocks: ParsedBlock[] = [];
  const headings: string[] = [];
  let pending: Array<{ level: number; block: ParsedBlock }> = [];
  const flushPending = (level: number) => {
    if (!pending.some((entry) => entry.level >= level)) return;
    for (const { block } of pending) blocks.push(block);
    pending = [];
  };

  for (const ref of orderedRefs(json)) {
    const textRef = /^#\/texts\/(\d+)$/.exec(ref);
    if (textRef) {
      const item = json.texts[Number(textRef[1])];
      const label = item?.label ?? '';
      const value = (item?.text ?? '').trim();
      if (!item || label === 'page_header' || label === 'page_footer' || value === '') continue;
      if (label === 'section_header' || label === 'title') {
        const level = label === 'title' ? 1 : Math.max(1, Math.min(6, item.level ?? 1));
        flushPending(level);
        headings.length = Math.min(headings.length, level - 1);
        headings[level - 1] = value;
        pending.push({
          level,
          block: { content: value, heading: emptyHeading(headings), locator: doclingLocator(item) },
        });
        continue;
      }
      pending = [];
      const lang = item.code_language && item.code_language !== 'unknown' ? item.code_language : '';
      blocks.push({
        content: label === 'code' ? `\`\`\`${lang}\n${value}\n\`\`\`` : value,
        heading: emptyHeading(headings),
        locator: doclingLocator(item),
      });
      continue;
    }
    const tableRef = /^#\/tables\/(\d+)$/.exec(ref);
    if (tableRef) {
      const table = json.tables[Number(tableRef[1])];
      const cells = table?.data?.table_cells ?? [];
      if (!table || cells.length === 0) continue;
      const rowCount =
        table.data?.num_rows ?? Math.max(...cells.map((c) => c.start_row_offset_idx)) + 1;
      const colCount =
        table.data?.num_cols ?? Math.max(...cells.map((c) => c.start_col_offset_idx)) + 1;
      const grid = Array.from({ length: rowCount }, () =>
        Array.from({ length: colCount }, () => ''),
      );
      for (const cell of cells) {
        const row = grid[cell.start_row_offset_idx];
        if (row) row[cell.start_col_offset_idx] = cell.text;
      }
      pending = [];
      blocks.push({
        content: renderTable(grid),
        heading: emptyHeading(headings),
        locator: doclingLocator(table),
      });
    }
  }
  flushPending(1);
  return blocks;
}

type SourceRange = { start: number; end: number };
type DisplayRange = { start: number | null; end: number | null };
type MarkdownRegion = SourceRange & {
  content: string;
  heading: string;
  kind: 'text' | 'table' | 'code' | 'image';
  display: { text: string; ranges: DisplayRange[] };
  claims: Array<SourceRange & { locator: ParsedBlock['locator'] }>;
};

const normalizeText = (value: string) => value.replace(/\s+/g, ' ').trim();
const classifyBlock = (content: string) =>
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

function markdownDisplaySource(content: string, sourceStart = 0) {
  const tree = fromMarkdown(content);
  const display = { text: '', ranges: [] as DisplayRange[] };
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
          for (let rest = index; rest < value.length; rest += 1)
            ranges.push({ start: null, end: null });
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

function locateBlock(region: MarkdownRegion, content: string): SourceRange | null {
  const needle = normalizeText(content);
  if (needle === '') return null;
  const { text, ranges } = region.display;
  const isWord = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}_]/u.test(char);
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    const first = ranges[at];
    const last = ranges[end - 1];
    if (first?.start == null || last?.end == null) continue;
    if ((isWord(needle[0]) && isWord(text[at - 1])) || (isWord(needle.at(-1)) && isWord(text[end])))
      continue;
    const range = { start: first.start, end: last.end };
    if (!region.claims.some((claim) => range.start < claim.end && claim.start < range.end))
      return range;
  }
  return null;
}

function anchorParsedBlocks(
  blocks: ParsedBlock[],
  markdown: string,
  readingOrder: string[],
): { blocks: ParsedBlock[]; pageMap: PageRange[] } {
  const regions: MarkdownRegion[] = markdownBlocks(markdown, (_line, start = 0, end = start) => ({
    start,
    end,
  })).map((block) => {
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
  });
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
    if (typeof metadata.page === 'number')
      pageMap.push({ page: metadata.page, startOffset: from, endOffset: to });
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

export async function parseWithDocling(input: {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  parserUrl: string;
  parserKey?: string | undefined;
  signal?: AbortSignal | undefined;
}): Promise<ParsedDocument> {
  const endpoint = `${input.parserUrl.replace(/\/+$/, '')}/v1/convert/file`;
  const form = new FormData();
  form.append('files', new Blob([input.bytes], { type: input.mimeType }), input.filename);
  for (const [k, v] of [
    ['to_formats', 'md'],
    ['to_formats', 'json'],
    ['do_ocr', 'true'],
    ['do_table_structure', 'true'],
    ['target_type', 'inbody'],
    ['image_export_mode', 'embedded'],
    ['include_images', 'true'],
  ] as const)
    form.append(k, v);

  const timeout = AbortSignal.timeout(DOCLING_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      body: form,
      redirect: 'manual',
      signal,
      ...(input.parserKey ? { headers: { 'X-Api-Key': input.parserKey } } : {}),
    });
  } catch (error) {
    if (input.signal?.aborted) throw new KnowledgeParseError('aborted', 'Docling 解析已取消');
    if (timeout.aborted)
      throw new KnowledgeParseError('upstream_http', `Docling 超过 ${DOCLING_TIMEOUT_MS}ms 未响应`);
    throw new KnowledgeParseError('upstream_http', `请求 Docling 失败: ${errorText(error)}`);
  }

  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel();
    throw new KnowledgeParseError(
      'redirect',
      `Docling 返回重定向 ${response.status}，需要把 ${endpoint} 指向最终地址`,
    );
  }
  if (!response.ok)
    throw new KnowledgeParseError(
      'upstream_http',
      `Docling 返回 HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`,
    );

  let value: unknown;
  try {
    value = JSON.parse(await response.text());
  } catch {
    throw new KnowledgeParseError('invalid_response', 'Docling 返回的不是合法 JSON');
  }
  const parsed = doclingResponseSchema.safeParse(value);
  if (!parsed.success) {
    throw new KnowledgeParseError(
      'invalid_response',
      `Docling 响应不符合约定: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }

  const statusErr = DOCLING_STATUS_ERRORS[parsed.data.status];
  if (statusErr) {
    const detail = parsed.data.errors
      .map((e) => e.error_message)
      .filter(Boolean)
      .join('; ');
    throw new KnowledgeParseError(
      statusErr.code,
      `${statusErr.label}${detail ? `: ${detail}` : ''}`,
    );
  }

  const json = parsed.data.document?.json_content;
  if (!json)
    throw new KnowledgeParseError('invalid_response', 'Docling 成功响应缺少 document.json_content');

  const embedded: Array<{ image: ParsedImage; payload: string }> = [];
  for (const [index, picture] of json.pictures.entries()) {
    const match = DATA_URI.exec(picture.image?.uri ?? '');
    const payload = match?.[2] ?? '';
    const bytes = payload ? Buffer.from(payload, 'base64') : null;
    const page = picture.prov[0]?.page_no;
    if (!match || !bytes || bytes.length === 0 || typeof page !== 'number') continue;
    const mimeType = match[1] ?? picture.image?.mimetype ?? 'application/octet-stream';
    const extension = mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin';
    embedded.push({
      image: { name: `image-${index + 1}.${extension}`, data: bytes, mimeType, page },
      payload: payload.replace(/\s+/g, ''),
    });
  }
  const byPayload = new Map(embedded.map(({ image, payload }) => [payload, image.name]));
  const markdown = (parsed.data.document?.md_content ?? '').replace(
    MARKDOWN_DATA_IMAGE,
    (_whole, payload: string) => {
      const name = byPayload.get(payload.replace(/\s+/g, ''));
      return name ? `![${name}](images/${name})` : '<!-- image -->';
    },
  );
  const blocks = doclingBlocks(json);
  if (blocks.length === 0 && markdown.trim() === '')
    throw new KnowledgeParseError('invalid_response', 'Docling 响应没有任何可索引内容');
  const images = embedded.map(({ image }) => image);
  if (markdown === '') {
    const finalMarkdown = blocks.map((block) => block.content).join('\n\n');
    const lineStarts = splitLines(finalMarkdown).offsets;
    const pageMap: PageRange[] = [];
    let cursor = 0;
    const located = blocks.map((block) => {
      const startOffset = cursor;
      const endOffset = startOffset + block.content.length;
      cursor = endOffset + 2;
      if (typeof block.locator.page === 'number')
        pageMap.push({ page: block.locator.page, startOffset, endOffset });
      return {
        ...block,
        locator: {
          ...block.locator,
          startOffset,
          endOffset,
          line: lineAtOffset(lineStarts, startOffset),
        },
      };
    });
    return { markdown: finalMarkdown, blocks: located, images, pageMap };
  }
  const anchored = anchorParsedBlocks(blocks, markdown, orderedRefs(json, false));
  return { markdown, blocks: anchored.blocks, images, pageMap: anchored.pageMap };
}
