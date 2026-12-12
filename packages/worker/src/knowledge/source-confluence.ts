import * as K from './connector-kit.js';

const [PAGE_SIZE, DC_SIZE] = [250, 100];

const parseSummary = (raw: unknown, l: string, reqTitle = false) => {
  const o = K.asObj(raw, l);
  const sp = K.rec(o.space);
  return {
    id: K.reqId(o.id, l),
    title: reqTitle ? K.reqStr(o.title, l) : K.optStr(o.title),
    spaceId: K.idStr(o.spaceId) || undefined,
    spaceKey: K.optStr(sp?.key),
    spaceName: K.optStr(sp?.name),
    isFolder: (K.optStr(o.type) ?? K.optStr(o.contentType)) === 'folder',
  };
};

const parseDetail = (raw: unknown) => {
  const o = K.asObj(raw, 'confluence page');
  const s = parseSummary(o, 'confluence page', true);
  return {
    ...s,
    title: s.title ?? '',
    version: K.optNum(K.rec(o.version)?.number),
    bodyHtml: K.optStr(K.rec(K.rec(o.body)?.view)?.value),
    webui: K.optStr(K.rec(o._links)?.webui),
  };
};
type PageDetail = ReturnType<typeof parseDetail>;

async function authenticate(config: K.SourceConfig, signal?: AbortSignal) {
  const { settings: s, credentials: c } = config;
  const authMode = K.oneOf(
    s.authMode,
    ['cloud_basic', 'cloud_scoped', 'dc_pat'] as const,
    'invalid confluence authMode',
  );
  const rangeKind = K.oneOf(
    s.rangeKind,
    ['confluence_space', 'confluence_page'] as const,
    'invalid confluence rangeKind',
  );
  const resourceId = K.reqVal(s.resourceId, 'confluence resourceId is required');
  const net = K.netOpts(config);
  const { site, base } = await K.validateSiteUrl(K.optStr(s.siteUrl)?.trim() || config.url, net, 'confluence site URL');
  const apiUrl =
    authMode === 'cloud_scoped'
      ? `https://api.atlassian.com/ex/confluence/${K.enc(K.reqVal(s.cloudId, 'confluence cloudId is required for scoped tokens'))}/wiki/api/v2`
      : authMode === 'dc_pat'
        ? `${base}/rest/api`
        : `${K.trimSlash(site.pathname).endsWith('/wiki') ? base : `${base}/wiki`}/api/v2`;
  const apiRoot = new URL(apiUrl);
  const authorization =
    authMode === 'dc_pat'
      ? `Bearer ${K.reqVal(c.pat, 'confluence credentials.pat is required')}`
      : K.basicAuth(
          K.reqVal(s.email, 'confluence email is required for Cloud tokens'),
          K.reqVal(c.apiToken, 'confluence credentials.apiToken is required'),
        );
  const http = K.createClient(apiRoot.href, { authorization, accept: 'application/json' }, net, signal);
  return { isDc: authMode === 'dc_pat', rangeKind, resourceId, site: new URL(base), apiRoot, authorization, http };
}
type Auth = Awaited<ReturnType<typeof authenticate>>;

const checkedUrl = (link: string, a: Auth, label: string) =>
  K.checkOriginCtx(link, a.apiRoot, `${label} pagination`).href;

function nextPageUrl(link: string, base: URL, a: Auth, label: string) {
  if (!link.trim()) throw new Error(`${label} returned an empty next link`);
  let res = new URL(link, a.apiRoot);
  if (a.isDc && link.startsWith('/') && !link.startsWith('//')) {
    const ctx = K.trimSlash(a.site.pathname);
    res = ctx && link.startsWith(`${ctx}/`) ? new URL(link, a.site.origin) : new URL(`${a.site.origin}${ctx}${link}`);
  }
  const url = new URL(checkedUrl(res.href, a, label));
  if (url.pathname !== base.pathname) throw new Error(`${label} pagination used an unexpected endpoint`);
  const cur = url.searchParams.get('cursor');
  if (cur === null) return url.href;
  const rebuilt = new URL(base.href);
  rebuilt.searchParams.set('cursor', cur);
  return rebuilt.href;
}

function linkNext(headers: Headers) {
  for (const part of (headers.get('link') ?? '').split(/,(?=\s*<)/)) {
    const m = /^\s*<([^>]*)>\s*;(.*)$/.exec(part);
    const rel = m ? /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|([^;,\s]+))/i.exec(m[2] ?? '') : null;
    if (m && (rel?.[1] ?? rel?.[2])?.split(/\s+/).includes('next')) return m[1];
  }
  return undefined;
}

