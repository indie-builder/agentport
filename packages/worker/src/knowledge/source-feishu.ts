import { isRecord } from '@agentport/core/record';
import * as K from './connector-kit.js';
import { sanitizeSegment, trimSlash } from './source-paths.js';

const AUTH_CODES = new Set([99991661, 99991663, 99991668]);
const MAX_BLOCKS = 50_000;
const CONTAINER_BLOCKS = new Set([19, 24, 25, 33, 34]);
const DOCX_MIME = K.BIN_MIME['.docx'] ?? 'application/octet-stream';
const XLSX_MIME = K.BIN_MIME['.xlsx'] ?? 'application/octet-stream';
const EXPORT_KINDS: Record<string, { ext: 'docx' | 'xlsx'; mime: string }> = {
  doc: { ext: 'docx', mime: DOCX_MIME },
  docx: { ext: 'docx', mime: DOCX_MIME },
  sheet: { ext: 'xlsx', mime: XLSX_MIME },
  bitable: { ext: 'xlsx', mime: XLSX_MIME },
};
const BLOCK_PLACEHOLDERS: Record<number, string> = {
  27: '[图片未同步]',
  23: '[附件未同步]',
  30: '[内嵌表格未同步（sheet）]',
  18: '[内嵌表格未同步（bitable）]',
  43: '[画板未同步]',
};

function assertCode(code: number, msg: string | undefined, label: string) {
  if (code === 0) return;
  const text = `feishu ${label} error: code=${code} msg=${msg ?? ''}`;
  throw AUTH_CODES.has(code) ? new K.SourceAuthError(text) : new Error(text);
}

const parseWikiNode = (raw: unknown, l: string) => {
  const o = K.asObj(raw, l);
  const [nodeToken, objToken, objType] = [
    K.reqStr(o.node_token, l),
    K.reqStr(o.obj_token, l),
    K.reqStr(o.obj_type, l),
  ];
  return {
    nodeToken,
    objToken,
    objType,
    title: K.optStr(o.title),
    hasChild: K.optBool(o.has_child),
    spaceId: K.optStr(o.space_id),
  };
};

const parseDriveFile = (raw: unknown) => {
  const l = 'feishu drive files';
  const o = K.asObj(raw, l);
  const sc = isRecord(o.shortcut_info) ? o.shortcut_info : undefined;
  const [token, name, type] = [K.reqStr(o.token, l), K.reqStr(o.name, l), K.reqStr(o.type, l)];
  return {
    token,
    name,
    type,
    url: K.optStr(o.url),
    targetToken: K.optStr(sc?.target_token),
    targetType: K.optStr(sc?.target_type),
  };
};

type WikiNode = ReturnType<typeof parseWikiNode>;
type DriveFile = ReturnType<typeof parseDriveFile>;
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
        let t = K.str(el.text_run.content);
        const s = isRecord(el.text_run.text_element_style)
          ? el.text_run.text_element_style
          : undefined;
        if (s?.inline_code === true) t = `\`${t}\``;
        if (s?.bold === true) t = `**${t}**`;
        if (s?.italic === true) t = `*${t}*`;
        if (s?.strikethrough === true) t = `~~${t}~~`;
        const url = isRecord(s?.link) ? K.optStr(s.link.url) : undefined;
        return url ? `[${t}](${url})` : t;
      }
      if (isRecord(el.mention_user)) return '@成员';
      if (isRecord(el.mention_doc) && K.optStr(el.mention_doc.url))
        return `[文档](${K.str(el.mention_doc.url)})`;
      if (isRecord(el.equation) && K.optStr(el.equation.content))
        return `$${K.str(el.equation.content)}$`;
      return '';
    })
    .join('');
}

