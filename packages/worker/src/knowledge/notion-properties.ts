import { z } from 'zod';
import { paginateHasMore } from './source-connector-kit.js';
import { type FetchOptions, fetchJson } from './source-http.js';
import { sanitizeSegment } from './source-paths.js';

export const richTextSchema = z.looseObject({
  plain_text: z.string().optional(),
  href: z.string().nullish(),
});
const namedSchema = z.looseObject({ name: z.string() });
const userRefSchema = z.looseObject({ id: z.string().optional(), name: z.string().nullish() });

export const fileObjectSchema = z.looseObject({
  type: z.string(),
  name: z.string().nullish(),
  file: z.looseObject({ url: z.string(), expiry_time: z.string().optional() }).nullish(),
  external: z.looseObject({ url: z.string() }).nullish(),
  file_upload: z.looseObject({ id: z.string() }).nullish(),
  caption: z.array(richTextSchema).nullish(),
});

const propertySchema = z.looseObject({
  id: z.string().optional(),
  type: z.string(),
  title: z.array(richTextSchema).optional(),
  rich_text: z.array(richTextSchema).optional(),
  number: z.number().nullish(),
  select: namedSchema.nullish(),
  status: namedSchema.nullish(),
  multi_select: z.array(namedSchema).optional(),
  date: z.looseObject({ start: z.string(), end: z.string().nullish() }).nullish(),
  checkbox: z.boolean().nullish(),
  url: z.string().nullish(),
  email: z.string().nullish(),
  phone_number: z.string().nullish(),
  relation: z.array(z.looseObject({ id: z.string() })).optional(),
  people: z.array(userRefSchema).optional(),
  // 官方关系等数组属性超过一页时会在值上标记 has_more，必须再走 property-item 分页。
  has_more: z.boolean().optional(),
  files: z.array(fileObjectSchema).optional(),
  unique_id: z.looseObject({ prefix: z.string().nullish(), number: z.number() }).nullish(),
  created_time: z.string().nullish(),
  last_edited_time: z.string().nullish(),
  created_by: userRefSchema.nullish(),
  last_edited_by: userRefSchema.nullish(),
  formula: z
    .looseObject({
      type: z.string(),
      string: z.string().nullish(),
      number: z.number().nullish(),
      boolean: z.boolean().nullish(),
      date: z.looseObject({ start: z.string() }).nullish(),
    })
    .nullish(),
  rollup: z
    .looseObject({
      type: z.string(),
      number: z.number().nullish(),
      date: z.looseObject({ start: z.string() }).nullish(),
      array: z.array(z.unknown()).nullish(),
    })
    .nullish(),
});

export const pageSchema = z.looseObject({
  object: z.string().optional(),
  id: z.string(),
  url: z.string().optional(),
  last_edited_time: z.string().optional(),
  archived: z.boolean().optional(),
  in_trash: z.boolean().optional(),
  properties: z.record(z.string(), propertySchema).optional(),
  title: z.array(richTextSchema).optional(),
});

const propertyItemListSchema = z.looseObject({
  object: z.literal('list'),
  results: z.array(z.looseObject({ object: z.string().optional(), type: z.string() })),
  has_more: z.boolean(),
  next_cursor: z.string().nullish(),
});

export type Page = z.infer<typeof pageSchema>;
export type FileObject = z.infer<typeof fileObjectSchema>;
type Property = z.infer<typeof propertySchema>;

export const richTextPlain = (items: readonly { plain_text?: string | undefined }[] | undefined) =>
  (items ?? []).map((item) => item.plain_text ?? '').join('');

export const fileUrl = (file: FileObject): string | undefined =>
  file.file?.url ?? file.external?.url;

export function fileNameFromUrl(raw: string): string {
  try {
    const last = new URL(raw).pathname.split('/').pop() ?? '';
    try {
      return sanitizeSegment(decodeURIComponent(last), 'attachment');
    } catch {
      return sanitizeSegment(last, 'attachment');
    }
  } catch {
    return 'attachment';
  }
}

