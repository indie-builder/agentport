import { z } from 'zod';
import {
  createOriginClient,
  downloadValidatedBinary,
  errItem,
  extensionForMime,
  extensionWithDot,
  guardSourceItem,
  mimeOf,
  optString,
  paginateCursor,
  parseInitialCursor,
  parseJsonResponse,
  readBytesCapped,
  requireNonEmpty,
  type SourceConfig,
  type SourceFailure,
  type SourceItem,
  type SourceSnapshot,
  snapshotOf,
  sourceNetworkOptions,
  validateSiteUrl,
} from './source-connector-kit.js';
import { sanitizeSegment, trimSlash, uniquePath } from './source-paths.js';

const CLOUD_PAGE_SIZE = 250;
const DC_PAGE_SIZE = 100;
const idField = z.union([z.string(), z.number()]).transform(String);
const optNum = z.number().optional();
const settingsSchema = z.object({
  authMode: z.enum(['cloud_basic', 'cloud_scoped', 'dc_pat']),
  email: optString,
  cloudId: optString,
  rangeKind: z.enum(['confluence_space', 'confluence_page']),
  resourceId: z.string().trim().min(1),
  siteUrl: z.string().trim().optional(),
});
const spaceSchema = z.object({ id: idField.optional(), key: optString, name: optString });
const pageSummarySchema = z.object({
  id: idField,
  title: optString,
  status: optString,
  spaceId: idField.optional(),
  space: spaceSchema.optional(),
  type: optString,
  contentType: optString,
});
const pageDetailSchema = pageSummarySchema.extend({
  title: z.string(),
  version: z.object({ number: optNum }).optional(),
  body: z.object({ view: z.object({ value: z.string() }).optional() }).optional(),
  _links: z.object({ webui: optString }).optional(),
});
const folderSchema = z.object({ id: idField, spaceId: idField.optional() });
const attachmentSchema = z.object({
  id: idField,
  title: optString,
  mediaType: optString,
  metadata: z.object({ mediaType: optString }).optional(),
  fileSize: optNum,
  version: z.object({ number: optNum }).optional(),
  _links: z.object({ download: optString, webui: optString }).optional(),
});
const listSchemaOf = <T extends z.ZodTypeAny>(item: T) =>
  z.object({ results: z.array(item), _links: z.object({ next: optString }).optional() });
const spaceListSchema = listSchemaOf(spaceSchema);
const pageListSchema = listSchemaOf(pageSummarySchema);
const attachmentListSchema = listSchemaOf(attachmentSchema);

type PageDetail = z.infer<typeof pageDetailSchema>;
type ConfluenceAuth = Awaited<ReturnType<typeof authenticateConfluence>>;

async function authenticateConfluence(config: SourceConfig, signal: AbortSignal | undefined) {
  const settings = settingsSchema.parse(config.settings);
  const { site, base: siteBase } = await validateSiteUrl(
    settings.siteUrl || config.url,
    config,
    'confluence',
  );
  const isDc = settings.authMode === 'dc_pat';
  const apiRoot =
    settings.authMode === 'cloud_scoped'
      ? new URL(
          `https://api.atlassian.com/ex/confluence/${encodeURIComponent(requireNonEmpty(settings.cloudId, 'confluence cloudId is required for scoped tokens'))}/wiki/api/v2`,
        )
      : isDc
        ? new URL(`${siteBase}/rest/api`)
        : new URL(
            `${site.pathname.replace(/\/+$/, '').endsWith('/wiki') ? siteBase : `${siteBase}/wiki`}/api/v2`,
          );
  const authorization = isDc
    ? `Bearer ${requireNonEmpty(config.credentials.pat, 'confluence credentials.pat is required')}`
    : `Basic ${Buffer.from(`${requireNonEmpty(settings.email, 'confluence email is required for Cloud tokens')}:${requireNonEmpty(config.credentials.apiToken, 'confluence credentials.apiToken is required')}`, 'utf8').toString('base64')}`;
  const api = createOriginClient(
    apiRoot.href,
    { authorization, accept: 'application/json' },
    sourceNetworkOptions(config),
    signal,
  );
  return { settings, isDc, site: new URL(siteBase), apiRoot, authorization, api };
}