function collectList(a: Auth, path: string, label: string) {
  const base = new URL(checkedUrl(`${a.apiRoot.href}${path}`, a, label));
  return K.paginate(
    label,
    base.href,
    async (url) => {
      const res = await a.http.raw(url);
      const o = K.asObj(await K.jsonRes(res, label), label);
      const rawNext = K.optStr(K.rec(o._links)?.next) ?? (!a.isDc ? linkNext(res.headers) : undefined);
      const next = rawNext === undefined ? undefined : nextPageUrl(rawNext, base, a, label);
      return { items: K.asArr(o.results, label), next, hasMore: next !== undefined };
    },
    { cursorName: 'page', rejectEmpty: `${label} returned an empty page before the end` },
  );
}

async function resolveSpace(a: Auth) {
  const id = a.resourceId;
  const toSpace = (raw: unknown) => {
    const o = K.asObj(raw, 'confluence space');
    return { id: K.idStr(o.id) || undefined, key: K.optStr(o.key), name: K.optStr(o.name) };
  };
  let sp: ReturnType<typeof toSpace>;
  if (!a.isDc) sp = toSpace(await a.http.obj(`/spaces/${K.enc(id)}`, 'confluence space'));
  else {
    const list = (await collectList(a, `/space?start=0&limit=${DC_SIZE}`, 'confluence spaces')).map(toSpace);
    const key = list.find((x) => x.id === id)?.key?.trim();
    if (!key) throw new Error(`confluence space ${id} was not found in the space list`);
    sp = toSpace(await a.http.obj(`/space/${K.enc(key)}`, 'confluence space'));
    if (sp.id !== id || sp.key !== key) throw new Error(`confluence space ${id} did not match its space metadata`);
  }
  if (sp.id !== undefined && sp.id !== id) throw new Error(`confluence space ${id} returned metadata for ${sp.id}`);
  const spaceKey = sp.key?.trim();
  if (a.isDc && !spaceKey) throw new Error('confluence space metadata did not return a space key');
  return { spaceKey, spaceName: spaceKey || sp.name?.trim() || id };
}

const fetchPage = async (a: Auth, id: string, withBody: boolean) =>
  parseDetail(
    await a.http.obj(
      a.isDc
        ? `/content/${K.enc(id)}?expand=${withBody ? 'body.view,version,space' : 'version,space'}`
        : `/pages/${K.enc(id)}${withBody ? '?body-format=view' : ''}`,
      'confluence page',
    ),
  );

