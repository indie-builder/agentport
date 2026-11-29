import { z } from 'zod';
import {
  type FileObject,
  fileNameFromUrl,
  fileObjectSchema,
  fileUrl,
  type Property,
  propertySchema,
  propertyValue,
  richTextPlain,
  richTextSchema,
} from './notion-properties.js';
import {
  createOriginClient,
  declaredMime,
  downloadValidatedBinary,
  extensionForMime,
  extensionWithDot,
  failureOf,
  guardSourceItem,
  isAbort,
  mimeForExtension,
  optBool,
  optString,
  paginateHasMore,
  parseInitialCursor,
  requireNonEmpty,
  SourceAuthError,
  type SourceConfig,
  type SourceFailure,
  type SourceItem,
  type SourceSnapshot,
  SourceTruncatedError,
  signalOption,
  snapshotOf,
  sourceNetworkOptions,
  validateSourceUrl,
} from './source-connector-kit.js';
import { sanitizeSegment, uniquePath } from './source-paths.js';

const NOTION_API = 'https://api.notion.com';
const NOTION_VERSION = '2026-03-11';
const MAX_BLOCKS = 50_000;
const DATA_SOURCE_RESULT_LIMIT = 10_000;
const UNSUPPORTED_TEXT_EXTENSIONS = new Set(['.mdx', '.rst', '.adoc']);
const PAGINATED_PROPERTY_TYPES = new Set(['title', 'rich_text', 'people', 'relation']);
/** 官方内联的 title/rich_text/people 超过阈值会静默截断，且不一定给 has_more，只有 property-item 接口能读全；relation 仍按内联 has_more 决定是否补页。 */
const ALWAYS_COMPLETE_PROPERTY_TYPES = new Set(['title', 'rich_text', 'people']);

const strNull = z.string().nullish();
const pageSchema = z.looseObject({
  object: optString,
  id: z.string(),
  url: optString,
  last_edited_time: optString,
  archived: optBool,
  in_trash: optBool,
  properties: z.record(z.string(), propertySchema).optional(),
  title: z.array(richTextSchema).optional(),
});
const propertyItemListSchema = z.looseObject({
  object: z.literal('list'),
  results: z.array(z.looseObject({ object: optString, type: z.string() })),
  has_more: z.boolean(),
  next_cursor: strNull,
});
const settingsSchema = z.object({
  rangeKind: z.enum(['notion_page', 'notion_database', 'notion_data_source']),
  resourceId: z.string(),
});
/** 官方 database 一定返回 data_sources；缺字段是部分对象，不能当成空数据库完整收尾。 */
const databaseSchema = z.looseObject({
  id: z.string(),
  title: z.array(richTextSchema).optional(),
  data_sources: z.array(z.looseObject({ id: z.string(), name: optString })),
});
const dataSourceSchema = z.looseObject({ id: z.string() });
const markdownSchema = z.looseObject({
  id: z.string(),
  markdown: z.string(),
  truncated: z.boolean(),
  unknown_block_ids: z.array(z.string()),
  warnings: z.array(z.unknown()).optional(),
});
const blockSchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  has_children: optBool,
  file: fileObjectSchema.optional(),
  pdf: fileObjectSchema.optional(),
  image: fileObjectSchema.optional(),
  video: fileObjectSchema.optional(),
  audio: fileObjectSchema.optional(),
});
const requestStatusSchema = z
  .looseObject({ type: z.string(), incomplete_reason: optString })
  .optional();
const blockListSchema = z.looseObject({
  results: z.array(blockSchema),
  has_more: z.boolean(),
  next_cursor: strNull,
  request_status: requestStatusSchema,
});
const querySchema = z.looseObject({
  results: z.array(
    z.union([
      z.looseObject({ object: z.literal('data_source'), id: z.string() }),
      pageSchema.extend({ object: z.literal('page') }),
    ]),
  ),
  has_more: z.boolean(),
  next_cursor: strNull,
  request_status: requestStatusSchema,
});