function assertContextUrl(target: URL, root: URL, label: string, wrapItemError = false): string {
  const fail = (msg: string) => {
    if (wrapItemError) throw errItem(msg, 'fetch_failed');
    throw new Error(msg);
  };
  if (target.origin !== root.origin)
    fail(`${label} left the ${wrapItemError ? 'site' : 'API'} origin`);
  if (target.username || target.password) fail(`${label} contains credentials`);
  const prefix = trimSlash(root.pathname);
  if (prefix !== '' && target.pathname !== prefix && !target.pathname.startsWith(`${prefix}/`)) {
    fail(
      `${label} left the ${wrapItemError ? 'site' : 'API'} context${wrapItemError ? '' : ' path'}`,
    );
  }
  return target.href;
}

/** Data Center `_links.next` is application-relative to the deployment context. */
function resolveProviderLink(link: string, auth: ConfluenceAuth): URL {
  if (auth.isDc && link.startsWith('/') && !link.startsWith('//')) {
    const context = trimSlash(auth.site.pathname);
    return context !== '' && link.startsWith(`${context}/`)
      ? new URL(link, auth.site.origin)
      : new URL(`${auth.site.origin}${context}${link}`);
  }
  return new URL(link, auth.apiRoot);
}

function nextPageUrl(link: string, base: URL, auth: ConfluenceAuth, label: string): string {
  if (link.trim() === '') throw new Error(`${label} returned an empty next link`);
  const url = new URL(
    assertContextUrl(resolveProviderLink(link, auth), auth.apiRoot, `${label} pagination`),
  );
  if (url.pathname !== base.pathname)
    throw new Error(`${label} pagination used an unexpected endpoint`);
  const cursor = url.searchParams.get('cursor');
  if (cursor === null) return url.href;
  const rebuilt = new URL(base.href);
  rebuilt.searchParams.set('cursor', cursor);
  return rebuilt.href;
}

function nextFromLinkHeader(headers: Headers): string | undefined {
  for (const part of (headers.get('link') ?? '').split(/,(?=\s*<)/)) {
    const match = /^\s*<([^>]*)>\s*;(.*)$/.exec(part);
    const rel = match ? /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|([^;,\s]+))/i.exec(match[2] ?? '') : null;
    if (match && (rel?.[1] ?? rel?.[2])?.split(/\s+/).includes('next')) return match[1];
  }
  return undefined;
}

function collectList<T>(
  auth: ConfluenceAuth,
  suffix: string,
  schema: z.ZodType<{ results: T[]; _links?: { next?: string | undefined } | undefined }>,
  label: string,
  useLinkHeader = !auth.isDc,
): Promise<T[]> {
  const base = new URL(
    assertContextUrl(new URL(`${auth.api.base}${suffix}`), auth.apiRoot, `${label} pagination`),
  );
  return paginateCursor<T>({
    label,
    cursorName: 'page',
    initialCursor: base.href,
    fetchPage: async (url) => {
      let data: { results: T[]; _links?: { next?: string | undefined } | undefined };
      let headerNext: string | undefined;
      if (useLinkHeader) {
        const response = await auth.api.fetch(url);
        data = parseJsonResponse(
          new TextDecoder().decode(await readBytesCapped(response, label)),
          schema,
          label,
        );
        headerNext = nextFromLinkHeader(response.headers);
      } else {
        data = await auth.api.json(url, schema, label);
      }
      const rawNext = data._links?.next ?? headerNext;
      const next = rawNext === undefined ? undefined : nextPageUrl(rawNext, base, auth, label);
      if (next !== undefined && data.results.length === 0)
        throw new Error(`${label} returned an empty page before the end`);
      return next === undefined
        ? { items: data.results, hasMore: false }
        : { items: data.results, next, hasMore: true };
    },
  });
}

