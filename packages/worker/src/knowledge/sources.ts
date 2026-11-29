import { sha256Hex } from '@agentport/core';
import { parseFeed, parseJsonFeed } from 'feedsmith';
import { z } from 'zod';
import { probeConfluence, readConfluence } from './source-confluence.js';
import {
  BINARY_MIME_BY_EXTENSION,
  createHtmlToMarkdown,
  createOriginClient,
  encodePathSegments,
  extensionWithDot,
  failureOf,
  fetchBytes,
  fetchChecked,
  fetchText,
  guardSourceItem,
  isAbort,
  MIME_BY_EXTENSION,
  optBool,
  optString,
  paginateCursor,
  parseCursor,
  type parseInitialCursor,
  readCapped,
  requireNonEmpty,
  type SourceConfig,
  type SourceFailure,
  type SourceItem,
  type SourceSnapshot,
  signalOption,
  snapshotOf,
  sourceCursorSchema,
  sourceNetworkOptions,
  textContentType,
  validateSourceUrl,
} from './source-connector-kit.js';
import { probeDingtalk, readDingtalk } from './source-dingtalk.js';
import { probeFeishu, readFeishu } from './source-feishu.js';
import { probeIma, readIma } from './source-ima.js';
import { probeNextcloud, readNextcloud } from './source-nextcloud.js';
import { probeNotion, readNotion } from './source-notion.js';
import { sanitizeSegment, uniquePath } from './source-paths.js';
import { probeSeafile, readSeafile } from './source-seafile.js';
import { probeYuque, readYuque } from './source-yuque.js';

export { SourceAuthError } from './source-connector-kit.js';

type FeedEntry = { id: string; title: string; link: string; html: string; summary: string };
const htmlToMarkdown = createHtmlToMarkdown();
const rssCursorSchema = z.object({
  version: z.literal(1),
  initial: z.boolean(),
  itemHashes: z.record(z.string(), z.string()),
});

const mapFeedItems = <T>(raw: readonly T[] | undefined, map: (item: T) => FeedEntry): FeedEntry[] =>
  (raw ?? []).flatMap((item) => {
    const entry = map(item);
    return entry.id ? [entry] : [];
  });

function feedEntries(source: string): { feedTitle: string; entries: FeedEntry[] } {
  const parsed = source.trimStart().startsWith('{')
    ? { format: 'json' as const, feed: parseJsonFeed(source) }
    : parseFeed(source);
  if (parsed.format === 'json') {
    return {
      feedTitle: parsed.feed.title ?? '',
      entries: mapFeedItems(parsed.feed.items, (item) => {
        const link = item.url ?? item.external_url ?? '';
        return {
          id: String(item.id ?? '') || link || item.title || '',
          title: item.title ?? '',
          link,
          html: item.content_html ?? item.content_text ?? '',
          summary: item.summary ?? '',
        };
      }),
    };
  }
  if (parsed.format === 'atom') {
    return {
      feedTitle: parsed.feed.title?.value ?? '',
      entries: mapFeedItems(parsed.feed.entries, (entry) => ({
        id: entry.id || entry.title?.value || '',
        title: entry.title?.value ?? '',
        link: entry.links?.find((l) => l.rel === undefined || l.rel === 'alternate')?.href ?? '',
        html: entry.content?.value ?? '',
        summary: entry.summary?.value ?? '',
      })),
    };
  }
  return {
    feedTitle: parsed.feed.title ?? '',
    entries: mapFeedItems(parsed.feed.items, (item) => {
      const link = item.link ?? '';
      // RDF has no guid; its id falls back to the link, so an empty link still skips the item.
      return {
        id: ('guid' in item ? item.guid?.value : undefined) ?? link,
        title: item.title ?? '',
        link,
        html: item.content?.encoded || item.description || '',
        summary: item.description ?? '',
      };
    }),
  };
}

async function fetchFeedSource(config: SourceConfig, signal: AbortSignal | undefined) {
  const origins = sourceNetworkOptions(config);
  const feedUrl = await validateSourceUrl(config.url, origins);
  const headers = Object.fromEntries(
    Object.entries(config.credentials).filter(([name]) => name.trim() !== ''),
  );
  const response = await fetchChecked(feedUrl.href, {
    headers,
    authOrigin: feedUrl.origin,
    ...origins,
    ...signalOption(signal),
  });
  return { feedUrl, origins, ...feedEntries(await readCapped(response, 'feed')) };
}