type Page = z.infer<typeof pageSchema>;
type Block = z.infer<typeof blockSchema>;
type NotionAuth = Awaited<ReturnType<typeof initNotion>>;
type NotionWalkState = {
  auth: NotionAuth;
  items: SourceItem[];
  failures: SourceFailure[];
  visitedPages: Set<string>;
  visitedDatabases: Set<string>;
  visitedDataSources: Set<string>;
  usedPaths: Set<string>;
};

const compactId = (id: string) => id.trim().toLowerCase().replace(/-/g, '');
const pageTitle = (page: Page) =>
  Object.values(page.properties ?? {})
    .find((p) => p.type === 'title')
    ?.title?.map((t) => t.plain_text ?? '')
    .join('')
    .trim() ?? richTextPlain(page.title).trim();

function normalizeUuid(raw: string): string {
  const c = compactId(raw);
  if (!/^[0-9a-f]{32}$/.test(c)) throw new Error(`invalid Notion UUID: ${raw}`);
  return `${c.slice(0, 8)}-${c.slice(8, 12)}-${c.slice(12, 16)}-${c.slice(16, 20)}-${c.slice(20)}`;
}

async function initNotion(config: SourceConfig, signal: AbortSignal | undefined) {
  const settings = settingsSchema.parse(config.settings);
  const apiKey = requireNonEmpty(
    config.credentials.apiKey,
    'notion credentials.apiKey is required',
  );
  const base = (config.url.trim() || NOTION_API).replace(/\/+$/, '');
  const network = sourceNetworkOptions(config);
  const sig = signalOption(signal);
  await validateSourceUrl(base, { ...network, ...sig });
  return {
    resourceId: normalizeUuid(settings.resourceId),
    rangeKind: settings.rangeKind,
    api: createOriginClient(
      base,
      { authorization: `Bearer ${apiKey}`, 'notion-version': NOTION_VERSION },
      network,
      signal,
    ),
    downloadOpts: { ...network, ...sig, authFailure: 'item' as const },
    signal,
  };
}

const notionPaginate = <T>(
  label: string,
  fetchPage: (
    cursor: string,
    context: { page: number; collected: readonly T[] },
  ) => Promise<{ items: readonly T[]; hasMore: boolean; next?: string | undefined }>,
) => paginateHasMore<T>({ label, cursorName: 'next_cursor', allowEmptyWithMore: true, fetchPage });

async function completePageProperties(auth: NotionAuth, pageId: string, page: Page): Promise<Page> {
  if (!page.properties) return page;
  const entries = Object.entries(page.properties);
  if (!entries.some(([, p]) => p.has_more === true || ALWAYS_COMPLETE_PROPERTY_TYPES.has(p.type)))
    return page;
  const properties: Record<string, Property> = {};
  for (const [name, property] of entries) {
    if (property.has_more !== true && !ALWAYS_COMPLETE_PROPERTY_TYPES.has(property.type)) {
      properties[name] = property;
      continue;
    }
    if (!PAGINATED_PROPERTY_TYPES.has(property.type))
      throw new Error(
        `notion property ${name} on ${pageId} reports has_more for unsupported type ${property.type}`,
      );
    if (!property.id)
      throw new Error(
        `notion property ${name} on ${pageId} has no property id; cannot prove complete`,
      );
    const propId = property.id;
    const inline = (property as Record<string, unknown>)[property.type];
    const values = await notionPaginate<unknown>(
      `notion property ${name} on ${pageId}`,
      async (cursor) => {
        const q = new URLSearchParams({
          page_size: '100',
          ...(cursor ? { start_cursor: cursor } : {}),
        });
        const response = await auth.api.json(
          `/v1/pages/${encodeURIComponent(pageId)}/properties/${encodeURIComponent(propId)}?${q}`,
          propertyItemListSchema,
          'notion page property',
        );
        const pageValues = response.results.map((item) => {
          if (item.type !== property.type)
            throw new Error(
              `notion property ${name} on ${pageId} returned ${item.type} instead of ${property.type}`,
            );
          const value = (item as Record<string, unknown>)[item.type];
          if (value === undefined)
            throw new Error(`notion property ${name} on ${pageId} has no ${item.type} value`);
          return value;
        });
        return {
          items: pageValues,
          hasMore: response.has_more,
          next: response.next_cursor ?? undefined,
        };
      },
    );
    if (values.length === 0 && Array.isArray(inline) && inline.length > 0)
      throw new Error(`notion property ${name} on ${pageId} returned no items`);
    properties[name] = { ...property, [property.type]: values, has_more: false } as Property;
  }
  return { ...page, properties };
}

