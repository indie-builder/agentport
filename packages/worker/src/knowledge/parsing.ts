import {
  type AsrProfile,
  chunkBlocks,
  fail,
  inspectKnowledgeAudio,
  isTableBlock,
  KnowledgeParseError,
  lineAtOffset,
  markdownBlocks,
  type ParsedBlock,
  type ParsedDocument,
  splitLines,
  transcribeAudio,
} from '@agentport/core';
import {
  errorText,
  KNOWLEDGE_IMAGE_MAX_BYTES,
  KNOWLEDGE_IMAGE_MAX_PIXELS,
  type KnowledgeAudioMetadata,
  type KnowledgeLocator,
} from '@agentport/shared';
import { parse as parseCsv } from 'csv-parse/sync';
import sharp, { type Metadata } from 'sharp';
import TurndownService from 'turndown';
import { parseWithDocling, renderTable } from './docling.js';

export type { ParsedDocument, ParsedImage } from '@agentport/core';

export interface ChunkDraft {
  kind: 'text' | 'table' | 'image';
  heading: string | null;
  content: string;
  pageFrom: number | null;
  pageTo: number | null;
  parentOrdinal?: number | null;
  indexRole?: 'leaf' | 'parent';
  locator?: KnowledgeLocator | null;
  metadata?: Record<string, unknown>;
  searchText?: string;
  embedding?: number[] | null;
}

type LocalFormat = 'md' | 'txt' | 'csv' | 'json' | 'html';
const SDK_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const PNG_IEND_TAIL = 'IEND\xaeB\x60\x82';

export async function assertUsableImage(input: {
  mimeType: string;
  data: Uint8Array;
}): Promise<void> {
  if (!SDK_IMAGE_MIME.has(input.mimeType)) throw new Error(`不支持的图片 MIME: ${input.mimeType}`);
  if (input.data.length > KNOWLEDGE_IMAGE_MAX_BYTES)
    throw new Error('图片超过 5MiB，不能供视觉模型直接读取');
  let meta: Metadata;
  try {
    meta = await sharp(input.data).metadata();
  } catch (err) {
    throw new Error(`图片无法解码：${errorText(err)}`);
  }
  const totalPixels = (meta.width ?? 0) * (meta.pageHeight ?? meta.height ?? 0) * (meta.pages ?? 1);
  if (totalPixels === 0 || totalPixels > KNOWLEDGE_IMAGE_MAX_PIXELS)
    fail('INVALID_INPUT', '图片像素超过上限，不能供视觉模型直接读取');
  try {
    // raw() 才会真正解码像素；metadata() 只读文件头，截断图能蒙混过关。
    await sharp(input.data, { limitInputPixels: KNOWLEDGE_IMAGE_MAX_PIXELS }).raw().toBuffer();
  } catch (err) {
    throw new Error(`图片无法解码：${errorText(err)}`);
  }
  // libvips 在像素完整时容忍缺失的 PNG IEND；尾部被截断的文件仍要拒绝。
  if (
    input.mimeType === 'image/png' &&
    Buffer.from(input.data.subarray(-8)).toString('latin1') !== PNG_IEND_TAIL
  ) {
    throw new Error('图片无法解码：PNG 数据被截断');
  }
}

const ascii = (text: string): number[] => [...text].map((char) => char.charCodeAt(0));
const startsWith = (bytes: Uint8Array, signature: number[], offset = 0) =>
  signature.every((value, index) => bytes[offset + index] === value);

