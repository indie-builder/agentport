import { isRecord } from '@agentport/core/record';
import * as K from './connector-kit.js';
import { sanitizeSegment, trimSlash } from './source-paths.js';

const NOTION_API = 'https://api.notion.com';
const NOTION_VERSION = '2026-03-11';
const MAX_BLOCKS = 50_000;
const DS_LIMIT = 10_000;
const UNSUPPORTED_TEXT_EXTS = new Set(['.mdx', '.rst', '.adoc']);
const PAGINATED_PROPS = new Set(['title', 'rich_text', 'people', 'relation']);
const ALWAYS_COMPLETE_PROPS = new Set(['title', 'rich_text', 'people']);

const compactId = (id: string) => id.trim().toLowerCase().replace(/-/g, '');
function normalizeUuid(raw: string): string {
  const c = compactId(raw);
  if (!/^[0-9a-f]{32}$/.test(c)) throw new Error(`invalid Notion UUID: ${raw}`);
  return `${c.slice(0, 8)}-${c.slice(8, 12)}-${c.slice(12, 16)}-${c.slice(16, 20)}-${c.slice(20)}`;
}

function fileNameFromUrl(raw: string): string {
  try {
    const last = new URL(raw).pathname.split('/').pop() ?? '';
    try {
      return sanitizeSegment(decodeURIComponent(last), 'attachment');
    } catch {
      return sanitizeSegment(last, 'attachment');
    }
  } catch {
    return 'attachment';
  }
}

function parseFileObj(raw: unknown) {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null;
  const [f, ext, up] = [raw.file, raw.external, raw.file_upload].map((x) =>
    isRecord(x) ? x : undefined,
  );
  return {
    type: raw.type,
    name: K.optStr(raw.name),
    url: K.optStr(f?.url) ?? K.optStr(ext?.url),
    expiryTime: K.optStr(f?.expiry_time),
    fileUploadId: K.optStr(up?.id),
  };
}
type FileObj = NonNullable<ReturnType<typeof parseFileObj>>;
type NotionProp = Record<string, unknown> & {
  id: string | undefined;
  type: string;
  has_more: boolean | undefined;
};
type NotionBlock = Record<string, unknown> & {
  id: string;
  type: string;
  has_children: boolean | undefined;
};

function parsePage(raw: unknown, l: string) {
  const o = K.asObj(raw, l);
  let properties: Record<string, NotionProp> | undefined;
  if (o.properties !== undefined) {
    properties = {};
    for (const [k, v] of Object.entries(K.asObj(o.properties, l))) {
      const p = K.asObj(v, l);
      properties[k] = {
        ...p,
        id: K.optStr(p.id),
        type: K.reqStr(p.type, l),
        has_more: K.optBool(p.has_more),
      };
    }
  }
  return {
    object: K.optStr(o.object),
    id: K.reqStr(o.id, l),
    url: K.optStr(o.url),
    lastEditedTime: K.optStr(o.last_edited_time),
    archived: K.optBool(o.archived),
    inTrash: K.optBool(o.in_trash),
    properties,
    title: Array.isArray(o.title) ? o.title : undefined,
  };
}
type NotionPage = ReturnType<typeof parsePage>;

const parseBlock = (raw: unknown, l: string): NotionBlock => {
  const o = K.asObj(raw, l);
  return {
    ...o,
    id: K.reqStr(o.id, l),
    type: K.reqStr(o.type, l),
    has_children: K.optBool(o.has_children),
  };
};

const richPlain = (items: unknown) =>
  Array.isArray(items) ? items.map((i) => (isRecord(i) ? K.str(i.plain_text) : '')).join('') : '';
const joinRecs = (v: unknown, fn: (e: Record<string, unknown>) => string) =>
  Array.isArray(v) ? v.filter(isRecord).map(fn).join(', ') : '';

