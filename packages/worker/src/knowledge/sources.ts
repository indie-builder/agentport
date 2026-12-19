import { sha256Hex } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { parseFeed, parseJsonFeed } from 'feedsmith';

import * as K from './connector-kit.js';
import { probeConfluence, readConfluence } from './source-confluence.js';
import { probeDingtalk, readDingtalk } from './source-dingtalk.js';
import { probeFeishu, readFeishu } from './source-feishu.js';
import { probeIma, readIma } from './source-ima.js';
import { probeNextcloud, readNextcloud } from './source-nextcloud.js';
import { probeNotion, readNotion } from './source-notion.js';
import { probeSeafile, readSeafile } from './source-seafile.js';
import { probeWecomDrive, readWecomDrive } from './source-wecom-drive.js';
import { probeYuque, readYuque } from './source-yuque.js';

const td = K.createTurndown(['script', 'style', 'noscript', 'iframe', 'form']);
const htmlToMd = (s: string) =>
  K.normMd(
    td
      .turndown(s)
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').trimEnd())
      .join('\n'),
  );
const mkEntry = (id: string, title: string, link: string, html: string, summary: string) =>
  id ? [{ id, title, link, html, summary }] : [];

function feedEntries(source: string) {
  const p = source.trimStart().startsWith('{')
    ? { format: 'json' as const, feed: parseJsonFeed(source) }
    : parseFeed(source);
  if (p.format === 'json')
    return {
      feedTitle: p.feed.title ?? '',
      entries: (p.feed.items ?? []).flatMap((i) => {
        const link = i.url ?? i.external_url ?? '';
        return mkEntry(
          String(i.id ?? '') || link || i.title || '',
          i.title ?? '',
          link,
          i.content_html ?? i.content_text ?? '',
          i.summary ?? '',
        );
      }),
    };
  if (p.format === 'atom')
    return {
      feedTitle: p.feed.title?.value ?? '',
      entries: (p.feed.entries ?? []).flatMap((e) => {
        const link = e.links?.find((l) => !l.rel || l.rel === 'alternate')?.href ?? '';
        return mkEntry(
          e.id || e.title?.value || '',
          e.title?.value ?? '',
          link,
          e.content?.value ?? '',
          e.summary?.value ?? '',
        );
      }),
    };
  return {
    feedTitle: p.feed.title ?? '',
    entries: (p.feed.items ?? []).flatMap((i) =>
      mkEntry(
        ('guid' in i ? i.guid?.value : undefined) ?? i.link ?? '',
        i.title ?? '',
        i.link ?? '',
        i.content?.encoded || i.description || '',
        i.description ?? '',
      ),
    ),
  };
}

async function fetchFeed(config: K.SourceConfig, signal?: AbortSignal) {
  const net = K.netOpts(config);
  const feedUrl = await K.validateSourceUrl(config.url, net);
  const headers = Object.fromEntries(Object.entries(config.credentials).filter(([k]) => k.trim() !== ''));
  const res = await K.fetchChecked(feedUrl.href, {
    headers,
    authOrigin: feedUrl.origin,
    ...net,
    ...K.signalOpt(signal),
  });
  return { net, feedUrl, ...feedEntries(await K.readCapped(res, 'feed')) };
}

