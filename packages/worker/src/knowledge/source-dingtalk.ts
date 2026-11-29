import { isRecord } from '@agentport/core/record';
import { z } from 'zod';
import {
  BINARY_MIME_BY_EXTENSION,
  createOriginClient,
  declaredMime,
  errItem,
  failureOf,
  fetchDownload,
  fetchJson,
  guardSourceItem,
  isAbort,
  optBool,
  optString,
  paginateHasMore,
  parseInitialCursor,
  renderMarkdownTable,
  requireNonEmpty,
  rethrowAuth,
  type SourceConfig,
  type SourceFailure,
  type SourceItem,
  type SourceSnapshot,
  signalOption,
  snapshotOf,
  sourceNetworkOptions,
  textOf,
  titleWithExtension,
  wrapInlineStyle,
} from './source-connector-kit.js';
import { sanitizeSegment, uniquePath } from './source-paths.js';

const DINGTALK_BASE = 'https://api.dingtalk.com';
const BLOCK_PAGE_SIZE = 100;
const SUPPORTED_BINARY_MIME: Record<string, string | undefined> = {
  pdf: BINARY_MIME_BY_EXTENSION['.pdf'],
  docx: BINARY_MIME_BY_EXTENSION['.docx'],
  pptx: BINARY_MIME_BY_EXTENSION['.pptx'],
  xlsx: BINARY_MIME_BY_EXTENSION['.xlsx'],
};
const settingsSchema = z.object({
  clientId: z.string().trim().min(1),
  operatorUnionId: z.string().trim().min(1),
  rangeKind: z.enum(['dingtalk_workspace', 'dingtalk_node']),
  resourceId: z.string().trim().min(1),
});
const tokenSchema = z.object({ accessToken: optString });
const nodeSchema = z.object({
  nodeId: z.string().min(1),
  workspaceId: optString,
  name: optString,
  type: optString,
  category: optString,
  extension: optString,
  url: optString,
  hasChildren: optBool,
  modifiedTime: optString,
  modifiedTimestamp: z.union([z.number(), z.string()]).optional(),
});
const workspaceSchema = z.object({
  workspace: z.object({
    workspaceId: z.string().trim().min(1),
    rootNodeId: z.string().trim().min(1),
  }),
});
const nodeResponseSchema = z.object({ node: nodeSchema });
const nodeListSchema = z.object({ nodes: z.array(nodeSchema), nextToken: optString });
const derefId = z.union([z.string(), z.number()]).optional();
const dentrySchema = z.object({
  docKey: optString,
  dentryUuid: optString,
  spaceId: derefId,
  dentryId: derefId,
});
const queryItemSchema = z.object({ dentry: dentrySchema.optional() });
const dentryRefSchema = z.object({ dentryId: derefId, spaceId: derefId });
const downloadInfoSchema = z.object({
  headerSignatureInfo: z
    .object({
      headers: z.record(z.string(), z.string()).optional(),
      resourceUrls: z.array(z.string()).optional(),
    })
    .optional(),
});
const blocksSchema = z.object({
  success: optBool,
  result: z.object({ data: z.array(z.unknown()) }).optional(),
});

type DingtalkNode = z.infer<typeof nodeSchema>;
type Block = Record<string, unknown>;
type DingtalkClient = ReturnType<typeof createOriginClient> & { operatorId: string };

async function authenticateDingtalk(config: SourceConfig, signal: AbortSignal | undefined) {
  const settings = settingsSchema.parse(config.settings);
  const secret = requireNonEmpty(
    config.credentials.clientSecret,
    'dingtalk credentials.clientSecret is required',
  );
  const network = sourceNetworkOptions(config);
  const res = await fetchJson(
    `${DINGTALK_BASE}/v1.0/oauth2/accessToken`,
    tokenSchema,
    {
      method: 'POST',
      body: JSON.stringify({ appKey: settings.clientId, appSecret: secret }),
      headers: { 'content-type': 'application/json; charset=utf-8' },
      authOrigin: new URL(DINGTALK_BASE).origin,
      ...network,
      ...signalOption(signal),
    },
    'dingtalk access token',
  );
  const token = res.accessToken?.trim();
  if (!token) throw new Error('dingtalk access token response was empty');
  const client = createOriginClient(
    DINGTALK_BASE,
    { 'x-acs-dingtalk-access-token': token, 'content-type': 'application/json; charset=utf-8' },
    network,
    signal,
  );
  return { settings, api: { ...client, operatorId: settings.operatorUnionId } };
}