function propValue(prop: NotionProp): string {
  const [v, t] = [prop[prop.type], prop.type];
  if (t === 'title' || t === 'rich_text') return richPlain(v);
  if (t === 'number' || t === 'checkbox') return v == null ? '' : String(v);
  if (t === 'select' || t === 'status') return isRecord(v) ? K.str(v.name) : '';
  if (t === 'multi_select') return joinRecs(v, (e) => K.str(e.name));
  if (t === 'date')
    return isRecord(v) && typeof v.start === 'string'
      ? `${v.start}${K.optStr(v.end) ? ` → ${K.str(v.end)}` : ''}`
      : '';
  if (['url', 'email', 'phone_number', 'created_time', 'last_edited_time'].includes(t))
    return K.str(v);
  if (t === 'relation') return joinRecs(v, (e) => K.str(e.id));
  if (t === 'people') return joinRecs(v, (e) => K.optStr(e.name) ?? K.optStr(e.id) ?? '');
  if (t === 'files')
    return Array.isArray(v)
      ? v
          .map((e) => {
            const f = parseFileObj(e);
            return f ? (f.name ?? fileNameFromUrl(f.url ?? '')) : '';
          })
          .join(', ')
      : '';
  if (t === 'unique_id')
    return isRecord(v) && K.optNum(v.number) !== undefined ? `${K.str(v.prefix)}${v.number}` : '';
  if (t === 'created_by' || t === 'last_edited_by')
    return isRecord(v) ? (K.optStr(v.name) ?? K.optStr(v.id) ?? '') : '';
  if (t === 'formula' && isRecord(v)) {
    if (typeof v.string === 'string') return v.string;
    if (typeof v.number === 'number' || typeof v.boolean === 'boolean')
      return String(v.number ?? v.boolean);
    return isRecord(v.date) ? K.str(v.date.start) : '';
  }
  if (t === 'rollup' && isRecord(v)) {
    if (typeof v.number === 'number') return String(v.number);
    if (v.type === 'array' && Array.isArray(v.array))
      return v.array
        .map((i) => (isRecord(i) && typeof i.type === 'string' ? propValue(i as NotionProp) : ''))
        .filter(Boolean)
        .join(', ');
    return isRecord(v.date) ? K.str(v.date.start) : '';
  }
  return '';
}

const pageTitle = (p: NotionPage) => {
  for (const prop of Object.values(p.properties ?? {}))
    if (prop.type === 'title') return richPlain(prop.title).trim();
  return richPlain(p.title).trim();
};

async function initNotion(config: K.SourceConfig, signal?: AbortSignal) {
  const rangeKind = config.settings.rangeKind;
  if (
    rangeKind !== 'notion_page' &&
    rangeKind !== 'notion_database' &&
    rangeKind !== 'notion_data_source'
  )
    throw new Error('invalid notion rangeKind');
  const resourceId = normalizeUuid(
    K.reqVal(config.settings.resourceId, 'notion resourceId is required'),
  );
  const apiKey = K.reqVal(config.credentials.apiKey, 'notion credentials.apiKey is required');
  const base = trimSlash(config.url.trim() || NOTION_API);
  const net = K.netOpts(config);
  await K.validateSourceUrl(base, net);
  const headers = { authorization: `Bearer ${apiKey}`, 'notion-version': NOTION_VERSION };
  return { rangeKind, resourceId, headers, net, http: K.createClient(base, headers, net, signal) };
}

type NotionCtx = Awaited<ReturnType<typeof initNotion>> & {
  signal: AbortSignal | undefined;
  col: K.SourceCollector;
  visitedPages: Set<string>;
  visitedDbs: Set<string>;
  visitedDs: Set<string>;
};

const fetchPage = async (ctx: NotionCtx, id: string) =>
  parsePage(await ctx.http.obj(`/v1/pages/${K.enc(id)}`, 'notion page'), 'notion page');

const fetchDb = async (http: NotionCtx['http'], dbId: string) => {
  const o = await http.obj(`/v1/databases/${K.enc(dbId)}`, 'notion database');
  K.reqStr(o.id, 'notion database');
  const dsIds = K.asArr(o.data_sources, 'notion database').map((d) =>
    K.reqStr(K.asObj(d, 'notion database').id, 'notion database'),
  );
  return { title: richPlain(o.title).trim(), dsIds };
};

