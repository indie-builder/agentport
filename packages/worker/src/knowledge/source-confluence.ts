import * as K from './connector-kit.js';

const [PAGE_SIZE, DC_PAGE_SIZE] = [250, 100];

const parseSummary = (raw: unknown, l: string, reqTitle = false) => {
  const o = K.asObj(raw, l);
  const space = K.rec(o.space);
  return {
    id: K.reqId(o.id, l),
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
  const authMode = K.oneOf(
    config.settings.authMode,
    ['cloud_basic', 'cloud_scoped', 'dc_pat'] as const,
    'invalid confluence authMode',
  );
  const rangeKind = K.oneOf(
    config.settings.rangeKind,
    ['confluence_space', 'confluence_page'] as const,
    'invalid confluence rangeKind',
  );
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
        : `${K.trimSlash(site.pathname).endsWith('/wiki') ? siteBase : `${siteBase}/wiki`}/api/v2`;
  const apiRoot = new URL(apiUrl);
  const authorization =
    authMode === 'dc_pat'
      ? `Bearer ${K.reqVal(config.credentials.pat, 'confluence credentials.pat is required')}`
      : K.basicAuth(
          K.reqVal(config.settings.email, 'confluence email is required for Cloud tokens'),
          K.reqVal(config.credentials.apiToken, 'confluence credentials.apiToken is required'),
        );
  const http = K.createClient(apiRoot.href, { authorization, accept: 'application/json' }, net, signal);
  return { isDc: authMode === 'dc_pat', rangeKind, resourceId, site: new URL(siteBase), apiRoot, authorization, http };
}
type Auth = Awaited<ReturnType<typeof authenticate>>;

const checkedUrl = (link: string, a: Auth, label: string) =>
  K.checkOriginCtx(link, a.apiRoot, `${label} pagination`).href;

function nextPageUrl(link: string, base: URL, a: Auth, label: string) {
  if (!link.trim()) throw new Error(`${label} returned an empty next link`);
  let resolved = new URL(link, a.apiRoot);
  if (a.isDc && link.startsWith('/') && !link.startsWith('//')) {
    const ctx = K.trimSlash(a.site.pathname);
    resolved =
      ctx && link.startsWith(`${ctx}/`) ? new URL(link, a.site.origin) : new URL(`${a.site.origin}${ctx}${link}`);
  }
  const url = new URL(checkedUrl(resolved.href, a, label));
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
      const items = K.asArr(o.results, label);
      const rawNext = K.optStr(K.rec(o._links)?.next) ?? (!a.isDc ? linkNext(res.headers) : undefined);
      const next = rawNext === undefined ? undefined : nextPageUrl(rawNext, base, a, label);
      if (next !== undefined && !items.length) throw new Error(`${label} returned an empty page before the end`);
      return { items, next, hasMore: next !== undefined };
    },
    { cursorName: 'page' },
  );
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
    const key = (await collectList(a, `/space?start=0&limit=${DC_PAGE_SIZE}`, 'confluence spaces'))
      .map(toSpace)
      .find((s) => s.id === id)
      ?.key?.trim();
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
  const expectedSpace = a.isDc ? root.spaceKey?.trim() : root.spaceId;
  if (!expectedSpace) throw new Error(`confluence page range did not return its ${a.isDc ? 'space key' : 'spaceId'}`);
  const [details, pendingPages, pendingFolders] = [[root], [root.id], [] as string[]];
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
          (K.idStr((await a.http.obj(`/folders/${K.enc(c.id)}`, 'confluence folder')).spaceId) || undefined);
        if (!fid) throw new Error('confluence folder did not return its spaceId');
        if (fid !== expectedSpace) throw new Error('confluence page subtree crossed into another space');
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

async function emitPage(
  a: Auth,
  page: PageDetail,
  spaceName: string,
  col: K.SourceCollector,
  usedStems: Set<string>,
  signal?: AbortSignal,
) {
  const [extId, safeTitle] = [`confluence:page:${page.id}`, K.sanitizeSegment(page.title, page.id)];
  const [title, stem] = [
    `${safeTitle}.html`,
    K.uniquePath(`${K.sanitizeSegment(spaceName, 'space')}/${safeTitle}`, usedStems, page.id),
  ];
  let sourceUrl = '';
  if (page.webui) {
    try {
      const u = new URL(page.webui, a.site);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password) sourceUrl = u.href;
    } catch {}
  }
  if (page.bodyHtml === undefined)
    col.fail(extId, title, K.itemErr('confluence page did not return a rendered body.view', 'fetch_failed', true));
  else
    col.bin(extId, title, `${stem}.html`, Buffer.from(page.bodyHtml, 'utf8'), 'text/html', {
      url: sourceUrl,
      ...(page.version !== undefined ? { rev: String(page.version) } : {}),
    });

  await col.guard(extId, title, signal, async () => {
    const attPath = a.isDc
      ? `/content/${K.enc(page.id)}/child/attachment?start=0&limit=${DC_PAGE_SIZE}&expand=version,metadata,_links.download`
      : `/pages/${K.enc(page.id)}/attachments?limit=${PAGE_SIZE}`;
    const restBase = `${a.apiRoot.origin}${K.trimSlash(a.apiRoot.pathname).replace(/\/api\/v2$/, '')}`;
    for (const raw of await collectList(a, attPath, 'confluence attachments')) {
      const o = K.asObj(raw, 'confluence attachments');
      const [id, rawTitle] = [K.reqId(o.id, 'confluence attachments'), K.optStr(o.title) ?? ''];
      const mediaType = a.isDc ? K.optStr(K.rec(o.metadata)?.mediaType) : K.optStr(o.mediaType);
      const [version, fileSize, download] = [
        K.optNum(K.rec(o.version)?.number),
        a.isDc ? undefined : K.optNum(o.fileSize),
        K.optStr(K.rec(o._links)?.download),
      ];
      const [attId, mime] = [`confluence:attachment:${id}`, K.mimeOf(rawTitle, mediaType)];
      const attTitle = K.ensureFileExt(K.sanitizeSegment(rawTitle, `attachment-${id}`), mime);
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
        col.bin(
          attId,
          attTitle,
          col.uniquePath(`${stem}/${attTitle}`, id),
          bytes,
          mime,
          version !== undefined ? { rev: String(version) } : {},
        );
      });
    }
  });
}

export async function readConfluence({ config, signal, col }: K.ReadCtx): Promise<void> {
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
      const detail = await col.guard(`confluence:page:${page.id}`, page.title ?? page.id, signal, () =>
        fetchPage(auth, page.id, true),
      );
      if (!detail) continue;
      if (
        auth.isDc ? detail.spaceKey !== undefined && detail.spaceKey !== spaceName : detail.spaceId !== auth.resourceId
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
}

export async function probeConfluence(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  const auth = await authenticate(config, signal);
  signal?.throwIfAborted();
  if (auth.rangeKind === 'confluence_space') await resolveSpace(auth);
  else await fetchPage(auth, auth.resourceId, false);
}
