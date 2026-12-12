import { isRecord } from '@agentport/core/record';

import * as K from './connector-kit.js';

const [BASE, BLOCK_PAGE] = ['https://api.dingtalk.com', 100];
const BINARY_MIME: Record<string, string | undefined> = Object.fromEntries(
  ['pdf', 'docx', 'pptx', 'xlsx'].map((e) => [e, K.BIN_MIME[`.${e}`]]),
);

const parseNode = (raw: unknown, l: string) => {
  const o = K.reqObj(raw, l, ['nodeId']);
  if (!o.nodeId) K.badSchema(l);
  return o;
};
type Node = ReturnType<typeof parseNode>;
const nodeRev = (n: Node) => K.idStr(n.modifiedTimestamp).trim() || K.optStr(n.modifiedTime)?.trim() || undefined;

async function authenticate(config: K.SourceConfig, signal?: AbortSignal) {
  const { settings: s, credentials: c } = config;
  const clientId = K.reqVal(s.clientId, 'dingtalk settings.clientId is required');
  const operatorId = K.reqVal(s.operatorUnionId, 'dingtalk settings.operatorUnionId is required');
  const rangeKind = K.oneOf(
    s.rangeKind,
    ['dingtalk_workspace', 'dingtalk_node'] as const,
    'invalid dingtalk rangeKind',
  );
  const resourceId = K.reqVal(s.resourceId, 'dingtalk settings.resourceId is required');
  const appSecret = K.reqVal(c.clientSecret, 'dingtalk credentials.clientSecret is required');
  const net = K.netOpts(config);
  const tokObj = await K.postJson(
    `${BASE}/v1.0/oauth2/accessToken`,
    { appKey: clientId, appSecret },
    net,
    signal,
    'dingtalk access token',
  );
  const token = K.reqVal(tokObj.accessToken, 'dingtalk access token response was empty');
  const hdrs = { 'x-acs-dingtalk-access-token': token, 'content-type': 'application/json; charset=utf-8' };
  return { operatorId, rangeKind, resourceId, http: K.createClient(BASE, hdrs, net, signal) };
}
type Auth = Awaited<ReturnType<typeof authenticate>>;

const isFolder = (n: Node) => K.str(n.type).toUpperCase() === 'FOLDER';
const isOnline = (n: Node) =>
  K.str(n.type).toUpperCase() === 'FILE' &&
  K.str(n.category).toUpperCase() === 'ALIDOC' &&
  K.str(n.extension).toLowerCase() === 'adoc';
const isUploaded = (n: Node) =>
  K.str(n.type).toUpperCase() === 'FILE' &&
  K.str(n.category).toUpperCase() === 'DOCUMENT' &&
  BINARY_MIME[K.str(n.extension).toLowerCase()] !== undefined;
const inWs = (n: Node, wsId: string) => !K.optStr(n.workspaceId) || !wsId || n.workspaceId === wsId;

const listChildren = (a: Auth, parentNodeId: string, firstOnly = false) =>
  K.paginate(
    'dingtalk wiki pagination',
    '',
    async (tok) => {
      const l = 'dingtalk wiki nodes';
      const o = await a.http.obj(
        `/v2.0/wiki/nodes?${K.qs({ parentNodeId, operatorId: a.operatorId, maxResults: 50, nextToken: tok })}`,
        l,
      );
      const next = K.optStr(o.nextToken)?.trim() ?? '';
      return { items: K.asArr(o.nodes, l).map((n) => parseNode(n, l)), next, hasMore: Boolean(next) };
    },
    { cursorName: 'nextToken', firstOnly, rejectEmpty: 'dingtalk wiki nodes returned an empty page with a nextToken' },
  );

async function queryDentry(a: Auth, url: string) {
  const d = K.rec(
    (await a.http.obj(`/v2.0/doc/items?${K.qs({ operatorId: a.operatorId, url })}`, 'dingtalk document metadata'))
      .dentry,
  );
  if (!d) throw K.itemErr('dingtalk document metadata had no dentry', 'invalid_response');
  return d;
}