const parseListPage = (
  o: Record<string, unknown>,
  label: string,
  opts?: { requireList?: boolean; incompleteMsg?: (r: string) => string },
) => {
  if (opts?.requireList && o.object !== 'list') K.badSchema(label);
  if (opts?.incompleteMsg && isRecord(o.request_status) && o.request_status.type === 'incomplete')
    throw new K.SourceTruncatedError(
      opts.incompleteMsg(K.optStr(o.request_status.incomplete_reason) ?? 'unknown reason'),
    );
  return {
    results: K.asArr(o.results, label),
    hasMore: K.reqBool(o.has_more, label),
    next: K.optStr(o.next_cursor) ?? '',
  };
};

const pageOut = <T>(items: T[], hasMore: boolean, next: string) =>
  hasMore ? { items, ...(next ? { next } : {}), hasMore: true } : { items, hasMore: false };

async function fetchBlockFile(ctx: NotionCtx, blockId: string): Promise<FileObj> {
  const b = parseBlock(
    await ctx.http.obj(`/v1/blocks/${K.enc(blockId)}`, 'notion block'),
    'notion block',
  );
  const f = parseFileObj(b[b.type]);
  if (!f) throw new Error(`notion block ${blockId} file upload has no readable shape`);
  if (!f.url) throw new Error(`notion block ${blockId} file upload did not resolve to a URL`);
  return f;
}

async function completeProps(
  ctx: NotionCtx,
  pageId: string,
  page: NotionPage,
): Promise<NotionPage> {
  if (!page.properties) return page;
  const entries = Object.entries(page.properties);
  if (!entries.some(([, p]) => p.has_more === true || ALWAYS_COMPLETE_PROPS.has(p.type)))
    return page;
  const props: Record<string, NotionProp> = {};
  for (const [name, prop] of entries) {
    if (prop.has_more !== true && !ALWAYS_COMPLETE_PROPS.has(prop.type)) {
      props[name] = prop;
      continue;
    }
    if (!PAGINATED_PROPS.has(prop.type))
      throw new Error(
        `notion property ${name} on ${pageId} reports has_more for unsupported type ${prop.type}`,
      );
    if (!prop.id)
      throw new Error(
        `notion property ${name} on ${pageId} has no property id; cannot prove complete`,
      );
    const pid = prop.id;
    const values = await K.paginate<unknown>({
      label: `notion property ${name} on ${pageId}`,
      cursorName: 'next_cursor',
      initial: '',
      page: async (cur) => {
        const l = 'notion page property';
        const q = K.qs({ page_size: 100, start_cursor: cur });
        const res = parseListPage(
          await ctx.http.obj(`/v1/pages/${K.enc(pageId)}/properties/${K.enc(pid)}?${q}`, l),
          l,
          { requireList: true },
        );
        const vals = res.results.map((raw) => {
          const item = K.asObj(raw, l);
          const t = K.reqStr(item.type, l);
          if (t !== prop.type)
            throw new Error(
              `notion property ${name} on ${pageId} returned ${t} instead of ${prop.type}`,
            );
          if (item[t] === undefined)
            throw new Error(`notion property ${name} on ${pageId} has no ${t} value`);
          return item[t];
        });
        return pageOut(vals, res.hasMore, res.next);
      },
    });
    const inline = prop[prop.type];
    if (!values.length && Array.isArray(inline) && inline.length)
      throw new Error(`notion property ${name} on ${pageId} returned no items`);
    props[name] = { ...prop, [prop.type]: values, has_more: false };
  }
  return { ...page, properties: props };
}

