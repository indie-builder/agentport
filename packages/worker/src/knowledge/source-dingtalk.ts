import { isRecord } from '@agentport/core/record';

import * as K from './connector-kit.js';

const [BASE, BLOCK_PAGE_SIZE] = ['https://api.dingtalk.com', 100];
const BINARY_MIME: Record<string, string | undefined> = {
  pdf: K.BIN_MIME['.pdf'],
  docx: K.BIN_MIME['.docx'],
  pptx: K.BIN_MIME['.pptx'],
  xlsx: K.BIN_MIME['.xlsx'],
};

const parseNode = (raw: unknown, l: string) => {
  const o = K.asObj(raw, l);
  const rev = K.idStr(o.modifiedTimestamp).trim() || K.optStr(o.modifiedTime)?.trim() || '';
  return {
    nodeId: K.reqStr(o.nodeId, l) || K.badSchema(l),
    workspaceId: K.optStr(o.workspaceId),
    name: K.optStr(o.name),
    type: K.optStr(o.type),
    category: K.optStr(o.category),
    extension: K.optStr(o.extension),
    url: K.optStr(o.url),
    hasChildren: K.optBool(o.hasChildren),
    revision: rev || undefined,
  };
};
type Node = ReturnType<typeof parseNode>;

async function authenticate(config: K.SourceConfig, signal?: AbortSignal) {
  const clientId = K.reqVal(config.settings.clientId, 'dingtalk settings.clientId is required');
  const operatorId = K.reqVal(config.settings.operatorUnionId, 'dingtalk settings.operatorUnionId is required');
  const rangeKind = K.oneOf(
    config.settings.rangeKind,
    ['dingtalk_workspace', 'dingtalk_node'] as const,
    'invalid dingtalk rangeKind',
  );
  const resourceId = K.reqVal(config.settings.resourceId, 'dingtalk settings.resourceId is required');
  const appSecret = K.reqVal(config.credentials.clientSecret, 'dingtalk credentials.clientSecret is required');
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

const isFolder = (n: Node) => n.type?.toUpperCase() === 'FOLDER';
const isOnline = (n: Node) =>
  n.type?.toUpperCase() === 'FILE' && n.category?.toUpperCase() === 'ALIDOC' && n.extension?.toLowerCase() === 'adoc';
const isUploaded = (n: Node) =>
  n.type?.toUpperCase() === 'FILE' &&
  n.category?.toUpperCase() === 'DOCUMENT' &&
  BINARY_MIME[n.extension?.toLowerCase() ?? ''] !== undefined;
const inWs = (n: Node, wsId: string) => !n.workspaceId || !wsId || n.workspaceId === wsId;

const listChildren = (a: Auth, parentNodeId: string, firstOnly = false) =>
  K.paginate(
    'dingtalk wiki pagination',
    '',
    async (tok) => {
      const o = await a.http.obj(
        `/v2.0/wiki/nodes?${K.qs({ parentNodeId, operatorId: a.operatorId, maxResults: 50, nextToken: tok })}`,
        'dingtalk wiki nodes',
      );
      const [items, next] = [
        K.asArr(o.nodes, 'dingtalk wiki nodes').map((n) => parseNode(n, 'dingtalk wiki nodes')),
        K.optStr(o.nextToken)?.trim() ?? '',
      ];
      if (!items.length && next) throw new Error('dingtalk wiki nodes returned an empty page with a nextToken');
      return { items, next, hasMore: !firstOnly && Boolean(next) };
    },
    { cursorName: 'nextToken' },
  );

async function queryDentry(a: Auth, url: string) {
  const d = K.rec(
    (await a.http.obj(`/v2.0/doc/items?${K.qs({ operatorId: a.operatorId, url })}`, 'dingtalk document metadata'))
      .dentry,
  );
  if (!d) throw K.itemErr('dingtalk document metadata had no dentry', 'invalid_response');
  return {
    docKey: K.optStr(d.docKey),
    dentryUuid: K.optStr(d.dentryUuid),
    spaceId: K.idStr(d.spaceId).trim(),
    dentryId: K.idStr(d.dentryId).trim(),
  };
}

async function resolveStorage(a: Auth, d: Awaited<ReturnType<typeof queryDentry>>) {
  if (/^\d+$/.test(d.spaceId) && /^\d+$/.test(d.dentryId)) return { spaceId: d.spaceId, dentryId: d.dentryId };
  const uuid = d.dentryUuid?.trim() ?? '';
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
  for (const child of value) {
    if (!isRecord(child)) throw K.itemErr('dingtalk inline element was not an object', 'unsupported_block');
    if (typeof child.blockType === 'string')
      throw K.itemErr(`unsupported nested block ${child.blockType} inside inline content`, 'unsupported_block');
    const [props, type] = [K.rec(child.properties), K.str(child.elementType).toLowerCase()];
    if (type === '' || type === 'text') {
      let t = escText(K.str(child.text));
      if (t) {
        if (K.str(child.fonts).toLowerCase() === 'monospace') t = `\`${t}\``;
        if (child.bold === true) t = `**${t}**`;
        if (child.italic === true) t = `*${t}*`;
        if (child.strike === true || child.stike === true) t = `~~${t}~~`;
        out += t;
      }
    } else if (type === 'sticker') out += escText(K.str(props?.code));
    else if (type === 'image') {
      const src = safeUrl(K.str(props?.src));
      if (!src) throw K.itemErr('dingtalk image element had no usable source', 'unsupported_block');
      out += `![image](${src})`;
    } else if (type === 'link') {
      const [label, href] = [renderInlines(child.children) || escText(K.str(child.text)), safeUrl(K.str(props?.href))];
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
  const [type, sub] = [K.str(value.blockType).toLowerCase(), (k: string) => K.rec(value[k])];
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
    const [indent, marker] = ['  '.repeat(levelOf(K.rec(list?.list)?.level ?? 0)), ordered ? '1. ' : '- '];
    const [first = '', ...rest] = text.split('\n');
    return `${indent}${marker}${first}\n${rest
      .filter((l) => l.trim())
      .map((l) => `${indent}${' '.repeat(marker.length)}${l}\n`)
      .join('')}`;
  }
  if (type === 'code') {
    const code = sub('code');
    const text = K.str(code?.text);
    if (!text) throw K.itemErr('dingtalk code block was empty', 'unsupported_block');
    const [title, syntax] = [
      K.str(code?.title)
        .replace(/[\r\n]+/g, ' ')
        .trim(),
      K.str(code?.syntax)
        .replace(/[`\r\n]/g, '')
        .trim(),
    ];
    const fence = '`'.repeat(Math.max(3, text.split(/[^`]+/).reduce((m, r) => Math.max(m, r.length), 0) + 1));
    return `${title ? `**${escText(title)}**\n\n` : ''}${fence}${syntax}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}\n\n`;
  }
  if (type === 'table') {
    const cells = sub('table')?.cells;
    if (!Array.isArray(cells)) return '';
    const md = K.renderMarkdownTable(
      cells.map((r) => (Array.isArray(r) ? r.map(cellText) : [])),
      (c) => c.replace(/\r?\n/g, '<br>').replace(/\|/g, '\\|'),
    );
    return md ? `${md}\n\n` : '';
  }
  if (type === 'attachment') {
    const att = sub('attachment');
    const name = K.str(att?.name)
      .replace(/[\r\n]+/g, ' ')
      .trim();
    if (!name) throw K.itemErr('dingtalk attachment block had no name', 'unsupported_block');
    const size = typeof att?.size === 'number' ? att.size : 0;
    return `Attachment: ${escText(name)}${size > 0 ? ` (${size} bytes)` : ''}\n\n`;
  }
  throw K.itemErr(`unsupported dingtalk block type ${type || '(missing)'}`, 'unsupported_block');
}

async function readOnlineDoc(a: Auth, node: Node, firstOnly = false) {
  const url = node.url?.trim() ?? '';
  if (!url) throw K.itemErr('dingtalk node has no document URL', 'missing_node_url');
  const docKey = (await queryDentry(a, url)).docKey?.trim() ?? '';
  if (!docKey) throw K.itemErr('dingtalk document metadata had no docKey', 'missing_document_key');

  const [seenIds, seenPages] = [K.once(), K.once()];
  const blocks = await K.paginate(
    'dingtalk document block pagination',
    0,
    async (page) => {
      const start = page * BLOCK_PAGE_SIZE;
      const o = await a.http.obj(
        `/v1.0/doc/suites/documents/${K.enc(docKey)}/blocks?${K.qs({ operatorId: a.operatorId, startIndex: start, endIndex: start + BLOCK_PAGE_SIZE - 1 })}`,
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
      return { items: data, next: page + 1, hasMore: !firstOnly && data.length >= BLOCK_PAGE_SIZE };
    },
    { cursorName: 'page' },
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
  const [root, seenFolder] = [await resolveRoot(auth), K.once()];

  const emitNode = async (node: Node, pre: string[]): Promise<void> => {
    const [name, id] = [K.sanitizeSegment(node.name?.trim() ?? '', node.nodeId), `dingtalk:node:${node.nodeId}`];
    if (!inWs(node, root.workspaceId))
      return col.failRaw(id, name, 'invalid_response', 'dingtalk node belongs to another workspace');
    const visitKids = async () => {
      if (seenFolder(node.nodeId))
        for (const c of await listChildren(auth, node.nodeId)) await emitNode(c, [...pre, name]);
    };
    if (isFolder(node)) return visitKids();
    await col.guard(id, name, signal, async () => {
      const meta = {
        ...(node.url?.trim() ? { url: node.url.trim() } : {}),
        ...(node.revision ? { rev: node.revision } : {}),
      };
      if (isOnline(node))
        col.md(id, name, col.path(pre, `${name}.md`, node.nodeId), await readOnlineDoc(auth, node), meta);
      else if (isUploaded(node)) {
        const [ext, nodeUrl] = [node.extension?.toLowerCase() ?? '', node.url?.trim() ?? ''];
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
        col.bin(
          id,
          title,
          col.path(pre, title, node.nodeId),
          dl.bytes,
          BINARY_MIME[ext] ?? K.declaredMime(dl.contentType) ?? 'application/octet-stream',
          meta,
        );
      } else
        throw K.itemErr(
          `unsupported dingtalk node type ${node.type ?? ''}/${node.category ?? ''}/${node.extension ?? ''}`,
          'unsupported_type',
        );
    });
    if (node.hasChildren === true) await visitKids();
  };

  if (root.node) await emitNode(root.node, []);
  else for (const c of await listChildren(auth, root.rootNodeId)) await emitNode(c, []);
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
