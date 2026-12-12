import { isRecord } from '@agentport/core/record';
import { parseDispositionFilename, sleepAborted } from '@agentport/shared';

import * as K from './connector-kit.js';

const AUTH_CODES = new Set([99991661, 99991663, 99991668]);
const MAX_BLOCKS = 50_000;
const CONTAINERS = new Set([19, 24, 25, 33, 34]);
const EXPORT_EXT: Record<string, 'docx' | 'xlsx'> = { doc: 'docx', docx: 'docx', sheet: 'xlsx', bitable: 'xlsx' };
const SIMPLE_BLOCKS: Record<number, readonly [string, string, string]> = {
  2: ['text', '', ''],
  12: ['bullet', '- ', ''],
  14: ['code', '```\n', '\n```'],
  15: ['quote', '> ', ''],
  17: ['text', '- [ ] ', ''],
};
const PLACEHOLDERS: Record<number, string> = {
  27: '[图片未同步]',
  23: '[附件未同步]',
  30: '[内嵌表格未同步（sheet）]',
  18: '[内嵌表格未同步（bitable）]',
  43: '[画板未同步]',
};

type WikiNode = Record<string, unknown> & Record<'node_token' | 'obj_token' | 'obj_type', string>;
type DriveFile = Record<string, unknown> & Record<'token' | 'name' | 'type', string>;
type DocxBlock = Record<string, unknown> & {
  block_id: string;
  block_type: number;
  parent_id: string | undefined;
  children: string[] | undefined;
};

function richText(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.elements)) return '';
  return value.elements
    .map((el) => {
      if (!isRecord(el)) return '';
      if (isRecord(el.text_run)) {
        const s = K.rec(el.text_run.text_element_style);
        const t = K.wrapMd(
          K.str(el.text_run.content),
          s?.inline_code === true,
          s?.bold === true,
          s?.italic === true,
          s?.strikethrough === true,
        );
        const url = K.optStr(K.rec(s?.link)?.url);
        return url ? `[${t}](${url})` : t;
      }
      if (isRecord(el.mention_user)) return '@成员';
      if (isRecord(el.mention_doc) && K.optStr(el.mention_doc.url)) return `[文档](${K.str(el.mention_doc.url)})`;
      if (isRecord(el.equation) && K.optStr(el.equation.content)) return `$${K.str(el.equation.content)}$`;
      return '';
    })
    .join('');
}

function docxToMarkdown(blocks: DocxBlock[]): string {
  const byId = new Map(blocks.map((b) => [b.block_id, b]));
  const consumed = new Set<string>();
  const ordered = new Map<string, number>();
  const mark = (id: string) => {
    if (consumed.has(id)) return;
    consumed.add(id);
    for (const c of byId.get(id)?.children ?? []) mark(c);
  };
  for (const b of blocks) {
    if (CONTAINERS.has(b.block_type)) for (const c of b.children ?? []) mark(c);
    if (b.block_type === 31 && isRecord(b.table)) for (const c of K.strArr(b.table.cells)) mark(c);
  }
  const render = (b: DocxBlock): string => {
    const kids = () =>
      (b.children ?? [])
        .map((id) => (byId.get(id) ? render(byId.get(id) as DocxBlock) : ''))
        .filter((l) => l.trim())
        .join('\n');
    const t = b.block_type;
    if (t === 1 || t === 32) return '';
    if (t === 22) return '---';
    const simple = SIMPLE_BLOCKS[t];
    if (simple) return `${simple[1]}${richText(b[simple[0]])}${simple[2]}`;
    if (t >= 3 && t <= 11) return `${'#'.repeat(t - 2)} ${richText(b[`heading${t - 2}`])}`;
    if (t === 13) {
      const p = b.parent_id ?? '';
      const n = (ordered.get(p) ?? 0) + 1;
      ordered.set(p, n);
      return `${n}. ${richText(b.ordered)}`;
    }
    if (t === 19) return [richText(b.callout), kids()].filter(Boolean).join('\n');
    if (t === 31) {
      if (!isRecord(b.table)) return '[表格内容缺失]';
      const cols = K.optNum(K.rec(b.table.property)?.column_size) ?? 0;
      if (cols <= 0) return '[表格缺少列信息]';
      const cells = K.strArr(b.table.cells);
      const cellOf = (cid: string) =>
        (byId.get(cid)?.children ?? [])
          .map((k) => richText(byId.get(k)?.text).trim())
          .filter(Boolean)
          .join(' ');
      const rows = Array.from({ length: Math.ceil(cells.length / cols) }, (_, i) =>
        Array.from({ length: cols }, (_, c) => cellOf(cells[i * cols + c] ?? '')),
      );
      return K.renderMarkdownTable(rows, (c) => c);
    }
    return CONTAINERS.has(t) ? kids() : (PLACEHOLDERS[t] ?? `[不支持的块类型 ${t}]`);
  };
  return K.normMd(
    blocks
      .filter((b) => !consumed.has(b.block_id))
      .map((b) => render(b).trim())
      .filter(Boolean)
      .join('\n\n'),
  );
}

