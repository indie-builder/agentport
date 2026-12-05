import { isRecord } from '@agentport/core/record';
import * as K from './connector-kit.js';
import { sanitizeSegment, trimSlash, uniquePath } from './source-paths.js';

const PAGE_SIZE = 250;
const DC_PAGE_SIZE = 100;
const reqId = (v: unknown, l: string) => K.idStr(v) || K.badSchema(l);

const parseSummary = (raw: unknown, l: string, reqTitle = false) => {
  const o = K.asObj(raw, l);
  const space = isRecord(o.space) ? o.space : undefined;
  return {
    id: reqId(o.id, l),
    title: reqTitle ? K.reqStr(o.title, l) : K.optStr(o.title),
    spaceId: K.idStr(o.spaceId) || undefined,
    spaceKey: K.optStr(space?.key),
    spaceName: K.optStr(space?.name),
    isFolder: (K.optStr(o.type) ?? K.optStr(o.contentType)) === 'folder',
  };
};

const parseDetail = (raw: unknown) => {
  const o = K.asObj(raw, 'confluence page');
  const s = parseSummary(o, 'confluence page', true);
  const bodyHtml =
    isRecord(o.body) && isRecord(o.body.view) ? K.optStr(o.body.view.value) : undefined;
  const version = isRecord(o.version) ? K.optNum(o.version.number) : undefined;
  return {
    ...s,
    title: s.title ?? '',
    version,
    bodyHtml,
    webui: isRecord(o._links) ? K.optStr(o._links.webui) : undefined,
  };
};
type PageDetail = ReturnType<typeof parseDetail>;

async function authenticate(config: K.SourceConfig, signal?: AbortSignal) {
  const { authMode, rangeKind } = config.settings;
  if (authMode !== 'cloud_basic' && authMode !== 'cloud_scoped' && authMode !== 'dc_pat')
    throw new Error('invalid confluence authMode');
  if (rangeKind !== 'confluence_space' && rangeKind !== 'confluence_page')
    throw new Error('invalid confluence rangeKind');
  const resourceId = K.reqVal(config.settings.resourceId, 'confluence resourceId is required');
  const net = K.netOpts(config);
  const { site, base: siteBase } = await K.validateSiteUrl(
    K.optStr(config.settings.siteUrl)?.trim() || config.url,
    net,
    'confluence site URL',
  );
  const cloudId =
    authMode === 'cloud_scoped'
      ? K.reqVal(config.settings.cloudId, 'confluence cloudId is required for scoped tokens')
      : '';
  const apiUrl =
    authMode === 'cloud_scoped'
      ? `https://api.atlassian.com/ex/confluence/${K.enc(cloudId)}/wiki/api/v2`
      : authMode === 'dc_pat'
        ? `${siteBase}/rest/api`
        : `${trimSlash(site.pathname).endsWith('/wiki') ? siteBase : `${siteBase}/wiki`}/api/v2`;
  const apiRoot = new URL(apiUrl);
  const authorization =
    authMode === 'dc_pat'
      ? `Bearer ${K.reqVal(config.credentials.pat, 'confluence credentials.pat is required')}`
      : `Basic ${Buffer.from(`${K.reqVal(config.settings.email, 'confluence email is required for Cloud tokens')}:${K.reqVal(config.credentials.apiToken, 'confluence credentials.apiToken is required')}`, 'utf8').toString('base64')}`;
  const http = K.createClient(
    apiRoot.href,
    { authorization, accept: 'application/json' },
    net,
    signal,
  );
  return {
    isDc: authMode === 'dc_pat',
    rangeKind,
    resourceId,
    site: new URL(siteBase),
    apiRoot,
    authorization,
    http,
  };
}
type Auth = Awaited<ReturnType<typeof authenticate>>;

function checkedUrl(link: string, a: Auth, label: string) {
  const url = new URL(link, a.apiRoot);
  if (url.origin !== a.apiRoot.origin) throw new Error(`${label} pagination left the API origin`);
  if (url.username || url.password) throw new Error(`${label} pagination URL contains credentials`);
  const pre = trimSlash(a.apiRoot.pathname);
  if (url.pathname !== pre && !url.pathname.startsWith(`${pre}/`))
    throw new Error(`${label} pagination left the API context path`);
  return url.href;
}

