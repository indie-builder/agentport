import { z } from 'zod';
import { guardSourceItem, requireNonEmpty } from './source-connector-kit.js';
import {
  type FetchOptions,
  fetchJson,
  sourceNetworkOptions,
  validateSourceUrl,
} from './source-http.js';
import { sanitizeSegment, uniquePath } from './source-paths.js';
import type { SourceConfig, SourceFailure, SourceItem, SourceSnapshot } from './source-types.js';
import {
  encodePathSegments,
  paginateCursor,
  parseInitialCursor,
  signalOption,
  snapshotOf,
} from './source-utils.js';

const YUQUE_API = 'https://www.yuque.com';
const PAGE_SIZE = 100;
const safePositiveInteger = z.number().int().safe().positive();

const summarySchema = z.looseObject({
  id: safePositiveInteger,
  type: z.string(),
  slug: z.string().optional(),
  title: z.string(),
  status: z.union([z.string(), z.number().int()]).optional(),
  content_updated_at: z.string().optional(),
});
const listSchema = z.looseObject({
  data: z.array(summarySchema),
  meta: z.looseObject({ total: z.number().int().safe().nonnegative().optional() }).optional(),
});
const detailSchema = z.looseObject({
  data: z.looseObject({
    id: safePositiveInteger,
    type: z.string(),
    title: z.string(),
    slug: z.string().optional(),
    status: z.union([z.string(), z.number().int()]).optional(),
    format: z.string().optional(),
    body: z.string().nullish(),
    body_html: z.string().nullish(),
    body_lake: z.string().nullish(),
    content_updated_at: z.string().optional(),
    book: z
      .looseObject({ namespace: z.string().optional(), slug: z.string().optional() })
      .optional(),
  }),
});
const userSchema = z.looseObject({
  data: z.looseObject({ id: safePositiveInteger, login: z.string() }),
});
const settingsSchema = z.object({ repoId: z.string() });

type Summary = z.infer<typeof summarySchema>;
type Detail = z.infer<typeof detailSchema>['data'];
type YuqueContext = { base: string; repoId: string; options: FetchOptions };

function repoIdOf(raw: string): string {
  const value = raw.trim();
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`yuque repoId must be a safe positive integer: ${raw}`);
  }
  return String(Number(value));
}

