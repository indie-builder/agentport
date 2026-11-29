import { z } from 'zod';
import { renderMarkdownTable, wrapInlineStyle } from './source-connector-kit.js';

const textElementSchema = z
  .object({
    text_run: z
      .object({
        content: z.string().optional(),
        text_element_style: z
          .object({
            bold: z.boolean().optional(),
            italic: z.boolean().optional(),
            strikethrough: z.boolean().optional(),
            inline_code: z.boolean().optional(),
            link: z.object({ url: z.string().optional() }).optional(),
          })
          .optional(),
      })
      .optional(),
    mention_user: z.object({}).optional(),
    mention_doc: z.object({ url: z.string().optional() }).optional(),
    equation: z.object({ content: z.string().optional() }).optional(),
  })
  .passthrough();

const blockTextSchema = z.object({ elements: z.array(textElementSchema).optional() }).passthrough();

const headingFields = Object.fromEntries(
  Array.from({ length: 9 }, (_, i) => [`heading${i + 1}`, blockTextSchema.optional()]),
) as Record<`heading${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`, z.ZodOptional<typeof blockTextSchema>>;

export const docxBlockSchema = z
  .object({
    block_id: z.string(),
    block_type: z.number(),
    parent_id: z.string().optional(),
    children: z.array(z.string()).optional(),
    text: blockTextSchema.optional(),
    ...headingFields,
    bullet: blockTextSchema.optional(),
    ordered: blockTextSchema.optional(),
    code: blockTextSchema.optional(),
    quote: blockTextSchema.optional(),
    todo: blockTextSchema.optional(),
    callout: blockTextSchema.optional(),
    table: z
      .object({
        cells: z.array(z.string()),
        property: z.object({ column_size: z.number().optional() }).optional(),
      })
      .optional(),
    image: z.object({ token: z.string().optional() }).optional(),
    file: z.object({ token: z.string().optional() }).optional(),
    sheet: z.object({ token: z.string().optional() }).optional(),
    bitable: z.object({ token: z.string().optional() }).optional(),
    board: z.object({ token: z.string().optional() }).optional(),
  })
  .passthrough();

export type DocxBlock = z.infer<typeof docxBlockSchema>;
type BlockText = z.infer<typeof blockTextSchema>;
type RenderContext = { byId: Map<string, DocxBlock>; ordered: Map<string, number> };

const CONTAINER_BLOCKS = new Set([19, 24, 25, 33, 34]);

const PLACEHOLDER_BY_TYPE: Record<number, string> = {
  18: '[内嵌表格未同步（bitable）]',
  23: '[附件未同步]',
  27: '[图片未同步]',
  30: '[内嵌表格未同步（sheet）]',
  43: '[画板未同步]',
};

function richText(value: BlockText | undefined): string {
  if (!value?.elements) return '';
  return value.elements
    .map((element) => {
      if (element.text_run) {
        const style = element.text_run.text_element_style;
        let text = wrapInlineStyle(element.text_run.content ?? '', {
          code: style?.inline_code,
          bold: style?.bold,
          italic: style?.italic,
          strike: style?.strikethrough,
        });
        if (style?.link?.url) text = `[${text}](${style.link.url})`;
        return text;
      }
      if (element.mention_user) return '@成员';
      if (element.mention_doc?.url) return `[文档](${element.mention_doc.url})`;
      if (element.equation?.content) return `$${element.equation.content}$`;
      return '';
    })
    .join('');
}

function renderTable(block: DocxBlock, ctx: RenderContext): string {
  if (!block.table) return '[表格内容缺失]';
  const columns = block.table.property?.column_size ?? 0;
  if (columns <= 0) return '[表格缺少列信息]';
  const cells = block.table.cells;
  const rows: string[][] = [];
  for (let index = 0; index < cells.length; index += columns) {
    rows.push(
      Array.from({ length: columns }, (_, column) => {
        const cellId = cells[index + column];
        const cell = cellId ? ctx.byId.get(cellId) : undefined;
        return (cell?.children ?? [])
          .map((childId) => {
            const child = ctx.byId.get(childId);
            return child ? richText(child.text).trim() : '';
          })
          .filter((entry) => entry !== '')
          .join(' ');
      }),
    );
  }
  return renderMarkdownTable(rows);
}

const renderContainer = (_block: DocxBlock, _ctx: RenderContext, container: () => string) =>
  container();

const BLOCK_RENDERERS: Record<
  number,
  (block: DocxBlock, ctx: RenderContext, container: () => string) => string
> = {
  1: () => '',
  2: (block) => richText(block.text),
  12: (block) => `- ${richText(block.bullet)}`,
  13: (block, ctx) => {
    const parent = block.parent_id ?? '';
    const next = (ctx.ordered.get(parent) ?? 0) + 1;
    ctx.ordered.set(parent, next);
    return `${next}. ${richText(block.ordered)}`;
  },
  14: (block) => `\`\`\`\n${richText(block.code)}\n\`\`\``,
  15: (block) => `> ${richText(block.quote)}`,
  17: (block) => `- [ ] ${richText(block.text)}`,
  19: (block, _ctx, container) => [richText(block.callout), container()].filter(Boolean).join('\n'),
  22: () => '---',
  24: renderContainer,
  25: renderContainer,
  31: (block, ctx) => renderTable(block, ctx),
  32: () => '',
  33: renderContainer,
  34: renderContainer,
};

function renderBlock(block: DocxBlock, ctx: RenderContext): string {
  const placeholder = PLACEHOLDER_BY_TYPE[block.block_type];
  if (placeholder !== undefined) return placeholder;
  if (block.block_type >= 3 && block.block_type <= 11) {
    const level = block.block_type - 2;
    const key = `heading${level}` as keyof DocxBlock;
    return `${'#'.repeat(level)} ${richText(block[key] as BlockText | undefined)}`;
  }
  const renderer = BLOCK_RENDERERS[block.block_type];
  if (!renderer) return `[不支持的块类型 ${block.block_type}]`;
  const container = () =>
    (block.children ?? [])
      .map((childId) => {
        const child = ctx.byId.get(childId);
        return child ? renderBlock(child, ctx) : '';
      })
      .filter((line) => line.trim() !== '')
      .join('\n');
  return renderer(block, ctx, container);
}

export function docxToMarkdown(blocks: DocxBlock[]): string {
  const byId = new Map(blocks.map((block) => [block.block_id, block]));
  const consumed = new Set<string>();
  const markConsumed = (id: string): void => {
    if (consumed.has(id)) return;
    consumed.add(id);
    for (const childId of byId.get(id)?.children ?? []) markConsumed(childId);
  };
  for (const block of blocks) {
    if (CONTAINER_BLOCKS.has(block.block_type)) {
      for (const childId of block.children ?? []) markConsumed(childId);
    }
    if (block.block_type === 31) {
      for (const cellId of block.table?.cells ?? []) markConsumed(cellId);
    }
  }

  const ctx: RenderContext = { byId, ordered: new Map() };
  return blocks
    .filter((block) => !consumed.has(block.block_id))
    .map((block) => renderBlock(block, ctx).trim())
    .filter((line) => line !== '')
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