const fmtForExt = (ext: string) => {
  const mime = K.mimeForExt(ext);
  return mime ? { ext: ext.slice(1), mime } : null;
};

function wikiDownloadFormat(name: string | null, ct: string | null) {
  const named = name ? fmtForExt(K.extDot(name)) : null;
  const mime = K.declaredMime(ct);
  const declExt = K.extForMime(mime);
  const decl = mime && declExt ? { ext: declExt, mime } : null;
  if (!named) return decl;
  if (!decl || named.mime === decl.mime) return named;
  const [nt, dt] = [K.textContentType(named.mime), K.textContentType(decl.mime)];
  return nt === dt ? (nt ? named : ('conflict' as const)) : dt ? named : decl;
}

async function authenticate(config: K.SourceConfig, signal?: AbortSignal) {
  const raw = config.settings;
  const region =
    raw.region === undefined ? undefined : K.oneOf(raw.region, ['feishu', 'lark'] as const, 'invalid feishu region');
  const settings = {
    spaceId: K.optStr(raw.spaceId),
    nodeToken: K.optStr(raw.nodeToken),
    folderToken: K.optStr(raw.folderToken),
    exportFiles: K.optBool(raw.exportFiles),
    region,
  };
  const net = K.netOpts(config);
  const base = K.trimSlash(region === 'lark' ? 'https://open.larksuite.com' : config.url || 'https://open.feishu.cn');
  await K.validateSourceUrl(base, net);
  const appId = K.idStr(raw.appId).trim();
  const appSecret = config.credentials.appSecret?.trim();
  if (!appId || !appSecret) throw new Error('feishu requires settings.appId and credentials.appSecret');
  const tokUrl = `${base}/open-apis/auth/v3/tenant_access_token/internal`;
  const o = await K.postJson(tokUrl, { app_id: appId, app_secret: appSecret }, net, signal, 'feishu token');
  K.assertApiCode(K.reqNum(o.code, 'feishu token'), K.optStr(o.msg) ?? '', 'token', 'feishu', AUTH_CODES);
  const token = K.reqVal(o.tenant_access_token, 'feishu token response had no tenant_access_token');
  const http = K.createClient(base, K.bearer(token), net, signal);
  const unwrap = (ro: Record<string, unknown>, l: string) => {
    K.assertApiCode(K.reqNum(ro.code, l), K.optStr(ro.msg) ?? '', l, 'feishu', AUTH_CODES);
    return K.asObj(ro.data, l);
  };
  return {
    base,
    http,
    signal,
    settings,
    data: async (p: string, l: string) => unwrap(await http.obj(p, l), l),
    postData: async (p: string, body: unknown, l: string) => unwrap(await http.post(p, body, l), l),
  };
}
type Auth = Awaited<ReturnType<typeof authenticate>>;