async function collectNotionBlocks(auth: NotionAuth, rootId: string): Promise<Block[]> {
  const result: Block[] = [];
  const pending = [rootId];
  const visited = new Set<string>();
  for (let index = 0; index < pending.length; index += 1) {
    const containerId = pending[index] as string;
    if (visited.has(containerId)) continue;
    visited.add(containerId);
    const children = await notionPaginate<Block>(
      `notion block pagination for ${containerId}`,
      async (cursor, { collected }) => {
        const q = new URLSearchParams({
          page_size: '100',
          ...(cursor ? { start_cursor: cursor } : {}),
        });
        const res = await auth.api.json(
          `/v1/blocks/${encodeURIComponent(containerId)}/children?${q}`,
          blockListSchema,
          'notion block children',
        );
        if (res.request_status?.type === 'incomplete')
          throw new SourceTruncatedError(
            `notion block children for ${containerId} are incomplete (${res.request_status.incomplete_reason ?? 'unknown reason'})`,
          );
        if (collected.length + res.results.length > MAX_BLOCKS)
          throw new SourceTruncatedError(`notion block tree exceeded ${MAX_BLOCKS} blocks`);
        return { items: res.results, hasMore: res.has_more, next: res.next_cursor ?? undefined };
      },
    );
    for (const block of children) {
      if (result.length >= MAX_BLOCKS)
        throw new SourceTruncatedError(`notion block tree exceeded ${MAX_BLOCKS} blocks`);
      result.push(block);
      if (
        block.has_children === true &&
        block.type !== 'child_page' &&
        block.type !== 'child_database'
      )
        pending.push(block.id);
    }
  }
  return result;
}

async function queryNotionDataSource(
  auth: NotionAuth,
  visitedDataSources: Set<string>,
  dataSourceId: string,
): Promise<Page[]> {
  const sourceKey = compactId(dataSourceId);
  if (visitedDataSources.has(sourceKey)) return [];
  visitedDataSources.add(sourceKey);
  return notionPaginate<Page>(
    `notion data source ${dataSourceId} pagination`,
    async (cursor, { collected }) => {
      const res = await auth.api.json(
        `/v1/data_sources/${encodeURIComponent(dataSourceId)}/query`,
        querySchema,
        'notion data source query',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }),
        },
      );
      if (res.request_status?.type === 'incomplete')
        throw new SourceTruncatedError(
          `notion data source ${dataSourceId} query is incomplete (${res.request_status.incomplete_reason ?? 'unknown reason'}); split the range`,
        );
      const pageRows: Page[] = [];
      for (const r of res.results) {
        if (r.object === 'data_source')
          pageRows.push(...(await queryNotionDataSource(auth, visitedDataSources, r.id)));
        else pageRows.push(r);
      }
      if (collected.length + pageRows.length >= DATA_SOURCE_RESULT_LIMIT)
        throw new SourceTruncatedError(
          `notion data source ${dataSourceId} reached the ${DATA_SOURCE_RESULT_LIMIT} result limit; split the range`,
        );
      return { items: pageRows, hasMore: res.has_more, next: res.next_cursor ?? undefined };
    },
  );
}

