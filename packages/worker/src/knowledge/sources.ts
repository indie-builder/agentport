import { z } from 'zod';
import { probeConfluence, readConfluence } from './source-confluence.js';
import { guardSourceItem, requireNonEmpty } from './source-connector-kit.js';
import { probeDingtalk, readDingtalk } from './source-dingtalk.js';
import { probeFeishu, readFeishu } from './source-feishu.js';
import { BINARY_MIME_BY_EXTENSION, extensionWithDot, MIME_BY_EXTENSION } from './source-formats.js';
import {
  type FetchOptions,
  fetchBytes,
  fetchChecked,
  fetchJson,
  fetchText,
  readCapped,
  sourceNetworkOptions,
  validateSourceUrl,
} from './source-http.js';
import { probeIma, readIma } from './source-ima.js';
import { probeNextcloud, readNextcloud } from './source-nextcloud.js';
import { probeNotion, readNotion } from './source-notion.js';
import { uniquePath } from './source-paths.js';
import { probeRss, readRss } from './source-rss.js';
import { probeSeafile, readSeafile } from './source-seafile.js';
import type { SourceConfig, SourceFailure, SourceItem, SourceSnapshot } from './source-types.js';
import {
  encodePathSegments,
  failureOf,
  paginateCursor,
  parseCursor,
  type parseInitialCursor,
  signalOption,
  snapshotOf,
  sourceCursorSchema,
} from './source-utils.js';
import { probeYuque, readYuque } from './source-yuque.js';

export { SourceAuthError } from './source-http.js';