async function readRss(
  { config, signal, col }: K.ReadCtx,
  cursor: Record<string, unknown> | undefined,
  prev: { version: 1; initial: boolean } | undefined,
) {
  signal?.throwIfAborted();
  if (prev && !isRecord(cursor?.itemHashes))
    throw new Error('invalid rss cursor; start from a cursor returned by readSource');
  const { net, feedUrl, feedTitle, entries } = await fetchFeed(config, signal);
  const feedDir = K.sanitizeSegment(feedTitle, 'feed');
  const itemHashes: Record<string, string> = {};

  await K.mapConcurrent(
    entries,
    async (e) => {
      const title = e.title.trim() || 'untitled';
      const extId = `${feedUrl.href}:${e.id}`;
      let body = '';
      let comp: 'full' | 'summary' = 'summary';
      if (e.link) {
        try {
          const page = await K.fetchChecked(e.link, { ...net, ...K.signalOpt(signal) });
          const pt = page.headers.get('content-type');
          if (pt === null || K.textContentType(pt)) {
            const html = await K.readCapped(page, 'article');
            const part =
              /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html)?.[1] ??
              /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html)?.[1] ??
              html;
            const md = htmlToMd(part);
            if (!md) throw new Error('article page had no readable text');
            [body, comp] = [md, 'full'];
          } else await page.body?.cancel();
        } catch (err) {
          if (K.isAbort(err, signal)) throw err;
        }
      }
      if (!body) body = htmlToMd(e.html) || htmlToMd(e.summary) || e.summary;
      itemHashes[extId] = sha256Hex(`${title}\u0000${body}`).slice(0, 16);
      const mdPath = col.uniquePath(`${feedDir}/${K.sanitizeSegment(title, 'untitled')}.md`, e.id);
      col.md(extId, title, mdPath, body, { url: e.link || feedUrl.href, comp });
    },
    signal,
    8,
  );
  return col.snapshot(prev, { itemHashes }, false);
}

function parseRepo(kind: 'gitlab' | 'github', config: K.SourceConfig) {
  const project = K.idStr(config.settings.project).trim();
  if (!project) throw new Error(`${kind} settings.project is required`);
  const token = K.reqVal(config.credentials.token, `${kind} credentials.token is required`);
  const paths = K.strArr(config.settings.paths);
  for (const p of paths)
    if (p.startsWith('/') || p.includes('..')) throw new Error(`${kind} path is not a repository-relative path: ${p}`);
  return { project, ref: K.optStr(config.settings.ref)?.trim(), paths, token, net: K.netOpts(config) };
}

const inScope = (f: string, roots: string[]) =>
  !roots.length || roots.some((r) => f === r || f.startsWith(`${K.trimSlash(r)}/`));

async function emitRepoBlob(
  col: K.SourceCollector,
  rel: string,
  id: string,
  url: string,
  readText: () => Promise<string>,
  readBytes: () => Promise<Uint8Array>,
) {
  const [title, ext] = [rel.slice(rel.lastIndexOf('/') + 1), K.extDot(rel)];
  const [textMime, binMime] = [K.REPO_TEXT_MIME[ext], K.REPO_TEXT_MIME[ext] ? undefined : K.BIN_MIME[ext]];
  if (!textMime && !binMime) return col.unsupported(id, title);
  await col.guard(id, title, undefined, async () => {
    const p = col.uniquePath(rel, rel);
    if (textMime) col.md(id, title, p, (await readText()) || `# ${rel}\n`, { url, mime: textMime });
    else col.bin(id, title, p, await readBytes(), binMime as string, { url });
  });
}

async function initGitlab(config: K.SourceConfig, signal?: AbortSignal) {
  const { project, ref: optRef, paths, token, net } = parseRepo('gitlab', config);
  const base = await K.validateSourceUrl(config.url, net);
  const clean = K.trimSlash(base.href);
  const api = /\/api\/v4\/?$/.test(base.pathname) ? clean : `${clean}/api/v4`;
  const http = K.createClient(api, { 'private-token': token }, net, signal);
  const info = await http.obj(`/projects/${K.enc(project)}`, 'gitlab project');
  const [projectId, ref] = [K.reqId(info.id, 'gitlab project'), optRef || K.optStr(info.default_branch)];
  if (!ref) throw new Error('gitlab project has no default branch; set settings.ref');
  return { clean, http, paths, projectId, ref, webUrl: K.optStr(info.web_url) ?? `${base.origin}/${project}` };
}

