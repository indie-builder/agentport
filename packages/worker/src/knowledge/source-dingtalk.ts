import {
  authenticateDingtalk,
  DINGTALK_BASE,
  type DingtalkAuth,
  type DingtalkNode,
  dingtalkApiOptions,
  getDingtalkNode,
  listDingtalkChildren,
  queryDingtalkDentry,
  readDingtalkBlocks,
  readDingtalkUploadedDocument,
  requestDingtalkDownloadInfo,
  resolveDingtalkStorageIds,
  workspaceSchema,
} from './dingtalk-api.js';
import { renderDingtalkDocument } from './dingtalk-blocks.js';
import { guardSourceItem } from './source-connector-kit.js';
import { BINARY_MIME_BY_EXTENSION, declaredMime } from './source-formats.js';
import { fetchJson, SourceItemError as ItemError } from './source-http.js';
import { sanitizeSegment, uniquePath } from './source-paths.js';
import type { SourceConfig, SourceFailure, SourceItem, SourceSnapshot } from './source-types.js';
import { failureOf, parseInitialCursor, snapshotOf, titleWithExtension } from './source-utils.js';

const SUPPORTED_BINARY_MIME: Record<string, string | undefined> = {
  pdf: BINARY_MIME_BY_EXTENSION['.pdf'],
  docx: BINARY_MIME_BY_EXTENSION['.docx'],
  pptx: BINARY_MIME_BY_EXTENSION['.pptx'],
  xlsx: BINARY_MIME_BY_EXTENSION['.xlsx'],
};

const isFolder = (node: DingtalkNode) => node.type?.toUpperCase() === 'FOLDER';
const isOnlineDocument = (node: DingtalkNode) =>
  node.type?.toUpperCase() === 'FILE' &&
  node.category?.toUpperCase() === 'ALIDOC' &&
  node.extension?.toLowerCase() === 'adoc';
const isUploadedDocument = (node: DingtalkNode) =>
  node.type?.toUpperCase() === 'FILE' &&
  node.category?.toUpperCase() === 'DOCUMENT' &&
  SUPPORTED_BINARY_MIME[node.extension?.toLowerCase() ?? ''] !== undefined;
const belongsToWorkspace = (node: DingtalkNode, workspaceId: string) =>
  !node.workspaceId || !workspaceId || node.workspaceId === workspaceId;

function revisionOf(node: DingtalkNode): string {
  if (typeof node.modifiedTimestamp === 'number') return String(node.modifiedTimestamp);
  return (node.modifiedTimestamp ?? node.modifiedTime ?? '').trim();
}

async function readOnlineDocument(
  auth: DingtalkAuth,
  node: DingtalkNode,
  signal: AbortSignal | undefined,
  firstPageOnly = false,
): Promise<string> {
  const nodeUrl = node.url?.trim() ?? '';
  if (!nodeUrl) throw new ItemError('dingtalk node has no document URL', 'missing_node_url', false);
  const dentry = await queryDingtalkDentry(auth, nodeUrl, signal);
  const docKey = dentry.docKey?.trim() ?? '';
  // nodeId 不是 docKey；缺 docKey 时不能用节点 ID 猜。
  if (!docKey) {
    throw new ItemError('dingtalk document metadata had no docKey', 'missing_document_key', false);
  }
  const blocks = await readDingtalkBlocks(auth, docKey, signal, firstPageOnly);
  if (firstPageOnly) return '';
  const markdown = renderDingtalkDocument(blocks);
  if (markdown === '') {
    throw new ItemError('dingtalk document body was empty', 'empty_content', false);
  }
  return markdown;
}