const IMAGE_SIGNATURES: ReadonlyArray<{
  mimeType: string;
  extension: string;
  match: (bytes: Uint8Array) => boolean;
}> = [
  {
    mimeType: 'image/png',
    extension: 'png',
    match: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  },
  { mimeType: 'image/jpeg', extension: 'jpg', match: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  {
    mimeType: 'image/gif',
    extension: 'gif',
    match: (b) => startsWith(b, ascii('GIF87a')) || startsWith(b, ascii('GIF89a')),
  },
  {
    mimeType: 'image/webp',
    extension: 'webp',
    match: (b) => startsWith(b, ascii('RIFF')) && startsWith(b, ascii('WEBP'), 8),
  },
];

const normalizeMime = (mimeType: string) => {
  const base = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
  return base === 'image/jpg' ? 'image/jpeg' : base;
};

const FORMAT_RULES: ReadonlyArray<{
  format: LocalFormat;
  mimes: readonly string[];
  mimeSuffix?: string;
  exts: readonly string[];
}> = [
  { format: 'md', mimes: ['text/markdown', 'text/x-markdown'], exts: ['md', 'markdown'] },
  { format: 'html', mimes: ['text/html', 'application/xhtml+xml'], exts: ['html', 'htm', 'xhtml'] },
  { format: 'csv', mimes: ['text/csv', 'application/csv'], exts: ['csv'] },
  { format: 'json', mimes: ['application/json'], mimeSuffix: '+json', exts: ['json'] },
  { format: 'txt', mimes: ['text/plain', 'text/x-log'], exts: ['txt', 'text', 'log'] },
];

function detectFormat(filename: string, mimeType: string): LocalFormat | 'docling' {
  const mime = normalizeMime(mimeType);
  const ext = filename.includes('.')
    ? filename.slice(filename.lastIndexOf('.') + 1).toLowerCase()
    : '';
  return (
    FORMAT_RULES.find(
      (rule) =>
        rule.mimes.includes(mime) ||
        (rule.mimeSuffix !== undefined && mime.endsWith(rule.mimeSuffix)) ||
        rule.exts.includes(ext),
    )?.format ?? 'docling'
  );
}

const singleBlockDocument = (
  markdown: string,
  locatorExtra: Record<string, unknown>,
): ParsedDocument => ({
  markdown,
  images: [],
  pageMap: [],
  blocks: [
    {
      content: markdown,
      heading: '',
      locator: {
        page: 'unknown',
        ...locatorExtra,
        startOffset: 0,
        endOffset: markdown.length,
        line: 1,
      },
    },
  ],
});

type TableNodeLike = {
  getElementsByTagName(tag: string): ArrayLike<{
    childNodes: ArrayLike<{ nodeType: number; nodeName: string; textContent: string | null }>;
  }>;
};

function htmlToMarkdown(html: string): string {
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
    strongDelimiter: '**',
  });
  service.remove([
    'head',
    'title',
    'script',
    'style',
    'noscript',
    'template',
    'nav',
    'footer',
    'aside',
    'iframe',
    'svg',
    'canvas',
    'form',
    'button',
    'input',
    'select',
    'textarea',
  ]);
  service.addRule('gfmTable', {
    filter: 'table',
    replacement: (_content, node) => {
      if (!('getElementsByTagName' in node && typeof node.getElementsByTagName === 'function'))
        return '';
      const rows: string[][] = [];
      for (const rowNode of Array.from((node as TableNodeLike).getElementsByTagName('tr'))) {
        const cells = Array.from(rowNode.childNodes)
          .filter((cell) => cell.nodeType === 1 && /^(TD|TH)$/.test(cell.nodeName))
          .map((cell) => cell.textContent ?? '');
        if (cells.length > 0) rows.push(cells);
      }
      return rows.length > 0 ? `\n\n${renderTable(rows)}\n\n` : '';
    },
  });
  return service
    .turndown(html)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const markdownDoc = (markdown: string, extra?: Record<string, unknown>): ParsedDocument => ({
  markdown,
  images: [],
  pageMap: [],
  blocks: markdownBlocks(markdown, (line, offset = 0, endOffset = offset) => ({
    page: 'unknown',
    ...extra,
    line,
    startOffset: offset,
    endOffset,
  })),
});

const LOCAL_PARSERS: Record<LocalFormat, (text: string) => ParsedDocument> = {
  md: (text) => markdownDoc(text),
  txt: (text) => {
    const lineStarts = splitLines(text).offsets;
    let cursor = 0;
    const blocks = text
      .split(/\n\s*\n/)
      .map((part) => part.trim())
      .filter(Boolean)
      .map((content) => {
        const startOffset = text.indexOf(content, cursor);
        const endOffset = startOffset + content.length;
        cursor = endOffset;
        return {
          content,
          heading: '',
          locator: {
            page: 'unknown',
            startOffset,
            endOffset,
            line: lineAtOffset(lineStarts, startOffset),
          },
        };
      });
    return { markdown: text, images: [], pageMap: [], blocks };
  },
  csv: (text) => {
    let rows: string[][];
    try {
      rows = parseCsv(text, {
        bom: true,
        skip_empty_lines: true,
        relax_column_count: true,
        record_delimiter: ['\r\n', '\n', '\r'],
        cast: false,
        trim: false,
      });
    } catch (error) {
      throw new KnowledgeParseError('invalid_input', `CSV 解析失败: ${errorText(error)}`);
    }
    const nonEmpty = rows.filter((row) => row.some((value) => value.trim() !== ''));
    if (nonEmpty.length === 0)
      throw new KnowledgeParseError('invalid_input', 'CSV 文件没有可解析的行');
    return singleBlockDocument(renderTable(nonEmpty), { kind: 'csv', rows: nonEmpty.length - 1 });
  },
  json: (text) => {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new KnowledgeParseError('invalid_input', `JSON 解析失败: ${errorText(error)}`);
    }
    return singleBlockDocument(['```json', JSON.stringify(value, null, 2), '```'].join('\n'), {
      kind: 'json',
    });
  },
  html: (text) => markdownDoc(htmlToMarkdown(text), { kind: 'html' }),
};

