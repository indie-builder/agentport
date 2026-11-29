import {
  emptyHeading,
  KnowledgeParseError,
  lineAtOffset,
  type PageRange,
  type ParsedBlock,
  type ParsedDocument,
  type ParsedImage,
  splitLines,
} from '@agentport/core';
import { errorText } from '@agentport/shared';
import { z } from 'zod';
import { anchorParsedBlocks } from './docling-anchoring.js';
import { renderTable } from './formats.js';

const DOCLING_TIMEOUT_MS = 10 * 60 * 1000;
const DATA_URI = /^data:([a-z0-9.+/-]+);base64,([a-z0-9+/=\s]+)$/i;
const MARKDOWN_DATA_IMAGE = /!\[[^\]]*\]\(data:[^,)]*,([a-z0-9+/=\s]+)\)/gi;

const doclingBboxSchema = z.looseObject({
  l: z.number(),
  t: z.number(),
  r: z.number(),
  b: z.number(),
  coord_origin: z.string().optional(),
});
const doclingProvSchema = z.looseObject({
  page_no: z.number().optional(),
  bbox: doclingBboxSchema.optional(),
});
const doclingTextSchema = z.looseObject({
  self_ref: z.string().optional(),
  label: z.string().optional(),
  text: z.string().optional(),
  level: z.number().optional(),
  code_language: z.string().optional(),
  prov: z.array(doclingProvSchema).default([]),
});
const doclingTableSchema = z.looseObject({
  self_ref: z.string().optional(),
  prov: z.array(doclingProvSchema).default([]),
  data: z
    .looseObject({
      num_rows: z.number().optional(),
      num_cols: z.number().optional(),
      table_cells: z
        .array(
          z.looseObject({
            text: z.string(),
            start_row_offset_idx: z.number(),
            start_col_offset_idx: z.number(),
          }),
        )
        .default([]),
    })
    .optional(),
});
const doclingPictureSchema = z.looseObject({
  self_ref: z.string().optional(),
  prov: z.array(doclingProvSchema).default([]),
  image: z.looseObject({ mimetype: z.string().optional(), uri: z.string().optional() }).nullish(),
});
const doclingJsonSchema = z.looseObject({
  body: z
    .looseObject({ children: z.array(z.looseObject({ $ref: z.string() })).default([]) })
    .optional(),
  texts: z.array(doclingTextSchema).default([]),
  tables: z.array(doclingTableSchema).default([]),
  pictures: z.array(doclingPictureSchema).default([]),
  groups: z
    .array(z.looseObject({ children: z.array(z.looseObject({ $ref: z.string() })).default([]) }))
    .default([]),
});
const doclingResponseSchema = z.looseObject({
  status: z.enum(['success', 'partial_success', 'failure', 'skipped']),
  errors: z.array(z.looseObject({ error_message: z.string() })).default([]),
  document: z
    .looseObject({
      md_content: z.string().nullish(),
      json_content: doclingJsonSchema.nullish(),
    })
    .optional(),
});

type DoclingJson = z.infer<typeof doclingJsonSchema>;
type AnyDoclingItem = { self_ref?: string | undefined; prov: z.infer<typeof doclingProvSchema>[] };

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