function docxToMarkdown(blocks: DocxBlock[]): string {
  const byId = new Map(blocks.map((b) => [b.block_id, b]));
  const consumed = new Set<string>();
  const mark = (id: string) => {
    if (consumed.has(id)) return;
    consumed.add(id);
    for (const c of byId.get(id)?.children ?? []) mark(c);
  };
  for (const b of blocks) {
    if (CONTAINER_BLOCKS.has(b.block_type)) for (const c of b.children ?? []) mark(c);
    if (b.block_type === 31 && isRecord(b.table)) for (const c of K.strArr(b.table.cells)) mark(c);
  }
  const ordered = new Map<string, number>();
  const render = (b: DocxBlock): string => {
    const kids = () =>
      (b.children ?? [])
        .map((id) => {
          const c = byId.get(id);
          return c ? render(c) : '';
        })
        .filter((l) => l.trim())
        .join('\n');
    const t = b.block_type;
    if (t === 1 || t === 32) return '';
    if (t === 2) return richText(b.text);
    if (t >= 3 && t <= 11) return `${'#'.repeat(t - 2)} ${richText(b[`heading${t - 2}`])}`;
    if (t === 12) return `- ${richText(b.bullet)}`;
    if (t === 13) {
      const p = b.parent_id ?? '';
      const n = (ordered.get(p) ?? 0) + 1;
      ordered.set(p, n);
      return `${n}. ${richText(b.ordered)}`;
    }
    if (t === 14) return `\`\`\`\n${richText(b.code)}\n\`\`\``;
    if (t === 15) return `> ${richText(b.quote)}`;
    if (t === 17) return `- [ ] ${richText(b.text)}`;
    if (t === 19) return [richText(b.callout), kids()].filter(Boolean).join('\n');
    if (t === 22) return '---';
    if (t === 31) {
      if (!isRecord(b.table)) return '[表格内容缺失]';
      const cols = isRecord(b.table.property) ? (K.optNum(b.table.property.column_size) ?? 0) : 0;
      if (cols <= 0) return '[表格缺少列信息]';
      const cells = K.strArr(b.table.cells);
      const cellOf = (cid: string) =>
        (byId.get(cid)?.children ?? [])
          .map((k) => richText(byId.get(k)?.text).trim())
          .filter(Boolean)
          .join(' ');
      const rows: string[][] = [];
      for (let i = 0; i < cells.length; i += cols)
        rows.push(Array.from({ length: cols }, (_, c) => cellOf(cells[i + c] ?? '')));
      return K.renderMarkdownTable(rows, (c) => c);
    }
    if (t === 33 || t === 34 || t === 24 || t === 25) return kids();
    return BLOCK_PLACEHOLDERS[t] ?? `[不支持的块类型 ${t}]`;
  };
  return blocks
    .filter((b) => !consumed.has(b.block_id))
    .map((b) => render(b).trim())
    .filter(Boolean)
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function dispositionName(disp: string | null) {
  if (!disp) return undefined;
  const ext = /filename\*\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disp);
  const enc = ext?.[1] ?? ext?.[2]?.trim();
  if (enc) {
    const v = enc.split("''").at(-1) ?? enc;
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disp);
  return (plain?.[1] ?? plain?.[2])?.trim() || undefined;
}

const fmtForExt = (ext: string) => {
  const mime = K.mimeForExt(ext);
  return mime ? { ext: ext.slice(1), mime } : null;
};

function wikiDownloadFormat(name: string | undefined, ct: string | null) {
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
  const region = raw.region;
  if (region !== undefined && region !== 'feishu' && region !== 'lark')
    throw new Error('invalid feishu region');
  const settings = {
    spaceId: K.optStr(raw.spaceId),
    nodeToken: K.optStr(raw.nodeToken),
    folderToken: K.optStr(raw.folderToken),
    region,
    exportFiles: K.optBool(raw.exportFiles),
  };
  const net = K.netOpts(config);
  const base = trimSlash(
    region === 'lark' ? 'https://open.larksuite.com' : config.url || 'https://open.feishu.cn',
  );
  await K.validateSourceUrl(base, net);
  const appId = String(raw.appId ?? '').trim();
  const appSecret = config.credentials.appSecret?.trim();
  if (!appId || !appSecret)
    throw new Error('feishu requires settings.appId and credentials.appSecret');
  const o = await K.postJson(
    `${base}/open-apis/auth/v3/tenant_access_token/internal`,
    { app_id: appId, app_secret: appSecret },
    net,
    signal,
    'feishu token',
  );
  assertCode(K.reqNum(o.code, 'feishu token'), K.optStr(o.msg), 'token');
  const token = K.optStr(o.tenant_access_token);
  if (!token) throw new Error('feishu token response had no tenant_access_token');
  const headers = { authorization: `Bearer ${token}` };
  const http = K.createClient(base, headers, net, signal);
  const data = async (p: string, l: string, extra?: Partial<K.FetchOptions>) => {
    const ro = await http.obj(p, l, extra);
    assertCode(K.reqNum(ro.code, l), K.optStr(ro.msg), l);
    return K.asObj(ro.data, l);
  };
  return { base, headers, http, data, signal, settings };
}
type Auth = Awaited<ReturnType<typeof authenticate>>;

