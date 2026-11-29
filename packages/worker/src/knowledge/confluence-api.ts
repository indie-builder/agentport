import { z } from 'zod';
import { requireNonEmpty } from './source-connector-kit.js';
import {
  type FetchOptions,
  fetchChecked,
  fetchJson,
  SourceItemError as ItemError,
  parseJsonResponse,
  readBytesCapped,
  type SourceUrlOptions,
  sourceNetworkOptions,
  validateSourceUrl,
} from './source-http.js';
import { trimSlash } from './source-paths.js';
import type { SourceConfig } from './source-types.js';
import { paginateCursor } from './source-utils.js';

export const CLOUD_PAGE_SIZE = 250;
export const DC_PAGE_SIZE = 100;
const idField = z.union([z.string(), z.number()]).transform(String);

const settingsSchema = z.object({
  authMode: z.enum(['cloud_basic', 'cloud_scoped', 'dc_pat']),
  email: z.string().optional(),
  cloudId: z.string().optional(),
  rangeKind: z.enum(['confluence_space', 'confluence_page']),
  resourceId: z.string().trim().min(1),
  siteUrl: z.string().trim().optional(),
});

const spaceSchema = z.object({
  id: idField.optional(),
  key: z.string().optional(),
  name: z.string().optional(),
});

const pageSummarySchema = z.object({
  id: idField,
  title: z.string().optional(),
  status: z.string().optional(),
  spaceId: idField.optional(),
  space: spaceSchema.optional(),
  type: z.string().optional(),
  contentType: z.string().optional(),
});

const pageDetailSchema = pageSummarySchema.extend({
  title: z.string(),
  version: z.object({ number: z.number().optional() }).optional(),
  body: z.object({ view: z.object({ value: z.string() }).optional() }).optional(),
  _links: z.object({ webui: z.string().optional() }).optional(),
});

const folderSchema = z.object({
  id: idField,
  spaceId: idField.optional(),
});

const attachmentSchema = z.object({
  id: idField,
  title: z.string().optional(),
  mediaType: z.string().optional(),
  metadata: z.object({ mediaType: z.string().optional() }).optional(),
  fileSize: z.number().optional(),
  version: z.object({ number: z.number().optional() }).optional(),
  _links: z.object({ download: z.string().optional(), webui: z.string().optional() }).optional(),
});

const listSchemaOf = <T extends z.ZodTypeAny>(item: T) =>
  z.object({
    results: z.array(item),
    _links: z.object({ next: z.string().optional() }).optional(),
  });

const spaceListSchema = listSchemaOf(spaceSchema);
export const pageListSchema = listSchemaOf(pageSummarySchema);
export const attachmentListSchema = listSchemaOf(attachmentSchema);

export type PageSummary = z.infer<typeof pageSummarySchema>;
export type PageDetail = z.infer<typeof pageDetailSchema>;
export type RawAttachment = z.infer<typeof attachmentSchema>;
export type ConfluenceAuth = {
  settings: z.infer<typeof settingsSchema>;
  isDc: boolean;
  site: URL;
  apiRoot: URL;
  apiOrigin: string;
  authorization: string;
  network: Pick<SourceUrlOptions, 'allowLoopback' | 'trustedHosts' | 'nodeEnv'>;
};

export async function authenticateConfluence(config: SourceConfig): Promise<ConfluenceAuth> {
  const settings = settingsSchema.parse(config.settings);
  const network = sourceNetworkOptions(config);
  const site = new URL(await validateSourceUrl(settings.siteUrl || config.url, network));
  if (site.search || site.hash) {
    throw new Error('confluence site URL must not contain a query or fragment');
  }
  const siteBase = `${site.origin}${trimSlash(site.pathname)}`;
  const isDc = settings.authMode === 'dc_pat';
  let apiRoot: URL;
  if (settings.authMode === 'cloud_scoped') {
    const cloudId = requireNonEmpty(
      settings.cloudId,
      'confluence cloudId is required for scoped tokens',
    );
    apiRoot = new URL(
      `https://api.atlassian.com/ex/confluence/${encodeURIComponent(cloudId)}/wiki/api/v2`,
    );
  } else if (isDc) {
    apiRoot = new URL(`${siteBase}/rest/api`);
  } else {
    const restBase = site.pathname.replace(/\/+$/, '').endsWith('/wiki')
      ? siteBase
      : `${siteBase}/wiki`;
    apiRoot = new URL(`${restBase}/api/v2`);
  }

  let authorization: string;
  if (isDc) {
    authorization = `Bearer ${requireNonEmpty(config.credentials.pat, 'confluence credentials.pat is required')}`;
  } else {
    const email = requireNonEmpty(settings.email, 'confluence email is required for Cloud tokens');
    const token = requireNonEmpty(
      config.credentials.apiToken,
      'confluence credentials.apiToken is required',
    );
    authorization = `Basic ${Buffer.from(`${email}:${token}`, 'utf8').toString('base64')}`;
  }

  return {
    settings,
    isDc,
    site: new URL(siteBase),
    apiRoot,
    apiOrigin: apiRoot.origin,
    authorization,
    network,
  };
}