const asString = (value: unknown): string =>
  typeof value === 'string'
    ? value.trim()
    : typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : '';

const listChildren = (api: DingtalkClient, parentNodeId: string, firstPageOnly = false) =>
  paginateHasMore<DingtalkNode>({
    label: 'dingtalk wiki pagination',
    cursorName: 'nextToken',
    firstPageOnly,
    emptyWithMoreError: () =>
      new Error('dingtalk wiki nodes returned an empty page with a nextToken'),
    fetchPage: async (nextToken) => {
      const q = new URLSearchParams({ parentNodeId, operatorId: api.operatorId, maxResults: '50' });
      if (nextToken) q.set('nextToken', nextToken);
      const res = await api.json(`/v2.0/wiki/nodes?${q}`, nodeListSchema, 'dingtalk wiki nodes');
      const next = res.nextToken?.trim() ?? '';
      return { items: res.nodes, hasMore: Boolean(next), next };
    },
  });

async function queryDentry(api: DingtalkClient, nodeUrl: string) {
  const q = new URLSearchParams({ operatorId: api.operatorId, url: nodeUrl });
  const res = await api.json(`/v2.0/doc/items?${q}`, queryItemSchema, 'dingtalk document metadata');
  if (!res.dentry) throw errItem('dingtalk document metadata had no dentry', 'invalid_response');
  return res.dentry;
}

async function resolveStorageIds(api: DingtalkClient, dentry: z.infer<typeof dentrySchema>) {
  const spaceId = asString(dentry.spaceId);
  const dentryId = asString(dentry.dentryId);
  if (/^\d+$/.test(spaceId) && /^\d+$/.test(dentryId)) return { spaceId, dentryId };
  const uuid = dentry.dentryUuid?.trim() ?? '';
  if (!uuid) throw errItem('dingtalk document has no storage location', 'missing_storage_id');
  const res = await api.json(
    `/v2.0/doc/dentries/${encodeURIComponent(uuid)}/queryDentryId?${new URLSearchParams({ operatorId: api.operatorId })}`,
    dentryRefSchema,
    'dingtalk dentry location',
  );
  const s = asString(res.spaceId);
  const d = asString(res.dentryId);
  if (!/^\d+$/.test(s) || !/^\d+$/.test(d))
    throw errItem('dingtalk dentry location was incomplete', 'missing_storage_id');
  return { spaceId: s, dentryId: d };
}

async function requestDownloadInfo(
  api: DingtalkClient,
  storage: { spaceId: string; dentryId: string },
) {
  const res = await api.json(
    `/v1.0/storage/spaces/${encodeURIComponent(storage.spaceId)}/dentries/${encodeURIComponent(storage.dentryId)}/downloadInfos/query?${new URLSearchParams({ unionId: api.operatorId })}`,
    downloadInfoSchema,
    'dingtalk document download info',
    { method: 'POST', body: JSON.stringify({ option: { version: 1, preferIntranet: false } }) },
  );
  const info = res.headerSignatureInfo;
  const url = info?.resourceUrls?.[0]?.trim() ?? '';
  if (!url) throw errItem('dingtalk returned no download URL', 'content_unavailable');
  return { url, headers: info?.headers ?? {} };
}