const PROPERTY_RENDERERS: Record<string, (p: Property) => string> = {
  title: (p) => richTextPlain(p.title),
  rich_text: (p) => richTextPlain(p.rich_text),
  number: (p) => (p.number == null ? '' : String(p.number)),
  select: (p) => p.select?.name ?? '',
  status: (p) => p.status?.name ?? '',
  multi_select: (p) => (p.multi_select ?? []).map((entry) => entry.name).join(', '),
  date: (p) => (p.date ? `${p.date.start}${p.date.end ? ` → ${p.date.end}` : ''}` : ''),
  checkbox: (p) => (p.checkbox == null ? '' : String(p.checkbox)),
  url: (p) => p.url ?? '',
  email: (p) => p.email ?? '',
  phone_number: (p) => p.phone_number ?? '',
  relation: (p) => (p.relation ?? []).map((entry) => entry.id).join(', '),
  people: (p) => (p.people ?? []).map((entry) => entry.name ?? entry.id ?? '').join(', '),
  files: (p) =>
    (p.files ?? []).map((entry) => entry.name ?? fileNameFromUrl(fileUrl(entry) ?? '')).join(', '),
  unique_id: (p) => (p.unique_id ? `${p.unique_id.prefix ?? ''}${p.unique_id.number}` : ''),
  created_time: (p) => p.created_time ?? '',
  last_edited_time: (p) => p.last_edited_time ?? '',
  created_by: (p) => p.created_by?.name ?? p.created_by?.id ?? '',
  last_edited_by: (p) => p.last_edited_by?.name ?? p.last_edited_by?.id ?? '',
  formula: (p) =>
    String(
      p.formula?.string ?? p.formula?.number ?? p.formula?.boolean ?? p.formula?.date?.start ?? '',
    ),
  rollup: (p) => {
    const r = p.rollup;
    if (!r) return '';
    if (r.number != null) return String(r.number);
    if (r.type === 'array') {
      return (r.array ?? [])
        .map((item) =>
          item !== null && typeof item === 'object' && 'type' in item
            ? propertyValue(item as Property)
            : '',
        )
        .filter(Boolean)
        .join(', ');
    }
    return r.date?.start ?? '';
  },
};

const propertyValue = (property: Property): string =>
  PROPERTY_RENDERERS[property.type]?.(property) ?? '';

export function pageTitle(page: Page): string {
  for (const property of Object.values(page.properties ?? {})) {
    if (property.type === 'title') return richTextPlain(property.title).trim();
  }
  return richTextPlain(page.title).trim();
}

export function pageContent(title: string, page: Page, markdown: string): string {
  const lines = [`# ${title}`];
  for (const [name, property] of Object.entries(page.properties ?? {})) {
    if (property.type === 'title') continue;
    const value = propertyValue(property)
      .replace(/\s*\n\s*/g, ' ')
      .trim();
    if (value !== '') lines.push(`- ${name}: ${value}`);
  }
  const body = markdown.trim();
  if (body !== '') lines.push('', body);
  return `${lines.join('\n')}\n`;
}

const PAGINATED_PROPERTY_TYPES = new Set(['title', 'rich_text', 'people', 'relation']);
/**
 * 官方内联的 title/rich_text/people 超过阈值会静默截断，且不一定给 has_more，
 * 只有 property-item 接口能读全；relation 仍按内联 has_more 决定是否补页。
 */
const ALWAYS_COMPLETE_PROPERTY_TYPES = new Set(['title', 'rich_text', 'people']);

async function completeProperty(
  base: string,
  options: FetchOptions,
  pageId: string,
  name: string,
  property: Property,
): Promise<Property> {
  if (property.has_more !== true && !ALWAYS_COMPLETE_PROPERTY_TYPES.has(property.type)) {
    return property;
  }
  if (!PAGINATED_PROPERTY_TYPES.has(property.type)) {
    throw new Error(
      `notion property ${name} on ${pageId} reports has_more for unsupported type ${property.type}`,
    );
  }
  if (!property.id) {
    throw new Error(
      `notion property ${name} on ${pageId} has no property id; cannot prove complete`,
    );
  }
  const propertyId = property.id;
  const inline = (property as Record<string, unknown>)[property.type];
  const values = await paginateHasMore<unknown>({
    label: `notion property ${name} on ${pageId}`,
    cursorName: 'next_cursor',
    allowEmptyWithMore: true,
    fetchPage: async (cursor) => {
      const params = new URLSearchParams({ page_size: '100' });
      if (cursor) params.set('start_cursor', cursor);
      const response = await fetchJson(
        `${base}/v1/pages/${encodeURIComponent(pageId)}/properties/${encodeURIComponent(propertyId)}?${params}`,
        propertyItemListSchema,
        options,
        'notion page property',
      );
      const pageValues = response.results.map((item) => {
        if (item.type !== property.type) {
          throw new Error(
            `notion property ${name} on ${pageId} returned ${item.type} instead of ${property.type}`,
          );
        }
        const value = (item as Record<string, unknown>)[item.type];
        if (value === undefined) {
          throw new Error(`notion property ${name} on ${pageId} has no ${item.type} value`);
        }
        return value;
      });
      return {
        items: pageValues,
        hasMore: response.has_more,
        next: response.next_cursor ?? undefined,
      };
    },
  });
  if (values.length === 0 && Array.isArray(inline) && inline.length > 0) {
    throw new Error(`notion property ${name} on ${pageId} returned no items`);
  }
  return { ...property, [property.type]: values, has_more: false } as Property;
}

export async function completePageProperties(
  base: string,
  options: FetchOptions,
  pageId: string,
  page: Page,
): Promise<Page> {
  if (!page.properties) return page;
  const entries = Object.entries(page.properties);
  if (!entries.some(([, p]) => p.has_more === true || ALWAYS_COMPLETE_PROPERTY_TYPES.has(p.type))) {
    return page;
  }
  const properties: Record<string, Property> = {};
  for (const [name, property] of entries) {
    properties[name] = await completeProperty(base, options, pageId, name, property);
  }
  return { ...page, properties };
}
