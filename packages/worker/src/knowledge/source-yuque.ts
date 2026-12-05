import { isRecord } from '@agentport/core/record';
import * as K from './connector-kit.js';
import { sanitizeSegment, trimSlash } from './source-paths.js';

const YUQUE_API = 'https://www.yuque.com';
const PAGE_SIZE = 100;

const posInt = (v: unknown, l: string) => {
  const n = K.reqNum(v, l);
  return Number.isSafeInteger(n) && n > 0 ? n : K.badSchema(l);
};
const optStatus = (v: unknown, l: string) =>
  v === undefined || typeof v === 'string' || (typeof v === 'number' && Number.isInteger(v))
    ? v
    : K.badSchema(l);

const parseDoc = (raw: unknown, l: string) => {
  const o = K.asObj(raw, l);
  return {
    id: posInt(o.id, l),
    type: K.reqStr(o.type, l),
    slug: K.optStr(o.slug),
    title: K.reqStr(o.title, l),
    status: optStatus(o.status, l),
    updatedAt: K.optStr(o.content_updated_at),
    format: K.optStr(o.format),
    body: K.optStr(o.body),
    bodyHtml: K.optStr(o.body_html),
    bookNs: isRecord(o.book) ? K.optStr(o.book.namespace) : undefined,
  };
};

const parseList = (raw: unknown) => {
  const o = K.asObj(raw, 'yuque docs');
  const data = K.asArr(o.data, 'yuque docs').map((x) => parseDoc(x, 'yuque docs'));
  const total = isRecord(o.meta) ? K.optNum(o.meta.total) : undefined;
  if (total !== undefined && (!Number.isSafeInteger(total) || total < 0)) K.badSchema('yuque docs');
  return { data, total };
};

const isPub = (s: string | number | undefined) => s !== undefined && String(s) === '1';

async function initYuque(config: K.SourceConfig, signal?: AbortSignal) {
  const raw = config.settings.repoId;
  const val = K.reqVal(raw, `yuque repoId must be a positive integer: ${String(raw)}`);
  if (!/^[1-9]\d*$/.test(val)) throw new Error(`yuque repoId must be a positive integer: ${raw}`);
  const parsed = Number(val);
  if (!Number.isSafeInteger(parsed)) throw new Error(`yuque repoId is not a safe integer: ${raw}`);
  const token = K.reqVal(config.credentials.apiToken, 'yuque credentials.apiToken is required');
  const base = trimSlash(config.url.trim() || YUQUE_API);
  const net = K.netOpts(config);
  await K.validateSourceUrl(base, net);
  return {
    base,
    repoId: String(parsed),
    http: K.createClient(base, { 'x-auth-token': token }, net, signal),
  };
}

export async function readYuque({
  config,
  cursor,
  signal,
  col,
}: K.ReadCtx): Promise<K.SourceSnapshot> {
  const prev = K.parseCursor(cursor);
  const ctx = await initYuque(config, signal);
  const ids = new Set<number>();
  let total: number | undefined;

  const summaries = await K.paginate<ReturnType<typeof parseDoc>, number>({
    label: 'yuque docs pagination',
    cursorName: 'offset',
    initial: 0,
    page: async (offset, collected) => {
      const res = await ctx.http.json(
        `/api/v2/repos/${ctx.repoId}/docs?offset=${offset}&limit=${PAGE_SIZE}`,
        parseList,
        'yuque docs',
      );
      if (res.total !== undefined) {
        if (total !== undefined && res.total !== total)
          throw new Error(`yuque meta.total changed from ${total} to ${res.total}`);
        total = res.total;
      }
      for (const d of res.data) {
        if (ids.has(d.id)) throw new Error(`yuque docs repeated id ${d.id}`);
        ids.add(d.id);
      }
      const count = collected.length + res.data.length;
      if (total !== undefined && count > total)
        throw new Error(`yuque returned ${count} docs but meta.total is ${total}`);
      if (!res.data.length) {
        if (total !== undefined && count !== total)
          throw new Error(`yuque docs ended at ${count} before meta.total ${total}`);
        return { items: [], hasMore: false };
      }
      if (total !== undefined ? count === total : res.data.length < PAGE_SIZE)
        return { items: res.data, hasMore: false };
      return { items: res.data, next: offset + res.data.length, hasMore: true };
    },
  });

  for (const s of summaries) {
    const extId = `yuque:doc:${s.id}`;
    const title = s.title.trim() || 'Untitled';
    if (s.type !== 'Doc') {
      col.failRaw(extId, title, 'skipped', `unsupported yuque doc type ${s.type}`);
      continue;
    }
    if (!isPub(s.status)) {
      col.failRaw(extId, title, 'skipped', `yuque doc ${s.id} is not published`);
      continue;
    }
    await col.guard(extId, title, signal, async () => {
      const d = parseDoc(
        (await ctx.http.obj(`/api/v2/repos/${ctx.repoId}/docs/${s.id}`, 'yuque doc')).data,
        'yuque doc',
      );
      if (d.id !== s.id)
        throw new Error(`yuque detail id ${d.id} did not match listed doc ${s.id}`);
      if (d.type !== 'Doc') {
        col.failRaw(extId, title, 'skipped', `unsupported yuque doc type ${d.type}`);
        return;
      }
      if (!isPub(d.status ?? s.status)) {
        col.failRaw(extId, title, 'skipped', `yuque doc ${s.id} is not published`);
        return;
      }
      const clean = sanitizeSegment(d.title.trim() || title, String(s.id));
      const path = col.uniquePath(`${clean}.md`, String(s.id));
      const slug = d.slug ?? s.slug;
      const url =
        d.bookNs && slug ? `${ctx.base}/${K.encodeSegments(d.bookNs)}/${K.enc(slug)}` : '';
      const rev = d.updatedAt ?? s.updatedAt;
      const [body, html] = [
        d.body?.trim() ? d.body : undefined,
        d.bodyHtml?.trim() ? d.bodyHtml : undefined,
      ];
      const meta = { url, ...(rev ? { rev } : {}) };
      if (d.format === 'markdown' || d.format === 'lake') {
        if (body) col.md(extId, clean, path, body, meta);
        else if (html) col.bin(extId, clean, path, Buffer.from(html, 'utf8'), 'text/html', meta);
        else throw new Error(`yuque doc ${s.id} has no readable body`);
      } else if (d.format === 'html') {
        const rawHtml = body ?? html;
        if (!rawHtml) throw new Error(`yuque doc ${s.id} has no readable body`);
        col.bin(extId, clean, path, Buffer.from(rawHtml, 'utf8'), 'text/html', meta);
      } else throw new Error(`yuque doc ${s.id} has unsupported format ${d.format ?? '(missing)'}`);
    });
  }
  return col.snapshot(prev);
}

export async function probeYuque(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  const ctx = await initYuque(config, signal);
  const d = K.asObj((await ctx.http.obj('/api/v2/user', 'yuque user')).data, 'yuque user');
  posInt(d.id, 'yuque user');
  K.reqStr(d.login, 'yuque user');
  await ctx.http.json(`/api/v2/repos/${ctx.repoId}/docs?offset=0&limit=1`, parseList, 'yuque docs');
}
