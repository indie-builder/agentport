import {
  KnowledgeParseError,
  lineAtOffset,
  markdownBlocks,
  type ParsedBlock,
  type ParsedDocument,
  splitLines,
} from '@agentport/core';
import { errorText } from '@agentport/shared';
import { parse as parseCsv } from 'csv-parse/sync';
import TurndownService from 'turndown';

export type LocalFormat = 'md' | 'txt' | 'csv' | 'json' | 'html';
export type DocumentFormat = LocalFormat | 'docling';

const ascii = (text: string): number[] => [...text].map((char) => char.charCodeAt(0));
const startsWith = (bytes: Uint8Array, signature: number[], offset = 0): boolean =>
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

export function normalizeMime(mimeType: string): string {
  const base = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
  return base === 'image/jpg' ? 'image/jpeg' : base;
}

export function sniffImage(bytes: Uint8Array): { mimeType: string; extension: string } | null {
  const hit = IMAGE_SIGNATURES.find((sig) => sig.match(bytes));
  return hit ? { mimeType: hit.mimeType, extension: hit.extension } : null;
}

export function imageDocument(
  bytes: Uint8Array,
  image: { mimeType: string; extension: string },
): ParsedDocument {
  const name = `image-1.${image.extension}`;
  const reference = `![${name}](images/${name})`;
  return {
    markdown: reference,
    images: [{ name, data: bytes, mimeType: image.mimeType, page: 1 }],
    pageMap: [],
    blocks: [{ content: reference, heading: '', locator: { page: 1, kind: 'image' } }],
  };
}

const FORMAT_RULES: ReadonlyArray<{
  format: LocalFormat;
  mimes: readonly string[];
  mimeSuffix?: string;
  exts: readonly string[];
}> = [
  { format: 'md', mimes: ['text/markdown', 'text/x-markdown'], exts: ['md', 'markdown'] },
  {
    format: 'html',
    mimes: ['text/html', 'application/xhtml+xml'],
    exts: ['html', 'htm', 'xhtml'],
  },
  { format: 'csv', mimes: ['text/csv', 'application/csv'], exts: ['csv'] },
  { format: 'json', mimes: ['application/json'], mimeSuffix: '+json', exts: ['json'] },
  { format: 'txt', mimes: ['text/plain', 'text/x-log'], exts: ['txt', 'text', 'log'] },
];

export function detectFormat(filename: string, mimeType: string): DocumentFormat {
  const mime = normalizeMime(mimeType);
  const ext = filename.includes('.')
    ? filename.slice(filename.lastIndexOf('.') + 1).toLowerCase()
    : '';
  const hit = FORMAT_RULES.find(
    (rule) =>
      rule.mimes.includes(mime) ||
      (rule.mimeSuffix !== undefined && mime.endsWith(rule.mimeSuffix)) ||
      rule.exts.includes(ext),
  );
  return hit ? hit.format : 'docling';
}

const escapeCell = (value: string): string =>
  value
    .trim()
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\|/g, '\\|');

export function renderTable(rows: string[][]): string {
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const cells = rows.map((row) =>
    Array.from({ length: width }, (_, index) => escapeCell(row[index] ?? '')),
  );
  const format = (row: string[]) => `| ${row.join(' | ')} |`;
  const [header = [], ...body] = cells;
  return [
    format(header),
    format(Array.from({ length: width }, () => '---')),
    ...body.map(format),
  ].join('\n');
}

function singleBlockDocument(
  markdown: string,
  locatorExtra: Record<string, unknown>,
): ParsedDocument {
  return {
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
  };
}

function textBlocks(text: string): ParsedBlock[] {
  const lineStarts = splitLines(text).offsets;
  let cursor = 0;
  return text
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter((part) => part !== '')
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
}

type TableNodeLike = {
  getElementsByTagName(tag: string): ArrayLike<{
    childNodes: ArrayLike<{ nodeType: number; nodeName: string; textContent: string | null }>;
  }>;
};

function htmlTableToMarkdown(table: TableNodeLike): string {
  const rows: string[][] = [];
  const rowNodes = table.getElementsByTagName('tr');
  for (let i = 0; i < rowNodes.length; i += 1) {
    const rowNode = rowNodes[i];
    if (!rowNode) continue;
    const cells: string[] = [];
    for (let j = 0; j < rowNode.childNodes.length; j += 1) {
      const cell = rowNode.childNodes[j];
      if (cell && cell.nodeType === 1 && /^(TD|TH)$/.test(cell.nodeName)) {
        cells.push(cell.textContent ?? '');
      }
    }
    if (cells.length > 0) rows.push(cells);
  }
  return rows.length > 0 ? `\n\n${renderTable(rows)}\n\n` : '';
}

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
    replacement: (_content, node) =>
      'getElementsByTagName' in node && typeof node.getElementsByTagName === 'function'
        ? htmlTableToMarkdown(node as TableNodeLike)
        : '',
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

export const LOCAL_PARSERS: Record<LocalFormat, (text: string) => ParsedDocument> = {
  md: (text) => markdownDoc(text),
  txt: (text) => ({ markdown: text, images: [], pageMap: [], blocks: textBlocks(text) }),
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
    if (nonEmpty.length === 0) {
      throw new KnowledgeParseError('invalid_input', 'CSV 文件没有可解析的行');
    }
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