export function confluenceFetchOpts(
  auth: ConfluenceAuth,
  signal: AbortSignal | undefined,
  mode: 'json' | 'download' = 'json',
): FetchOptions {
  return {
    headers:
      mode === 'json'
        ? { authorization: auth.authorization, accept: 'application/json' }
        : { authorization: auth.authorization },
    authOrigin: auth.apiOrigin,
    ...(mode === 'download' ? { authFailure: 'item' as const } : {}),
    ...auth.network,
    ...(signal === undefined ? {} : { signal }),
  };
}

function confluenceApiUrl(auth: ConfluenceAuth, suffix: string): string {
  return `${auth.apiRoot.href}${suffix}`;
}

function checkedNextUrl(link: string, auth: ConfluenceAuth, label: string): string {
  const url = new URL(link, auth.apiRoot);
  if (url.origin !== auth.apiOrigin) throw new Error(`${label} pagination left the API origin`);
  if (url.username || url.password) throw new Error(`${label} pagination URL contains credentials`);
  const prefix = trimSlash(auth.apiRoot.pathname);
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
    throw new Error(`${label} pagination left the API context path`);
  }
  return url.href;
}

/** Data Center `_links.next` is application-relative to the deployment context. */
function resolveProviderLink(link: string, auth: ConfluenceAuth): URL {
  if (auth.isDc && link.startsWith('/') && !link.startsWith('//')) {
    const context = trimSlash(auth.site.pathname);
    if (context !== '' && link.startsWith(`${context}/`)) {
      return new URL(link, auth.site.origin);
    }
    return new URL(`${auth.site.origin}${context}${link}`);
  }
  return new URL(link, auth.apiRoot);
}

function nextPageUrl(link: string, base: URL, auth: ConfluenceAuth, label: string): string {
  if (link.trim() === '') throw new Error(`${label} returned an empty next link`);
  const url = new URL(checkedNextUrl(resolveProviderLink(link, auth).href, auth, label));
  if (url.pathname !== base.pathname) {
    throw new Error(`${label} pagination used an unexpected endpoint`);
  }
  const cursor = url.searchParams.get('cursor');
  if (cursor === null) return url.href;
  const rebuilt = new URL(base.href);
  rebuilt.searchParams.delete('cursor');
  rebuilt.searchParams.set('cursor', cursor);
  return rebuilt.href;
}

function nextFromLinkHeader(headers: Headers): string | undefined {
  const value = headers.get('link');
  if (!value) return undefined;
  for (const part of value.split(/,(?=\s*<)/)) {
    const match = /^\s*<([^>]*)>\s*;(.*)$/.exec(part);
    if (!match) continue;
    const rel = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|([^;,\s]+))/i.exec(match[2] ?? '');
    if ((rel?.[1] ?? rel?.[2])?.split(/\s+/).includes('next')) return match[1];
  }
  return undefined;
}