const pagedFeishu = <T>(
  a: Auth,
  label: string,
  resLabel: string,
  cursorKey: 'page_token' | 'next_page_token',
  listKey: 'items' | 'files',
  pathFn: (tok: string) => string,
  parseItem: (x: unknown) => T,
  firstOnly = false,
) =>
  K.paginate<T>({
    label,
    cursorName: cursorKey,
    initial: '',
    page: async (tok) => {
      const o = await a.data(pathFn(tok), resLabel);
      const items = K.asArr(o[listKey], resLabel).map(parseItem);
      const hasMore = K.reqBool(o.has_more, resLabel);
      const next = K.optStr(o[cursorKey]) ?? '';
      if (!items.length && hasMore)
        throw new Error(`${label} returned an empty page with has_more`);
      return firstOnly || !hasMore
        ? { items, hasMore: false }
        : { items, ...(next ? { next } : {}), hasMore: true };
    },
  });

const listWikiNodes = (a: Auth, spaceId: string, parent?: string, firstOnly = false) =>
  pagedFeishu(
    a,
    'feishu wiki pagination',
    'feishu wiki nodes',
    'page_token',
    'items',
    (tok) =>
      `/open-apis/wiki/v2/spaces/${K.enc(spaceId)}/nodes?${K.qs({ page_size: 50, parent_node_token: parent, page_token: tok })}`,
    (x) => parseWikiNode(x, 'feishu wiki nodes'),
    firstOnly,
  );

const listDriveFiles = (a: Auth, folderToken: string, firstOnly = false) =>
  pagedFeishu(
    a,
    'feishu drive pagination',
    'feishu drive files',
    'next_page_token',
    'files',
    (tok) =>
      `/open-apis/drive/v1/files?${K.qs({ folder_token: folderToken, page_size: 200, order_by: 'EditedTime', direction: 'DESC', page_token: tok })}`,
    parseDriveFile,
    firstOnly,
  );

const getWikiNode = async (a: Auth, tok: string) =>
  parseWikiNode(
    (await a.data(`/open-apis/wiki/v2/spaces/get_node?token=${K.enc(tok)}`, 'feishu wiki node'))
      .node,
    'feishu wiki node',
  );

const readDocxBlocks = (a: Auth, docId: string) =>
  K.paginate<DocxBlock>({
    label: 'feishu docx pagination',
    cursorName: 'page_token',
    initial: '',
    page: async (tok, collected) => {
      const l = 'feishu docx blocks';
      const q = K.qs({ page_size: 500, document_revision_id: -1, page_token: tok });
      const o = await a.data(`/open-apis/docx/v1/documents/${K.enc(docId)}/blocks?${q}`, l);
      const items = K.asArr(o.items, l).map((x): DocxBlock => {
        const b = K.asObj(x, l);
        const children = Array.isArray(b.children) ? K.strArr(b.children) : undefined;
        return {
          ...b,
          block_id: K.reqStr(b.block_id, l),
          block_type: K.reqNum(b.block_type, l),
          parent_id: K.optStr(b.parent_id),
          children,
        };
      });
      const hasMore = K.optBool(o.has_more) === true;
      const next = K.optStr(o.page_token) ?? '';
      if (!items.length) {
        if (hasMore)
          throw new K.SourceTruncatedError(
            'feishu docx blocks returned an empty page with has_more',
          );
        return { items: [], hasMore: false };
      }
      if (!hasMore) return { items, hasMore: false };
      if (collected.length + items.length >= MAX_BLOCKS)
        throw new K.SourceTruncatedError(
          `feishu docx blocks truncated at the ${MAX_BLOCKS} block limit`,
        );
      return { items, ...(next ? { next } : {}), hasMore: true };
    },
  });

