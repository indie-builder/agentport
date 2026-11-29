import {
  attachmentListSchema,
  authenticateConfluence,
  CLOUD_PAGE_SIZE,
  type ConfluenceAuth,
  collectConfluenceList,
  confluenceFetchOpts,
  DC_PAGE_SIZE,
  dcDownloadUrl,
  fetchConfluenceFolderSpaceId,
  fetchConfluencePage,
  type PageDetail,
  type PageSummary,
  pageListSchema,
  type RawAttachment,
  verifiedConfluenceSpace,
} from './confluence-api.js';
import { downloadValidatedBinary, guardSourceItem } from './source-connector-kit.js';
import { extensionForMime, extensionWithDot, mimeOf } from './source-formats.js';
import { SourceItemError as ItemError } from './source-http.js';
import { sanitizeSegment, trimSlash, uniquePath } from './source-paths.js';
import type { SourceConfig, SourceFailure, SourceItem, SourceSnapshot } from './source-types.js';
import { parseInitialCursor, snapshotOf } from './source-utils.js';

function humanUrl(webui: string | undefined, site: URL): string {
  if (!webui) return '';
  try {
    const url = new URL(webui, site);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
      return '';
    }
    return url.href;
  } catch {
    return '';
  }
}

function spaceScopeOf(page: PageSummary, isDc: boolean): string | undefined {
  return isDc ? page.space?.key : page.spaceId;
}

async function collectTree(
  auth: ConfluenceAuth,
  root: PageDetail,
  signal: AbortSignal | undefined,
  failures: SourceFailure[],
): Promise<PageDetail[]> {
  const rootScope = spaceScopeOf(root, auth.isDc)?.trim();
  if (!rootScope) {
    throw new Error(
      auth.isDc
        ? 'confluence page range did not return its space key'
        : 'confluence page range did not return its spaceId',
    );
  }
  const details = [root];
  const pending: Array<{ id: string; isFolder: boolean }> = [{ id: root.id, isFolder: false }];
  const seenPages = new Set([root.id]);
  const seenFolders = new Set<string>();

  while (pending.length > 0) {
    const next = pending.shift();
    if (!next) break;
    const suffix = auth.isDc
      ? `/content/${encodeURIComponent(next.id)}/child/page?start=0&limit=${DC_PAGE_SIZE}&expand=space,version`
      : `/${next.isFolder ? 'folders' : 'pages'}/${encodeURIComponent(next.id)}/direct-children?limit=${CLOUD_PAGE_SIZE}`;
    const children = await guardSourceItem(
      failures,
      next.isFolder ? `confluence:folder:${next.id}` : `confluence:page:${next.id}`,
      next.id,
      signal,
      () =>
        collectConfluenceList(
          auth,
          suffix,
          pageListSchema,
          next.isFolder ? 'confluence folder children' : 'confluence page children',
          signal,
        ),
    );
    if (!children) continue;

    for (const child of children) {
      if (!auth.isDc && (child.type ?? child.contentType) === 'folder') {
        if (seenFolders.has(child.id)) throw new Error('confluence folder tree repeated a folder');
        const folderSpaceId =
          child.spaceId ?? (await fetchConfluenceFolderSpaceId(auth, child.id, signal));
        if (folderSpaceId === undefined)
          throw new Error('confluence folder did not return its spaceId');
        if (folderSpaceId !== rootScope) {
          throw new Error('confluence page subtree crossed into another space');
        }
        seenFolders.add(child.id);
        pending.push({ id: child.id, isFolder: true });
        continue;
      }
      if (seenPages.has(child.id)) throw new Error('confluence page tree repeated a page');
      seenPages.add(child.id);
      const detail = await guardSourceItem(
        failures,
        `confluence:page:${child.id}`,
        child.title ?? child.id,
        signal,
        () => fetchConfluencePage(auth, child.id, true, signal),
      );
      if (!detail) continue;
      if (spaceScopeOf(detail, auth.isDc) !== rootScope) {
        throw new Error('confluence page subtree crossed into another space');
      }
      details.push(detail);
      pending.push({ id: detail.id, isFolder: false });
    }
  }
  return details;
}

async function emitAttachment(
  auth: ConfluenceAuth,
  pageId: string,
  attachment: RawAttachment,
  pageStem: string,
  items: SourceItem[],
  failures: SourceFailure[],
  usedPaths: Set<string>,
  signal: AbortSignal | undefined,
): Promise<void> {
  const externalId = `confluence:attachment:${attachment.id}`;
  const declared = auth.isDc ? attachment.metadata?.mediaType : attachment.mediaType;
  const mime = mimeOf(attachment.title ?? '', declared);
  const clean = sanitizeSegment(attachment.title ?? '', `attachment-${attachment.id}`);
  const ext = extensionWithDot(clean) ? '' : (extensionForMime(mime) ?? '');
  const title = ext ? `${clean}.${ext}` : clean;
  if (!mime) {
    failures.push({
      externalId,
      title,
      code: 'unsupported_type',
      message: `unsupported attachment type ${extensionWithDot(title) || '(none)'}`,
      retryable: false,
    });
    return;
  }
  await guardSourceItem(failures, externalId, title, signal, async () => {
    const restBase = `${auth.apiRoot.origin}${trimSlash(auth.apiRoot.pathname).replace(/\/api\/v2$/, '')}`;
    const url = auth.isDc
      ? dcDownloadUrl(auth, attachment._links?.download)
      : `${restBase}/rest/api/content/${encodeURIComponent(pageId)}/child/attachment/${encodeURIComponent(attachment.id)}/download`;
    const { bytes } = await downloadValidatedBinary({
      url,
      fetchOptions: confluenceFetchOpts(auth, signal, 'download'),
      label: 'confluence attachment',
      emptyError: new ItemError('confluence attachment downloaded 0 bytes', 'fetch_failed', true),
      expectedSize: attachment.fileSize,
      sizeMismatchError: (actual, expected) =>
        new ItemError(
          `confluence attachment downloaded ${actual} bytes, declared ${expected}`,
          'fetch_failed',
          true,
        ),
    });
    const version = attachment.version?.number;
    items.push({
      externalId,
      title,
      path: uniquePath(`${pageStem}/${title}`, usedPaths, attachment.id),
      sourceUrl: '',
      content: '',
      bytes,
      mimeType: mime,
      ...(version === undefined ? {} : { revision: String(version) }),
    });
  });
}