const fetchNotionPage = (auth: NotionAuth, pageId: string) =>
  auth.api.json(`/v1/pages/${encodeURIComponent(pageId)}`, pageSchema, 'notion page');

async function fetchNotionBlockFile(auth: NotionAuth, block: Block): Promise<FileObject> {
  const resolved = await auth.api.json(
    `/v1/blocks/${encodeURIComponent(block.id)}`,
    blockSchema,
    'notion block',
  );
  const parsed = fileObjectSchema.safeParse((resolved as Record<string, unknown>)[resolved.type]);
  if (!parsed.success)
    throw new Error(`notion block ${block.id} file upload has no readable shape`);
  if (!fileUrl(parsed.data))
    throw new Error(`notion block ${block.id} file upload did not resolve to a URL`);
  return parsed.data;
}

const requireFileUrl = (file: FileObject, externalId: string) =>
  fileUrl(file) ??
  (() => {
    throw new Error(`notion attachment ${externalId} has no download URL`);
  })();

async function emitAttachment(
  state: NotionWalkState,
  input: {
    externalId: string;
    pageId: string;
    pageUrl: string;
    pathPrefix: string[];
    resolveInitial: () => Promise<FileObject>;
    refresh: () => Promise<FileObject>;
  },
): Promise<void> {
  let file = await input.resolveInitial();
  let url = requireFileUrl(file, input.externalId);
  const expiry = file.file?.expiry_time;
  let refreshed = false;
  if (expiry && Number.isFinite(Date.parse(expiry)) && Date.parse(expiry) <= Date.now()) {
    file = await input.refresh();
    refreshed = true;
    url = requireFileUrl(file, input.externalId);
  }
  const downloadOnce = (targetUrl: string) =>
    downloadValidatedBinary({
      url: targetUrl,
      fetchOptions: state.auth.downloadOpts,
      label: `notion attachment ${input.externalId}`,
      emptyError: new Error(`notion attachment ${input.externalId} is empty`),
    });
  let downloaded: { bytes: Buffer; contentType: string | null };
  try {
    downloaded = await downloadOnce(url);
  } catch (err) {
    if (refreshed || !(err instanceof Error && /^HTTP (401|403) /.test(err.message))) throw err;
    file = await input.refresh();
    downloaded = await downloadOnce(requireFileUrl(file, input.externalId));
  }
  const rawName = file.name?.trim() || fileNameFromUrl(url);
  const ext = extensionWithDot(rawName);
  const mimeType =
    (UNSUPPORTED_TEXT_EXTENSIONS.has(ext) ? undefined : mimeForExtension(ext)) ??
    declaredMime(downloaded.contentType) ??
    'application/octet-stream';
  const cleanName = sanitizeSegment(rawName, 'attachment');
  const title = extensionWithDot(cleanName)
    ? cleanName
    : `${cleanName}${extensionForMime(mimeType, { dot: true }) ?? '.bin'}`;
  state.items.push({
    externalId: input.externalId,
    title,
    path: uniquePath(
      [...input.pathPrefix, title].join('/'),
      state.usedPaths,
      compactId(input.pageId),
    ),
    sourceUrl: input.pageUrl,
    content: '',
    bytes: downloaded.bytes,
    mimeType,
  });
}

