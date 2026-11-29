import {
  type Block,
  collectNotionBlocks,
  compactId,
  databaseSchema,
  dataSourceSchema,
  fetchNotionBlockFile,
  fetchNotionPage,
  initNotion,
  markdownSchema,
  type NotionAuth,
  normalizeUuid,
  queryNotionDataSource,
} from './notion-api.js';
import {
  completePageProperties,
  type FileObject,
  fileNameFromUrl,
  fileObjectSchema,
  fileUrl,
  type Page,
  pageContent,
  pageTitle,
  richTextPlain,
} from './notion-properties.js';
import { downloadValidatedBinary, guardSourceItem } from './source-connector-kit.js';
import {
  declaredMime,
  extensionForMime,
  extensionWithDot,
  mimeForExtension,
} from './source-formats.js';
import { fetchJson, SourceAuthError } from './source-http.js';
import { sanitizeSegment, uniquePath } from './source-paths.js';
import type { SourceConfig, SourceFailure, SourceItem, SourceSnapshot } from './source-types.js';
import {
  failureOf,
  isAbort,
  parseInitialCursor,
  SourceTruncatedError,
  snapshotOf,
} from './source-utils.js';

const UNSUPPORTED_TEXT_EXTENSIONS = new Set(['.mdx', '.rst', '.adoc']);

type NotionWalkState = {
  auth: NotionAuth;
  items: SourceItem[];
  failures: SourceFailure[];
  visitedPages: Set<string>;
  visitedDatabases: Set<string>;
  visitedDataSources: Set<string>;
  usedPaths: Set<string>;
};

function isExpiredFile(file: FileObject): boolean {
  const expiry = file.file?.expiry_time;
  if (!expiry) return false;
  const time = Date.parse(expiry);
  return Number.isFinite(time) && time <= Date.now();
}

