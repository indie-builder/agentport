import { isRecord } from '@agentport/core/record';

import * as K from './connector-kit.js';

const [NOTION_API, NOTION_VERSION, MAX_BLOCKS, DS_LIMIT] = ['https://api.notion.com', '2026-03-11', 50_000, 10_000];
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
      return K.sanitizeSegment(decodeURIComponent(last), 'attachment');
    } catch {
      return K.sanitizeSegment(last, 'attachment');
    }
  } catch {
    return 'attachment';
  }
}

function parseFileObj(raw: unknown) {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null;
  const [f, ext, up] = [K.rec(raw.file), K.rec(raw.external), K.rec(raw.file_upload)];
  return {
    type: raw.type,
    name: K.optStr(raw.name),
    url: K.optStr(f?.url) ?? K.optStr(ext?.url),
    expiryTime: K.optStr(f?.expiry_time),
    fileUploadId: K.optStr(up?.id),
  };
}
type FileObj = NonNullable<ReturnType<typeof parseFileObj>>;
type NotionProp = Record<string, unknown> & { id: string | undefined; type: string; has_more: boolean | undefined };
type NotionBlock = Record<string, unknown> & { id: string; type: string; has_children: boolean | undefined };

function parsePage(raw: unknown, l: string) {
  const o = K.asObj(raw, l);
  let properties: Record<string, NotionProp> | undefined;
  if (o.properties !== undefined) {
    properties = {};
    for (const [k, v] of Object.entries(K.asObj(o.properties, l))) {
      const p = K.asObj(v, l);
      properties[k] = { ...p, id: K.optStr(p.id), type: K.reqStr(p.type, l), has_more: K.optBool(p.has_more) };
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
  return { ...o, id: K.reqStr(o.id, l), type: K.reqStr(o.type, l), has_children: K.optBool(o.has_children) };
};
const richPlain = (items: unknown) =>
  Array.isArray(items) ? items.map((i) => K.str(K.rec(i)?.plain_text)).join('') : '';
const joinRecs = (v: unknown, fn: (e: Record<string, unknown>) => string) =>
  Array.isArray(v) ? v.filter(isRecord).map(fn).join(', ') : '';

function propValue(prop: NotionProp): string {
  const [v, t] = [prop[prop.type], prop.type];
  if (t === 'title' || t === 'rich_text') return richPlain(v);
  if (t === 'number' || t === 'checkbox') return typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
  if (t === 'select' || t === 'status') return K.str(K.rec(v)?.name);
  if (t === 'multi_select') return joinRecs(v, (e) => K.str(e.name));
  if (t === 'date') {
    const d = K.rec(v);
    return typeof d?.start === 'string' ? `${d.start}${K.optStr(d.end) ? ` → ${K.str(d.end)}` : ''}` : '';
  }
  if (['url', 'email', 'phone_number', 'created_time', 'last_edited_time'].includes(t)) return K.str(v);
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
  if (t === 'unique_id') {
    const [u, num] = [K.rec(v), K.optNum(K.rec(v)?.number)];
    return num !== undefined ? `${K.str(u?.prefix)}${num}` : '';
  }
  if (t === 'created_by' || t === 'last_edited_by') return K.optStr(K.rec(v)?.name) ?? K.optStr(K.rec(v)?.id) ?? '';
  if (t === 'formula' && isRecord(v))
    return typeof v.string === 'string'
      ? v.string
      : typeof v.number === 'number' || typeof v.boolean === 'boolean'
        ? String(v.number ?? v.boolean)
        : K.str(K.rec(v.date)?.start);
  if (t === 'rollup' && isRecord(v))
    return typeof v.number === 'number'
      ? String(v.number)
      : v.type === 'array' && Array.isArray(v.array)
        ? v.array
            .map((i) => (isRecord(i) && typeof i.type === 'string' ? propValue(i as NotionProp) : ''))
            .filter(Boolean)
            .join(', ')
        : K.str(K.rec(v.date)?.start);
  return '';
}

const pageTitle = (p: NotionPage) => {
  for (const prop of Object.values(p.properties ?? {})) if (prop.type === 'title') return richPlain(prop.title).trim();
  return richPlain(p.title).trim();
};

async function initNotion(config: K.SourceConfig, signal?: AbortSignal) {
  const rangeKind = K.oneOf(
    config.settings.rangeKind,
    ['notion_page', 'notion_database', 'notion_data_source'] as const,
    'invalid notion rangeKind',
  );
  const resourceId = normalizeUuid(K.reqVal(config.settings.resourceId, 'notion resourceId is required'));
  const apiKey = K.reqVal(config.credentials.apiKey, 'notion credentials.apiKey is required');
  const [base, net] = [K.trimSlash(config.url.trim() || NOTION_API), K.netOpts(config)];
  await K.validateSourceUrl(base, net);
  const headers = { authorization: `Bearer ${apiKey}`, 'notion-version': NOTION_VERSION };
  return { rangeKind, resourceId, net, http: K.createClient(base, headers, net, signal) };
}

type NotionCtx = Awaited<ReturnType<typeof initNotion>> & {
  signal: AbortSignal | undefined;
  col: K.SourceCollector;
  seenPage: (id: string) => boolean;
  seenDb: (id: string) => boolean;
  seenDs: (id: string) => boolean;
};

const fetchPage = async (ctx: NotionCtx, id: string) =>
  parsePage(await ctx.http.obj(`/v1/pages/${K.enc(id)}`, 'notion page'), 'notion page');
const fetchDb = async (http: NotionCtx['http'], dbId: string) => {
  const o = await http.obj(`/v1/databases/${K.enc(dbId)}`, 'notion database');
  K.reqStr(o.id, 'notion database');
  return {
    title: richPlain(o.title).trim(),
    dsIds: K.asArr(o.data_sources, 'notion database').map((d) =>
      K.reqStr(K.asObj(d, 'notion database').id, 'notion database'),
    ),
  };
};

function notionPaginate<T>(
  label: string,
  resLabel: string,
  fetchObj: (cur: string) => Promise<Record<string, unknown>>,
  mapResults: (results: unknown[], count: number) => Promise<T[]> | T[],
  opts?: { requireList?: boolean; incompleteMsg?: (r: string) => string },
) {
  return K.paginate(
    label,
    '',
    async (cur, count) => {
      const o = await fetchObj(cur);
      if (opts?.requireList && o.object !== 'list') K.badSchema(resLabel);
      const rs = K.rec(o.request_status);
      if (opts?.incompleteMsg && rs?.type === 'incomplete')
        throw new K.SourceTruncatedError(opts.incompleteMsg(K.optStr(rs.incomplete_reason) ?? 'unknown reason'));
      const items = await mapResults(K.asArr(o.results, resLabel), count);
      return { items, next: K.optStr(o.next_cursor) ?? '', hasMore: K.reqBool(o.has_more, resLabel) };
    },
    { cursorName: 'next_cursor' },
  );
}

async function fetchBlockFile(ctx: NotionCtx, blockId: string): Promise<FileObj> {
  const b = parseBlock(await ctx.http.obj(`/v1/blocks/${K.enc(blockId)}`, 'notion block'), 'notion block');
  const f = parseFileObj(b[b.type]);
  if (!f) throw new Error(`notion block ${blockId} file upload has no readable shape`);
  if (!f.url) throw new Error(`notion block ${blockId} file upload did not resolve to a URL`);
  return f;
}

async function completeProps(ctx: NotionCtx, pageId: string, page: NotionPage): Promise<NotionPage> {
  const entries = Object.entries(page.properties ?? {});
  if (!entries.some(([, p]) => p.has_more === true || ALWAYS_COMPLETE_PROPS.has(p.type))) return page;
  const props: Record<string, NotionProp> = {};
  for (const [name, prop] of entries) {
    if (prop.has_more !== true && !ALWAYS_COMPLETE_PROPS.has(prop.type)) {
      props[name] = prop;
      continue;
    }
    if (!PAGINATED_PROPS.has(prop.type))
      throw new Error(`notion property ${name} on ${pageId} reports has_more for unsupported type ${prop.type}`);
    if (!prop.id) throw new Error(`notion property ${name} on ${pageId} has no property id; cannot prove complete`);
    const pid = prop.id;
    const l = 'notion page property';
    const values = await notionPaginate(
      `notion property ${name} on ${pageId}`,
      l,
      (cur) =>
        ctx.http.obj(
          `/v1/pages/${K.enc(pageId)}/properties/${K.enc(pid)}?${K.qs({ page_size: 100, start_cursor: cur })}`,
          l,
        ),
      (results) =>
        results.map((raw) => {
          const item = K.asObj(raw, l);
          const t = K.reqStr(item.type, l);
          if (t !== prop.type)
            throw new Error(`notion property ${name} on ${pageId} returned ${t} instead of ${prop.type}`);
          if (item[t] === undefined) throw new Error(`notion property ${name} on ${pageId} has no ${t} value`);
          return item[t];
        }),
      { requireList: true },
    );
    const inline = prop[prop.type];
    if (!values.length && Array.isArray(inline) && inline.length)
      throw new Error(`notion property ${name} on ${pageId} returned no items`);
    props[name] = { ...prop, [prop.type]: values, has_more: false };
  }
  return { ...page, properties: props };
}

async function collectBlocks(ctx: NotionCtx, rootId: string): Promise<NotionBlock[]> {
  const [result, pending, seen] = [[] as NotionBlock[], [rootId], K.once()];
  for (const cid of pending) {
    if (!seen(cid)) continue;
    const l = 'notion block children';
    const kids = await notionPaginate(
      `notion block pagination for ${cid}`,
      l,
      (cur) => ctx.http.obj(`/v1/blocks/${K.enc(cid)}/children?${K.qs({ page_size: 100, start_cursor: cur })}`, l),
      (results, count) => {
        const items = results.map((b) => parseBlock(b, l));
        if (count + items.length > MAX_BLOCKS)
          throw new K.SourceTruncatedError(`notion block tree exceeded ${MAX_BLOCKS} blocks`);
        return items;
      },
      { incompleteMsg: (rs) => `notion block children for ${cid} are incomplete (${rs})` },
    );
    for (const b of kids) {
      if (result.length >= MAX_BLOCKS)
        throw new K.SourceTruncatedError(`notion block tree exceeded ${MAX_BLOCKS} blocks`);
      result.push(b);
      if (b.has_children === true && b.type !== 'child_page' && b.type !== 'child_database') pending.push(b.id);
    }
  }
  return result;
}

async function queryDataSource(ctx: NotionCtx, dsId: string): Promise<NotionPage[]> {
  if (!ctx.seenDs(compactId(dsId))) return [];
  const l = 'notion data source query';
  return notionPaginate(
    `notion data source ${dsId} pagination`,
    l,
    (cur) =>
      ctx.http.post(
        `/v1/data_sources/${K.enc(dsId)}/query`,
        { page_size: 100, ...(cur ? { start_cursor: cur } : {}) },
        l,
      ),
    async (results, count) => {
      const items: NotionPage[] = [];
      for (const raw of results) {
        const item = K.asObj(raw, l);
        if (item.object === 'data_source') items.push(...(await queryDataSource(ctx, K.reqStr(item.id, l))));
        else if (item.object === 'page') items.push(parsePage(item, l));
        else K.badSchema(l);
      }
      if (count + items.length >= DS_LIMIT)
        throw new K.SourceTruncatedError(
          `notion data source ${dsId} reached the ${DS_LIMIT} result limit; split the range`,
        );
      return items;
    },
    { incompleteMsg: (rs) => `notion data source ${dsId} query is incomplete (${rs}); split the range` },
  );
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
  const reqUrl = (f: FileObj) =>
    f.url ||
    (() => {
      throw new Error(`notion attachment ${extId} has no download URL`);
    })();
  let [url, refreshed] = [reqUrl(file), false];
  const dlOpts: K.FetchOptions = { ...ctx.net, ...K.signalOpt(ctx.signal), authFailure: 'item' };
  const exp = file.expiryTime ? Date.parse(file.expiryTime) : Number.NaN;
  if (refresh && Number.isFinite(exp) && exp <= Date.now()) {
    [file, refreshed] = [await refresh(), true];
    url = reqUrl(file);
  }
  let res: Response;
  try {
    res = await K.fetchChecked(url, dlOpts);
  } catch (err) {
    if (refreshed || !refresh || !(err instanceof Error && /^HTTP (401|403) /.test(err.message))) throw err;
    file = await refresh();
    res = await K.fetchChecked((url = reqUrl(file)), dlOpts);
  }
  const bytes = await K.readBytesCapped(res, `notion attachment ${extId}`);
  if (!bytes.length) throw new Error(`notion attachment ${extId} is empty`);
  const rawName = file.name?.trim() || fileNameFromUrl(url);
  const ext = K.extDot(rawName);
  const mime =
    (UNSUPPORTED_TEXT_EXTS.has(ext) ? undefined : K.mimeForExt(ext)) ??
    K.declaredMime(res.headers.get('content-type')) ??
    'application/octet-stream';
  const title = K.ensureFileExt(K.sanitizeSegment(rawName, 'attachment'), mime, '.bin');
  ctx.col.bin(extId, title, ctx.col.path(prefix, title, compactId(pageId)), bytes, mime, { url: pageUrl });
}

async function walkPage(
  ctx: NotionCtx,
  rawId: string,
  prefix: string[],
  opts: { knownPage?: NotionPage; root?: boolean } = {},
): Promise<void> {
  const pageId = normalizeUuid(rawId);
  if (!ctx.seenPage(pageId)) return;
  const extId = `notion:page:${pageId}`;

  let loaded = opts.knownPage;
  if (!loaded) {
    try {
      loaded = await fetchPage(ctx, pageId);
    } catch (err) {
      if (err instanceof K.SourceAuthError || opts.root || K.isAbort(err, ctx.signal)) throw err;
      return ctx.col.fail(extId, pageId, err, true);
    }
  }
  if (loaded.archived === true || loaded.inTrash === true) {
    if (opts.root) throw new Error(`notion root page ${pageId} is archived or in trash`);
    return;
  }
  const page = await ctx.col.guard(extId, pageTitle(loaded) || pageId, ctx.signal, () =>
    completeProps(ctx, pageId, loaded),
  );
  if (!page) return;

  const title = K.sanitizeSegment(pageTitle(page) || 'Untitled', pageId);
  const [pagePath, pageUrl] = [[...prefix, title], page.url ?? `https://www.notion.so/${compactId(pageId)}`];
  const attPre = [...pagePath, 'attachments'];

  const markdown = await ctx.col.guard(extId, title, ctx.signal, async () => {
    const l = 'notion page markdown';
    const o = await ctx.http.obj(`/v1/pages/${K.enc(pageId)}/markdown?markdown_version=v2`, l);
    const [id, text, truncated] = [K.reqStr(o.id, l), K.reqStr(o.markdown, l), K.reqBool(o.truncated, l)];
    const unknownIds = K.strArr(K.asArr(o.unknown_block_ids, l));
    if (compactId(id) !== compactId(pageId)) throw new Error(`notion markdown id ${id} did not match page ${pageId}`);
    if (truncated) throw new K.SourceTruncatedError(`notion markdown for ${pageId} is truncated`);
    if (unknownIds.length)
      throw new K.SourceTruncatedError(`notion markdown for ${pageId} has unknown blocks: ${unknownIds.join(', ')}`);
    if (Array.isArray(o.warnings) && o.warnings.length)
      throw new K.SourceTruncatedError(`notion markdown for ${pageId} returned warnings`);
    return text;
  });

  if (markdown !== undefined) {
    const propEntries = Object.entries(page.properties ?? {});
    const lines = [
      `# ${title}`,
      ...propEntries.flatMap(([name, prop]) => {
        if (prop.type === 'title') return [];
        const val = propValue(prop)
          .replace(/\s*\n\s*/g, ' ')
          .trim();
        return val ? [`- ${name}: ${val}`] : [];
      }),
      ...(markdown.trim() ? ['', markdown.trim()] : []),
    ];
    ctx.col.md(
      extId,
      title,
      ctx.col.uniquePath(`${pagePath.join('/')}.md`, compactId(pageId)),
      `${lines.join('\n')}\n`,
      {
        url: pageUrl,
        ...(page.lastEditedTime ? { rev: page.lastEditedTime } : {}),
      },
    );
    for (const [name, prop] of propEntries) {
      if (prop.type !== 'files' || !Array.isArray(prop.files)) continue;
      for (const [idx, rawFile] of prop.files.entries()) {
        const file = parseFileObj(rawFile);
        if (!file) continue;
        const [fid, attId] = [
          file.fileUploadId ?? String(idx),
          `notion:file:${pageId}:${prop.id ?? name}:${file.fileUploadId ?? String(idx)}`,
        ];
        const refresh = async () => {
          const fp = (await fetchPage(ctx, pageId)).properties?.[name];
          if (fp?.type !== 'files' || !Array.isArray(fp.files))
            throw new Error(`notion page ${pageId} property ${name} is no longer a files property`);
          const list = fp.files.map(parseFileObj).filter((x): x is FileObj => x !== null);
          const hit =
            file.fileUploadId === undefined ? list[idx] : list.find((e) => e.fileUploadId === file.fileUploadId);
          if (!hit) throw new Error(`notion page ${pageId} property ${name} no longer has attachment ${fid}`);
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
    else if (markdown !== undefined && ['file', 'pdf', 'image', 'video', 'audio'].includes(b.type)) {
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
        const file = parsed.url ? parsed : parsed.fileUploadId ? await fetchBlockFile(ctx, b.id) : null;
        if (!file) throw new Error(`notion block ${b.id} has no downloadable file URL`);
        await emitAttachment(ctx, attId, pageId, pageUrl, attPre, file, () => fetchBlockFile(ctx, b.id));
      });
    }
  }
}

async function walkDatabase(ctx: NotionCtx, rawDbId: string, prefix: string[]): Promise<void> {
  const dbId = normalizeUuid(rawDbId);
  if (!ctx.seenDb(dbId)) return;
  const { title, dsIds } = await fetchDb(ctx.http, dbId);
  const nextPrefix = title ? [...prefix, K.sanitizeSegment(title, dbId)] : prefix;
  for (const dsId of dsIds)
    for (const rec of await queryDataSource(ctx, dsId))
      if (rec.archived !== true && rec.inTrash !== true) await walkPage(ctx, rec.id, nextPrefix, { knownPage: rec });
}

export async function readNotion({ config, signal, col }: K.ReadCtx): Promise<void> {
  const ctx: NotionCtx = {
    ...(await initNotion(config, signal)),
    signal,
    col,
    seenPage: K.once(),
    seenDb: K.once(),
    seenDs: K.once(),
  };
  if (ctx.rangeKind === 'notion_page') await walkPage(ctx, ctx.resourceId, [], { root: true });
  else if (ctx.rangeKind === 'notion_database') await walkDatabase(ctx, ctx.resourceId, []);
  else
    for (const rec of await queryDataSource(ctx, ctx.resourceId))
      if (rec.archived !== true && rec.inTrash !== true) await walkPage(ctx, rec.id, [], { knownPage: rec });
}

export async function probeNotion(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  const { rangeKind, resourceId, http } = await initNotion(config, signal);
  if (rangeKind === 'notion_page')
    parsePage(await http.obj(`/v1/pages/${K.enc(resourceId)}`, 'notion page'), 'notion page');
  else if (rangeKind === 'notion_database') await fetchDb(http, resourceId);
  else
    K.reqStr((await http.obj(`/v1/data_sources/${K.enc(resourceId)}`, 'notion data source')).id, 'notion data source');
}