async function parseDocument(input: {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  parserUrl?: string;
  parserKey?: string;
  signal?: AbortSignal;
}): Promise<ParsedDocument> {
  if (input.signal?.aborted) throw new KnowledgeParseError('aborted', '解析已取消');
  const declared = normalizeMime(input.mimeType);
  const sniffed = IMAGE_SIGNATURES.find((sig) => sig.match(input.bytes));
  if (sniffed) {
    if (declared.startsWith('image/') && declared !== sniffed.mimeType)
      throw new KnowledgeParseError(
        'invalid_input',
        `图片声明为 ${declared}，实际内容是 ${sniffed.mimeType}`,
      );
    await assertUsableImage({ mimeType: sniffed.mimeType, data: input.bytes }).catch(
      (err: unknown) => {
        throw new KnowledgeParseError('invalid_input', errorText(err));
      },
    );
    const name = `image-1.${sniffed.extension}`;
    const reference = `![${name}](images/${name})`;
    return {
      markdown: reference,
      images: [{ name, data: input.bytes, mimeType: sniffed.mimeType, page: 1 }],
      pageMap: [],
      blocks: [{ content: reference, heading: '', locator: { page: 1, kind: 'image' } }],
    };
  }
  if (declared.startsWith('image/') && !input.parserUrl)
    throw new KnowledgeParseError(
      'unsupported',
      `${input.filename}（${input.mimeType}）不是受支持的图片格式（PNG/JPEG/GIF/WebP）`,
    );
  const format = detectFormat(input.filename, input.mimeType);
  if (format === 'docling') {
    if (!input.parserUrl)
      throw new KnowledgeParseError(
        'parser_unavailable',
        `${input.filename}（${input.mimeType}）需要配置 Docling 解析服务`,
      );
    return parseWithDocling(input as Parameters<typeof parseWithDocling>[0]);
  }
  return LOCAL_PARSERS[format](new TextDecoder('utf-8').decode(input.bytes));
}

async function parseKnowledgeAudio(input: {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  asr: AsrProfile;
  asrProfileName: string;
  signal?: AbortSignal;
}): Promise<ParsedDocument & { audio: KnowledgeAudioMetadata }> {
  const cancelled = () => new KnowledgeParseError('aborted', '音频转录已取消');
  if (input.signal?.aborted) throw cancelled();
  let transcript: Awaited<ReturnType<typeof transcribeAudio>>;
  try {
    transcript = await transcribeAudio(
      input.asr,
      { data: input.bytes, filename: input.filename, mimeType: input.mimeType },
      input.signal,
    );
  } catch (err) {
    if (input.signal?.aborted) throw cancelled();
    throw err;
  }
  if (input.signal?.aborted) throw cancelled();
  const segments = transcript.segments
    .map((segment, index) => ({ ...segment, index, text: segment.text.trim() }))
    .filter((s) => s.text !== '');
  const audioBase = {
    protocol: 'openai_transcriptions' as const,
    profileName: input.asrProfileName,
    model: input.asr.model,
    durationMs: transcript.durationMs,
  };
  if (segments.length === 0) {
    const text = transcript.text.trim();
    if (text === '') throw new KnowledgeParseError('invalid_input', '音频没有可索引的语音文本');
    return {
      markdown: text,
      images: [],
      pageMap: [],
      blocks: [{ content: text, heading: '', locator: { startOffset: 0, endOffset: text.length } }],
      audio: { ...audioBase, segments: [] },
    };
  }
  const blocks: ParsedBlock[] = [];
  const audioSegments: KnowledgeAudioMetadata['segments'] = [];
  let markdown = '';
  let offset = 0;
  for (const segment of segments) {
    if (markdown !== '') {
      markdown += '\n\n';
      offset += 2;
    }
    const startOffset = offset;
    markdown += segment.text;
    offset += segment.text.length;
    blocks.push({
      content: segment.text,
      heading: '',
      locator: {
        startOffset,
        endOffset: offset,
        timeFromMs: segment.timeFromMs,
        timeToMs: segment.timeToMs,
        ref: `asr:segment:${segment.index}`,
      },
    });
    audioSegments.push({
      startOffset,
      endOffset: offset,
      timeFromMs: segment.timeFromMs,
      timeToMs: segment.timeToMs,
    });
  }
  return {
    markdown,
    images: [],
    pageMap: [],
    blocks,
    audio: { ...audioBase, segments: audioSegments },
  };
}

