import { z } from 'zod';
import { optBool, optString } from './source-connector-kit.js';
import { sanitizeSegment } from './source-paths.js';

const strNull = z.string().nullish();
const numNull = z.number().nullish();
export const richTextSchema = z.looseObject({ plain_text: optString, href: strNull });
const namedSchema = z.looseObject({ name: z.string() });
const userRefSchema = z.looseObject({ id: optString, name: strNull });
export const fileObjectSchema = z.looseObject({
  type: z.string(),
  name: strNull,
  file: z.looseObject({ url: z.string(), expiry_time: optString }).nullish(),
  external: z.looseObject({ url: z.string() }).nullish(),
  file_upload: z.looseObject({ id: z.string() }).nullish(),
  caption: z.array(richTextSchema).nullish(),
});
export const propertySchema = z.looseObject({
  id: optString,
  type: z.string(),
  title: z.array(richTextSchema).optional(),
  rich_text: z.array(richTextSchema).optional(),
  number: numNull,
  select: namedSchema.nullish(),
  status: namedSchema.nullish(),
  multi_select: z.array(namedSchema).optional(),
  date: z.looseObject({ start: z.string(), end: strNull }).nullish(),
  checkbox: z.boolean().nullish(),
  url: strNull,
  email: strNull,
  phone_number: strNull,
  relation: z.array(z.looseObject({ id: z.string() })).optional(),
  people: z.array(userRefSchema).optional(),
  has_more: optBool,
  files: z.array(fileObjectSchema).optional(),
  unique_id: z.looseObject({ prefix: strNull, number: z.number() }).nullish(),
  created_time: strNull,
  last_edited_time: strNull,
  created_by: userRefSchema.nullish(),
  last_edited_by: userRefSchema.nullish(),
  formula: z
    .looseObject({
      type: z.string(),
      string: strNull,
      number: numNull,
      boolean: z.boolean().nullish(),
      date: z.looseObject({ start: z.string() }).nullish(),
    })
    .nullish(),
  rollup: z
    .looseObject({
      type: z.string(),
      number: numNull,
      date: z.looseObject({ start: z.string() }).nullish(),
      array: z.array(z.unknown()).nullish(),
    })
    .nullish(),
});

export type FileObject = z.infer<typeof fileObjectSchema>;
export type Property = z.infer<typeof propertySchema>;

export const richTextPlain = (items: readonly { plain_text?: string | undefined }[] | undefined) =>
  (items ?? []).map((i) => i.plain_text ?? '').join('');
export const fileUrl = (file: FileObject) => file.file?.url ?? file.external?.url;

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

const PROPERTY_FORMATTERS: Record<string, (p: Property) => string> = {
  title: (p) => richTextPlain(p.title),
  rich_text: (p) => richTextPlain(p.rich_text),
  number: (p) => (p.number == null ? '' : String(p.number)),
  select: (p) => p.select?.name ?? '',
  status: (p) => p.status?.name ?? '',
  multi_select: (p) => (p.multi_select ?? []).map((e) => e.name).join(', '),
  date: (p) => (p.date ? `${p.date.start}${p.date.end ? ` → ${p.date.end}` : ''}` : ''),
  checkbox: (p) => (p.checkbox == null ? '' : String(p.checkbox)),
  url: (p) => p.url ?? '',
  email: (p) => p.email ?? '',
  phone_number: (p) => p.phone_number ?? '',
  relation: (p) => (p.relation ?? []).map((e) => e.id).join(', '),
  people: (p) => (p.people ?? []).map((e) => e.name ?? e.id ?? '').join(', '),
  files: (p) => (p.files ?? []).map((e) => e.name ?? fileNameFromUrl(fileUrl(e) ?? '')).join(', '),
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
    if (r.type === 'array')
      return (r.array ?? [])
        .map((i) =>
          i !== null && typeof i === 'object' && 'type' in i ? propertyValue(i as Property) : '',
        )
        .filter(Boolean)
        .join(', ');
    return r.date?.start ?? '';
  },
};

export const propertyValue = (p: Property): string => PROPERTY_FORMATTERS[p.type]?.(p) ?? '';