async function readRss(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  signal?.throwIfAborted();
  const previous = parseCursor('rss', rssCursorSchema, cursor);
  const { feedUrl, origins, feedTitle, entries } = await fetchFeedSource(config, signal);
  const feedDir = sanitizeSegment(feedTitle, 'feed');
  const usedPaths = new Set<string>();
  const items: SourceItem[] = [];
  const itemHashes: Record<string, string> = {};

  for (const entry of entries) {
    signal?.throwIfAborted();
    const title = entry.title.trim() || 'untitled';
    const externalId = `${feedUrl.href}:${entry.id}`;
    let body = '';
    let completeness: 'full' | 'summary' = 'summary';
    if (entry.link) {
      try {
        const page = await fetchChecked(entry.link, { ...origins, ...signalOption(signal) });
        const pageType = page.headers.get('content-type');
        if (pageType === null || textContentType(pageType)) {
          const html = await readCapped(page, 'article');
          const section =
            /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html)?.[1] ??
            /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html)?.[1] ??
            html;
          const markdown = htmlToMarkdown(section);
          if (!markdown) throw new Error('article page had no readable text');
          body = markdown;
          completeness = 'full';
        } else await page.body?.cancel();
      } catch (err) {
        if (isAbort(err, signal)) throw err;
      }
    }
    if (!body) body = htmlToMarkdown(entry.html) || htmlToMarkdown(entry.summary) || entry.summary;
    itemHashes[externalId] = sha256Hex(`${title}\u0000${body}`).slice(0, 16);
    items.push({
      externalId,
      title,
      path: uniquePath(`${feedDir}/${sanitizeSegment(title, 'untitled')}.md`, usedPaths, entry.id),
      sourceUrl: entry.link || feedUrl.href,
      content: body,
      mimeType: 'text/markdown',
      completeness,
    });
  }
  // A feed only exposes a recent window, so its absence never proves deletion.
  return {
    items,
    cursor: { version: 1, initial: previous === undefined, itemHashes },
    complete: false,
  };
}

const gitConfigSchema = z.object({
  project: z.union([z.string(), z.number()]).transform(String),
  ref: optString,
  paths: z.array(z.string()).optional(),
});
const gitlabProjectSchema = z.object({
  id: z.union([z.string(), z.number()]),
  default_branch: optString,
  web_url: optString,
});
const gitlabTreeEntrySchema = z.object({ path: z.string(), type: z.string() });
const GITHUB_DEFAULT_API_BASE = 'https://api.github.com';
const githubRepoSchema = z.object({
  id: z.union([z.string(), z.number()]),
  default_branch: optString,
  html_url: optString,
});
const githubTreeSchema = z.object({
  // `120000` marks a symlink; its blob body is a target path, not file content.
  tree: z.array(z.object({ path: z.string(), type: z.string(), sha: z.string(), mode: optString })),
  truncated: optBool,
});

function parseRepoInputs(
  provider: 'gitlab' | 'github',
  config: SourceConfig,
  validatePaths: boolean,
) {
  const settings = gitConfigSchema.parse(config.settings);
  const token = requireNonEmpty(
    config.credentials.token,
    `${provider} credentials.token is required`,
  );
  const paths = settings.paths ?? [];
  if (validatePaths) {
    for (const selected of paths) {
      if (selected.startsWith('/') || selected.includes('..'))
        throw new Error(`${provider} path is not a repository-relative path: ${selected}`);
    }
  }
  return { settings, token, paths, origins: sourceNetworkOptions(config) };
}

function parseGithubProject(value: string): string {
  const project = value.trim();
  const [owner, repoName, ...rest] = project.split('/');
  if (
    rest.length > 0 ||
    !/^[A-Za-z0-9-]+$/.test(owner ?? '') ||
    !/^[A-Za-z0-9._-]+$/.test(repoName ?? '') ||
    repoName === '.' ||
    repoName === '..'
  ) {
    throw new Error(`github project must be owner/repo: ${project}`);
  }
  return project;
}

const inScope = (file: string, roots: string[]) =>
  roots.length === 0 ||
  roots.some((root) => file === root || file.startsWith(`${root.replace(/\/+$/, '')}/`));