async function walkPage(
  state: NotionWalkState,
  rawPageId: string,
  prefix: string[],
  options: { knownPage?: Page; root?: boolean } = {},
): Promise<void> {
  const pageId = normalizeUuid(rawPageId);
  if (state.visitedPages.has(pageId)) return;
  state.visitedPages.add(pageId);
  const externalId = `notion:page:${pageId}`;
  let page = options.knownPage;
  if (!page) {
    try {
      page = await fetchNotionPage(state.auth, pageId);
    } catch (err) {
      if (err instanceof SourceAuthError || options.root || isAbort(err, state.auth.signal))
        throw err;
      state.failures.push(failureOf(externalId, pageId, err, true));
      return;
    }
  }
  if (page.archived === true || page.in_trash === true) {
    if (options.root) throw new Error(`notion root page ${pageId} is archived or in trash`);
    return;
  }
  const targetPage = page;
  const completed = await guardSourceItem(
    state.failures,
    externalId,
    pageTitle(targetPage) || pageId,
    state.auth.signal,
    () => completePageProperties(state.auth, pageId, targetPage),
  );
  if (!completed) return;
  page = completed;
  const title = sanitizeSegment(pageTitle(page) || 'Untitled', pageId);
  const pagePath = [...prefix, title];
  const pageUrl = page.url ?? `https://www.notion.so/${compactId(pageId)}`;
  const attPath = [...pagePath, 'attachments'];
  const markdown = await guardSourceItem(
    state.failures,
    externalId,
    title,
    state.auth.signal,
    async () => {
      const res = await state.auth.api.json(
        `/v1/pages/${encodeURIComponent(pageId)}/markdown?markdown_version=v2`,
        markdownSchema,
        'notion page markdown',
      );
      if (compactId(res.id) !== compactId(pageId))
        throw new Error(`notion markdown id ${res.id} did not match page ${pageId}`);
      if (res.truncated)
        throw new SourceTruncatedError(`notion markdown for ${pageId} is truncated`);
      if (res.unknown_block_ids.length > 0)
        throw new SourceTruncatedError(
          `notion markdown for ${pageId} has unknown blocks: ${res.unknown_block_ids.join(', ')}`,
        );
      if ((res.warnings?.length ?? 0) > 0)
        throw new SourceTruncatedError(`notion markdown for ${pageId} returned warnings`);
      return res.markdown;
    },
  );
  if (markdown !== undefined) {
    const lines = [`# ${title}`];
    for (const [name, prop] of Object.entries(page.properties ?? {})) {
      if (prop.type === 'title') continue;
      const value = propertyValue(prop)
        .replace(/\s*\n\s*/g, ' ')
        .trim();
      if (value !== '') lines.push(`- ${name}: ${value}`);
    }
    if (markdown.trim() !== '') lines.push('', markdown.trim());
    state.items.push({
      externalId,
      title,
      path: uniquePath(`${pagePath.join('/')}.md`, state.usedPaths, compactId(pageId)),
      sourceUrl: pageUrl,
      content: `${lines.join('\n')}\n`,
      mimeType: 'text/markdown',
      ...(page.last_edited_time ? { revision: page.last_edited_time } : {}),
    });
    for (const [name, property] of Object.entries(page.properties ?? {})) {
      if (property.type !== 'files') continue;
      for (const [index, file] of (property.files ?? []).entries()) {
        const fileId = file.file_upload?.id ?? String(index);
        const attId = `notion:file:${pageId}:${property.id ?? name}:${fileId}`;
        await guardSourceItem(
          state.failures,
          attId,
          file.name ?? `${name} ${index}`,
          state.auth.signal,
          () =>
            emitAttachment(state, {
              externalId: attId,
              pageId,
              pageUrl,
              pathPrefix: attPath,
              resolveInitial: async () => file,
              refresh: async () => {
                const freshProp = (await fetchNotionPage(state.auth, pageId)).properties?.[name];
                if (freshProp?.type !== 'files')
                  throw new Error(
                    `notion page ${pageId} property ${name} is no longer a files property`,
                  );
                const freshFiles = freshProp.files ?? [];
                const fresh =
                  file.file_upload?.id === undefined
                    ? freshFiles[index]
                    : freshFiles.find((e) => e.file_upload?.id === file.file_upload?.id);
                if (!fresh)
                  throw new Error(
                    `notion page ${pageId} property ${name} no longer has attachment ${fileId}`,
                  );
                return fresh;
              },
            }),
        );
      }
    }
  }
  const blocks = await guardSourceItem(state.failures, externalId, title, state.auth.signal, () =>
    collectNotionBlocks(state.auth, pageId),
  );
  if (!blocks) return;
  for (const block of blocks) {
    if (block.type === 'child_page') await walkPage(state, block.id, pagePath);
    else if (block.type === 'child_database') await walkDatabase(state, block.id, pagePath);
    else if (
      markdown !== undefined &&
      ['file', 'pdf', 'image', 'video', 'audio'].includes(block.type)
    ) {
      const attId = `notion:file:${pageId}:${block.id}`;
      if (block.type === 'video' || block.type === 'audio') {
        state.failures.push(
          failureOf(
            attId,
            block.type,
            new Error(`unsupported notion block type ${block.type}`),
            false,
          ),
        );
        continue;
      }
      const parsed = fileObjectSchema.safeParse((block as Record<string, unknown>)[block.type]);
      if (!parsed.success) {
        state.failures.push(
          failureOf(attId, block.type, new Error(`invalid notion ${block.type} block`), false),
        );
        continue;
      }
      await guardSourceItem(state.failures, attId, block.type, state.auth.signal, () =>
        emitAttachment(state, {
          externalId: attId,
          pageId,
          pageUrl,
          pathPrefix: attPath,
          resolveInitial: async () => {
            if (fileUrl(parsed.data)) return parsed.data;
            if (parsed.data.file_upload?.id) return fetchNotionBlockFile(state.auth, block);
            throw new Error(`notion block ${block.id} has no downloadable file URL`);
          },
          refresh: () => fetchNotionBlockFile(state.auth, block),
        }),
      );
    }
  }
}