async function emitPage(
  auth: ConfluenceAuth,
  page: PageDetail,
  spaceName: string,
  items: SourceItem[],
  failures: SourceFailure[],
  usedPaths: Set<string>,
  usedStems: Set<string>,
  signal: AbortSignal | undefined,
): Promise<void> {
  const externalId = `confluence:page:${page.id}`;
  const title = `${sanitizeSegment(page.title, page.id)}.html`;
  const pageStem = uniquePath(
    `${sanitizeSegment(spaceName, 'space')}/${sanitizeSegment(page.title, page.id)}`,
    usedStems,
    page.id,
  );
  await guardSourceItem(failures, externalId, title, signal, async () => {
    const html = page.body?.view?.value;
    if (html === undefined) {
      throw new ItemError(
        'confluence page did not return a rendered body.view',
        'fetch_failed',
        true,
      );
    }
    const version = page.version?.number;
    items.push({
      externalId,
      title,
      path: `${pageStem}.html`,
      sourceUrl: humanUrl(page._links?.webui, auth.site),
      content: '',
      bytes: Buffer.from(html, 'utf8'),
      mimeType: 'text/html',
      ...(version === undefined ? {} : { revision: String(version) }),
    });
  });

  await guardSourceItem(failures, externalId, title, signal, async () => {
    const suffix = auth.isDc
      ? `/content/${encodeURIComponent(page.id)}/child/attachment?start=0&limit=${DC_PAGE_SIZE}&expand=version,metadata,_links.download`
      : `/pages/${encodeURIComponent(page.id)}/attachments?limit=${CLOUD_PAGE_SIZE}`;
    const attachments = await collectConfluenceList(
      auth,
      suffix,
      attachmentListSchema,
      'confluence attachments',
      signal,
    );
    for (const attachment of attachments) {
      await emitAttachment(auth, page.id, attachment, pageStem, items, failures, usedPaths, signal);
    }
  });
}

export async function readConfluence(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseInitialCursor(cursor);
  const auth = await authenticateConfluence(config);
  signal?.throwIfAborted();

  const items: SourceItem[] = [];
  const failures: SourceFailure[] = [];
  const usedPaths = new Set<string>();
  const usedStems = new Set<string>();
  const resourceId = auth.settings.resourceId;

  if (auth.settings.rangeKind === 'confluence_space') {
    const space = await verifiedConfluenceSpace(auth, signal);
    const spaceKey = space.key?.trim();
    const spaceName = spaceKey || space.name?.trim() || resourceId;
    const expectedScope = auth.isDc ? spaceKey : resourceId;
    const listSuffix = auth.isDc
      ? `/space/${encodeURIComponent(spaceKey ?? '')}/content/page?start=0&limit=${DC_PAGE_SIZE}&expand=space,version`
      : `/spaces/${encodeURIComponent(resourceId)}/pages?status=current&depth=all&limit=${CLOUD_PAGE_SIZE}`;
    const pages = await collectConfluenceList(
      auth,
      listSuffix,
      pageListSchema,
      'confluence space pages',
      signal,
    );
    for (const page of pages) {
      signal?.throwIfAborted();
      if (!auth.isDc && page.spaceId !== undefined && page.spaceId !== resourceId) {
        throw new Error('confluence space listing crossed into another space');
      }
      const detail = await guardSourceItem(
        failures,
        `confluence:page:${page.id}`,
        page.title ?? page.id,
        signal,
        () => fetchConfluencePage(auth, page.id, true, signal),
      );
      if (!detail) continue;
      const scope = spaceScopeOf(detail, auth.isDc);
      if (auth.isDc ? scope !== undefined && scope !== expectedScope : scope !== expectedScope) {
        throw new Error('confluence space listing crossed into another space');
      }
      await emitPage(auth, detail, spaceName, items, failures, usedPaths, usedStems, signal);
    }
  } else {
    const root = await fetchConfluencePage(auth, resourceId, true, signal);
    const spaceName = auth.isDc
      ? root.space?.key?.trim() || root.space?.name?.trim() || resourceId
      : root.spaceId || resourceId;
    for (const page of await collectTree(auth, root, signal, failures)) {
      signal?.throwIfAborted();
      await emitPage(auth, page, spaceName, items, failures, usedPaths, usedStems, signal);
    }
  }

  return snapshotOf(items, failures, previous);
}

export async function probeConfluence(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<void> {
  const auth = await authenticateConfluence(config);
  signal?.throwIfAborted();
  if (auth.settings.rangeKind === 'confluence_space') {
    await verifiedConfluenceSpace(auth, signal);
    return;
  }
  await fetchConfluencePage(auth, auth.settings.resourceId, false, signal);
}