function nextPageUrl(link: string, base: URL, a: Auth, label: string) {
  if (!link.trim()) throw new Error(`${label} returned an empty next link`);
  let resolved = new URL(link, a.apiRoot);
  if (a.isDc && link.startsWith('/') && !link.startsWith('//')) {
    const ctx = trimSlash(a.site.pathname);
    resolved =
      ctx && link.startsWith(`${ctx}/`)
        ? new URL(link, a.site.origin)
        : new URL(`${a.site.origin}${ctx}${link}`);
  }
  const url = new URL(checkedUrl(resolved.href, a, label));
  if (url.pathname !== base.pathname)
    throw new Error(`${label} pagination used an unexpected endpoint`);
  const cur = url.searchParams.get('cursor');
  if (cur === null) return url.href;
  const rebuilt = new URL(base.href);
  rebuilt.searchParams.set('cursor', cur);
  return rebuilt.href;
}

function linkNext(headers: Headers) {
  for (const part of (headers.get('link') ?? '').split(/,(?=\s*<)/)) {
    const m = /^\s*<([^>]*)>\s*;(.*)$/.exec(part);
    if (!m) continue;
    const rel = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|([^;,\s]+))/i.exec(m[2] ?? '');
    if ((rel?.[1] ?? rel?.[2])?.split(/\s+/).includes('next')) return m[1];
  }
  return undefined;
}

function collectList(a: Auth, path: string, label: string) {
  const base = new URL(checkedUrl(`${a.apiRoot.href}${path}`, a, label));
  return K.paginate<unknown>({
    label,
    cursorName: 'page',
    initial: base.href,
    page: async (url) => {
      const res = await a.http.raw(url);
      const o = K.asObj(
        K.parseJsonRaw(new TextDecoder().decode(await K.readBytesCapped(res, label)), label),
        label,
      );
      const results = K.asArr(o.results, label);
      const rawNext =
        (isRecord(o._links) ? K.optStr(o._links.next) : undefined) ??
        (!a.isDc ? linkNext(res.headers) : undefined);
      const next = rawNext === undefined ? undefined : nextPageUrl(rawNext, base, a, label);
      if (next !== undefined && !results.length)
        throw new Error(`${label} returned an empty page before the end`);
      return next ? { items: results, next, hasMore: true } : { items: results, hasMore: false };
    },
  });
}

async function resolveSpace(a: Auth) {
  const id = a.resourceId;
  const toSpace = (raw: unknown) => {
    const o = K.asObj(raw, 'confluence space');
    return { id: K.idStr(o.id) || undefined, key: K.optStr(o.key), name: K.optStr(o.name) };
  };
  let space: ReturnType<typeof toSpace>;
  if (!a.isDc) space = toSpace(await a.http.obj(`/spaces/${K.enc(id)}`, 'confluence space'));
  else {
    const listed = (
      await collectList(a, `/space?start=0&limit=${DC_PAGE_SIZE}`, 'confluence spaces')
    ).map(toSpace);
    const key = listed.find((s) => s.id === id)?.key?.trim();
    if (!key) throw new Error(`confluence space ${id} was not found in the space list`);
    space = toSpace(await a.http.obj(`/space/${K.enc(key)}`, 'confluence space'));
    if (space.id !== id || space.key !== key)
      throw new Error(`confluence space ${id} did not match its space metadata`);
  }
  if (space.id !== undefined && space.id !== id)
    throw new Error(`confluence space ${id} returned metadata for ${space.id}`);
  const spaceKey = space.key?.trim();
  if (a.isDc && !spaceKey) throw new Error('confluence space metadata did not return a space key');
  return { spaceKey, spaceName: spaceKey || space.name?.trim() || id };
}

const fetchPage = async (a: Auth, id: string, withBody: boolean) => {
  const p = a.isDc
    ? `/content/${K.enc(id)}?expand=${withBody ? 'body.view,version,space' : 'version,space'}`
    : `/pages/${K.enc(id)}${withBody ? '?body-format=view' : ''}`;
  return parseDetail(await a.http.obj(p, 'confluence page'));
};