async function verifiedSpace(auth: ConfluenceAuth) {
  const resourceId = auth.settings.resourceId;
  let space: z.infer<typeof spaceSchema>;
  if (!auth.isDc) {
    space = await auth.api.json(
      `/spaces/${encodeURIComponent(resourceId)}`,
      spaceSchema,
      'confluence space',
    );
  } else {
    const listed = await collectList(
      auth,
      `/space?start=0&limit=${DC_PAGE_SIZE}`,
      spaceListSchema,
      'confluence spaces',
      false,
    );
    const key = listed.find((entry) => entry.id === resourceId)?.key?.trim();
    if (!key) throw new Error(`confluence space ${resourceId} was not found in the space list`);
    space = await auth.api.json(
      `/space/${encodeURIComponent(key)}`,
      spaceSchema,
      'confluence space',
    );
    if (space.id !== resourceId || space.key !== key) {
      throw new Error(`confluence space ${resourceId} did not match its space metadata`);
    }
  }
  if (space.id !== undefined && space.id !== resourceId) {
    throw new Error(`confluence space ${resourceId} returned metadata for ${space.id}`);
  }
  if (auth.isDc && !space.key?.trim())
    throw new Error('confluence space metadata did not return a space key');
  return space;
}

const fetchPage = (auth: ConfluenceAuth, id: string, withBody: boolean): Promise<PageDetail> =>
  auth.api.json(
    auth.isDc
      ? `/content/${encodeURIComponent(id)}?expand=${withBody ? 'body.view,version,space' : 'version,space'}`
      : `/pages/${encodeURIComponent(id)}${withBody ? '?body-format=view' : ''}`,
    pageDetailSchema,
    'confluence page',
  );