async function readGitlab({ config, signal, col }: K.ReadCtx) {
  const gl = await initGitlab(config, signal);
  const entries = await K.paginate(
    'gitlab tree',
    1,
    async (page) => {
      const q = K.qs({ ref: gl.ref, recursive: 'true', per_page: 100, page });
      const res = await gl.http.raw(`/projects/${K.enc(gl.projectId)}/repository/tree?${q}`);
      const items = K.asArr(await K.jsonRes(res, 'gitlab tree'), 'gitlab tree').map((x) =>
        K.reqObj(x, 'gitlab tree', ['path', 'type']),
      );
      const next = Number(res.headers.get('x-next-page') ?? '');
      if (!next) return { items, hasMore: false };
      if (next <= page) throw new Error(`gitlab pagination did not advance (page ${page} -> ${next})`);
      return { items, next, hasMore: true };
    },
    { cursorName: 'page' },
  );
  const blobs = entries.filter((e) => e.type === 'blob' && inScope(e.path, gl.paths));
  await K.mapConcurrent(
    blobs,
    async (e) => {
      const p = `/projects/${K.enc(gl.projectId)}/repository/files/${K.enc(e.path)}/raw?ref=${K.enc(gl.ref)}`;
      const id = `gitlab:${gl.clean}:${gl.projectId}:${gl.ref}:${e.path}`;
      await emitRepoBlob(
        col,
        e.path,
        id,
        `${gl.webUrl}/-/blob/${gl.ref}/${e.path}`,
        () => gl.http.text(p, 'gitlab file'),
        () => gl.http.bytes(p, 'gitlab file'),
      );
    },
    signal,
    10,
  );
}

async function initGithub(config: K.SourceConfig, signal?: AbortSignal) {
  const { project, ref: optRef, paths, token } = parseRepo('github', config);
  const [owner, name, ...rest] = project.split('/');
  if (
    rest.length ||
    !/^[A-Za-z0-9-]+$/.test(owner ?? '') ||
    !/^[A-Za-z0-9._-]+$/.test(name ?? '') ||
    /^\.\.?$/.test(name ?? '')
  )
    throw new Error(`github project must be owner/repo: ${project}`);
  const hdrs = (accept = 'application/vnd.github+json') => ({
    ...K.bearer(token),
    accept,
    'x-github-api-version': '2022-11-28',
  });
  const { base: apiBase, http } = await K.authClient(
    config.url.trim() || 'https://api.github.com',
    hdrs(),
    config,
    signal,
  );
  const repo = await http.obj(`/repos/${project}`, 'github repository');
  const [repoId, ref] = [K.reqId(repo.id, 'github repository'), optRef || K.optStr(repo.default_branch)];
  if (!ref) throw new Error('github repository has no default branch; set settings.ref');
  const rawTree = await http.obj(`/repos/${project}/git/trees/${K.enc(ref)}?recursive=1`, 'github tree');
  const nodes = K.asArr(rawTree.tree, 'github tree').map((n) => K.reqObj(n, 'github tree', ['path', 'type', 'sha']));
  const htmlUrl = K.trimSlash(K.optStr(repo.html_url) ?? `${new URL(apiBase).origin}/${project}`);
  return {
    apiBase,
    project,
    paths,
    ref,
    repoId,
    htmlUrl,
    truncated: K.optBool(rawTree.truncated) === true,
    nodes,
    http,
    hdrs,
  };
}

async function readGithub({ config, signal, col }: K.ReadCtx) {
  const gh = await initGithub(config, signal);
  if (gh.truncated) throw new Error('仓库树超过 100,000 条，无法完整枚举；请缩小仓库范围');
  const rawHdrs = { headers: gh.hdrs('application/vnd.github.raw+json') };
  const blobs = gh.nodes.filter((e) => e.type === 'blob' && e.mode !== '120000' && inScope(e.path, gh.paths));
  await K.mapConcurrent(
    blobs,
    async (e) => {
      const p = `/repos/${gh.project}/git/blobs/${K.enc(e.sha)}`;
      const url = `${gh.htmlUrl}/blob/${K.encodeSegments(gh.ref)}/${K.encodeSegments(e.path)}`;
      const id = `github:${gh.apiBase}:${gh.repoId}:${gh.ref}:${e.path}`;
      await emitRepoBlob(
        col,
        e.path,
        id,
        url,
        () => gh.http.text(p, 'github file', rawHdrs),
        () => gh.http.bytes(p, 'github file', rawHdrs),
      );
    },
    signal,
    10,
  );
}

