import { isRecord } from '@agentport/core/record';
import { renderMarkdownTable, wrapInlineStyle } from './source-connector-kit.js';
import { SourceItemError as ItemError } from './source-http.js';
import { textOf } from './source-utils.js';

type Block = Record<string, unknown>;

function levelOf(value: unknown): number {
  const raw = typeof value === 'number' ? value : Number(textOf(value));
  if (!Number.isFinite(raw)) return 0;
  return Math.min(6, Math.max(0, Math.trunc(raw)));
}

function escapeText(value: string): string {
  return value
    .replace(/\0/g, '')
    .replace(/([\\`*_{}[\]<>#+!])/g, '\\$1')
    .replace(/^(\s*)([-~])/gm, '$1\\$2');
}

function safeUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'mailto:') {
      return '';
    }
  } catch {
    return '';
  }
  return trimmed.replace(/[\\ ()<>]/g, (char) => encodeURIComponent(char));
}

function styleText(value: string, inline: Block): string {
  const text = escapeText(value.replace(/\0/g, ''));
  if (text === '') return '';
  return wrapInlineStyle(text, {
    code: textOf(inline.fonts).toLowerCase() === 'monospace',
    bold: inline.bold === true,
    italic: inline.italic === true,
    strike: inline.strike === true || inline.stike === true,
  });
}

type InlineRenderer = (inline: Block, properties: Block | undefined) => string;

const INLINE_RENDERERS: Record<string, InlineRenderer> = {
  '': (inline) => styleText(textOf(inline.text), inline),
  text: (inline) => styleText(textOf(inline.text), inline),
  sticker: (_inline, properties) => escapeText(textOf(properties?.code)),
  image: (_inline, properties) => {
    const src = safeUrl(textOf(properties?.src));
    if (!src) {
      throw new ItemError(
        'dingtalk image element had no usable source',
        'unsupported_block',
        false,
      );
    }
    return `![image](${src})`;
  },
  link: (inline, properties) => {
    const label = renderInlines(inline.children) || escapeText(textOf(inline.text));
    const href = safeUrl(textOf(properties?.href));
    return href ? `[${label}](${href})` : label;
  },
};

function renderInlines(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (!Array.isArray(value)) {
    throw new ItemError('dingtalk inline children were not an array', 'unsupported_block', false);
  }
  let result = '';
  for (const inline of value) {
    if (!isRecord(inline)) {
      throw new ItemError('dingtalk inline element was not an object', 'unsupported_block', false);
    }
    if (typeof inline.blockType === 'string') {
      throw new ItemError(
        `unsupported nested block ${inline.blockType} inside inline content`,
        'unsupported_block',
        false,
      );
    }
    const elementType = textOf(inline.elementType).toLowerCase();
    const renderer = INLINE_RENDERERS[elementType];
    if (!renderer) {
      throw new ItemError(
        `unsupported dingtalk inline element type ${elementType}`,
        'unsupported_block',
        false,
      );
    }
    result += renderer(inline, isRecord(inline.properties) ? inline.properties : undefined);
  }
  return result;
}

function cellText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(cellText).join('');
  if (!isRecord(value)) return '';
  return textOf(value.text) || (value.children ? cellText(value.children) : '');
}

function renderList(block: Block, ordered: boolean): string {
  const rawList = ordered ? block.orderedList : block.unorderedList;
  const list = isRecord(rawList) ? rawList : undefined;
  // 文档形态把条目正文放在 children 的 inline 元素里；上游实测也把同一正文放在 text。
  const text = renderInlines(block.children) || escapeText(textOf(list?.text));
  if (!text) {
    throw new ItemError('dingtalk list block had no readable text', 'unsupported_block', false);
  }
  const listProps = isRecord(list?.list) ? list.list : undefined;
  const indent = '  '.repeat(levelOf(listProps?.level));
  const marker = ordered ? '1. ' : '- ';
  const lines = text.split('\n');
  let result = `${indent}${marker}${lines[0] ?? ''}\n`;
  for (const line of lines.slice(1)) {
    if (line.trim() !== '') result += `${indent}${' '.repeat(marker.length)}${line}\n`;
  }
  return result;
}

function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const run of text.split(/[^`]+/)) longest = Math.max(longest, run.length);
  return longest;
}

function blockTextOf(block: Block, field: string): string {
  const section = isRecord(block[field]) ? block[field] : undefined;
  return renderInlines(block.children) || escapeText(textOf(section?.text));
}

const BLOCK_RENDERERS: Record<string, (block: Block) => string> = {
  paragraph: (block) => {
    const text = blockTextOf(block, 'paragraph');
    return text ? `${text}\n\n` : '';
  },
  heading: (block) => {
    const heading = isRecord(block.heading) ? block.heading : undefined;
    const text = blockTextOf(block, 'heading');
    return text ? `${'#'.repeat(Math.max(1, levelOf(heading?.level)))} ${text}\n\n` : '';
  },
  blockquote: (block) => {
    const text = blockTextOf(block, 'blockquote');
    return text
      ? `${text
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n')}\n\n`
      : '';
  },
  orderedlist: (block) => renderList(block, true),
  unorderedlist: (block) => renderList(block, false),
  code: (block) => {
    const code = isRecord(block.code) ? block.code : undefined;
    const text = textOf(code?.text);
    if (!text) throw new ItemError('dingtalk code block was empty', 'unsupported_block', false);
    const title = textOf(code?.title)
      .replace(/[\r\n]+/g, ' ')
      .trim();
    const syntax = textOf(code?.syntax)
      .replace(/[`\r\n]/g, '')
      .trim();
    const fence = '`'.repeat(Math.max(3, longestBacktickRun(text) + 1));
    return `${title ? `**${escapeText(title)}**\n\n` : ''}${fence}${syntax}\n${text}${
      text.endsWith('\n') ? '' : '\n'
    }${fence}\n\n`;
  },
  table: (block) => {
    const cells = isRecord(block.table) ? block.table.cells : undefined;
    const rows = Array.isArray(cells)
      ? cells.map((row) => (Array.isArray(row) ? row.map(cellText) : []))
      : [];
    const rendered = renderMarkdownTable(rows, { escapeCells: true });
    return rendered ? `${rendered}\n\n` : '';
  },
  attachment: (block) => {
    const attachment = isRecord(block.attachment) ? block.attachment : undefined;
    const name = textOf(attachment?.name)
      .replace(/[\r\n]+/g, ' ')
      .trim();
    if (!name) {
      throw new ItemError('dingtalk attachment block had no name', 'unsupported_block', false);
    }
    const size = typeof attachment?.size === 'number' ? attachment.size : 0;
    return `Attachment: ${escapeText(name)}${size > 0 ? ` (${size} bytes)` : ''}\n\n`;
  },
};

export function renderDingtalkDocument(blocks: unknown[]): string {
  let result = '';
  for (const value of blocks) {
    if (!isRecord(value)) {
      throw new ItemError('dingtalk block was not an object', 'invalid_response', false);
    }
    const blockType = textOf(value.blockType).toLowerCase();
    const renderer = BLOCK_RENDERERS[blockType];
    if (!renderer) {
      throw new ItemError(
        `unsupported dingtalk block type ${blockType || '(missing)'}`,
        'unsupported_block',
        false,
      );
    }
    result += renderer(value);
  }
  return result.replace(/\n{3,}/g, '\n\n').trim();
}