function humanUrl(webui: string | undefined, site: URL): string {
  if (!webui) return '';
  try {
    const url = new URL(webui, site);
    return (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password
      ? ''
      : url.href;
  } catch {
    return '';
  }
}

const spaceScopeOf = (page: z.infer<typeof pageSummarySchema>, isDc: boolean) =>
  isDc ? page.space?.key : page.spaceId;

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
        collectList(
          auth,
          suffix,
          pageListSchema,
          next.isFolder ? 'confluence folder children' : 'confluence page children',
        ),
    );
    if (!children) continue;
    for (const child of children) {
      if (!auth.isDc && (child.type ?? child.contentType) === 'folder') {
        if (seenFolders.has(child.id)) throw new Error('confluence folder tree repeated a folder');
        const folderSpaceId =
          child.spaceId ??
          (
            await auth.api.json(
              `/folders/${encodeURIComponent(child.id)}`,
              folderSchema,
              'confluence folder',
            )
          ).spaceId;
        if (folderSpaceId === undefined)
          throw new Error('confluence folder did not return its spaceId');
        if (folderSpaceId !== rootScope)
          throw new Error('confluence page subtree crossed into another space');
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
        () => fetchPage(auth, child.id, true),
      );
      if (!detail) continue;
      if (spaceScopeOf(detail, auth.isDc) !== rootScope)
        throw new Error('confluence page subtree crossed into another space');
      details.push(detail);
      pending.push({ id: detail.id, isFolder: false });
    }
  }
  return details;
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
  const pageTitle = `${sanitizeSegment(page.title, page.id)}.html`;
  const pageStem = uniquePath(
    `${sanitizeSegment(spaceName, 'space')}/${sanitizeSegment(page.title, page.id)}`,
    usedStems,
    page.id,
  );
  await guardSourceItem(failures, externalId, pageTitle, signal, async () => {
    const html = page.body?.view?.value;
    if (html === undefined)
      throw errItem('confluence page did not return a rendered body.view', 'fetch_failed', true);
    const version = page.version?.number;
    items.push({
      externalId,
      title: pageTitle,
      path: `${pageStem}.html`,
      sourceUrl: humanUrl(page._links?.webui, auth.site),
      content: '',
      bytes: Buffer.from(html, 'utf8'),
      mimeType: 'text/html',
      ...(version === undefined ? {} : { revision: String(version) }),
    });
  });

  await guardSourceItem(failures, externalId, pageTitle, signal, async () => {
    const suffix = auth.isDc
      ? `/content/${encodeURIComponent(page.id)}/child/attachment?start=0&limit=${DC_PAGE_SIZE}&expand=version,metadata,_links.download`
      : `/pages/${encodeURIComponent(page.id)}/attachments?limit=${CLOUD_PAGE_SIZE}`;
    for (const attachment of await collectList(
      auth,
      suffix,
      attachmentListSchema,
      'confluence attachments',
    )) {
      const attId = `confluence:attachment:${attachment.id}`;
      const mime = mimeOf(
        attachment.title ?? '',
        auth.isDc ? attachment.metadata?.mediaType : attachment.mediaType,
      );
      const clean = sanitizeSegment(attachment.title ?? '', `attachment-${attachment.id}`);
      const ext = extensionWithDot(clean) ? '' : (extensionForMime(mime) ?? '');
      const title = ext ? `${clean}.${ext}` : clean;
      if (!mime) {
        failures.push({
          externalId: attId,
          title,
          code: 'unsupported_type',
          message: `unsupported attachment type ${extensionWithDot(title) || '(none)'}`,
          retryable: false,
        });
        continue;
      }
      await guardSourceItem(failures, attId, title, signal, async () => {
        const restBase = `${auth.apiRoot.origin}${trimSlash(auth.apiRoot.pathname).replace(/\/api\/v2$/, '')}`;
        const url = auth.isDc
          ? (() => {
              if (!attachment._links?.download)
                throw errItem('confluence attachment has no download link', 'fetch_failed', true);
              return assertContextUrl(
                new URL(attachment._links.download, auth.site),
                auth.site,
                'confluence attachment download',
                true,
              );
            })()
          : `${restBase}/rest/api/content/${encodeURIComponent(page.id)}/child/attachment/${encodeURIComponent(attachment.id)}/download`;
        const { bytes } = await downloadValidatedBinary({
          url,
          fetchOptions: auth.api.opts({
            headers: { authorization: auth.authorization },
            authFailure: 'item',
          }),
          label: 'confluence attachment',
          emptyError: errItem('confluence attachment downloaded 0 bytes', 'fetch_failed', true),
          expectedSize: attachment.fileSize,
          sizeMismatchError: (actual, expected) =>
            errItem(
              `confluence attachment downloaded ${actual} bytes, declared ${expected}`,
              'fetch_failed',
              true,
            ),
        });
        const version = attachment.version?.number;
        items.push({
          externalId: attId,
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
  });
}

export async function readConfluence(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseInitialCursor(cursor);
  const auth = await authenticateConfluence(config, signal);
  signal?.throwIfAborted();
  const items: SourceItem[] = [];
  const failures: SourceFailure[] = [];
  const usedPaths = new Set<string>();
  const usedStems = new Set<string>();
  const resourceId = auth.settings.resourceId;

  if (auth.settings.rangeKind === 'confluence_space') {
    const space = await verifiedSpace(auth);
    const spaceKey = space.key?.trim();
    const spaceName = spaceKey || space.name?.trim() || resourceId;
    const expectedScope = auth.isDc ? spaceKey : resourceId;
    const listSuffix = auth.isDc
      ? `/space/${encodeURIComponent(spaceKey ?? '')}/content/page?start=0&limit=${DC_PAGE_SIZE}&expand=space,version`
      : `/spaces/${encodeURIComponent(resourceId)}/pages?status=current&depth=all&limit=${CLOUD_PAGE_SIZE}`;
    for (const page of await collectList(
      auth,
      listSuffix,
      pageListSchema,
      'confluence space pages',
    )) {
      signal?.throwIfAborted();
      if (!auth.isDc && page.spaceId !== undefined && page.spaceId !== resourceId) {
        throw new Error('confluence space listing crossed into another space');
      }
      const detail = await guardSourceItem(
        failures,
        `confluence:page:${page.id}`,
        page.title ?? page.id,
        signal,
        () => fetchPage(auth, page.id, true),
      );
      if (!detail) continue;
      const scope = spaceScopeOf(detail, auth.isDc);
      if (auth.isDc ? scope !== undefined && scope !== expectedScope : scope !== expectedScope) {
        throw new Error('confluence space listing crossed into another space');
      }
      await emitPage(auth, detail, spaceName, items, failures, usedPaths, usedStems, signal);
    }
  } else {
    const root = await fetchPage(auth, resourceId, true);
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
  const auth = await authenticateConfluence(config, signal);
  signal?.throwIfAborted();
  if (auth.settings.rangeKind === 'confluence_space') {
    await verifiedSpace(auth);
    return;
  }
  await fetchPage(auth, auth.settings.resourceId, false);
}