async function collectBlocks(ctx: NotionCtx, rootId: string): Promise<NotionBlock[]> {
  const result: NotionBlock[] = [];
  const pending = [rootId];
  const visited = new Set<string>();
  for (let i = 0; i < pending.length; i += 1) {
    const cid = pending[i] as string;
    if (visited.has(cid)) continue;
    visited.add(cid);
    const kids = await K.paginate<NotionBlock>({
      label: `notion block pagination for ${cid}`,
      cursorName: 'next_cursor',
      initial: '',
      page: async (cur, collected) => {
        const l = 'notion block children';
        const path = `/v1/blocks/${K.enc(cid)}/children?${K.qs({ page_size: 100, start_cursor: cur })}`;
        const incompleteMsg = (rs: string) =>
          `notion block children for ${cid} are incomplete (${rs})`;
        const res = parseListPage(await ctx.http.obj(path, l), l, { incompleteMsg });
        const items = res.results.map((b) => parseBlock(b, l));
        if (collected.length + items.length > MAX_BLOCKS)
          throw new K.SourceTruncatedError(`notion block tree exceeded ${MAX_BLOCKS} blocks`);
        return pageOut(items, res.hasMore, res.next);
      },
    });
    for (const b of kids) {
      if (result.length >= MAX_BLOCKS)
        throw new K.SourceTruncatedError(`notion block tree exceeded ${MAX_BLOCKS} blocks`);
      result.push(b);
      if (b.has_children === true && b.type !== 'child_page' && b.type !== 'child_database')
        pending.push(b.id);
    }
  }
  return result;
}

async function queryDataSource(ctx: NotionCtx, dsId: string): Promise<NotionPage[]> {
  const key = compactId(dsId);
  if (ctx.visitedDs.has(key)) return [];
  ctx.visitedDs.add(key);
  return K.paginate<NotionPage>({
    label: `notion data source ${dsId} pagination`,
    cursorName: 'next_cursor',
    initial: '',
    page: async (cur, collected) => {
      const l = 'notion data source query';
      const extra: Partial<K.FetchOptions> = {
        method: 'POST',
        headers: { ...ctx.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ page_size: 100, ...(cur ? { start_cursor: cur } : {}) }),
      };
      const incompleteMsg = (rs: string) =>
        `notion data source ${dsId} query is incomplete (${rs}); split the range`;
      const res = parseListPage(
        await ctx.http.obj(`/v1/data_sources/${K.enc(dsId)}/query`, l, extra),
        l,
        { incompleteMsg },
      );
      const rows: NotionPage[] = [];
      for (const raw of res.results) {
        const item = K.asObj(raw, l);
        if (item.object === 'data_source')
          rows.push(...(await queryDataSource(ctx, K.reqStr(item.id, l))));
        else if (item.object === 'page') rows.push(parsePage(item, l));
        else K.badSchema(l);
      }
      if (collected.length + rows.length >= DS_LIMIT)
        throw new K.SourceTruncatedError(
          `notion data source ${dsId} reached the ${DS_LIMIT} result limit; split the range`,
        );
      return pageOut(rows, res.hasMore, res.next);
    },
  });
}

async function emitAttachment(
  ctx: NotionCtx,
  extId: string,
  pageId: string,
  pageUrl: string,
  prefix: string[],
  initial: FileObj,
  refresh?: () => Promise<FileObj>,
) {
  let file = initial;
  const reqUrl = (f: FileObj) => {
    if (!f.url) throw new Error(`notion attachment ${extId} has no download URL`);
    return f.url;
  };
  let url = reqUrl(file);
  const dlOpts: K.FetchOptions = { ...ctx.net, ...K.signalOpt(ctx.signal), authFailure: 'item' };
  let refreshed = false;
  const exp = file.expiryTime ? Date.parse(file.expiryTime) : Number.NaN;
  if (refresh && Number.isFinite(exp) && exp <= Date.now()) {
    file = await refresh();
    refreshed = true;
    url = reqUrl(file);
  }
  let res: Response;
  try {
    res = await K.fetchChecked(url, dlOpts);
  } catch (err) {
    if (refreshed || !refresh || !(err instanceof Error && /^HTTP (401|403) /.test(err.message)))
      throw err;
    file = await refresh();
    url = reqUrl(file);
    res = await K.fetchChecked(url, dlOpts);
  }
  const bytes = await K.readBytesCapped(res, `notion attachment ${extId}`);
  if (!bytes.length) throw new Error(`notion attachment ${extId} is empty`);
  const rawName = file.name?.trim() || fileNameFromUrl(url);
  const ext = K.extDot(rawName);
  const extMime = UNSUPPORTED_TEXT_EXTS.has(ext) ? undefined : K.mimeForExt(ext);
  const mime =
    extMime ?? K.declaredMime(res.headers.get('content-type')) ?? 'application/octet-stream';
  const safe = sanitizeSegment(rawName, 'attachment');
  const title = K.extDot(safe) ? safe : `${safe}${K.extForMime(mime, true) ?? '.bin'}`;
  const p = ctx.col.path(prefix, title, compactId(pageId));
  ctx.col.bin(extId, title, p, bytes, mime, { url: pageUrl });
}