const listWikiNodes = (a: Auth, spaceId: string, parent?: string, firstOnly = false) =>
  K.paginate<WikiNode>(
    'feishu wiki pagination',
    '',
    async (tok) => {
      const l = 'feishu wiki nodes';
      const q = K.qs({ page_size: 50, parent_node_token: parent, page_token: tok });
      const o = await a.data(`/open-apis/wiki/v2/spaces/${K.enc(spaceId)}/nodes?${q}`, l);
      return {
        items: K.asArr(o.items, l).map((x) => K.reqObj(x, l, ['node_token', 'obj_token', 'obj_type'])),
        next: K.optStr(o.page_token) ?? '',
        hasMore: K.reqBool(o.has_more, l),
      };
    },
    { cursorName: 'page_token', firstOnly, rejectEmpty: 'feishu wiki pagination returned an empty page with has_more' },
  );

const listDriveFiles = (a: Auth, folderToken: string, firstOnly = false) =>
  K.paginate<DriveFile>(
    'feishu drive pagination',
    '',
    async (tok) => {
      const l = 'feishu drive files';
      const q = K.qs({
        folder_token: folderToken,
        page_size: 200,
        order_by: 'EditedTime',
        direction: 'DESC',
        page_token: tok,
      });
      const o = await a.data(`/open-apis/drive/v1/files?${q}`, l);
      return {
        items: K.asArr(o.files, l).map((x) => K.reqObj(x, l, ['token', 'name', 'type'])),
        next: K.optStr(o.next_page_token) ?? '',
        hasMore: K.reqBool(o.has_more, l),
      };
    },
    {
      cursorName: 'next_page_token',
      firstOnly,
      rejectEmpty: 'feishu drive pagination returned an empty page with has_more',
    },
  );

const getWikiNode = async (a: Auth, tok: string) => {
  const o = await a.data(`/open-apis/wiki/v2/spaces/get_node?token=${K.enc(tok)}`, 'feishu wiki node');
  return K.reqObj(o.node, 'feishu wiki node', ['node_token', 'obj_token', 'obj_type']);
};

const readDocxBlocks = (a: Auth, docId: string) =>
  K.paginate<DocxBlock>(
    'feishu docx pagination',
    '',
    async (tok, count) => {
      const l = 'feishu docx blocks';
      const q = K.qs({ page_size: 500, document_revision_id: -1, page_token: tok });
      const o = await a.data(`/open-apis/docx/v1/documents/${K.enc(docId)}/blocks?${q}`, l);
      const items = K.asArr(o.items, l).map((x): DocxBlock => {
        const b = K.asObj(x, l);
        return {
          ...b,
          block_id: K.reqStr(b.block_id, l),
          block_type: K.reqNum(b.block_type, l),
          parent_id: K.optStr(b.parent_id),
          children: Array.isArray(b.children) ? K.strArr(b.children) : undefined,
        };
      });
      const hasMore = K.optBool(o.has_more) === true;
      if (!items.length) {
        if (hasMore) throw new K.SourceTruncatedError('feishu docx blocks returned an empty page with has_more');
        return { items: [], hasMore: false };
      }
      if (hasMore && count + items.length >= MAX_BLOCKS)
        throw new K.SourceTruncatedError(`feishu docx blocks truncated at the ${MAX_BLOCKS} block limit`);
      return { items, next: K.optStr(o.page_token) ?? '', hasMore };
    },
    { cursorName: 'page_token' },
  );

async function exportFile(a: Auth, token: string, type: string, label: string) {
  const ext = EXPORT_EXT[type];
  if (!ext) throw new Error(`unsupported export type ${type}`);
  const task = await a.postData(
    '/open-apis/drive/v1/export_tasks',
    { token, type, file_extension: ext },
    `${label} export task`,
  );
  const ticket = K.reqVal(task.ticket, `${label} export task response does not match the expected schema`);
  for (let i = 0; i < 60; i += 1) {
    const st = await a.data(
      `/open-apis/drive/v1/export_tasks/${K.enc(ticket)}?token=${K.enc(token)}`,
      `${label} export status`,
    );
    const o = K.asObj(st.result, `${label} export status`);
    const status = K.reqNum(o.job_status, `${label} export status`);
    if (status === 1 || status === 2) {
      await sleepAborted(1_000, a.signal);
      continue;
    }
    if (status !== 0) throw new Error(`${label} export failed: ${K.optStr(o.job_error_msg) ?? `job_status=${status}`}`);
    const fileToken = K.reqVal(o.file_token, `${label} export finished without a file_token`);
    const dlPath = `/open-apis/drive/v1/export_tasks/file/${K.enc(fileToken)}/download`;
    const bytes = await a.http.bytes(dlPath, `${label} export download`, { authFailure: 'item' });
    return { bytes, ext, mime: K.BIN_MIME[`.${ext}`] ?? 'application/octet-stream' };
  }
  throw new Error(`${label} export did not finish after 60 polls`);
}