async function emitAttachment(
  state: NotionWalkState,
  input: {
    externalId: string;
    pageId: string;
    pageUrl: string;
    pathPrefix: string[];
    file: FileObject;
    refresh?: () => Promise<FileObject>;
  },
): Promise<void> {
  let file = input.file;
  let url = fileUrl(file);
  if (!url) throw new Error(`notion attachment ${input.externalId} has no download URL`);
  let refreshed = false;
  if (input.refresh && isExpiredFile(file)) {
    file = await input.refresh();
    refreshed = true;
    url = fileUrl(file);
    if (!url) throw new Error(`notion attachment ${input.externalId} has no download URL`);
  }
  const downloadOnce = (targetUrl: string) =>
    downloadValidatedBinary({
      url: targetUrl,
      fetchOptions: state.auth.downloadOpts,
      label: `notion attachment ${input.externalId}`,
      emptyError: new Error(`notion attachment ${input.externalId} is empty`),
    });
  // 附件 URL 是供应商签名/外链，401/403 只说明链接或 ACL 失效，不能停掉整个来源。
  let downloaded: { bytes: Buffer; contentType: string | null };
  try {
    downloaded = await downloadOnce(url);
  } catch (err) {
    if (
      refreshed ||
      !input.refresh ||
      !(err instanceof Error && /^HTTP (401|403) /.test(err.message))
    ) {
      throw err;
    }
    file = await input.refresh();
    url = fileUrl(file);
    if (!url) throw new Error(`notion attachment ${input.externalId} has no download URL`);
    downloaded = await downloadOnce(url);
  }
  const rawName = file.name?.trim() || fileNameFromUrl(url);
  const ext = extensionWithDot(rawName);
  const byExt = UNSUPPORTED_TEXT_EXTENSIONS.has(ext) ? undefined : mimeForExtension(ext);
  const mimeType = byExt ?? declaredMime(downloaded.contentType) ?? 'application/octet-stream';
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

async function emitBlockAttachment(
  state: NotionWalkState,
  pageId: string,
  pageUrl: string,
  pathPrefix: string[],
  block: Block,
): Promise<void> {
  const externalId = `notion:file:${pageId}:${block.id}`;
  if (block.type === 'video' || block.type === 'audio') {
    state.failures.push(
      failureOf(
        externalId,
        block.type,
        new Error(`unsupported notion block type ${block.type}`),
        false,
      ),
    );
    return;
  }
  const parsed = fileObjectSchema.safeParse((block as Record<string, unknown>)[block.type]);
  if (!parsed.success) {
    state.failures.push(
      failureOf(externalId, block.type, new Error(`invalid notion ${block.type} block`), false),
    );
    return;
  }
  await guardSourceItem(state.failures, externalId, block.type, state.auth.signal, async () => {
    const file = fileUrl(parsed.data)
      ? parsed.data
      : parsed.data.file_upload?.id
        ? await fetchNotionBlockFile(state.auth, block)
        : (() => {
            throw new Error(`notion block ${block.id} has no downloadable file URL`);
          })();
    await emitAttachment(state, {
      externalId,
      pageId,
      pageUrl,
      pathPrefix: [...pathPrefix, 'attachments'],
      file,
      refresh: () => fetchNotionBlockFile(state.auth, block),
    });
  });
}

async function emitPropertyFiles(
  state: NotionWalkState,
  pageId: string,
  pageUrl: string,
  pathPrefix: string[],
  page: Page,
): Promise<void> {
  for (const [name, property] of Object.entries(page.properties ?? {})) {
    if (property.type !== 'files') continue;
    for (const [index, file] of (property.files ?? []).entries()) {
      const fileId = file.file_upload?.id ?? String(index);
      const externalId = `notion:file:${pageId}:${property.id ?? name}:${fileId}`;
      const refresh = async (): Promise<FileObject> => {
        const freshPage = await fetchNotionPage(state.auth, pageId);
        const freshProperty = freshPage.properties?.[name];
        if (freshProperty?.type !== 'files') {
          throw new Error(`notion page ${pageId} property ${name} is no longer a files property`);
        }
        const freshFiles = freshProperty.files ?? [];
        const fresh =
          file.file_upload?.id === undefined
            ? freshFiles[index]
            : freshFiles.find((entry) => entry.file_upload?.id === file.file_upload?.id);
        if (!fresh) {
          throw new Error(
            `notion page ${pageId} property ${name} no longer has attachment ${fileId}`,
          );
        }
        return fresh;
      };
      await guardSourceItem(
        state.failures,
        externalId,
        file.name ?? `${name} ${index}`,
        state.auth.signal,
        () =>
          emitAttachment(state, {
            externalId,
            pageId,
            pageUrl,
            pathPrefix: [...pathPrefix, 'attachments'],
            file,
            refresh,
          }),
      );
    }
  }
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
    () => completePageProperties(state.auth.base, state.auth.options, pageId, targetPage),
  );
  if (!completed) return;
  page = completed;

  const title = sanitizeSegment(pageTitle(page) || 'Untitled', pageId);
  const pagePath = [...prefix, title];
  const pageUrl = page.url ?? `https://www.notion.so/${compactId(pageId)}`;

  const markdown = await guardSourceItem(
    state.failures,
    externalId,
    title,
    state.auth.signal,
    async () => {
      const response = await fetchJson(
        `${state.auth.base}/v1/pages/${encodeURIComponent(pageId)}/markdown?markdown_version=v2`,
        markdownSchema,
        state.auth.options,
        'notion page markdown',
      );
      if (compactId(response.id) !== compactId(pageId)) {
        throw new Error(`notion markdown id ${response.id} did not match page ${pageId}`);
      }
      if (response.truncated)
        throw new SourceTruncatedError(`notion markdown for ${pageId} is truncated`);
      if (response.unknown_block_ids.length > 0) {
        throw new SourceTruncatedError(
          `notion markdown for ${pageId} has unknown blocks: ${response.unknown_block_ids.join(', ')}`,
        );
      }
      if ((response.warnings?.length ?? 0) > 0) {
        throw new SourceTruncatedError(`notion markdown for ${pageId} returned warnings`);
      }
      return response.markdown;
    },
  );

  if (markdown !== undefined) {
    state.items.push({
      externalId,
      title,
      path: uniquePath(`${pagePath.join('/')}.md`, state.usedPaths, compactId(pageId)),
      sourceUrl: pageUrl,
      content: pageContent(title, page, markdown),
      mimeType: 'text/markdown',
      ...(page.last_edited_time ? { revision: page.last_edited_time } : {}),
    });
    await emitPropertyFiles(state, pageId, pageUrl, pagePath, page);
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
      (block.type === 'file' ||
        block.type === 'pdf' ||
        block.type === 'image' ||
        block.type === 'video' ||
        block.type === 'audio')
    ) {
      await emitBlockAttachment(state, pageId, pageUrl, pagePath, block);
    }
  }
}

async function walkDataSource(
  state: NotionWalkState,
  dataSourceId: string,
  prefix: string[],
): Promise<void> {
  for (const record of await queryNotionDataSource(
    state.auth,
    state.visitedDataSources,
    dataSourceId,
  )) {
    if (record.archived === true || record.in_trash === true) continue;
    await walkPage(state, record.id, prefix, { knownPage: record });
  }
}

async function walkDatabase(
  state: NotionWalkState,
  rawDatabaseId: string,
  prefix: string[],
): Promise<void> {
  const databaseId = normalizeUuid(rawDatabaseId);
  if (state.visitedDatabases.has(databaseId)) return;
  state.visitedDatabases.add(databaseId);

  const database = await fetchJson(
    `${state.auth.base}/v1/databases/${encodeURIComponent(databaseId)}`,
    databaseSchema,
    state.auth.options,
    'notion database',
  );
  const databaseTitle = richTextPlain(database.title).trim();
  const recordPrefix =
    databaseTitle === '' ? prefix : [...prefix, sanitizeSegment(databaseTitle, databaseId)];
  for (const dataSource of database.data_sources) {
    await walkDataSource(state, dataSource.id, recordPrefix);
  }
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
  else if (auth.rangeKind === 'notion_database') {
    await fetchJson(
      `${auth.base}/v1/databases/${encodeURIComponent(auth.resourceId)}`,
      databaseSchema,
      auth.options,
      'notion database',
    );
  } else {
    await fetchJson(
      `${auth.base}/v1/data_sources/${encodeURIComponent(auth.resourceId)}`,
      dataSourceSchema,
      auth.options,
      'notion data source',
    );
  }
}