const NUMERIC_LOCATOR_FIELDS = [
  ['page', 'pageFrom'],
  ['pageTo', 'pageTo'],
  ['line', 'lineFrom'],
  ['startOffset', 'startOffset'],
  ['endOffset', 'endOffset'],
] as const;

function toKnowledgeLocator(locator: Record<string, unknown>, heading: string): KnowledgeLocator {
  const result: KnowledgeLocator = {};
  for (const [src, dest] of NUMERIC_LOCATOR_FIELDS)
    if (typeof locator[src] === 'number') result[dest] = locator[src];
  if (typeof locator.timeFromMs === 'number' && typeof locator.timeToMs === 'number') {
    result.timeFromMs = locator.timeFromMs;
    result.timeToMs = locator.timeToMs;
  }
  if (typeof locator.ref === 'string') result.parserRef = locator.ref;
  const box =
    locator.bbox && typeof locator.bbox === 'object'
      ? (locator.bbox as { l?: unknown; t?: unknown; r?: unknown; b?: unknown })
      : undefined;
  if (
    box &&
    typeof box.l === 'number' &&
    typeof box.t === 'number' &&
    typeof box.r === 'number' &&
    typeof box.b === 'number'
  ) {
    result.bbox = { left: box.l, top: box.t, right: box.r, bottom: box.b };
  }
  if (heading !== '') result.headingPath = heading.split(' > ').filter(Boolean);
  return result;
}

function chunkForIngestion(
  markdown: string,
  pageMap: ParsedDocument['pageMap'],
  options: { chunkTokens: number; overlap: number },
  parsedBlocks?: ParsedDocument['blocks'],
): ChunkDraft[] {
  const blocks =
    parsedBlocks !== undefined && parsedBlocks.length > 0
      ? parsedBlocks
      : markdownBlocks(markdown, (line, offset = 0, endOffset) => {
          const range = pageMap.find(
            (entry) => offset >= entry.startOffset && offset < entry.endOffset,
          );
          return {
            line,
            startOffset: offset,
            ...(endOffset === undefined ? {} : { endOffset }),
            ...(range ? { page: range.page } : {}),
          };
        });
  return chunkBlocks(blocks, markdown, {
    chunkSize: options.chunkTokens,
    chunkOverlap: options.overlap,
  }).map((chunk) => {
    const locator = toKnowledgeLocator(chunk.locator, chunk.heading);
    return {
      kind: isTableBlock(chunk.content) ? ('table' as const) : ('text' as const),
      heading: chunk.heading || null,
      content: chunk.content,
      pageFrom: locator.pageFrom ?? null,
      pageTo: locator.pageTo ?? null,
      locator,
    };
  });
}

export function createParsingAdapter(
  options: { parserUrl?: string | undefined; parserKey?: string | undefined } = {},
) {
  return {
    parse: async (input: {
      filename: string;
      mimeType: string;
      data: Buffer;
      signal?: AbortSignal;
      asr?: AsrProfile;
      asrProfileName?: string;
    }): Promise<ParsedDocument> => {
      const bytes = new Uint8Array(input.data);
      const audio = await inspectKnowledgeAudio({
        data: bytes,
        filename: input.filename,
        mimeType: input.mimeType,
      });
      if (audio) {
        if (!input.asr || !input.asrProfileName)
          throw new KnowledgeParseError('invalid_input', '知识库没有可用的音频转录模型');
        return parseKnowledgeAudio({
          bytes,
          filename: input.filename,
          mimeType: audio.mimeType,
          asr: input.asr,
          asrProfileName: input.asrProfileName,
          ...(input.signal ? { signal: input.signal } : {}),
        });
      }
      return parseDocument({
        bytes,
        filename: input.filename,
        mimeType: input.mimeType,
        ...(options.parserUrl ? { parserUrl: options.parserUrl } : {}),
        ...(options.parserKey ? { parserKey: options.parserKey } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
    chunkMarkdown: chunkForIngestion,
  };
}