function resolveTarget(s: Auth['settings']) {
  if (s.folderToken) {
    if (s.spaceId || s.nodeToken)
      throw new Error('feishu settings must select either a wiki space/node or a drive folder');
    return { kind: 'drive' as const, folderToken: s.folderToken };
  }
  if (s.nodeToken) return { kind: 'wiki_node' as const, nodeToken: s.nodeToken, spaceId: s.spaceId };
  if (s.spaceId) return { kind: 'wiki_space' as const, spaceId: s.spaceId };
  throw new Error('feishu settings need spaceId or folderToken');
}

export async function readFeishu({ config, signal, col }: K.ReadCtx): Promise<void> {
  const auth = await authenticate(config, signal);
  const target = resolveTarget(auth.settings);
  const ns = auth.settings.region === 'lark' ? 'lark' : 'feishu';
  const exportFiles = auth.settings.exportFiles === true;
  const host = new URL(auth.base).hostname.endsWith('larksuite.com') ? 'larksuite.com' : 'feishu.cn';
  const dlRaw = (tok: string) =>
    auth.http.raw(`/open-apis/drive/v1/files/${K.enc(tok)}/download`, { authFailure: 'item' });
  const emitExp = (
    id: string,
    t0: string,
    tok: string,
    type: string,
    lbl: string,
    pTok: string,
    pre: string[],
    url: string,
  ) =>
    col.guard(id, t0, signal, async () => {
      const exp = await exportFile(auth, tok, type, lbl);
      const title = K.titleWithExt(t0, exp.ext);
      col.bin(id, title, col.path(pre, title, pTok), exp.bytes, exp.mime, { url });
    });
  const emitDocx = (id: string, title: string, docTok: string, pTok: string, pre: string[], url: string) =>
    col.guard(id, title, signal, async () => {
      const md = docxToMarkdown(await readDocxBlocks(auth, docTok));
      col.md(id, title, col.path(pre, `${title}.md`, pTok), md, { url });
    });

  if (target.kind === 'drive') {
    const seen = K.once();
    const emitDrive = async (f: DriveFile, pre: string[]) => {
      const baseTitle = K.sanitizeSegment(f.name, f.token);
      const id = `${ns}:drive:${f.token}`;
      const url = K.optStr(f.url) ?? `https://${host}/docx/${f.token}`;
      if (exportFiles && EXPORT_EXT[f.type])
        return emitExp(id, baseTitle, f.token, f.type, `feishu drive ${f.token}`, f.token, pre, url);
      if (f.type === 'docx') return emitDocx(id, baseTitle, f.token, f.token, pre, url);
      if (f.type !== 'file') return col.fail(id, baseTitle, new Error(`unsupported drive type ${f.type}`), false);
      await col.guard(id, baseTitle, signal, async () => {
        const res = await dlRaw(f.token);
        const mime =
          K.mimeForExt(K.extDot(f.name)) ??
          K.declaredMime(res.headers.get('content-type')) ??
          'application/octet-stream';
        const bytes = await K.readBytesCapped(res, `feishu drive file ${f.name}`);
        col.bin(id, baseTitle, col.path(pre, baseTitle, f.token), bytes, mime, { url });
      });
    };
    const walk = async (folderToken: string, pre: string[]): Promise<void> => {
      if (!seen(folderToken)) return;
      const items = await listDriveFiles(auth, folderToken);
      const subfolders: Array<{ token: string; pre: string[] }> = [];
      const files: DriveFile[] = [];
      for (const f of items) {
        if (f.type === 'folder') subfolders.push({ token: f.token, pre: [...pre, K.sanitizeSegment(f.name, f.token)] });
        else if (f.type === 'shortcut') {
          const sc = K.rec(f.shortcut_info);
          const [tt, ty] = [K.optStr(sc?.target_token), K.optStr(sc?.target_type)];
          if (!tt || !ty)
            col.fail(
              `${ns}:drive:${f.token}`,
              K.sanitizeSegment(f.name, f.token),
              new Error(`shortcut ${f.token} has no readable target`),
              false,
            );
          else if (ty === 'folder') subfolders.push({ token: tt, pre });
          else files.push({ ...f, token: tt, type: ty });
        } else files.push(f);
      }
      await K.mapConcurrent(files, (f) => emitDrive(f, pre), signal, 6);
      for (const sub of subfolders) await walk(sub.token, sub.pre);
    };
    return walk(target.folderToken, []);
  }
  const walk = async (node: WikiNode, pre: string[], spaceId: string): Promise<void> => {
    const nt = node.node_token;
    const baseTitle = K.sanitizeSegment(K.str(node.title), nt);
    const id = `${ns}:wiki:${nt}`;
    const url = `https://${host}/wiki/${K.enc(nt)}`;
    if (exportFiles && EXPORT_EXT[node.obj_type])
      await emitExp(id, baseTitle, node.obj_token, node.obj_type, `feishu wiki ${nt}`, nt, pre, url);
    else if (exportFiles && node.obj_type === 'file') {
      const stop = await col.guard(id, baseTitle, signal, async () => {
        const res = await dlRaw(node.obj_token);
        const disp = parseDispositionFilename(res.headers.get('content-disposition'));
        const meta = wikiDownloadFormat(disp, res.headers.get('content-type'));
        if (meta === 'conflict') {
          col.fail(id, baseTitle, new Error(`feishu wiki file ${nt} download name and type disagree`), false);
          return true;
        }
        const ext = K.extDot(baseTitle);
        const fmt = meta ?? (K.BIN_MIME[ext] ? fmtForExt(ext) : null);
        if (!fmt) {
          col.fail(id, baseTitle, new Error(`feishu wiki file ${nt} has no trustworthy download format`), false);
          return true;
        }
        const title = `${ext ? baseTitle.slice(0, -ext.length) : baseTitle}.${fmt.ext}`;
        const bytes = await K.readBytesCapped(res, `feishu wiki file ${nt}`);
        col.bin(id, title, col.path(pre, title, nt), bytes, fmt.mime, { url });
        return false;
      });
      if (stop) return;
    } else if (!exportFiles && node.obj_type === 'docx') await emitDocx(id, baseTitle, node.obj_token, nt, pre, url);
    else col.fail(id, baseTitle, new Error(`unsupported obj_type ${node.obj_type}`), false);
    if (node.has_child === true)
      await K.mapConcurrent(
        await listWikiNodes(auth, spaceId, nt),
        (child) => walk(child, [...pre, baseTitle], spaceId),
        signal,
        6,
      );
  };
  if (target.kind === 'wiki_node') {
    const root = await getWikiNode(auth, target.nodeToken);
    const spaceId = target.spaceId ?? K.optStr(root.space_id);
    if (!spaceId) throw new Error('feishu wiki node did not report a space_id');
    await walk(root, [], spaceId);
  } else
    await K.mapConcurrent(await listWikiNodes(auth, target.spaceId), (n) => walk(n, [], target.spaceId), signal, 6);
}

export async function probeFeishu(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  const auth = await authenticate(config, signal);
  const t = resolveTarget(auth.settings);
  if (t.kind === 'drive') await listDriveFiles(auth, t.folderToken, true);
  else if (t.kind === 'wiki_node') await getWikiNode(auth, t.nodeToken);
  else await listWikiNodes(auth, t.spaceId, undefined, true);
}