async function collectTree(
  a: Auth,
  root: PageDetail,
  col: K.SourceCollector,
): Promise<PageDetail[]> {
  const expectedSpace = a.isDc ? root.spaceKey?.trim() : root.spaceId;
  if (!expectedSpace)
    throw new Error(`confluence page range did not return its ${a.isDc ? 'space key' : 'spaceId'}`);
  const details = [root];
  const [pendingPages, pendingFolders] = [[root.id], [] as string[]];
  const [seenPages, seenFolders] = [new Set([root.id]), new Set<string>()];

  while (pendingPages.length || pendingFolders.length) {
    const fromPage = pendingPages.length > 0;
    const id = (fromPage ? pendingPages.shift() : pendingFolders.shift()) as string;
    const label = fromPage ? 'confluence page children' : 'confluence folder children';
    const path = a.isDc
      ? `/content/${K.enc(id)}/child/page?start=0&limit=${DC_PAGE_SIZE}&expand=space,version`
      : `/${fromPage ? 'pages' : 'folders'}/${K.enc(id)}/direct-children?limit=${PAGE_SIZE}`;
    let children: ReturnType<typeof parseSummary>[];
    try {
      children = (await collectList(a, path, label)).map((r) => parseSummary(r, label, a.isDc));
    } catch (err) {
      K.rethrowAuth(err);
      col.fail(fromPage ? `confluence:page:${id}` : `confluence:folder:${id}`, id, err);
      continue;
    }
    for (const c of children) {
      if (!a.isDc && c.isFolder) {
        if (seenFolders.has(c.id)) throw new Error('confluence folder tree repeated a folder');
        const fid =
          c.spaceId ??
          (K.idStr((await a.http.obj(`/folders/${K.enc(c.id)}`, 'confluence folder')).spaceId) ||
            undefined);
        if (!fid) throw new Error('confluence folder did not return its spaceId');
        if (fid !== expectedSpace)
          throw new Error('confluence page subtree crossed into another space');
        seenFolders.add(c.id);
        pendingFolders.push(c.id);
        continue;
      }
      if (seenPages.has(c.id)) throw new Error('confluence page tree repeated a page');
      seenPages.add(c.id);
      const detail = await col.guard(`confluence:page:${c.id}`, c.title ?? c.id, undefined, () =>
        fetchPage(a, c.id, true),
      );
      if (!detail) continue;
      if ((a.isDc ? detail.spaceKey : detail.spaceId) !== expectedSpace)
        throw new Error('confluence page subtree crossed into another space');
      details.push(detail);
      pendingPages.push(detail.id);
    }
  }
  return details;
}

function dcDownloadUrl(a: Auth, link: string | undefined) {
  if (!link) throw K.itemErr('confluence attachment has no download link', 'fetch_failed', true);
  const url = new URL(link, a.site);
  if (url.origin !== a.site.origin)
    throw K.itemErr('confluence attachment download left the site origin', 'fetch_failed');
  if (url.username || url.password)
    throw K.itemErr('confluence attachment download contains credentials', 'fetch_failed');
  const ctx = trimSlash(a.site.pathname);
  if (ctx && url.pathname !== ctx && !url.pathname.startsWith(`${ctx}/`))
    throw K.itemErr('confluence attachment download left the site context', 'fetch_failed');
  return url.href;
}