type Handler = {
  read: (
    ctx: K.ReadCtx,
    cursor?: Record<string, unknown>,
    prev?: { version: 1; initial: boolean },
  ) => Promise<K.SourceSnapshot | void>;
  probe: (c: K.SourceConfig, s?: AbortSignal) => Promise<void>;
};

const HANDLERS: Record<K.SourceType, Handler> = {
  rss: {
    read: readRss,
    probe: async (c, s) => {
      await fetchFeed(c, s);
    },
  },
  gitlab: {
    read: readGitlab,
    probe: async (c, s) => {
      const gl = await initGitlab(c, s);
      const q = K.qs({ ref: gl.ref, recursive: 'true', per_page: 1, page: 1 });
      await gl.http.raw(`/projects/${K.enc(gl.projectId)}/repository/tree?${q}`);
    },
  },
  github: {
    read: readGithub,
    probe: async (c, s) => {
      if ((await initGithub(c, s)).truncated) throw new Error('仓库树超过 100,000 条，无法完整枚举');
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
  wecom_drive: { read: readWecomDrive, probe: probeWecomDrive },
};

type RangeIn = { id?: string; kind: string; externalId: string; ref: string | null; paths: string[] };

function toSourceConfig(
  type: string,
  cfg: Record<string, unknown>,
  credentials: Record<string, string>,
  { kind, externalId: eid, ref, paths }: RangeIn,
  net: K.ConnectorNetwork = {},
): K.SourceConfig {
  const mk = (t: K.SourceType, url: string, settings: Record<string, unknown>): K.SourceConfig => ({
    credentials,
    ...K.netOpts(net),
    type: t,
    url,
    settings,
  });
  const base = K.optStr(cfg.baseUrl) ?? '';
  if (type === 'feed') return mk('rss', eid || (K.optStr(cfg.url) ?? ''), {});
  if (type === 'gitlab') return mk('gitlab', base, { project: eid || cfg.projectId, ref: ref ?? cfg.ref, paths });
  if (type === 'github')
    return mk('github', base, { project: eid || cfg.projectId, ...(ref?.trim() ? { ref: ref.trim() } : {}), paths });
  if (/^(feishu|lark)_(wiki|drive)$/.test(type)) {
    const lark = type.startsWith('lark_');
    const target = type.endsWith('_wiki')
      ? kind === 'wiki_node'
        ? { nodeToken: eid }
        : { spaceId: eid }
      : { folderToken: eid };
    return mk('feishu', lark ? 'https://open.larksuite.com' : base || 'https://open.feishu.cn', {
      appId: cfg.appId,
      ...(lark ? { region: 'lark', exportFiles: true } : {}),
      ...target,
    });
  }
  if (type === 'notion') return mk('notion', 'https://api.notion.com', { rangeKind: kind, resourceId: eid });
  if (type === 'confluence')
    return mk('confluence', base, {
      authMode: cfg.authMode,
      ...(cfg.email !== undefined ? { email: cfg.email } : {}),
      ...(cfg.cloudId !== undefined ? { cloudId: cfg.cloudId } : {}),
      rangeKind: kind,
      resourceId: eid,
      siteUrl: base,
    });
  if (type === 'yuque') return mk('yuque', 'https://www.yuque.com', { repoId: eid });
  if (type === 'dingtalk')
    return mk('dingtalk', 'https://api.dingtalk.com', {
      clientId: cfg.clientId,
      operatorUnionId: cfg.operatorUnionId,
      rangeKind: kind,
      resourceId: eid,
    });
  if (type === 'ima') return mk('ima', 'https://ima.qq.com', { clientId: cfg.clientId, knowledgeBaseId: eid });
  if (type === 'seafile') return mk('seafile', base, { repoId: eid, paths });
  if (type === 'nextcloud') return mk('nextcloud', base, { username: cfg.username, path: eid });
  if (type === 'wecom_drive')
    return mk('wecom_drive', base || 'https://qyapi.weixin.qq.com', {
      corpId: cfg.corpId,
      rangeKind: kind,
      resourceId: eid,
    });
  throw new Error(`不支持的来源类型 ${type}`);
}

export async function probeSource(
  type: string,
  inp: {
    config: Record<string, unknown>;
    secrets: Record<string, string>;
    range: Omit<RangeIn, 'id'>;
    signal: AbortSignal;
    network?: K.ConnectorNetwork;
  },
): Promise<void> {
  const cfg = toSourceConfig(type, inp.config, inp.secrets, inp.range, inp.network);
  await HANDLERS[cfg.type].probe(cfg, inp.signal);
}

export async function* syncSource(
  type: string,
  inp: {
    connectionId: string;
    config: Record<string, unknown>;
    secrets: Record<string, string>;
    ranges: RangeIn[];
    cursor: Record<string, unknown>;
    signal: AbortSignal;
    network?: K.ConnectorNetwork;
    onCheckpoint(cursor: Record<string, unknown>, cp: { complete: boolean }): Promise<void>;
  },
): AsyncIterable<K.SourceItem> {
  const cursors: Record<string, unknown> = {};
  let complete = true;
  for (const r of inp.ranges) {
    const key = [
      type,
      r.kind,
      r.externalId,
      r.ref ?? '',
      ...(type === 'gitlab' || type === 'github' || type === 'seafile' ? [r.paths.join(',')] : []),
    ].join('|');
    const cfg = toSourceConfig(type, inp.config, inp.secrets, r, inp.network);
    const queue: K.SourceItem[] = [];
    let [done, hasErr, head] = [false, false, 0];
    let readErr: unknown;
    let wake: (() => void) | null = null;
    const notify = () => {
      const w = wake;
      wake = null;
      w?.();
    };
    const col = new K.SourceCollector(inp.connectionId, r.id, (item) => {
      queue.push(item);
      notify();
    });
    const cursor = inp.cursor[key] as Record<string, unknown> | undefined;
    let prev: { version: 1; initial: boolean } | undefined;
    if (cursor && Object.keys(cursor).length) {
      if (cursor.version !== 1 || typeof cursor.initial !== 'boolean')
        throw new Error(`invalid ${cfg.type} cursor; start from a cursor returned by readSource`);
      prev = { version: 1, initial: cursor.initial };
    }
    const readP = Promise.resolve()
      .then(() => HANDLERS[cfg.type].read({ config: cfg, signal: inp.signal, col }, cursor, prev))
      .then(
        (s) => {
          done = true;
          notify();
          return s ?? col.snapshot(prev);
        },
        (err: unknown) => {
          [hasErr, readErr, done] = [true, err, true];
          notify();
          return undefined;
        },
      );
    for (;;) {
      while (head < queue.length) {
        const item = queue[head++];
        if (item !== undefined) yield item;
      }
      if (head > 0) [queue.length, head] = [0, 0];
      if (done) break;
      await new Promise<void>((res) => {
        wake = res;
      });
    }
    const snap = await readP;
    if (hasErr || !snap) throw readErr;
    cursors[key] = snap.cursor;
    complete &&= snap.complete;
    await inp.onCheckpoint({ ...cursors }, { complete: false });
  }
  await inp.onCheckpoint({ ...cursors }, { complete });
}