async function initYuque(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<YuqueContext> {
  const settings = settingsSchema.parse(config.settings);
  const token = requireNonEmpty(
    config.credentials.apiToken,
    'yuque credentials.apiToken is required',
  );
  const base = (config.url.trim() || YUQUE_API).replace(/\/+$/, '');
  const options: FetchOptions = {
    headers: { 'x-auth-token': token },
    authOrigin: new URL(base).origin,
    ...sourceNetworkOptions(config),
    ...signalOption(signal),
  };
  await validateSourceUrl(base, options);
  return { base, repoId: repoIdOf(settings.repoId), options };
}

const isPublished = (status: string | number | undefined) =>
  status !== undefined && String(status) === '1';

const skipped = (externalId: string, title: string, message: string): SourceFailure => ({
  externalId,
  title,
  code: 'skipped',
  message: message.slice(0, 500),
  retryable: false,
});

function listDocuments(ctx: YuqueContext): Promise<Summary[]> {
  const ids = new Set<number>();
  let total: number | undefined;
  return paginateCursor<Summary, number>({
    label: 'yuque docs pagination',
    cursorName: 'offset',
    initialCursor: 0,
    fetchPage: async (offset, { collected }) => {
      const response = await fetchJson(
        `${ctx.base}/api/v2/repos/${ctx.repoId}/docs?offset=${offset}&limit=${PAGE_SIZE}`,
        listSchema,
        ctx.options,
        'yuque docs',
      );
      const pageTotal = response.meta?.total;
      if (pageTotal !== undefined) {
        if (total !== undefined && pageTotal !== total) {
          throw new Error(`yuque meta.total changed from ${total} to ${pageTotal}`);
        }
        total = pageTotal;
      }
      for (const doc of response.data) {
        if (ids.has(doc.id)) throw new Error(`yuque docs repeated id ${doc.id}`);
        ids.add(doc.id);
      }
      const totalCollected = collected.length + response.data.length;
      if (total !== undefined && totalCollected > total) {
        throw new Error(`yuque returned ${totalCollected} docs but meta.total is ${total}`);
      }
      if (response.data.length === 0) {
        if (total !== undefined && totalCollected !== total) {
          throw new Error(`yuque docs ended at ${totalCollected} before meta.total ${total}`);
        }
        return { items: response.data, hasMore: false };
      }
      if (total !== undefined ? totalCollected === total : response.data.length < PAGE_SIZE) {
        return { items: response.data, hasMore: false };
      }
      return { items: response.data, next: offset + response.data.length, hasMore: true };
    },
  });
}

function itemFor(
  ctx: YuqueContext,
  summary: Summary,
  detail: Detail,
  usedPaths: Set<string>,
): SourceItem {
  const title = sanitizeSegment(
    detail.title.trim() || summary.title.trim() || 'Untitled',
    String(summary.id),
  );
  const body =
    typeof detail.body === 'string' && detail.body.trim() !== '' ? detail.body : undefined;
  const html =
    typeof detail.body_html === 'string' && detail.body_html.trim() !== ''
      ? detail.body_html
      : undefined;
  const revision = detail.content_updated_at ?? summary.content_updated_at;
  const namespace = detail.book?.namespace;
  const slug = detail.slug ?? summary.slug;
  const sourceUrl =
    namespace && slug
      ? `${ctx.base}/${encodePathSegments(namespace)}/${encodeURIComponent(slug)}`
      : '';

  let content = '';
  let bytes: Uint8Array | undefined;
  let mimeType: string;
  if (detail.format === 'markdown' || detail.format === 'lake') {
    // format=lake 时 body 仍是 Markdown 表示；body_lake 是编辑器内部格式，不能当正文。
    if (body !== undefined) {
      content = body;
      mimeType = 'text/markdown';
    } else if (html !== undefined) {
      bytes = Buffer.from(html, 'utf8');
      mimeType = 'text/html';
    } else {
      throw new Error(`yuque doc ${summary.id} has no readable body`);
    }
  } else if (detail.format === 'html') {
    const htmlBody = body ?? html;
    if (htmlBody === undefined) throw new Error(`yuque doc ${summary.id} has no readable body`);
    bytes = Buffer.from(htmlBody, 'utf8');
    mimeType = 'text/html';
  } else {
    throw new Error(
      `yuque doc ${summary.id} has unsupported format ${detail.format ?? '(missing)'}`,
    );
  }

  return {
    externalId: `yuque:doc:${summary.id}`,
    title,
    path: uniquePath(`${title}.md`, usedPaths, String(summary.id)),
    sourceUrl,
    content,
    ...(bytes ? { bytes } : {}),
    mimeType,
    ...(revision ? { revision } : {}),
  };
}

export async function readYuque(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseInitialCursor(cursor);
  const ctx = await initYuque(config, signal);
  const summaries = await listDocuments(ctx);
  const items: SourceItem[] = [];
  const failures: SourceFailure[] = [];
  const usedPaths = new Set<string>();

  for (const summary of summaries) {
    const externalId = `yuque:doc:${summary.id}`;
    const title = summary.title.trim() || 'Untitled';
    if (summary.type !== 'Doc') {
      failures.push(skipped(externalId, title, `unsupported yuque doc type ${summary.type}`));
      continue;
    }
    if (!isPublished(summary.status)) {
      failures.push(skipped(externalId, title, `yuque doc ${summary.id} is not published`));
      continue;
    }
    await guardSourceItem(failures, externalId, title, signal, async () => {
      const detail = await fetchJson(
        `${ctx.base}/api/v2/repos/${ctx.repoId}/docs/${summary.id}`,
        detailSchema,
        ctx.options,
        'yuque doc',
      );
      if (detail.data.id !== summary.id) {
        throw new Error(`yuque detail id ${detail.data.id} did not match listed doc ${summary.id}`);
      }
      if (detail.data.type !== 'Doc') {
        failures.push(skipped(externalId, title, `unsupported yuque doc type ${detail.data.type}`));
        return;
      }
      if (!isPublished(detail.data.status ?? summary.status)) {
        failures.push(skipped(externalId, title, `yuque doc ${summary.id} is not published`));
        return;
      }
      items.push(itemFor(ctx, summary, detail.data, usedPaths));
    });
  }

  return snapshotOf(items, failures, previous);
}

export async function probeYuque(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<void> {
  const ctx = await initYuque(config, signal);
  await fetchJson(`${ctx.base}/api/v2/user`, userSchema, ctx.options, 'yuque user');
  await fetchJson(
    `${ctx.base}/api/v2/repos/${ctx.repoId}/docs?offset=0&limit=1`,
    listSchema,
    ctx.options,
    'yuque docs',
  );
}