async function collectTree(a: Auth, root: PageDetail, col: K.SourceCollector): Promise<PageDetail[]> {
  const expSpace = a.isDc ? root.spaceKey?.trim() : root.spaceId;
  if (!expSpace) throw new Error(`confluence page range did not return its ${a.isDc ? 'space key' : 'spaceId'}`);
  const details = [root];
  const pages = [root.id];
  const folders: string[] = [];
  const seenP = new Set([root.id]);
  const seenF = new Set<string>();

  while (pages.length || folders.length) {
    const fromPage = pages.length > 0;
    const id = (fromPage ? pages : folders).shift();
    if (!id) break;
    const label = fromPage ? 'confluence page children' : 'confluence folder children';
    const path = a.isDc
      ? `/content/${K.enc(id)}/child/page?start=0&limit=${DC_SIZE}&expand=space,version`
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
        if (seenF.has(c.id)) throw new Error('confluence folder tree repeated a folder');
        const fid =
          c.spaceId ??
          (K.idStr((await a.http.obj(`/folders/${K.enc(c.id)}`, 'confluence folder')).spaceId) || undefined);
        if (!fid) throw new Error('confluence folder did not return its spaceId');
        if (fid !== expSpace) throw new Error('confluence page subtree crossed into another space');
        seenF.add(c.id);
        folders.push(c.id);
        continue;
      }
      if (seenP.has(c.id)) throw new Error('confluence page tree repeated a page');
      seenP.add(c.id);
      const detail = await col.guard(`confluence:page:${c.id}`, c.title ?? c.id, undefined, () =>
        fetchPage(a, c.id, true),
      );
      if (!detail) continue;
      if ((a.isDc ? detail.spaceKey : detail.spaceId) !== expSpace)
        throw new Error('confluence page subtree crossed into another space');
      details.push(detail);
      pages.push(detail.id);
    }
  }
  return details;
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
  const safe = K.sanitizeSegment(page.title, page.id);
  const title = `${safe}.html`;
  const stem = K.uniquePath(`${K.sanitizeSegment(spaceName, 'space')}/${safe}`, usedStems, page.id);
  let url = '';
  if (page.webui) {
    try {
      const u = new URL(page.webui, a.site);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password) url = u.href;
    } catch {}
  }
  const rev = page.version !== undefined ? String(page.version) : undefined;
  if (page.bodyHtml === undefined)
    col.fail(extId, title, K.itemErr('confluence page did not return a rendered body.view', 'fetch_failed', true));
  else col.bin(extId, title, `${stem}.html`, Buffer.from(page.bodyHtml, 'utf8'), 'text/html', { url, rev });

  await col.guard(extId, title, signal, async () => {
    const attPath = a.isDc
      ? `/content/${K.enc(page.id)}/child/attachment?start=0&limit=${DC_SIZE}&expand=version,metadata,_links.download`
      : `/pages/${K.enc(page.id)}/attachments?limit=${PAGE_SIZE}`;
    const restBase = `${a.apiRoot.origin}${K.trimSlash(a.apiRoot.pathname).replace(/\/api\/v2$/, '')}`;
    const rawAtts = await collectList(a, attPath, 'confluence attachments');
    await K.mapConcurrent(
      rawAtts,
      async (raw) => {
        const o = K.asObj(raw, 'confluence attachments');
        const [id, rawTitle] = [K.reqId(o.id, 'confluence attachments'), K.optStr(o.title) ?? ''];
        const mediaType = a.isDc ? K.optStr(K.rec(o.metadata)?.mediaType) : K.optStr(o.mediaType);
        const ver = K.optNum(K.rec(o.version)?.number);
        const fileSize = a.isDc ? undefined : K.optNum(o.fileSize);
        const download = K.optStr(K.rec(o._links)?.download);
        const [attId, mime] = [`confluence:attachment:${id}`, K.mimeOf(rawTitle, mediaType)];
        const attTitle = K.ensureFileExt(K.sanitizeSegment(rawTitle, `attachment-${id}`), mime);
        if (!mime) {
          col.unsupported(attId, attTitle, 'attachment');
          return;
        }
        await col.guard(attId, attTitle, signal, async () => {
          if (a.isDc && !download) throw K.itemErr('confluence attachment has no download link', 'fetch_failed', true);
          const dlUrl = a.isDc
            ? K.checkOriginCtx(download as string, a.site, 'confluence attachment download', (m) =>
                K.itemErr(m, 'fetch_failed'),
              ).href
            : `${restBase}/rest/api/content/${K.enc(page.id)}/child/attachment/${K.enc(id)}/download`;
          const bytes = await a.http.bytes(dlUrl, 'confluence attachment', {
            headers: { authorization: a.authorization },
            authFailure: 'item',
          });
          K.checkBytes(bytes, 'confluence attachment', fileSize);
          col.bin(attId, attTitle, col.uniquePath(`${stem}/${attTitle}`, id), bytes, mime, {
            rev: ver !== undefined ? String(ver) : undefined,
          });
        });
      },
      signal,
      8,
    );
  });
}

export async function readConfluence({ config, signal, col }: K.ReadCtx): Promise<void> {
  const auth = await authenticate(config, signal);
  signal?.throwIfAborted();
  const usedStems = new Set<string>();
  if (auth.rangeKind === 'confluence_space') {
    const { spaceKey, spaceName } = await resolveSpace(auth);
    const listPath = auth.isDc
      ? `/space/${K.enc(spaceKey as string)}/content/page?start=0&limit=${DC_SIZE}&expand=space,version`
      : `/spaces/${K.enc(auth.resourceId)}/pages?status=current&depth=all&limit=${PAGE_SIZE}`;
    const rawPages = await collectList(auth, listPath, 'confluence space pages');
    await K.mapConcurrent(
      rawPages,
      async (raw) => {
        const page = parseSummary(raw, 'confluence space pages', auth.isDc);
        if (!auth.isDc && page.spaceId !== undefined && page.spaceId !== auth.resourceId)
          throw new Error('confluence space listing crossed into another space');
        const detail = await col.guard(`confluence:page:${page.id}`, page.title ?? page.id, signal, () =>
          fetchPage(auth, page.id, true),
        );
        if (!detail) return;
        if (
          auth.isDc
            ? detail.spaceKey !== undefined && detail.spaceKey !== spaceName
            : detail.spaceId !== auth.resourceId
        )
          throw new Error('confluence space listing crossed into another space');
        await emitPage(auth, detail, spaceName, col, usedStems, signal);
      },
      signal,
      8,
    );
    return;
  }
  const root = await fetchPage(auth, auth.resourceId, true);
  const spaceName = auth.isDc
    ? root.spaceKey?.trim() || root.spaceName?.trim() || auth.resourceId
    : root.spaceId || auth.resourceId;
  await K.mapConcurrent(
    await collectTree(auth, root, col),
    (page) => emitPage(auth, page, spaceName, col, usedStems, signal),
    signal,
    8,
  );
}

export async function probeConfluence(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  const auth = await authenticate(config, signal);
  signal?.throwIfAborted();
  if (auth.rangeKind === 'confluence_space') await resolveSpace(auth);
  else await fetchPage(auth, auth.resourceId, false);
}