async function emitPage(
  a: Auth,
  page: PageDetail,
  spaceName: string,
  col: K.SourceCollector,
  usedStems: Set<string>,
  signal?: AbortSignal,
) {
  const extId = `confluence:page:${page.id}`;
  const safeTitle = sanitizeSegment(page.title, page.id);
  const title = `${safeTitle}.html`;
  const stem = uniquePath(
    `${sanitizeSegment(spaceName, 'space')}/${safeTitle}`,
    usedStems,
    page.id,
  );
  let sourceUrl = '';
  if (page.webui) {
    try {
      const u = new URL(page.webui, a.site);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password)
        sourceUrl = u.href;
    } catch {}
  }
  if (page.bodyHtml === undefined) {
    col.fail(
      extId,
      title,
      K.itemErr('confluence page did not return a rendered body.view', 'fetch_failed', true),
    );
  } else {
    const rev = page.version !== undefined ? String(page.version) : undefined;
    col.bin(extId, title, `${stem}.html`, Buffer.from(page.bodyHtml, 'utf8'), 'text/html', {
      url: sourceUrl,
      ...(rev ? { rev } : {}),
    });
  }

  await col.guard(extId, title, signal, async () => {
    const attPath = a.isDc
      ? `/content/${K.enc(page.id)}/child/attachment?start=0&limit=${DC_PAGE_SIZE}&expand=version,metadata,_links.download`
      : `/pages/${K.enc(page.id)}/attachments?limit=${PAGE_SIZE}`;
    const restBase = `${a.apiRoot.origin}${trimSlash(a.apiRoot.pathname).replace(/\/api\/v2$/, '')}`;
    for (const raw of await collectList(a, attPath, 'confluence attachments')) {
      const o = K.asObj(raw, 'confluence attachments');
      const id = reqId(o.id, 'confluence attachments');
      const rawTitle = K.optStr(o.title) ?? '';
      const mediaType = a.isDc
        ? isRecord(o.metadata)
          ? K.optStr(o.metadata.mediaType)
          : undefined
        : K.optStr(o.mediaType);
      const version = isRecord(o.version) ? K.optNum(o.version.number) : undefined;
      const fileSize = a.isDc ? undefined : K.optNum(o.fileSize);
      const download = isRecord(o._links) ? K.optStr(o._links.download) : undefined;
      const attId = `confluence:attachment:${id}`;
      const mime = K.mimeOf(rawTitle, mediaType);
      const clean = sanitizeSegment(rawTitle, `attachment-${id}`);
      const ext = K.extDot(clean) ? '' : K.extForMime(mime);
      const attTitle = ext ? `${clean}.${ext}` : clean;
      if (!mime) {
        col.failRaw(
          attId,
          attTitle,
          'unsupported_type',
          `unsupported attachment type ${K.extDot(attTitle) || '(none)'}`,
        );
        continue;
      }
      await col.guard(attId, attTitle, signal, async () => {
        const dlUrl = a.isDc
          ? dcDownloadUrl(a, download)
          : `${restBase}/rest/api/content/${K.enc(page.id)}/child/attachment/${K.enc(id)}/download`;
        const bytes = await a.http.bytes(dlUrl, 'confluence attachment', {
          headers: { authorization: a.authorization },
          authFailure: 'item',
        });
        if (!bytes.length)
          throw K.itemErr('confluence attachment downloaded 0 bytes', 'fetch_failed', true);
        if (fileSize !== undefined && fileSize !== bytes.length)
          throw K.itemErr(
            `confluence attachment downloaded ${bytes.length} bytes, declared ${fileSize}`,
            'fetch_failed',
            true,
          );
        const rev = version !== undefined ? String(version) : undefined;
        col.bin(attId, attTitle, col.uniquePath(`${stem}/${attTitle}`, id), bytes, mime, {
          ...(rev ? { rev } : {}),
        });
      });
    }
  });
}

export async function readConfluence({
  config,
  cursor,
  signal,
  col,
}: K.ReadCtx): Promise<K.SourceSnapshot> {
  const prev = K.parseCursor(cursor);
  const auth = await authenticate(config, signal);
  signal?.throwIfAborted();
  const usedStems = new Set<string>();

  if (auth.rangeKind === 'confluence_space') {
    const { spaceKey, spaceName } = await resolveSpace(auth);
    const listPath = auth.isDc
      ? `/space/${K.enc(spaceKey as string)}/content/page?start=0&limit=${DC_PAGE_SIZE}&expand=space,version`
      : `/spaces/${K.enc(auth.resourceId)}/pages?status=current&depth=all&limit=${PAGE_SIZE}`;
    for (const raw of await collectList(auth, listPath, 'confluence space pages')) {
      signal?.throwIfAborted();
      const page = parseSummary(raw, 'confluence space pages', auth.isDc);
      if (!auth.isDc && page.spaceId !== undefined && page.spaceId !== auth.resourceId)
        throw new Error('confluence space listing crossed into another space');
      const detail = await col.guard(
        `confluence:page:${page.id}`,
        page.title ?? page.id,
        signal,
        () => fetchPage(auth, page.id, true),
      );
      if (!detail) continue;
      if (
        auth.isDc
          ? detail.spaceKey !== undefined && detail.spaceKey !== spaceName
          : detail.spaceId !== auth.resourceId
      )
        throw new Error('confluence space listing crossed into another space');
      await emitPage(auth, detail, spaceName, col, usedStems, signal);
    }
  } else {
    const root = await fetchPage(auth, auth.resourceId, true);
    const spaceName = auth.isDc
      ? root.spaceKey?.trim() || root.spaceName?.trim() || auth.resourceId
      : root.spaceId || auth.resourceId;
    for (const page of await collectTree(auth, root, col)) {
      signal?.throwIfAborted();
      await emitPage(auth, page, spaceName, col, usedStems, signal);
    }
  }
  return col.snapshot(prev);
}

export async function probeConfluence(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  const auth = await authenticate(config, signal);
  signal?.throwIfAborted();
  if (auth.rangeKind === 'confluence_space') {
    await resolveSpace(auth);
    return;
  }
  await fetchPage(auth, auth.resourceId, false);
}