async function emitGitBlobs(input: {
  entries: readonly {
    path: string;
    externalId: string;
    sourceUrl: string;
    fetchUrl: string;
    fetchOpts: Parameters<typeof fetchText>[1];
    label: string;
  }[];
  paths: string[];
  previous: ReturnType<typeof parseInitialCursor>;
  signal: AbortSignal | undefined;
}): Promise<SourceSnapshot> {
  const usedPaths = new Set<string>();
  const items: SourceItem[] = [];
  const failures: SourceFailure[] = [];
  for (const entry of input.entries) {
    if (!inScope(entry.path, input.paths)) continue;
    const title = entry.path.slice(entry.path.lastIndexOf('/') + 1);
    const ext = extensionWithDot(entry.path);
    const textMime = MIME_BY_EXTENSION[ext];
    const binaryMime = textMime ? undefined : BINARY_MIME_BY_EXTENSION[ext];
    if (!textMime && !binaryMime) {
      failures.push(
        failureOf(
          entry.externalId,
          title,
          new Error(`unsupported file type ${ext || '(none)'}`),
          false,
        ),
      );
      continue;
    }
    await guardSourceItem(failures, entry.externalId, title, input.signal, async () => {
      const content = textMime
        ? (await fetchText(entry.fetchUrl, entry.fetchOpts, entry.label)) || `# ${entry.path}\n`
        : '';
      const bytes = textMime
        ? undefined
        : await fetchBytes(entry.fetchUrl, entry.fetchOpts, entry.label);
      items.push({
        externalId: entry.externalId,
        title,
        path: uniquePath(entry.path, usedPaths, entry.path),
        sourceUrl: entry.sourceUrl,
        content,
        ...(bytes ? { bytes } : {}),
        mimeType: textMime ?? binaryMime ?? 'application/octet-stream',
      });
    });
  }
  return snapshotOf(items, failures, input.previous);
}

async function setupGitlab(
  config: SourceConfig,
  signal: AbortSignal | undefined,
  validatePaths: boolean,
) {
  const { settings, token, paths, origins } = parseRepoInputs('gitlab', config, validatePaths);
  const base = new URL(await validateSourceUrl(config.url, origins));
  const apiBase = /\/api\/v4\/?$/.test(base.pathname)
    ? base.href.replace(/\/$/, '')
    : `${base.href.replace(/\/$/, '')}/api/v4`;
  const api = createOriginClient(apiBase, { 'private-token': token }, origins, signal);
  const project = await api.json(
    `/projects/${encodeURIComponent(settings.project)}`,
    gitlabProjectSchema,
    'gitlab project',
  );
  const ref = settings.ref?.trim() || project.default_branch;
  if (!ref) throw new Error('gitlab project has no default branch; set settings.ref');
  return {
    base,
    projectId: String(project.id),
    ref,
    paths,
    webUrl: project.web_url ?? `${base.origin}/${settings.project}`,
    api,
  };
}

async function readGitlab(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseCursor('gitlab', sourceCursorSchema, cursor);
  const ctx = await setupGitlab(config, signal, true);
  const treeEntries = await paginateCursor<z.infer<typeof gitlabTreeEntrySchema>, number>({
    label: 'gitlab tree',
    cursorName: 'page',
    initialCursor: 1,
    fetchPage: async (page) => {
      const response = await ctx.api.fetch(
        `/projects/${encodeURIComponent(ctx.projectId)}/repository/tree?ref=${encodeURIComponent(ctx.ref)}&recursive=true&per_page=100&page=${page}`,
      );
      const parsed = z
        .array(gitlabTreeEntrySchema)
        .safeParse(JSON.parse(await readCapped(response, 'gitlab tree')));
      if (!parsed.success)
        throw new Error('gitlab tree response does not match the expected schema');
      const next = Number(response.headers.get('x-next-page') ?? '');
      if (!next) return { items: parsed.data, hasMore: false };
      if (next <= page)
        throw new Error(`gitlab pagination did not advance (page ${page} -> ${next})`);
      return { items: parsed.data, next, hasMore: true };
    },
  });
  const baseHref = ctx.base.href.replace(/\/$/, '');
  const fetchOpts = ctx.api.opts();
  return emitGitBlobs({
    entries: treeEntries
      .filter((entry) => entry.type === 'blob')
      .map((entry) => ({
        path: entry.path,
        externalId: `gitlab:${baseHref}:${ctx.projectId}:${ctx.ref}:${entry.path}`,
        sourceUrl: `${ctx.webUrl}/-/blob/${ctx.ref}/${entry.path}`,
        fetchUrl: `${ctx.api.base}/projects/${encodeURIComponent(ctx.projectId)}/repository/files/${encodeURIComponent(entry.path)}/raw?ref=${encodeURIComponent(ctx.ref)}`,
        fetchOpts,
        label: 'gitlab file',
      })),
    paths: ctx.paths,
    previous,
    signal,
  });
}