async function resolveStorage(a: Auth, d: Record<string, unknown>) {
  const [sid, did] = [K.idStr(d.spaceId).trim(), K.idStr(d.dentryId).trim()];
  if (/^\d+$/.test(sid) && /^\d+$/.test(did)) return { spaceId: sid, dentryId: did };
  const uuid = K.str(d.dentryUuid).trim();
  if (!uuid) throw K.itemErr('dingtalk document has no storage location', 'missing_storage_id');
  const o = await a.http.obj(
    `/v2.0/doc/dentries/${K.enc(uuid)}/queryDentryId?${K.qs({ operatorId: a.operatorId })}`,
    'dingtalk dentry location',
  );
  const ref = { spaceId: K.idStr(o.spaceId).trim(), dentryId: K.idStr(o.dentryId).trim() };
  if (!/^\d+$/.test(ref.spaceId) || !/^\d+$/.test(ref.dentryId))
    throw K.itemErr('dingtalk dentry location was incomplete', 'missing_storage_id');
  return ref;
}

async function requestDownloadInfo(a: Auth, s: { spaceId: string; dentryId: string }) {
  const o = await a.http.post(
    `/v1.0/storage/spaces/${K.enc(s.spaceId)}/dentries/${K.enc(s.dentryId)}/downloadInfos/query?${K.qs({ unionId: a.operatorId })}`,
    { option: { version: 1, preferIntranet: false } },
    'dingtalk document download info',
  );
  const ho = K.rec(o.headerSignatureInfo);
  const url = K.strArr(ho?.resourceUrls)[0]?.trim() ?? '';
  if (!url) throw K.itemErr('dingtalk returned no download URL', 'content_unavailable');
  return { url, headers: K.strRec(ho?.headers) };
}

