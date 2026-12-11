import * as K from './connector-kit.js';

const [YUQUE_API, PAGE_SIZE] = ['https://www.yuque.com', 100];
const posInt = (v: unknown, l: string) => {
  const n = K.reqNum(v, l);
  return Number.isSafeInteger(n) && n > 0 ? n : K.badSchema(l);
};
const optStatus = (v: unknown, l: string) =>
  v === undefined || typeof v === 'string' || (typeof v === 'number' && Number.isInteger(v)) ? v : K.badSchema(l);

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
    bookNs: K.optStr(K.rec(o.book)?.namespace),
  };
};

const parseList = (raw: unknown) => {
  const o = K.asObj(raw, 'yuque docs');
  const [data, total] = [
    K.asArr(o.data, 'yuque docs').map((x) => parseDoc(x, 'yuque docs')),
    K.optNum(K.rec(o.meta)?.total),
  ];
  if (total !== undefined && (!Number.isSafeInteger(total) || total < 0)) K.badSchema('yuque docs');
  return { data, total };
};

const isPub = (s: string | number | undefined) => s !== undefined && String(s) === '1';

async function initYuque(config: K.SourceConfig, signal?: AbortSignal) {
  const val = K.reqVal(
    config.settings.repoId,
    `yuque repoId must be a positive integer: ${String(config.settings.repoId)}`,
  );
  if (!/^[1-9]\d*$/.test(val)) throw new Error(`yuque repoId must be a positive integer: ${val}`);
  const parsed = Number(val);
  if (!Number.isSafeInteger(parsed)) throw new Error(`yuque repoId is not a safe integer: ${val}`);
  const token = K.reqVal(config.credentials.apiToken, 'yuque credentials.apiToken is required');
  const [base, net] = [K.trimSlash(config.url.trim() || YUQUE_API), K.netOpts(config)];
  await K.validateSourceUrl(base, net);
  return { base, repoId: String(parsed), http: K.createClient(base, { 'x-auth-token': token }, net, signal) };
}

export async function readYuque({ config, signal, col }: K.ReadCtx): Promise<void> {
  const ctx = await initYuque(config, signal);
  const ids = new Set<number>();
  let total: number | undefined;

  const summaries = await K.paginate(
    'yuque docs pagination',
    0,
    async (offset, prevCount) => {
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
      const count = prevCount + res.data.length;
      if (total !== undefined && count > total)
        throw new Error(`yuque returned ${count} docs but meta.total is ${total}`);
      if (!res.data.length) {
        if (total !== undefined && count !== total)
          throw new Error(`yuque docs ended at ${count} before meta.total ${total}`);
        return { items: [], hasMore: false };
      }
      return {
        items: res.data,
        next: offset + res.data.length,
        hasMore: !(total !== undefined ? count === total : res.data.length < PAGE_SIZE),
      };
    },
    { cursorName: 'offset' },
  );

  for (const s of summaries) {
    const [extId, title] = [`yuque:doc:${s.id}`, s.title.trim() || 'Untitled'];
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
      if (d.id !== s.id) throw new Error(`yuque detail id ${d.id} did not match listed doc ${s.id}`);
      if (d.type !== 'Doc') return col.failRaw(extId, title, 'skipped', `unsupported yuque doc type ${d.type}`);
      if (!isPub(d.status ?? s.status))
        return col.failRaw(extId, title, 'skipped', `yuque doc ${s.id} is not published`);
      const clean = K.sanitizeSegment(d.title.trim() || title, String(s.id));
      const [path, slug, rev] = [
        col.uniquePath(`${clean}.md`, String(s.id)),
        d.slug ?? s.slug,
        d.updatedAt ?? s.updatedAt,
      ];
      const url = d.bookNs && slug ? `${ctx.base}/${K.encodeSegments(d.bookNs)}/${K.enc(slug)}` : '';
      const [body, html] = [d.body?.trim() ? d.body : undefined, d.bodyHtml?.trim() ? d.bodyHtml : undefined];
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
}

export async function probeYuque(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  const ctx = await initYuque(config, signal);
  const d = K.asObj((await ctx.http.obj('/api/v2/user', 'yuque user')).data, 'yuque user');
  posInt(d.id, 'yuque user');
  K.reqStr(d.login, 'yuque user');
  await ctx.http.json(`/api/v2/repos/${ctx.repoId}/docs?offset=0&limit=1`, parseList, 'yuque docs');
}