async function emitNode(
  config: SourceConfig,
  auth: DingtalkAuth,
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
        new ItemError('dingtalk node belongs to another workspace', 'invalid_response', false),
      ),
    );
    return;
  }

  const name = sanitizeSegment(node.name?.trim() ?? '', node.nodeId);
  const visitChildren = async () => {
    folders.add(node.nodeId);
    for (const child of await listDingtalkChildren(auth, node.nodeId, signal)) {
      await emitNode(
        config,
        auth,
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
  const revision = revisionOf(node) || undefined;
  await guardSourceItem(failures, externalId, name, signal, async () => {
    if (isOnlineDocument(node)) {
      const markdown = await readOnlineDocument(auth, node, signal);
      items.push({
        externalId,
        title: name,
        path: uniquePath([...prefix, `${name}.md`].join('/'), usedPaths, node.nodeId),
        sourceUrl: node.url?.trim() ?? '',
        content: markdown,
        mimeType: 'text/markdown',
        ...(revision ? { revision } : {}),
      });
    } else if (isUploadedDocument(node)) {
      const extension = node.extension?.toLowerCase() ?? '';
      const title = titleWithExtension(name, extension);
      const { bytes, contentType } = await readDingtalkUploadedDocument(config, auth, node, signal);
      items.push({
        externalId,
        title,
        path: uniquePath([...prefix, title].join('/'), usedPaths, node.nodeId),
        sourceUrl: node.url?.trim() ?? '',
        content: '',
        bytes,
        mimeType:
          SUPPORTED_BINARY_MIME[extension] ??
          declaredMime(contentType) ??
          'application/octet-stream',
        ...(revision ? { revision } : {}),
      });
    } else {
      throw new ItemError(
        `unsupported dingtalk node type ${node.type ?? ''}/${node.category ?? ''}/${node.extension ?? ''}`,
        'unsupported_type',
        false,
      );
    }
  });

  if (node.hasChildren === true && !folders.has(node.nodeId)) {
    await visitChildren();
  }
}

async function resolveRoot(
  auth: DingtalkAuth,
  signal: AbortSignal | undefined,
): Promise<{ workspaceId: string; rootNodeId: string; node?: DingtalkNode }> {
  const { rangeKind, resourceId } = auth.settings;
  if (rangeKind === 'dingtalk_workspace') {
    const params = new URLSearchParams({ operatorId: auth.settings.operatorUnionId });
    const workspace = (
      await fetchJson(
        `${DINGTALK_BASE}/v2.0/wiki/workspaces/${encodeURIComponent(resourceId)}?${params.toString()}`,
        workspaceSchema,
        dingtalkApiOptions(auth, signal),
        'dingtalk workspace',
      )
    ).workspace;
    if (workspace.workspaceId !== resourceId) {
      throw new Error('dingtalk workspace response did not match the requested workspace');
    }
    return { workspaceId: workspace.workspaceId, rootNodeId: workspace.rootNodeId };
  }

  const node = await getDingtalkNode(auth, resourceId, signal);
  if (node.nodeId !== resourceId) {
    throw new Error('dingtalk node response did not match the requested node');
  }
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
  const auth = await authenticateDingtalk(config, signal);
  const root = await resolveRoot(auth, signal);
  const items: SourceItem[] = [];
  const failures: SourceFailure[] = [];
  const usedPaths = new Set<string>();
  const folders = new Set<string>();

  const roots = root.node ? [root.node] : await listDingtalkChildren(auth, root.rootNodeId, signal);
  for (const node of roots) {
    await emitNode(
      config,
      auth,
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
  const auth = await authenticateDingtalk(config, signal);
  const root = await resolveRoot(auth, signal);

  let candidate: DingtalkNode | undefined;
  if (root.node && !isFolder(root.node)) {
    candidate = root.node;
  } else {
    const children = await listDingtalkChildren(auth, root.rootNodeId, signal, true);
    candidate = children.find((node) => !isFolder(node));
    if (candidate && !belongsToWorkspace(candidate, root.workspaceId)) {
      throw new Error('dingtalk node belongs to another workspace');
    }
  }
  if (!candidate) return;
  if (isOnlineDocument(candidate)) {
    await readOnlineDocument(auth, candidate, signal, true);
  } else if (isUploadedDocument(candidate)) {
    const nodeUrl = candidate.url?.trim() ?? '';
    if (!nodeUrl) throw new Error('dingtalk node has no document URL');
    const dentry = await queryDingtalkDentry(auth, nodeUrl, signal);
    const storage = await resolveDingtalkStorageIds(auth, dentry, signal);
    await requestDingtalkDownloadInfo(auth, storage, signal);
  }
}