function readBlocks(
  api: DingtalkClient,
  docKey: string,
  firstPageOnly = false,
): Promise<unknown[]> {
  const seenIds = new Set<string>();
  const seenPages = new Set<string>();
  return paginateHasMore<unknown>({
    label: 'dingtalk document block pagination',
    cursorName: 'page',
    firstPageOnly,
    fetchPage: async (cursor) => {
      const page = cursor ? Number(cursor) : 0;
      const start = page * BLOCK_PAGE_SIZE;
      const q = new URLSearchParams({
        operatorId: api.operatorId,
        startIndex: String(start),
        endIndex: String(start + BLOCK_PAGE_SIZE - 1),
      });
      const res = await api.json(
        `/v1.0/doc/suites/documents/${encodeURIComponent(docKey)}/blocks?${q}`,
        blocksSchema,
        'dingtalk document blocks',
      );
      if (res.success !== true || !res.result)
        throw new Error('dingtalk document blocks request was unsuccessful');
      const data = res.result.data;
      if (data.length === 0) return { items: [], hasMore: false };
      const sig = JSON.stringify(data);
      if (seenPages.has(sig)) throw new Error('dingtalk document block pagination repeated a page');
      seenPages.add(sig);
      for (const block of data) {
        const id = asString(isRecord(block) ? block.id : undefined);
        if (id) {
          if (seenIds.has(id)) throw new Error(`dingtalk document repeated block id ${id}`);
          seenIds.add(id);
        }
      }
      const hasMore = data.length >= BLOCK_PAGE_SIZE;
      return { items: data, hasMore, ...(hasMore ? { next: String(page + 1) } : {}) };
    },
  });
}