async function walkPage(
  ctx: NotionCtx,
  rawId: string,
  prefix: string[],
  opts: { knownPage?: NotionPage; root?: boolean } = {},
): Promise<void> {
  const pageId = normalizeUuid(rawId);
  if (ctx.visitedPages.has(pageId)) return;
  ctx.visitedPages.add(pageId);
  const extId = `notion:page:${pageId}`;

  let loaded = opts.knownPage;
  if (!loaded) {
    try {
      loaded = await fetchPage(ctx, pageId);
    } catch (err) {
      if (err instanceof K.SourceAuthError || opts.root || K.isAbort(err, ctx.signal)) throw err;
      ctx.col.fail(extId, pageId, err, true);
      return;
    }
  }
  if (loaded.archived === true || loaded.inTrash === true) {
    if (opts.root) throw new Error(`notion root page ${pageId} is archived or in trash`);
    return;
  }
  const initialPage = loaded;
  const page = await ctx.col.guard(extId, pageTitle(initialPage) || pageId, ctx.signal, () =>
    completeProps(ctx, pageId, initialPage),
  );
  if (!page) return;

  const title = sanitizeSegment(pageTitle(page) || 'Untitled', pageId);
  const pagePath = [...prefix, title];
  const attPre = [...pagePath, 'attachments'];
  const pageUrl = page.url ?? `https://www.notion.so/${compactId(pageId)}`;

  const markdown = await ctx.col.guard(extId, title, ctx.signal, async () => {
    const l = 'notion page markdown';
    const o = await ctx.http.obj(`/v1/pages/${K.enc(pageId)}/markdown?markdown_version=v2`, l);
    const [id, text, trunc] = [
      K.reqStr(o.id, l),
      K.reqStr(o.markdown, l),
      K.reqBool(o.truncated, l),
    ];
    const unknownIds = K.strArr(K.asArr(o.unknown_block_ids, l));
    const warnings = Array.isArray(o.warnings) ? o.warnings : [];
    if (compactId(id) !== compactId(pageId))
      throw new Error(`notion markdown id ${id} did not match page ${pageId}`);
    if (trunc) throw new K.SourceTruncatedError(`notion markdown for ${pageId} is truncated`);
    if (unknownIds.length)
      throw new K.SourceTruncatedError(
        `notion markdown for ${pageId} has unknown blocks: ${unknownIds.join(', ')}`,
      );
    if (warnings.length)
      throw new K.SourceTruncatedError(`notion markdown for ${pageId} returned warnings`);
    return text;
  });

  if (markdown !== undefined) {
    const lines = [`# ${title}`];
    for (const [name, prop] of Object.entries(page.properties ?? {})) {
      if (prop.type === 'title') continue;
      const val = propValue(prop)
        .replace(/\s*\n\s*/g, ' ')
        .trim();
      if (val) lines.push(`- ${name}: ${val}`);
    }
    if (markdown.trim()) lines.push('', markdown.trim());
    const mdPath = ctx.col.uniquePath(`${pagePath.join('/')}.md`, compactId(pageId));
    ctx.col.md(extId, title, mdPath, `${lines.join('\n')}\n`, {
      url: pageUrl,
      ...(page.lastEditedTime ? { rev: page.lastEditedTime } : {}),
    });
    for (const [name, prop] of Object.entries(page.properties ?? {})) {
      if (prop.type !== 'files' || !Array.isArray(prop.files)) continue;
      for (const [idx, rawFile] of prop.files.entries()) {
        const file = parseFileObj(rawFile);
        if (!file) continue;
        const fid = file.fileUploadId ?? String(idx);
        const attId = `notion:file:${pageId}:${prop.id ?? name}:${fid}`;
        const refresh = async () => {
          const fp = (await fetchPage(ctx, pageId)).properties?.[name];
          if (fp?.type !== 'files' || !Array.isArray(fp.files))
            throw new Error(`notion page ${pageId} property ${name} is no longer a files property`);
          const list = fp.files.map(parseFileObj).filter((x): x is FileObj => x !== null);
          const hit =
            file.fileUploadId === undefined
              ? list[idx]
              : list.find((e) => e.fileUploadId === file.fileUploadId);
          if (!hit)
            throw new Error(
              `notion page ${pageId} property ${name} no longer has attachment ${fid}`,
            );
          return hit;
        };
        await ctx.col.guard(attId, file.name ?? `${name} ${idx}`, ctx.signal, () =>
          emitAttachment(ctx, attId, pageId, pageUrl, attPre, file, refresh),
        );
      }
    }
  }

  const blocks = await ctx.col.guard(extId, title, ctx.signal, () => collectBlocks(ctx, pageId));
  if (!blocks) return;
  for (const b of blocks) {
    if (b.type === 'child_page') await walkPage(ctx, b.id, pagePath);
    else if (b.type === 'child_database') await walkDatabase(ctx, b.id, pagePath);
    else if (
      markdown !== undefined &&
      ['file', 'pdf', 'image', 'video', 'audio'].includes(b.type)
    ) {
      const attId = `notion:file:${pageId}:${b.id}`;
      if (b.type === 'video' || b.type === 'audio') {
        ctx.col.fail(attId, b.type, new Error(`unsupported notion block type ${b.type}`), false);
        continue;
      }
      const parsed = parseFileObj(b[b.type]);
      if (!parsed) {
        ctx.col.fail(attId, b.type, new Error(`invalid notion ${b.type} block`), false);
        continue;
      }
      await ctx.col.guard(attId, b.type, ctx.signal, async () => {
        const file = parsed.url
          ? parsed
          : parsed.fileUploadId
            ? await fetchBlockFile(ctx, b.id)
            : null;
        if (!file) throw new Error(`notion block ${b.id} has no downloadable file URL`);
        await emitAttachment(ctx, attId, pageId, pageUrl, attPre, file, () =>
          fetchBlockFile(ctx, b.id),
        );
      });
    }
  }
}