async function exportFile(a: Auth, token: string, type: string, label: string) {
  const kind = EXPORT_KINDS[type];
  if (!kind) throw new Error(`unsupported export type ${type}`);
  const postOpts: Partial<K.FetchOptions> = {
    method: 'POST',
    body: JSON.stringify({ token, type, file_extension: kind.ext }),
    headers: { ...a.headers, 'content-type': 'application/json; charset=utf-8' },
  };
  const task = await a.data('/open-apis/drive/v1/export_tasks', `${label} export task`, postOpts);
  const ticket = K.reqVal(
    task.ticket,
    `${label} export task response does not match the expected schema`,
  );
  for (let i = 0; i < 60; i += 1) {
    const d = await a.data(
      `/open-apis/drive/v1/export_tasks/${K.enc(ticket)}?token=${K.enc(token)}`,
      `${label} export status`,
    );
    const o = K.asObj(d.result, `${label} export status`);
    const status = K.reqNum(o.job_status, `${label} export status`);
    if (status === 1 || status === 2) {
      await K.sleepAborted(1_000, a.signal);
      continue;
    }
    if (status !== 0)
      throw new Error(
        `${label} export failed: ${K.optStr(o.job_error_msg) ?? `job_status=${status}`}`,
      );
    const fileToken = K.optStr(o.file_token);
    if (!fileToken) throw new Error(`${label} export finished without a file_token`);
    const dlPath = `/open-apis/drive/v1/export_tasks/file/${K.enc(fileToken)}/download`;
    return {
      bytes: await a.http.bytes(dlPath, `${label} export download`, { authFailure: 'item' }),
      mime: kind.mime,
      ext: kind.ext,
    };
  }
  throw new Error(`${label} export did not finish after 60 polls`);
}