async function walkDataSource(state: NotionWalkState, dataSourceId: string, prefix: string[]) {
  for (const record of await queryNotionDataSource(
    state.auth,
    state.visitedDataSources,
    dataSourceId,
  )) {
    if (record.archived !== true && record.in_trash !== true)
      await walkPage(state, record.id, prefix, { knownPage: record });
  }
}

async function walkDatabase(state: NotionWalkState, rawDatabaseId: string, prefix: string[]) {
  const databaseId = normalizeUuid(rawDatabaseId);
  if (state.visitedDatabases.has(databaseId)) return;
  state.visitedDatabases.add(databaseId);
  const database = await state.auth.api.json(
    `/v1/databases/${encodeURIComponent(databaseId)}`,
    databaseSchema,
    'notion database',
  );
  const title = richTextPlain(database.title).trim();
  const recordPrefix = title === '' ? prefix : [...prefix, sanitizeSegment(title, databaseId)];
  for (const ds of database.data_sources) await walkDataSource(state, ds.id, recordPrefix);
}

export async function readNotion(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseInitialCursor(cursor);
  const auth = await initNotion(config, signal);
  const state: NotionWalkState = {
    auth,
    items: [],
    failures: [],
    visitedPages: new Set(),
    visitedDatabases: new Set(),
    visitedDataSources: new Set(),
    usedPaths: new Set(),
  };
  if (auth.rangeKind === 'notion_page') await walkPage(state, auth.resourceId, [], { root: true });
  else if (auth.rangeKind === 'notion_database') await walkDatabase(state, auth.resourceId, []);
  else await walkDataSource(state, auth.resourceId, []);
  return snapshotOf(state.items, state.failures, previous);
}

export async function probeNotion(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<void> {
  const auth = await initNotion(config, signal);
  if (auth.rangeKind === 'notion_page') await fetchNotionPage(auth, auth.resourceId);
  else if (auth.rangeKind === 'notion_database')
    await auth.api.json(
      `/v1/databases/${encodeURIComponent(auth.resourceId)}`,
      databaseSchema,
      'notion database',
    );
  else
    await auth.api.json(
      `/v1/data_sources/${encodeURIComponent(auth.resourceId)}`,
      dataSourceSchema,
      'notion data source',
    );
}