const gitConfigSchema = z.object({
  project: z.union([z.string(), z.number()]).transform(String),
  ref: z.string().optional(),
  paths: z.array(z.string()).optional(),
});
const gitlabProjectSchema = z.object({
  id: z.union([z.string(), z.number()]),
  default_branch: z.string().optional(),
  web_url: z.string().optional(),
});
const gitlabTreeEntrySchema = z.object({ path: z.string(), type: z.string() });
const GITHUB_DEFAULT_API_BASE = 'https://api.github.com';
const githubRepoSchema = z.object({
  id: z.union([z.string(), z.number()]),
  default_branch: z.string().optional(),
  html_url: z.string().optional(),
});
const githubTreeSchema = z.object({
  tree: z.array(
    z.object({
      path: z.string(),
      type: z.string(),
      sha: z.string(),
      /** `120000` marks a symlink; its blob body is a target path, not file content. */
      mode: z.string().optional(),
    }),
  ),
  truncated: z.boolean().optional(),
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
      if (selected.startsWith('/') || selected.includes('..')) {
        throw new Error(`${provider} path is not a repository-relative path: ${selected}`);
      }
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

function inScope(file: string, roots: string[]): boolean {
  if (roots.length === 0) return true;
  return roots.some((root) => file === root || file.startsWith(`${root.replace(/\/+$/, '')}/`));
}

function repoBlobMimes(relative: string): { textMime: string } | { binaryMime: string } | null {
  const extension = extensionWithDot(relative);
  const textMime = MIME_BY_EXTENSION[extension];
  if (textMime) return { textMime };
  const binaryMime = BINARY_MIME_BY_EXTENSION[extension];
  return binaryMime ? { binaryMime } : null;
}

async function emitGitBlobs(input: {
  entries: readonly {
    path: string;
    externalId: string;
    sourceUrl: string;
    readText: () => Promise<string>;
    readBytes: () => Promise<Uint8Array>;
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
    const mimes = repoBlobMimes(entry.path);
    if (mimes === null) {
      failures.push(
        failureOf(
          entry.externalId,
          title,
          new Error(`unsupported file type ${extensionWithDot(entry.path) || '(none)'}`),
          false,
        ),
      );
      continue;
    }
    await guardSourceItem(failures, entry.externalId, title, input.signal, async () => {
      let content = '';
      let bytes: Uint8Array | undefined;
      if ('textMime' in mimes) {
        content = await entry.readText();
        if (content === '') content = `# ${entry.path}\n`;
      } else {
        bytes = await entry.readBytes();
      }
      items.push({
        externalId: entry.externalId,
        title,
        path: uniquePath(entry.path, usedPaths, entry.path),
        sourceUrl: entry.sourceUrl,
        content,
        ...(bytes ? { bytes } : {}),
        mimeType: 'textMime' in mimes ? mimes.textMime : mimes.binaryMime,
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
  const fetchOptions: FetchOptions = {
    headers: { 'private-token': token },
    authOrigin: base.origin,
    ...origins,
    ...signalOption(signal),
  };
  const project = await fetchJson(
    `${apiBase}/projects/${encodeURIComponent(settings.project)}`,
    gitlabProjectSchema,
    fetchOptions,
    'gitlab project',
  );
  const ref = settings.ref?.trim() || project.default_branch;
  if (!ref) throw new Error('gitlab project has no default branch; set settings.ref');
  return {
    base,
    apiBase,
    projectId: String(project.id),
    ref,
    paths,
    webUrl: project.web_url ?? `${base.origin}/${settings.project}`,
    fetchOptions,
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
      const response = await fetchChecked(
        `${ctx.apiBase}/projects/${encodeURIComponent(ctx.projectId)}/repository/tree?ref=${encodeURIComponent(ctx.ref)}&recursive=true&per_page=100&page=${page}`,
        ctx.fetchOptions,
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
  const entries = treeEntries
    .filter((entry) => entry.type === 'blob')
    .map((entry) => {
      const fileUrl = `${ctx.apiBase}/projects/${encodeURIComponent(ctx.projectId)}/repository/files/${encodeURIComponent(entry.path)}/raw?ref=${encodeURIComponent(ctx.ref)}`;
      return {
        path: entry.path,
        externalId: `gitlab:${baseHref}:${ctx.projectId}:${ctx.ref}:${entry.path}`,
        sourceUrl: `${ctx.webUrl}/-/blob/${ctx.ref}/${entry.path}`,
        readText: () => fetchText(fileUrl, ctx.fetchOptions, 'gitlab file'),
        readBytes: () => fetchBytes(fileUrl, ctx.fetchOptions, 'gitlab file'),
      };
    });
  return emitGitBlobs({ entries, paths: ctx.paths, previous, signal });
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
  const apiBase = base.href.replace(/\/$/, '');
  const fetchOptions = (accept = 'application/vnd.github+json'): FetchOptions => ({
    headers: { authorization: `Bearer ${token}`, accept, 'x-github-api-version': '2022-11-28' },
    authOrigin: base.origin,
    ...origins,
    ...signalOption(signal),
  });
  const repo = await fetchJson(
    `${apiBase}/repos/${project}`,
    githubRepoSchema,
    fetchOptions(),
    'github repository',
  );
  const ref = settings.ref?.trim() || repo.default_branch;
  if (!ref) throw new Error('github repository has no default branch; set settings.ref');
  const tree = await fetchJson(
    `${apiBase}/repos/${project}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    githubTreeSchema,
    fetchOptions(),
    'github tree',
  );
  // GitHub recursive tree 在 100,000 条处截断；截断时不能假装枚举完整。
  if (tree.truncated === true) {
    throw new Error('仓库树超过 100,000 条，无法完整枚举；请缩小仓库范围');
  }
  return {
    apiBase,
    project,
    repoId: String(repo.id),
    ref,
    paths,
    htmlUrl: (repo.html_url ?? `${base.origin}/${project}`).replace(/\/$/, ''),
    tree: tree.tree,
    fetchOptions,
  };
}

async function readGithub(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseCursor('github', sourceCursorSchema, cursor);
  const ctx = await setupGithub(config, signal, true);
  const rawOptions = ctx.fetchOptions('application/vnd.github.raw+json');
  const entries = ctx.tree
    .filter((entry) => entry.type === 'blob' && entry.mode !== '120000')
    .map((entry) => {
      const blobUrl = `${ctx.apiBase}/repos/${ctx.project}/git/blobs/${encodeURIComponent(entry.sha)}`;
      return {
        path: entry.path,
        externalId: `github:${ctx.apiBase}:${ctx.repoId}:${ctx.ref}:${entry.path}`,
        sourceUrl: `${ctx.htmlUrl}/blob/${encodePathSegments(ctx.ref)}/${encodePathSegments(entry.path)}`,
        readText: () => fetchText(blobUrl, rawOptions, 'github file'),
        readBytes: () => fetchBytes(blobUrl, rawOptions, 'github file'),
      };
    });
  return emitGitBlobs({ entries, paths: ctx.paths, previous, signal });
}

type SourceHandler = {
  read: (
    config: SourceConfig,
    cursor: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
  ) => Promise<SourceSnapshot>;
  probe: (config: SourceConfig, signal: AbortSignal | undefined) => Promise<void>;
};

const SOURCE_HANDLERS: Record<string, SourceHandler | undefined> = {
  rss: { read: readRss, probe: probeRss },
  gitlab: {
    read: readGitlab,
    probe: async (config, signal) => {
      const ctx = await setupGitlab(config, signal, false);
      await fetchChecked(
        `${ctx.apiBase}/projects/${encodeURIComponent(ctx.projectId)}/repository/tree?ref=${encodeURIComponent(ctx.ref)}&recursive=true&per_page=1&page=1`,
        ctx.fetchOptions,
      );
    },
  },
  github: {
    read: readGithub,
    probe: async (config, signal) => {
      await setupGithub(config, signal, false);
    },
  },
  feishu: { read: readFeishu, probe: probeFeishu },
  notion: { read: readNotion, probe: probeNotion },
  confluence: { read: readConfluence, probe: probeConfluence },
  yuque: { read: readYuque, probe: probeYuque },
  dingtalk: { read: readDingtalk, probe: probeDingtalk },
  ima: { read: readIma, probe: probeIma },
  seafile: { read: readSeafile, probe: probeSeafile },
  nextcloud: { read: readNextcloud, probe: probeNextcloud },
} satisfies Record<SourceConfig['type'], SourceHandler>;

export async function probeSource(config: SourceConfig, signal?: AbortSignal): Promise<void> {
  const handler = SOURCE_HANDLERS[config.type];
  if (handler === undefined) throw new Error(`unsupported source type: ${String(config.type)}`);
  return handler.probe(config, signal);
}

export async function readSource(
  config: SourceConfig,
  cursor?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<SourceSnapshot> {
  const handler = SOURCE_HANDLERS[config.type];
  if (handler === undefined) throw new Error(`unsupported source type: ${String(config.type)}`);
  return handler.read(config, cursor, signal);
}