const levelOf = (value: unknown) => {
  const raw = typeof value === 'number' ? value : Number(textOf(value));
  return Number.isFinite(raw) ? Math.min(6, Math.max(0, Math.trunc(raw))) : 0;
};
const escapeText = (value: string) =>
  value
    .replace(/\0/g, '')
    .replace(/([\\`*_{}[\]<>#+!])/g, '\\$1')
    .replace(/^(\s*)([-~])/gm, '$1\\$2');

function safeUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'mailto:')
      return '';
  } catch {
    return '';
  }
  return trimmed.replace(/[\\ ()<>]/g, (char) => encodeURIComponent(char));
}

function styleText(value: string, inline: Block): string {
  const text = escapeText(value.replace(/\0/g, ''));
  return text === ''
    ? ''
    : wrapInlineStyle(text, {
        code: textOf(inline.fonts).toLowerCase() === 'monospace',
        bold: inline.bold === true,
        italic: inline.italic === true,
        strike: inline.strike === true || inline.stike === true,
      });
}

function renderInlines(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (!Array.isArray(value))
    throw errItem('dingtalk inline children were not an array', 'unsupported_block');
  let result = '';
  for (const inline of value) {
    if (!isRecord(inline))
      throw errItem('dingtalk inline element was not an object', 'unsupported_block');
    if (typeof inline.blockType === 'string')
      throw errItem(
        `unsupported nested block ${inline.blockType} inside inline content`,
        'unsupported_block',
      );
    const props = isRecord(inline.properties) ? inline.properties : undefined;
    const type = textOf(inline.elementType).toLowerCase();
    switch (type) {
      case '':
      case 'text':
        result += styleText(textOf(inline.text), inline);
        break;
      case 'sticker':
        result += escapeText(textOf(props?.code));
        break;
      case 'image': {
        const src = safeUrl(textOf(props?.src));
        if (!src) throw errItem('dingtalk image element had no usable source', 'unsupported_block');
        result += `![image](${src})`;
        break;
      }
      case 'link': {
        const label = renderInlines(inline.children) || escapeText(textOf(inline.text));
        const href = safeUrl(textOf(props?.href));
        result += href ? `[${label}](${href})` : label;
        break;
      }
      default:
        throw errItem(`unsupported dingtalk inline element type ${type}`, 'unsupported_block');
    }
  }
  return result;
}

function cellText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(cellText).join('');
  return isRecord(value)
    ? textOf(value.text) || (value.children ? cellText(value.children) : '')
    : '';
}

function renderList(block: Block, ordered: boolean): string {
  const rawList = ordered ? block.orderedList : block.unorderedList;
  const list = isRecord(rawList) ? rawList : undefined;
  // 文档形态把条目正文放在 children 的 inline 元素里；上游实测也把同一正文放在 text。
  const text = renderInlines(block.children) || escapeText(textOf(list?.text));
  if (!text) throw errItem('dingtalk list block had no readable text', 'unsupported_block');
  const listProps = isRecord(list?.list) ? list.list : undefined;
  const indent = '  '.repeat(levelOf(listProps?.level));
  const marker = ordered ? '1. ' : '- ';
  const [first = '', ...rest] = text.split('\n');
  return [
    `${indent}${marker}${first}\n`,
    ...rest
      .filter((l) => l.trim() !== '')
      .map((l) => `${indent}${' '.repeat(marker.length)}${l}\n`),
  ].join('');
}

const blockTextOf = (block: Block, field: string) =>
  renderInlines(block.children) ||
  escapeText(textOf((isRecord(block[field]) ? block[field] : undefined)?.text));

function renderBlock(b: Block): string {
  const blockType = textOf(b.blockType).toLowerCase();
  switch (blockType) {
    case 'paragraph': {
      const t = blockTextOf(b, 'paragraph');
      return t ? `${t}\n\n` : '';
    }
    case 'heading': {
      const heading = isRecord(b.heading) ? b.heading : undefined;
      const t = blockTextOf(b, 'heading');
      return t ? `${'#'.repeat(Math.max(1, levelOf(heading?.level)))} ${t}\n\n` : '';
    }
    case 'blockquote': {
      const t = blockTextOf(b, 'blockquote');
      return t
        ? `${t
            .split('\n')
            .map((l) => `> ${l}`)
            .join('\n')}\n\n`
        : '';
    }
    case 'orderedlist':
      return renderList(b, true);
    case 'unorderedlist':
      return renderList(b, false);
    case 'code': {
      const code = isRecord(b.code) ? b.code : undefined;
      const text = textOf(code?.text);
      if (!text) throw errItem('dingtalk code block was empty', 'unsupported_block');
      const title = textOf(code?.title)
        .replace(/[\r\n]+/g, ' ')
        .trim();
      const syntax = textOf(code?.syntax)
        .replace(/[`\r\n]/g, '')
        .trim();
      const fence = '`'.repeat(
        Math.max(3, text.split(/[^`]+/).reduce((m, r) => Math.max(m, r.length), 0) + 1),
      );
      return `${title ? `**${escapeText(title)}**\n\n` : ''}${fence}${syntax}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}\n\n`;
    }
    case 'table': {
      const cells = isRecord(b.table) ? b.table.cells : undefined;
      const rows = Array.isArray(cells)
        ? cells.map((row) => (Array.isArray(row) ? row.map(cellText) : []))
        : [];
      const rendered = renderMarkdownTable(rows, { escapeCells: true });
      return rendered ? `${rendered}\n\n` : '';
    }
    case 'attachment': {
      const att = isRecord(b.attachment) ? b.attachment : undefined;
      const name = textOf(att?.name)
        .replace(/[\r\n]+/g, ' ')
        .trim();
      if (!name) throw errItem('dingtalk attachment block had no name', 'unsupported_block');
      const size = typeof att?.size === 'number' ? att.size : 0;
      return `Attachment: ${escapeText(name)}${size > 0 ? ` (${size} bytes)` : ''}\n\n`;
    }
    default:
      throw errItem(
        `unsupported dingtalk block type ${blockType || '(missing)'}`,
        'unsupported_block',
      );
  }
}

function renderDocument(blocks: unknown[]): string {
  let result = '';
  for (const value of blocks) {
    if (!isRecord(value)) throw errItem('dingtalk block was not an object', 'invalid_response');
    result += renderBlock(value);
  }
  return result.replace(/\n{3,}/g, '\n\n').trim();
}

const isFolder = (n: DingtalkNode) => n.type?.toUpperCase() === 'FOLDER';
const isOnlineDoc = (n: DingtalkNode) =>
  n.type?.toUpperCase() === 'FILE' &&
  n.category?.toUpperCase() === 'ALIDOC' &&
  n.extension?.toLowerCase() === 'adoc';
const isUploadedDoc = (n: DingtalkNode) =>
  n.type?.toUpperCase() === 'FILE' &&
  n.category?.toUpperCase() === 'DOCUMENT' &&
  SUPPORTED_BINARY_MIME[n.extension?.toLowerCase() ?? ''] !== undefined;
const belongsToWorkspace = (n: DingtalkNode, wsId: string) =>
  !n.workspaceId || !wsId || n.workspaceId === wsId;

async function readOnlineDocument(api: DingtalkClient, node: DingtalkNode, firstPageOnly = false) {
  const nodeUrl = node.url?.trim() ?? '';
  if (!nodeUrl) throw errItem('dingtalk node has no document URL', 'missing_node_url');
  const docKey = (await queryDentry(api, nodeUrl)).docKey?.trim() ?? '';
  // nodeId 不是 docKey；缺 docKey 时不能用节点 ID 猜。
  if (!docKey) throw errItem('dingtalk document metadata had no docKey', 'missing_document_key');
  const blocks = await readBlocks(api, docKey, firstPageOnly);
  if (firstPageOnly) return '';
  const markdown = renderDocument(blocks);
  if (markdown === '') throw errItem('dingtalk document body was empty', 'empty_content');
  return markdown;
}

async function emitNode(
  config: SourceConfig,
  api: DingtalkClient,
  node: DingtalkNode,
  workspaceId: string,
  prefix: string[],
  usedPaths: Set<string>,
  folders: Set<string>,
  items: SourceItem[],
  failures: SourceFailure[],
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!belongsToWorkspace(node, workspaceId)) {
    failures.push(
      failureOf(
        `dingtalk:node:${node.nodeId}`,
        sanitizeSegment(node.name ?? '', node.nodeId),
        errItem('dingtalk node belongs to another workspace', 'invalid_response'),
      ),
    );
    return;
  }
  const name = sanitizeSegment(node.name?.trim() ?? '', node.nodeId);
  const visitChildren = async () => {
    folders.add(node.nodeId);
    for (const child of await listChildren(api, node.nodeId)) {
      await emitNode(
        config,
        api,
        child,
        workspaceId,
        [...prefix, name],
        usedPaths,
        folders,
        items,
        failures,
        signal,
      );
    }
  };
  if (isFolder(node)) {
    if (!folders.has(node.nodeId)) await visitChildren();
    return;
  }
  const externalId = `dingtalk:node:${node.nodeId}`;
  const revision =
    (typeof node.modifiedTimestamp === 'number'
      ? String(node.modifiedTimestamp)
      : (node.modifiedTimestamp ?? node.modifiedTime ?? '')
    ).trim() || undefined;
  await guardSourceItem(failures, externalId, name, signal, async () => {
    if (isOnlineDoc(node)) {
      items.push({
        externalId,
        title: name,
        path: uniquePath([...prefix, `${name}.md`].join('/'), usedPaths, node.nodeId),
        sourceUrl: node.url?.trim() ?? '',
        content: await readOnlineDocument(api, node),
        mimeType: 'text/markdown',
        ...(revision ? { revision } : {}),
      });
    } else if (isUploadedDoc(node)) {
      const extension = node.extension?.toLowerCase() ?? '';
      const title = titleWithExtension(name, extension);
      const nodeUrl = node.url?.trim() ?? '';
      if (!nodeUrl) throw errItem('dingtalk node has no document URL', 'missing_node_url');
      const storage = await resolveStorageIds(api, await queryDentry(api, nodeUrl));
      let downloaded: { bytes: Buffer; contentType: string | null } | undefined;
      let lastError: unknown;
      // 预签名链接可能已过期；重新取一次 info 再下载，过期不是整源失败。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const info = await requestDownloadInfo(api, storage);
          downloaded = await fetchDownload(
            config,
            info.url,
            info.headers,
            signal,
            'dingtalk document',
          );
          break;
        } catch (err) {
          rethrowAuth(err);
          if (err instanceof Error && (err.name === 'ItemError' || isAbort(err, signal))) throw err;
          lastError = err;
        }
      }
      if (!downloaded) throw lastError instanceof Error ? lastError : new Error(String(lastError));
      items.push({
        externalId,
        title,
        path: uniquePath([...prefix, title].join('/'), usedPaths, node.nodeId),
        sourceUrl: nodeUrl,
        content: '',
        bytes: downloaded.bytes,
        mimeType:
          SUPPORTED_BINARY_MIME[extension] ??
          declaredMime(downloaded.contentType) ??
          'application/octet-stream',
        ...(revision ? { revision } : {}),
      });
    } else {
      throw errItem(
        `unsupported dingtalk node type ${node.type ?? ''}/${node.category ?? ''}/${node.extension ?? ''}`,
        'unsupported_type',
      );
    }
  });
  if (node.hasChildren === true && !folders.has(node.nodeId)) await visitChildren();
}

async function resolveRoot(settings: z.infer<typeof settingsSchema>, api: DingtalkClient) {
  const { rangeKind, resourceId } = settings;
  const q = new URLSearchParams({ operatorId: api.operatorId });
  if (rangeKind === 'dingtalk_workspace') {
    const ws = (
      await api.json(
        `/v2.0/wiki/workspaces/${encodeURIComponent(resourceId)}?${q}`,
        workspaceSchema,
        'dingtalk workspace',
      )
    ).workspace;
    if (ws.workspaceId !== resourceId)
      throw new Error('dingtalk workspace response did not match the requested workspace');
    return { workspaceId: ws.workspaceId, rootNodeId: ws.rootNodeId };
  }
  const node = (
    await api.json(
      `/v2.0/wiki/nodes/${encodeURIComponent(resourceId)}?${q}`,
      nodeResponseSchema,
      'dingtalk wiki node',
    )
  ).node;
  if (node.nodeId !== resourceId)
    throw new Error('dingtalk node response did not match the requested node');
  const workspaceId = node.workspaceId?.trim() ?? '';
  if (!workspaceId) throw new Error('dingtalk node did not report a workspace');
  return { workspaceId, rootNodeId: node.nodeId, node };
}

export async function readDingtalk(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseInitialCursor(cursor);
  const { settings, api } = await authenticateDingtalk(config, signal);
  const root = await resolveRoot(settings, api);
  const items: SourceItem[] = [];
  const failures: SourceFailure[] = [];
  const usedPaths = new Set<string>();
  const folders = new Set<string>();
  for (const node of root.node ? [root.node] : await listChildren(api, root.rootNodeId)) {
    await emitNode(
      config,
      api,
      node,
      root.workspaceId,
      [],
      usedPaths,
      folders,
      items,
      failures,
      signal,
    );
  }
  return snapshotOf(items, failures, previous);
}

export async function probeDingtalk(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { settings, api } = await authenticateDingtalk(config, signal);
  const root = await resolveRoot(settings, api);
  const candidate =
    root.node && !isFolder(root.node)
      ? root.node
      : (await listChildren(api, root.rootNodeId, true)).find((node) => !isFolder(node));
  if (!candidate) return;
  if (!belongsToWorkspace(candidate, root.workspaceId))
    throw new Error('dingtalk node belongs to another workspace');
  if (isOnlineDoc(candidate)) await readOnlineDocument(api, candidate, true);
  else if (isUploadedDoc(candidate)) {
    const nodeUrl = candidate.url?.trim() ?? '';
    if (!nodeUrl) throw new Error('dingtalk node has no document URL');
    await requestDownloadInfo(api, await resolveStorageIds(api, await queryDentry(api, nodeUrl)));
  }
}