async function setupGithub(
  config: SourceConfig,
  signal: AbortSignal | undefined,
  validatePaths: boolean,
) {
  const { settings, token, paths, origins } = parseRepoInputs('github', config, validatePaths);
  const project = parseGithubProject(settings.project);
  const base = new URL(
    await validateSourceUrl(config.url.trim() || GITHUB_DEFAULT_API_BASE, origins),
  );
  const api = createOriginClient(
    base.href,
    {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
    },
    origins,
    signal,
  );
  const repo = await api.json(`/repos/${project}`, githubRepoSchema, 'github repository');
  const ref = settings.ref?.trim() || repo.default_branch;
  if (!ref) throw new Error('github repository has no default branch; set settings.ref');
  const tree = await api.json(
    `/repos/${project}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    githubTreeSchema,
    'github tree',
  );
  // GitHub recursive tree 在 100,000 条处截断；截断时不能假装枚举完整。
  if (tree.truncated === true)
    throw new Error('仓库树超过 100,000 条，无法完整枚举；请缩小仓库范围');
  return {
    project,
    repoId: String(repo.id),
    ref,
    paths,
    htmlUrl: (repo.html_url ?? `${base.origin}/${project}`).replace(/\/$/, ''),
    tree: tree.tree,
    api,
  };
}

async function readGithub(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseCursor('github', sourceCursorSchema, cursor);
  const ctx = await setupGithub(config, signal, true);
  const fetchOpts = ctx.api.opts({ headers: { accept: 'application/vnd.github.raw+json' } });
  return emitGitBlobs({
    entries: ctx.tree
      .filter((entry) => entry.type === 'blob' && entry.mode !== '120000')
      .map((entry) => ({
        path: entry.path,
        externalId: `github:${ctx.api.base}:${ctx.repoId}:${ctx.ref}:${entry.path}`,
        sourceUrl: `${ctx.htmlUrl}/blob/${encodePathSegments(ctx.ref)}/${encodePathSegments(entry.path)}`,
        fetchUrl: `${ctx.api.base}/repos/${ctx.project}/git/blobs/${encodeURIComponent(entry.sha)}`,
        fetchOpts,
        label: 'github file',
      })),
    paths: ctx.paths,
    previous,
    signal,
  });
}

type SourceHandler = {
  read: (
    config: SourceConfig,
    cursor: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
  ) => Promise<SourceSnapshot>;
  probe: (config: SourceConfig, signal: AbortSignal | undefined) => Promise<void>;
};

const SOURCE_HANDLERS: Record<SourceConfig['type'], SourceHandler> = {
  rss: {
    read: readRss,
    probe: async (config, signal) => void (await fetchFeedSource(config, signal)),
  },
  gitlab: {
    read: readGitlab,
    probe: async (config, signal) => {
      const ctx = await setupGitlab(config, signal, false);
      await ctx.api.fetch(
        `/projects/${encodeURIComponent(ctx.projectId)}/repository/tree?ref=${encodeURIComponent(ctx.ref)}&recursive=true&per_page=1&page=1`,
      );
    },
  },
  github: {
    read: readGithub,
    probe: async (config, signal) => void (await setupGithub(config, signal, false)),
  },
  feishu: { read: readFeishu, probe: probeFeishu },
  notion: { read: readNotion, probe: probeNotion },
  confluence: { read: readConfluence, probe: probeConfluence },
  yuque: { read: readYuque, probe: probeYuque },
  dingtalk: { read: readDingtalk, probe: probeDingtalk },
  ima: { read: readIma, probe: probeIma },
  seafile: { read: readSeafile, probe: probeSeafile },
  nextcloud: { read: readNextcloud, probe: probeNextcloud },
};

const getHandler = (type: SourceConfig['type']): SourceHandler => {
  const handler = SOURCE_HANDLERS[type];
  if (!handler) throw new Error(`unsupported source type: ${String(type)}`);
  return handler;
};

export const probeSource = (config: SourceConfig, signal?: AbortSignal): Promise<void> =>
  getHandler(config.type).probe(config, signal);
export const readSource = (
  config: SourceConfig,
  cursor?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<SourceSnapshot> => getHandler(config.type).read(config, cursor, signal);