export async function collectConfluenceList<T>(
  auth: ConfluenceAuth,
  suffix: string,
  schema: z.ZodType<{ results: T[]; _links?: { next?: string | undefined } | undefined }>,
  label: string,
  signal: AbortSignal | undefined,
  useLinkHeader = !auth.isDc,
): Promise<T[]> {
  const base = new URL(checkedNextUrl(confluenceApiUrl(auth, suffix), auth, label));
  return paginateCursor<T>({
    label,
    cursorName: 'page',
    initialCursor: base.href,
    fetchPage: async (url) => {
      let data: { results: T[]; _links?: { next?: string | undefined } | undefined };
      let headerNext: string | undefined;
      if (useLinkHeader) {
        const response = await fetchChecked(url, confluenceFetchOpts(auth, signal));
        const text = new TextDecoder().decode(await readBytesCapped(response, label));
        data = parseJsonResponse(text, schema, label);
        headerNext = nextFromLinkHeader(response.headers);
      } else {
        data = await fetchJson(url, schema, confluenceFetchOpts(auth, signal), label);
      }
      const rawNext = data._links?.next ?? headerNext;
      const next = rawNext === undefined ? undefined : nextPageUrl(rawNext, base, auth, label);
      if (next !== undefined && data.results.length === 0) {
        throw new Error(`${label} returned an empty page before the end`);
      }
      return next === undefined
        ? { items: data.results, hasMore: false }
        : { items: data.results, next, hasMore: true };
    },
  });
}

export function dcDownloadUrl(auth: ConfluenceAuth, link: string | undefined): string {
  if (!link)
    throw new ItemError('confluence attachment has no download link', 'fetch_failed', true);
  const url = new URL(link, auth.site);
  if (url.origin !== auth.site.origin) {
    throw new ItemError(
      'confluence attachment download left the site origin',
      'fetch_failed',
      false,
    );
  }
  if (url.username || url.password) {
    throw new ItemError(
      'confluence attachment download contains credentials',
      'fetch_failed',
      false,
    );
  }
  const context = trimSlash(auth.site.pathname);
  if (context !== '' && url.pathname !== context && !url.pathname.startsWith(`${context}/`)) {
    throw new ItemError(
      'confluence attachment download left the site context',
      'fetch_failed',
      false,
    );
  }
  return url.href;
}

export async function verifiedConfluenceSpace(
  auth: ConfluenceAuth,
  signal: AbortSignal | undefined,
) {
  const resourceId = auth.settings.resourceId;
  let space: z.infer<typeof spaceSchema>;
  if (!auth.isDc) {
    space = await fetchJson(
      confluenceApiUrl(auth, `/spaces/${encodeURIComponent(resourceId)}`),
      spaceSchema,
      confluenceFetchOpts(auth, signal),
      'confluence space',
    );
  } else {
    // The DC space endpoint is keyed by space key, while external ranges carry the numeric space ID.
    const listed = await collectConfluenceList(
      auth,
      `/space?start=0&limit=${DC_PAGE_SIZE}`,
      spaceListSchema,
      'confluence spaces',
      signal,
      false,
    );
    const key = listed.find((entry) => entry.id === resourceId)?.key?.trim();
    if (!key) throw new Error(`confluence space ${resourceId} was not found in the space list`);
    space = await fetchJson(
      confluenceApiUrl(auth, `/space/${encodeURIComponent(key)}`),
      spaceSchema,
      confluenceFetchOpts(auth, signal),
      'confluence space',
    );
    if (space.id !== resourceId || space.key !== key) {
      throw new Error(`confluence space ${resourceId} did not match its space metadata`);
    }
  }
  if (space.id !== undefined && space.id !== resourceId) {
    throw new Error(`confluence space ${resourceId} returned metadata for ${space.id}`);
  }
  if (auth.isDc && !space.key?.trim()) {
    throw new Error('confluence space metadata did not return a space key');
  }
  return space;
}

export function fetchConfluencePage(
  auth: ConfluenceAuth,
  id: string,
  withBody: boolean,
  signal: AbortSignal | undefined,
): Promise<PageDetail> {
  const suffix = auth.isDc
    ? `/content/${encodeURIComponent(id)}?expand=${withBody ? 'body.view,version,space' : 'version,space'}`
    : `/pages/${encodeURIComponent(id)}${withBody ? '?body-format=view' : ''}`;
  return fetchJson(
    confluenceApiUrl(auth, suffix),
    pageDetailSchema,
    confluenceFetchOpts(auth, signal),
    'confluence page',
  );
}

export function fetchConfluenceFolderSpaceId(
  auth: ConfluenceAuth,
  id: string,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  return fetchJson(
    confluenceApiUrl(auth, `/folders/${encodeURIComponent(id)}`),
    folderSchema,
    confluenceFetchOpts(auth, signal),
    'confluence folder',
  ).then((folder) => folder.spaceId);
}