const levelOf = (v: unknown) => {
  const n = typeof v === 'number' ? v : Number(K.str(v));
  return Number.isFinite(n) ? Math.min(6, Math.max(0, Math.trunc(n))) : 0;
};
const escText = (v: string) =>
  v
    .replace(/\0/g, '')
    .replace(/([\\`*_{}[\]<>#+!])/g, '\\$1')
    .replace(/^(\s*)([-~])/gm, '$1\\$2');

function safeUrl(v: string) {
  const t = v.trim();
  if (!t) return '';
  try {
    if (!['http:', 'https:', 'mailto:'].includes(new URL(t).protocol)) return '';
  } catch {
    return '';
  }
  return t.replace(/[\\ ()<>]/g, K.enc);
}

function renderInlines(value: unknown): string {
  if (value == null) return '';
  if (!Array.isArray(value)) throw K.itemErr('dingtalk inline children were not an array', 'unsupported_block');
  let out = '';
  for (const ch of value) {
    if (!isRecord(ch)) throw K.itemErr('dingtalk inline element was not an object', 'unsupported_block');
    if (typeof ch.blockType === 'string')
      throw K.itemErr(`unsupported nested block ${ch.blockType} inside inline content`, 'unsupported_block');
    const props = K.rec(ch.properties);
    const type = K.str(ch.elementType).toLowerCase();
    if (type === '' || type === 'text') {
      const t = escText(K.str(ch.text));
      if (t)
        out += K.wrapMd(
          t,
          K.str(ch.fonts).toLowerCase() === 'monospace',
          ch.bold === true,
          ch.italic === true,
          ch.strike === true || ch.stike === true,
        );
    } else if (type === 'sticker') out += escText(K.str(props?.code));
    else if (type === 'image') {
      const src = safeUrl(K.str(props?.src));
      if (!src) throw K.itemErr('dingtalk image element had no usable source', 'unsupported_block');
      out += `![image](${src})`;
    } else if (type === 'link') {
      const [label, href] = [renderInlines(ch.children) || escText(K.str(ch.text)), safeUrl(K.str(props?.href))];
      out += href ? `[${label}](${href})` : label;
    } else throw K.itemErr(`unsupported dingtalk inline element type ${type}`, 'unsupported_block');
  }
  return out;
}

function cellText(v: unknown): string {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(cellText).join('');
  return isRecord(v) ? K.str(v.text) || (v.children ? cellText(v.children) : '') : '';
}

function renderBlock(value: unknown): string {
  if (!isRecord(value)) throw K.itemErr('dingtalk block was not an object', 'invalid_response');
  const type = K.str(value.blockType).toLowerCase();
  const sub = (k: string) => K.rec(value[k]);
  const textOf = (k: string) => renderInlines(value.children) || escText(K.str(sub(k)?.text));

  if (type === 'paragraph') {
    const t = textOf('paragraph');
    return t ? `${t}\n\n` : '';
  }
  if (type === 'heading') {
    const t = textOf('heading');
    return t ? `${'#'.repeat(Math.max(1, levelOf(sub('heading')?.level)))} ${t}\n\n` : '';
  }
  if (type === 'blockquote') {
    const t = textOf('blockquote');
    return t
      ? `${t
          .split('\n')
          .map((l) => `> ${l}`)
          .join('\n')}\n\n`
      : '';
  }
  if (type === 'orderedlist' || type === 'unorderedlist') {
    const ordered = type === 'orderedlist';
    const list = sub(ordered ? 'orderedList' : 'unorderedList');
    const text = renderInlines(value.children) || escText(K.str(list?.text));
    if (!text) throw K.itemErr('dingtalk list block had no readable text', 'unsupported_block');
    const indent = '  '.repeat(levelOf(K.rec(list?.list)?.level ?? 0));
    const marker = ordered ? '1. ' : '- ';
    const [first = '', ...rest] = text.split('\n');
    const pad = `${indent}${' '.repeat(marker.length)}`;
    return `${indent}${marker}${first}\n${rest
      .filter((l) => l.trim())
      .map((l) => `${pad}${l}\n`)
      .join('')}`;
  }
  if (type === 'code') {
    const code = sub('code');
    const text = K.str(code?.text);
    if (!text) throw K.itemErr('dingtalk code block was empty', 'unsupported_block');
    const title = K.str(code?.title)
      .replace(/[\r\n]+/g, ' ')
      .trim();
    const syntax = K.str(code?.syntax)
      .replace(/[`\r\n]/g, '')
      .trim();
    const fence = '`'.repeat(Math.max(3, text.split(/[^`]+/).reduce((m, r) => Math.max(m, r.length), 0) + 1));
    return `${title ? `**${escText(title)}**\n\n` : ''}${fence}${syntax}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}\n\n`;
  }
  if (type === 'table') {
    const cells = sub('table')?.cells;
    if (!Array.isArray(cells)) return '';
    const rows = cells.map((r) => (Array.isArray(r) ? r.map(cellText) : []));
    const md = K.renderMarkdownTable(rows, (c) => c.replace(/\r?\n/g, '<br>').replace(/\|/g, '\\|'));
    return md ? `${md}\n\n` : '';
  }
  if (type === 'attachment') {
    const att = sub('attachment');
    const name = K.str(att?.name)
      .replace(/[\r\n]+/g, ' ')
      .trim();
    if (!name) throw K.itemErr('dingtalk attachment block had no name', 'unsupported_block');
    return `Attachment: ${escText(name)}${typeof att?.size === 'number' && att.size > 0 ? ` (${att.size} bytes)` : ''}\n\n`;
  }
  throw K.itemErr(`unsupported dingtalk block type ${type || '(missing)'}`, 'unsupported_block');
}

async function readOnlineDoc(a: Auth, node: Node, firstOnly = false) {
  const url = K.str(node.url).trim();
  if (!url) throw K.itemErr('dingtalk node has no document URL', 'missing_node_url');
  const docKey = K.str((await queryDentry(a, url)).docKey).trim();
  if (!docKey) throw K.itemErr('dingtalk document metadata had no docKey', 'missing_document_key');
  const [seenIds, seenPages] = [K.once(), K.once()];
  const blocks = await K.paginate(
    'dingtalk document block pagination',
    0,
    async (page) => {
      const start = page * BLOCK_PAGE;
      const o = await a.http.obj(
        `/v1.0/doc/suites/documents/${K.enc(docKey)}/blocks?${K.qs({ operatorId: a.operatorId, startIndex: start, endIndex: start + BLOCK_PAGE - 1 })}`,
        'dingtalk document blocks',
      );
      const result = K.rec(o.result);
      if (o.success !== true || !result) throw new Error('dingtalk document blocks request was unsuccessful');
      const data = K.asArr(result.data, 'dingtalk document blocks');
      if (!data.length) return { items: [], hasMore: false };
      if (!seenPages(JSON.stringify(data))) throw new Error('dingtalk document block pagination repeated a page');
      for (const b of data) {
        const id = K.idStr(K.rec(b)?.id).trim();
        if (id && !seenIds(id)) throw new Error(`dingtalk document repeated block id ${id}`);
      }
      return { items: data, next: page + 1, hasMore: data.length >= BLOCK_PAGE };
    },
    { cursorName: 'page', firstOnly },
  );
  if (firstOnly) return '';
  const md = K.normMd(blocks.map(renderBlock).join(''));
  if (!md) throw K.itemErr('dingtalk document body was empty', 'empty_content');
  return md;
}

async function resolveRoot(a: Auth) {
  const q = K.qs({ operatorId: a.operatorId });
  if (a.rangeKind === 'dingtalk_workspace') {
    const w = K.asObj(
      (await a.http.obj(`/v2.0/wiki/workspaces/${K.enc(a.resourceId)}?${q}`, 'dingtalk workspace')).workspace,
      'dingtalk workspace',
    );
    const err = 'dingtalk workspace response does not match the expected schema';
    const [workspaceId, rootNodeId] = [K.reqVal(w.workspaceId, err), K.reqVal(w.rootNodeId, err)];
    if (workspaceId !== a.resourceId)
      throw new Error('dingtalk workspace response did not match the requested workspace');
    return { workspaceId, rootNodeId, node: undefined };
  }
  const node = parseNode(
    (await a.http.obj(`/v2.0/wiki/nodes/${K.enc(a.resourceId)}?${q}`, 'dingtalk wiki node')).node,
    'dingtalk wiki node',
  );
  if (node.nodeId !== a.resourceId) throw new Error('dingtalk node response did not match the requested node');
  return {
    workspaceId: K.reqVal(node.workspaceId, 'dingtalk node did not report a workspace'),
    rootNodeId: node.nodeId,
    node,
  };
}

export async function readDingtalk({ config, signal, col }: K.ReadCtx): Promise<void> {
  const auth = await authenticate(config, signal);
  const root = await resolveRoot(auth);
  const seenFolder = K.once();

  const emitNode = async (node: Node, pre: string[]): Promise<void> => {
    const name = K.sanitizeSegment(K.str(node.name).trim(), node.nodeId);
    const id = `dingtalk:node:${node.nodeId}`;
    if (!inWs(node, root.workspaceId))
      return col.failRaw(id, name, 'invalid_response', 'dingtalk node belongs to another workspace');
    const visitKids = async () => {
      if (seenFolder(node.nodeId))
        await K.mapConcurrent(await listChildren(auth, node.nodeId), (c) => emitNode(c, [...pre, name]), signal, 6);
    };
    if (isFolder(node)) return visitKids();
    await col.guard(id, name, signal, async () => {
      const meta = { url: K.optStr(node.url)?.trim(), rev: nodeRev(node) };
      if (isOnline(node))
        return col.md(id, name, col.path(pre, `${name}.md`, node.nodeId), await readOnlineDoc(auth, node), meta);
      if (!isUploaded(node))
        throw K.itemErr(
          `unsupported dingtalk node type ${K.str(node.type)}/${K.str(node.category)}/${K.str(node.extension)}`,
          'unsupported_type',
        );
      const [ext, nodeUrl] = [K.str(node.extension).toLowerCase(), K.str(node.url).trim()];
      if (!nodeUrl) throw K.itemErr('dingtalk node has no document URL', 'missing_node_url');
      const storage = await resolveStorage(auth, await queryDentry(auth, nodeUrl));
      let dl: { bytes: Buffer; contentType: string | null } | undefined;
      let lastErr: unknown;
      for (let i = 0; i < 2; i += 1) {
        try {
          const info = await requestDownloadInfo(auth, storage);
          dl = await K.fetchDownload(config, info.url, info.headers, signal, 'dingtalk document');
          break;
        } catch (err) {
          K.rethrowAuth(err);
          if (err instanceof K.SourceItemError || K.isAbort(err, signal)) throw err;
          lastErr = err;
        }
      }
      if (!dl) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      const title = K.titleWithExt(name, ext);
      const mime = BINARY_MIME[ext] ?? K.declaredMime(dl.contentType) ?? 'application/octet-stream';
      col.bin(id, title, col.path(pre, title, node.nodeId), dl.bytes, mime, meta);
    });
    if (node.hasChildren === true) await visitKids();
  };

  if (root.node) await emitNode(root.node, []);
  else await K.mapConcurrent(await listChildren(auth, root.rootNodeId), (c) => emitNode(c, []), signal, 6);
}

export async function probeDingtalk(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  const auth = await authenticate(config, signal);
  const root = await resolveRoot(auth);
  const probeNode = async (n: Node) => {
    if (isOnline(n)) await readOnlineDoc(auth, n, true);
    else if (isUploaded(n))
      await requestDownloadInfo(
        auth,
        await resolveStorage(auth, await queryDentry(auth, K.reqVal(n.url, 'dingtalk node has no document URL'))),
      );
  };
  if (root.node && !isFolder(root.node)) return probeNode(root.node);
  const hit = (await listChildren(auth, root.rootNodeId, true)).find((n) => !isFolder(n));
  if (hit) {
    if (!inWs(hit, root.workspaceId)) throw new Error('dingtalk node belongs to another workspace');
    await probeNode(hit);
  }
}