function doclingLocator(item: AnyDoclingItem): Record<string, unknown> {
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

function tableMarkdownFromCells(table: z.infer<typeof doclingTableSchema>): string {
  const cells = table.data?.table_cells ?? [];
  if (cells.length === 0) return '';
  const rowCount =
    table.data?.num_rows ?? Math.max(...cells.map((cell) => cell.start_row_offset_idx)) + 1;
  const colCount =
    table.data?.num_cols ?? Math.max(...cells.map((cell) => cell.start_col_offset_idx)) + 1;
  const grid = Array.from({ length: rowCount }, () => Array.from({ length: colCount }, () => ''));
  for (const cell of cells) {
    const row = grid[cell.start_row_offset_idx];
    if (row) row[cell.start_col_offset_idx] = cell.text;
  }
  return renderTable(grid);
}

function orderedRefs(json: DoclingJson, includeUnreferenced = true): string[] {
  const refs: string[] = [];
  const visit = (children: Array<{ $ref: string }>, depth = 0) => {
    if (depth > 100) return;
    for (const { $ref: ref } of children) {
      const group = /^#\/groups\/(\d+)$/.exec(ref);
      if (group) {
        const groupItem = json.groups[Number(group[1])];
        if (groupItem) visit(groupItem.children, depth + 1);
      } else {
        refs.push(ref);
      }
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
      if (!item) continue;
      const label = item.label ?? '';
      const value = (item.text ?? '').trim();
      if (label === 'page_header' || label === 'page_footer' || value === '') continue;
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
      const content = table ? tableMarkdownFromCells(table) : '';
      if (!table || content === '') continue;
      pending = [];
      blocks.push({ content, heading: emptyHeading(headings), locator: doclingLocator(table) });
    }
  }
  flushPending(1);
  return blocks;
}

function doclingImages(json: DoclingJson): Array<{ image: ParsedImage; payload: string }> {
  const images: Array<{ image: ParsedImage; payload: string }> = [];
  for (const [index, picture] of json.pictures.entries()) {
    const match = DATA_URI.exec(picture.image?.uri ?? '');
    const payload = match?.[2] ?? '';
    const bytes = payload ? Buffer.from(payload, 'base64') : null;
    const page = picture.prov[0]?.page_no;
    if (!match || !bytes || bytes.length === 0 || typeof page !== 'number') continue;
    const mimeType = match[1] ?? picture.image?.mimetype ?? 'application/octet-stream';
    const extension = mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin';
    images.push({
      image: { name: `image-${index + 1}.${extension}`, data: bytes, mimeType, page },
      payload: payload.replace(/\s+/g, ''),
    });
  }
  return images;
}

function normalizeEmbeddedImages(
  markdown: string,
  images: Array<{ image: ParsedImage; payload: string }>,
): string {
  const byPayload = new Map(images.map(({ image, payload }) => [payload, image.name]));
  return markdown.replace(MARKDOWN_DATA_IMAGE, (_whole, payload: string) => {
    const name = byPayload.get(payload.replace(/\s+/g, ''));
    return name ? `![${name}](images/${name})` : '<!-- image -->';
  });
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
  for (const [key, val] of [
    ['to_formats', 'md'],
    ['to_formats', 'json'],
    ['do_ocr', 'true'],
    ['do_table_structure', 'true'],
    ['target_type', 'inbody'],
    ['image_export_mode', 'embedded'],
    ['include_images', 'true'],
  ] as const) {
    form.append(key, val);
  }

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
    if (timeout.aborted) {
      throw new KnowledgeParseError('upstream_http', `Docling 超过 ${DOCLING_TIMEOUT_MS}ms 未响应`);
    }
    throw new KnowledgeParseError('upstream_http', `请求 Docling 失败: ${errorText(error)}`);
  }

  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel();
    throw new KnowledgeParseError(
      'redirect',
      `Docling 返回重定向 ${response.status}，需要把 ${endpoint} 指向最终地址`,
    );
  }
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new KnowledgeParseError(
      'upstream_http',
      `Docling 返回 HTTP ${response.status}: ${detail}`,
    );
  }

  let value: unknown;
  try {
    value = JSON.parse(await response.text());
  } catch {
    throw new KnowledgeParseError('invalid_response', 'Docling 返回的不是合法 JSON');
  }
  const parsed = doclingResponseSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new KnowledgeParseError('invalid_response', `Docling 响应不符合约定: ${issues}`);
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
  if (!json) {
    throw new KnowledgeParseError('invalid_response', 'Docling 成功响应缺少 document.json_content');
  }
  const embedded = doclingImages(json);
  const markdown = normalizeEmbeddedImages(parsed.data.document?.md_content ?? '', embedded);
  const blocks = doclingBlocks(json);
  if (blocks.length === 0 && markdown.trim() === '') {
    throw new KnowledgeParseError('invalid_response', 'Docling 响应没有任何可索引内容');
  }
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
      if (typeof block.locator.page === 'number') {
        pageMap.push({ page: block.locator.page, startOffset, endOffset });
      }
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