async function walkDatabase(ctx: NotionCtx, rawDbId: string, prefix: string[]): Promise<void> {
  const dbId = normalizeUuid(rawDbId);
  if (ctx.visitedDbs.has(dbId)) return;
  ctx.visitedDbs.add(dbId);
  const { title, dsIds } = await fetchDb(ctx.http, dbId);
  const nextPrefix = title ? [...prefix, sanitizeSegment(title, dbId)] : prefix;
  for (const dsId of dsIds) {
    for (const rec of await queryDataSource(ctx, dsId))
      if (rec.archived !== true && rec.inTrash !== true)
        await walkPage(ctx, rec.id, nextPrefix, { knownPage: rec });
  }
}

export async function readNotion({
  config,
  cursor,
  signal,
  col,
}: K.ReadCtx): Promise<K.SourceSnapshot> {
  const prev = K.parseCursor(cursor);
  const ctx: NotionCtx = {
    ...(await initNotion(config, signal)),
    signal,
    col,
    visitedPages: new Set(),
    visitedDbs: new Set(),
    visitedDs: new Set(),
  };
  if (ctx.rangeKind === 'notion_page') await walkPage(ctx, ctx.resourceId, [], { root: true });
  else if (ctx.rangeKind === 'notion_database') await walkDatabase(ctx, ctx.resourceId, []);
  else
    for (const rec of await queryDataSource(ctx, ctx.resourceId))
      if (rec.archived !== true && rec.inTrash !== true)
        await walkPage(ctx, rec.id, [], { knownPage: rec });
  return col.snapshot(prev);
}

export async function probeNotion(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  const { rangeKind, resourceId, http } = await initNotion(config, signal);
  if (rangeKind === 'notion_page')
    parsePage(await http.obj(`/v1/pages/${K.enc(resourceId)}`, 'notion page'), 'notion page');
  else if (rangeKind === 'notion_database') await fetchDb(http, resourceId);
  else
    K.reqStr(
      (await http.obj(`/v1/data_sources/${K.enc(resourceId)}`, 'notion data source')).id,
      'notion data source',
    );
}
