import { z } from 'zod';
import {
  optBool,
  optString,
  renderMarkdownTable,
  wrapInlineStyle,
} from './source-connector-kit.js';

const blockTextSchema = z.looseObject({
  elements: z
    .array(
      z.looseObject({
        text_run: z
          .object({
            content: optString,
            text_element_style: z
              .object({
                bold: optBool,
                italic: optBool,
                strikethrough: optBool,
                inline_code: optBool,
                link: z.object({ url: optString }).optional(),
              })
              .optional(),
          })
          .optional(),
        mention_user: z.object({}).optional(),
        mention_doc: z.object({ url: optString }).optional(),
        equation: z.object({ content: optString }).optional(),
      }),
    )
    .optional(),
});
const headingFields = Object.fromEntries(
  Array.from({ length: 9 }, (_, i) => [`heading${i + 1}`, blockTextSchema.optional()]),
) as Record<`heading${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`, z.ZodOptional<typeof blockTextSchema>>;
export const docxBlockSchema = z.looseObject({
  block_id: z.string(),
  block_type: z.number(),
  parent_id: optString,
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
});
export type DocxBlock = z.infer<typeof docxBlockSchema>;
type BlockText = z.infer<typeof blockTextSchema>;

const CONTAINER_BLOCKS = new Set([19, 24, 25, 33, 34]);
const PLACEHOLDER_BY_TYPE: Record<number, string> = {
  18: '[内嵌表格未同步（bitable）]',
  23: '[附件未同步]',
  27: '[图片未同步]',
  30: '[内嵌表格未同步（sheet）]',
  43: '[画板未同步]',
};

function richText(value: BlockText | undefined): string {
  return (value?.elements ?? [])
    .map((el) => {
      if (el.text_run) {
        const s = el.text_run.text_element_style;
        const text = wrapInlineStyle(el.text_run.content ?? '', {
          code: s?.inline_code,
          bold: s?.bold,
          italic: s?.italic,
          strike: s?.strikethrough,
        });
        return s?.link?.url ? `[${text}](${s.link.url})` : text;
      }
      if (el.mention_user) return '@成员';
      if (el.mention_doc?.url) return `[文档](${el.mention_doc.url})`;
      return el.equation?.content ? `$${el.equation.content}$` : '';
    })
    .join('');
}

export function docxToMarkdown(blocks: DocxBlock[]): string {
  const byId = new Map(blocks.map((b) => [b.block_id, b]));
  const ordered = new Map<string, number>();
  const consumed = new Set<string>();
  const markConsumed = (id: string): void => {
    if (consumed.has(id)) return;
    consumed.add(id);
    for (const childId of byId.get(id)?.children ?? []) markConsumed(childId);
  };
  for (const b of blocks) {
    if (CONTAINER_BLOCKS.has(b.block_type)) for (const id of b.children ?? []) markConsumed(id);
    if (b.block_type === 31) for (const id of b.table?.cells ?? []) markConsumed(id);
  }
  const childText = (ids: string[] | undefined, mapFn: (b: DocxBlock) => string) =>
    (ids ?? [])
      .map((id) => byId.get(id))
      .filter((b): b is DocxBlock => b !== undefined)
      .map(mapFn)
      .filter((l) => l.trim() !== '')
      .join('\n');
  const renderBlock = (block: DocxBlock): string => {
    const placeholder = PLACEHOLDER_BY_TYPE[block.block_type];
    if (placeholder !== undefined) return placeholder;
    if (block.block_type >= 3 && block.block_type <= 11) {
      const level = block.block_type - 2;
      return `${'#'.repeat(level)} ${richText(block[`heading${level}` as keyof DocxBlock] as BlockText | undefined)}`;
    }
    switch (block.block_type) {
      case 1:
      case 32:
        return '';
      case 2:
        return richText(block.text);
      case 12:
        return `- ${richText(block.bullet)}`;
      case 13: {
        const parent = block.parent_id ?? '';
        const next = (ordered.get(parent) ?? 0) + 1;
        ordered.set(parent, next);
        return `${next}. ${richText(block.ordered)}`;
      }
      case 14:
        return `\`\`\`\n${richText(block.code)}\n\`\`\``;
      case 15:
        return `> ${richText(block.quote)}`;
      case 17:
        return `- [ ] ${richText(block.text)}`;
      case 19:
        return [richText(block.callout), childText(block.children, renderBlock)]
          .filter(Boolean)
          .join('\n');
      case 22:
        return '---';
      case 24:
      case 25:
      case 33:
      case 34:
        return childText(block.children, renderBlock);
      case 31: {
        if (!block.table) return '[表格内容缺失]';
        const cols = block.table.property?.column_size ?? 0;
        if (cols <= 0) return '[表格缺少列信息]';
        const rows: string[][] = [];
        for (let i = 0; i < block.table.cells.length; i += cols) {
          rows.push(
            Array.from({ length: cols }, (_, c) =>
              childText(byId.get(block.table?.cells[i + c] ?? '')?.children, (child) =>
                richText(child.text).trim(),
              ).replace(/\n/g, ' '),
            ),
          );
        }
        return renderMarkdownTable(rows);
      }
      default:
        return `[不支持的块类型 ${block.block_type}]`;
    }
  };
  return blocks
    .filter((b) => !consumed.has(b.block_id))
    .map((b) => renderBlock(b).trim())
    .filter(Boolean)
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