export async function readFeishu({
  config,
  cursor,
  signal,
  col,
}: K.ReadCtx): Promise<K.SourceSnapshot> {
  const prev = K.parseCursor(cursor, 'feishu');
  const auth = await authenticate(config, signal);
  const { settings } = auth;
  const ns = settings.region === 'lark' ? 'lark' : 'feishu';
  const exportFiles = settings.exportFiles === true;
  const host = new URL(auth.base).hostname.endsWith('larksuite.com')
    ? 'larksuite.com'
    : 'feishu.cn';

  const emitExport = (
    id: string,
    title0: string,
    tok: string,
    type: string,
    lbl: string,
    pTok: string,
    pre: string[],
    url: string,
  ) =>
    col.guard(id, title0, signal, async () => {
      const exp = await exportFile(auth, tok, type, lbl);
      const title = K.titleWithExt(title0, exp.ext);
      col.bin(id, title, col.path(pre, title, pTok), exp.bytes, exp.mime, { url });
    });

  const emitDocx = (
    id: string,
    title: string,
    docTok: string,
    pTok: string,
    pre: string[],
    url: string,
  ) =>
    col.guard(id, title, signal, async () => {
      const body = docxToMarkdown(await readDocxBlocks(auth, docTok));
      col.md(id, title, col.path(pre, `${title}.md`, pTok), body, { url });
    });

  if (settings.folderToken) {
    if (settings.spaceId || settings.nodeToken)
      throw new Error('feishu settings must select either a wiki space/node or a drive folder');
    const visited = new Set<string>();
    const emitDrive = async (f: DriveFile, pre: string[]) => {
      const baseTitle = sanitizeSegment(f.name, f.token);
      const id = `${ns}:drive:${f.token}`;
      const url = f.url ?? `https://${host}/docx/${f.token}`;
      if (exportFiles && EXPORT_KINDS[f.type])
        return emitExport(
          id,
          baseTitle,
          f.token,
          f.type,
          `feishu drive ${f.token}`,
          f.token,
          pre,
          url,
        );
      if (f.type === 'docx') return emitDocx(id, baseTitle, f.token, f.token, pre, url);
      if (f.type !== 'file') {
        col.fail(id, baseTitle, new Error(`unsupported drive type ${f.type}`), false);
        return;
      }
      await col.guard(id, baseTitle, signal, async () => {
        const res = await auth.http.raw(`/open-apis/drive/v1/files/${K.enc(f.token)}/download`, {
          authFailure: 'item',
        });
        const mime =
          K.mimeForExt(K.extDot(f.name)) ??
          K.declaredMime(res.headers.get('content-type')) ??
          'application/octet-stream';
        const bytes = await K.readBytesCapped(res, `feishu drive file ${f.name}`);
        col.bin(id, baseTitle, col.path(pre, baseTitle, f.token), bytes, mime, { url });
      });
    };
    const walk = async (folderToken: string, pre: string[]): Promise<void> => {
      if (visited.has(folderToken)) return;
      visited.add(folderToken);
      for (const f of await listDriveFiles(auth, folderToken)) {
        if (f.type === 'folder') await walk(f.token, [...pre, sanitizeSegment(f.name, f.token)]);
        else if (f.type === 'shortcut') {
          if (!f.targetToken || !f.targetType)
            col.fail(
              `${ns}:drive:${f.token}`,
              sanitizeSegment(f.name, f.token),
              new Error(`shortcut ${f.token} has no readable target`),
              false,
            );
          else if (f.targetType === 'folder') await walk(f.targetToken, pre);
          else await emitDrive({ ...f, token: f.targetToken, type: f.targetType }, pre);
        } else await emitDrive(f, pre);
      }
    };
    await walk(settings.folderToken, []);
  } else if (settings.spaceId || settings.nodeToken) {
    const walk = async (node: WikiNode, pre: string[], spaceId: string): Promise<void> => {
      const baseTitle = sanitizeSegment(node.title ?? '', node.nodeToken);
      const id = `${ns}:wiki:${node.nodeToken}`;
      const url = `https://${host}/wiki/${K.enc(node.nodeToken)}`;
      if (exportFiles && EXPORT_KINDS[node.objType]) {
        await emitExport(
          id,
          baseTitle,
          node.objToken,
          node.objType,
          `feishu wiki ${node.nodeToken}`,
          node.nodeToken,
          pre,
          url,
        );
      } else if (exportFiles && node.objType === 'file') {
        const stop = await col.guard(id, baseTitle, signal, async () => {
          const res = await auth.http.raw(
            `/open-apis/drive/v1/files/${K.enc(node.objToken)}/download`,
            { authFailure: 'item' },
          );
          const meta = wikiDownloadFormat(
            dispositionName(res.headers.get('content-disposition')),
            res.headers.get('content-type'),
          );
          if (meta === 'conflict') {
            col.fail(
              id,
              baseTitle,
              new Error(`feishu wiki file ${node.nodeToken} download name and type disagree`),
              false,
            );
            return true;
          }
          const ext = K.extDot(baseTitle);
          const fmt = meta ?? (K.BIN_MIME[ext] ? fmtForExt(ext) : null);
          if (!fmt) {
            col.fail(
              id,
              baseTitle,
              new Error(`feishu wiki file ${node.nodeToken} has no trustworthy download format`),
              false,
            );
            return true;
          }
          const title = `${ext ? baseTitle.slice(0, -ext.length) : baseTitle}.${fmt.ext}`;
          const bytes = await K.readBytesCapped(res, `feishu wiki file ${node.nodeToken}`);
          col.bin(id, title, col.path(pre, title, node.nodeToken), bytes, fmt.mime, { url });
          return false;
        });
        if (stop) return;
      } else if (!exportFiles && node.objType === 'docx') {
        await emitDocx(id, baseTitle, node.objToken, node.nodeToken, pre, url);
      } else col.fail(id, baseTitle, new Error(`unsupported obj_type ${node.objType}`), false);
      if (node.hasChild)
        for (const child of await listWikiNodes(auth, spaceId, node.nodeToken))
          await walk(child, [...pre, baseTitle], spaceId);
    };
    if (settings.nodeToken) {
      const root = await getWikiNode(auth, settings.nodeToken);
      const spaceId = settings.spaceId ?? root.spaceId;
      if (!spaceId) throw new Error('feishu wiki node did not report a space_id');
      await walk(root, [], spaceId);
    } else if (settings.spaceId) {
      for (const n of await listWikiNodes(auth, settings.spaceId))
        await walk(n, [], settings.spaceId);
    }
  } else throw new Error('feishu settings need spaceId or folderToken');
  return col.snapshot(prev);
}

export async function probeFeishu(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  const auth = await authenticate(config, signal);
  const { settings } = auth;
  if (settings.folderToken) {
    if (settings.spaceId || settings.nodeToken)
      throw new Error('feishu settings must select either a wiki space/node or a drive folder');
    await listDriveFiles(auth, settings.folderToken, true);
  } else if (settings.nodeToken) await getWikiNode(auth, settings.nodeToken);
  else if (settings.spaceId) await listWikiNodes(auth, settings.spaceId, undefined, true);
  else throw new Error('feishu settings need spaceId or folderToken');
}
