import { isRecord } from '@agentport/core/record';
import { z } from 'zod';
import { paginateHasMore, requireNonEmpty } from './source-connector-kit.js';
import { fetchDownload } from './source-download.js';
import {
  fetchJson,
  SourceItemError as ItemError,
  rethrowAuth,
  type SourceUrlOptions,
  sourceNetworkOptions,
} from './source-http.js';
import type { SourceConfig } from './source-types.js';
import { isAbort, signalOption } from './source-utils.js';

export const DINGTALK_BASE = 'https://api.dingtalk.com';
const BLOCK_PAGE_SIZE = 100;

const settingsSchema = z.object({
  clientId: z.string().trim().min(1),
  operatorUnionId: z.string().trim().min(1),
  rangeKind: z.enum(['dingtalk_workspace', 'dingtalk_node']),
  resourceId: z.string().trim().min(1),
});

const tokenSchema = z.object({ accessToken: z.string().optional() });

const nodeSchema = z.object({
  nodeId: z.string().min(1),
  workspaceId: z.string().optional(),
  name: z.string().optional(),
  type: z.string().optional(),
  category: z.string().optional(),
  extension: z.string().optional(),
  url: z.string().optional(),
  hasChildren: z.boolean().optional(),
  modifiedTime: z.string().optional(),
  modifiedTimestamp: z.union([z.number(), z.string()]).optional(),
});

export const workspaceSchema = z.object({
  workspace: z.object({
    workspaceId: z.string().trim().min(1),
    rootNodeId: z.string().trim().min(1),
  }),
});

const nodeResponseSchema = z.object({ node: nodeSchema });
const nodeListSchema = z.object({ nodes: z.array(nodeSchema), nextToken: z.string().optional() });
const derefId = z.union([z.string(), z.number()]);
const dentrySchema = z.object({
  docKey: z.string().optional(),
  dentryUuid: z.string().optional(),
  spaceId: derefId.optional(),
  dentryId: derefId.optional(),
});
const queryItemSchema = z.object({ dentry: dentrySchema.optional() });
const dentryRefSchema = z.object({ dentryId: derefId.optional(), spaceId: derefId.optional() });
const downloadInfoSchema = z.object({
  headerSignatureInfo: z
    .object({
      headers: z.record(z.string(), z.string()).optional(),
      resourceUrls: z.array(z.string()).optional(),
    })
    .optional(),
});
const blocksSchema = z.object({
  success: z.boolean().optional(),
  result: z.object({ data: z.array(z.unknown()) }).optional(),
});

export type DingtalkNode = z.infer<typeof nodeSchema>;
export type DingtalkAuth = {
  settings: z.infer<typeof settingsSchema>;
  headers: Record<string, string>;
  network: Pick<SourceUrlOptions, 'allowLoopback' | 'trustedHosts' | 'nodeEnv'>;
};

export function dingtalkApiOptions(auth: DingtalkAuth, signal: AbortSignal | undefined) {
  return {
    headers: auth.headers,
    authOrigin: new URL(DINGTALK_BASE).origin,
    ...auth.network,
    ...signalOption(signal),
  };
}

export async function authenticateDingtalk(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<DingtalkAuth> {
  const settings = settingsSchema.parse(config.settings);
  const secret = requireNonEmpty(
    config.credentials.clientSecret,
    'dingtalk credentials.clientSecret is required',
  );
  const network = sourceNetworkOptions(config);

  const response = await fetchJson(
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
  const token = response.accessToken?.trim();
  if (!token) throw new Error('dingtalk access token response was empty');

  return {
    settings,
    headers: {
      'x-acs-dingtalk-access-token': token,
      'content-type': 'application/json; charset=utf-8',
    },
    network,
  };
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

export function listDingtalkChildren(
  auth: DingtalkAuth,
  parentNodeId: string,
  signal: AbortSignal | undefined,
  firstPageOnly = false,
): Promise<DingtalkNode[]> {
  return paginateHasMore<DingtalkNode>({
    label: 'dingtalk wiki pagination',
    cursorName: 'nextToken',
    firstPageOnly,
    emptyWithMoreError: () =>
      new Error('dingtalk wiki nodes returned an empty page with a nextToken'),
    fetchPage: async (nextToken) => {
      const params = new URLSearchParams({
        parentNodeId,
        operatorId: auth.settings.operatorUnionId,
        maxResults: '50',
      });
      if (nextToken) params.set('nextToken', nextToken);
      const response = await fetchJson(
        `${DINGTALK_BASE}/v2.0/wiki/nodes?${params.toString()}`,
        nodeListSchema,
        dingtalkApiOptions(auth, signal),
        'dingtalk wiki nodes',
      );
      const next = response.nextToken?.trim() ?? '';
      return { items: response.nodes, hasMore: Boolean(next), next };
    },
  });
}

export async function getDingtalkNode(
  auth: DingtalkAuth,
  nodeId: string,
  signal: AbortSignal | undefined,
): Promise<DingtalkNode> {
  const params = new URLSearchParams({ operatorId: auth.settings.operatorUnionId });
  const response = await fetchJson(
    `${DINGTALK_BASE}/v2.0/wiki/nodes/${encodeURIComponent(nodeId)}?${params.toString()}`,
    nodeResponseSchema,
    dingtalkApiOptions(auth, signal),
    'dingtalk wiki node',
  );
  return response.node;
}

export async function queryDingtalkDentry(
  auth: DingtalkAuth,
  nodeUrl: string,
  signal: AbortSignal | undefined,
): Promise<z.infer<typeof dentrySchema>> {
  const params = new URLSearchParams({
    operatorId: auth.settings.operatorUnionId,
    url: nodeUrl,
  });
  const response = await fetchJson(
    `${DINGTALK_BASE}/v2.0/doc/items?${params.toString()}`,
    queryItemSchema,
    dingtalkApiOptions(auth, signal),
    'dingtalk document metadata',
  );
  if (!response.dentry) {
    throw new ItemError('dingtalk document metadata had no dentry', 'invalid_response', false);
  }
  return response.dentry;
}

export async function resolveDingtalkStorageIds(
  auth: DingtalkAuth,
  dentry: z.infer<typeof dentrySchema>,
  signal: AbortSignal | undefined,
): Promise<{ spaceId: string; dentryId: string }> {
  const spaceId = asString(dentry.spaceId);
  const dentryId = asString(dentry.dentryId);
  if (/^\d+$/.test(spaceId) && /^\d+$/.test(dentryId)) return { spaceId, dentryId };

  const dentryUuid = dentry.dentryUuid?.trim() ?? '';
  if (!dentryUuid) {
    throw new ItemError('dingtalk document has no storage location', 'missing_storage_id', false);
  }
  const params = new URLSearchParams({ operatorId: auth.settings.operatorUnionId });
  const response = await fetchJson(
    `${DINGTALK_BASE}/v2.0/doc/dentries/${encodeURIComponent(dentryUuid)}/queryDentryId?${params.toString()}`,
    dentryRefSchema,
    dingtalkApiOptions(auth, signal),
    'dingtalk dentry location',
  );
  const resolvedSpace = asString(response.spaceId);
  const resolvedId = asString(response.dentryId);
  if (!/^\d+$/.test(resolvedSpace) || !/^\d+$/.test(resolvedId)) {
    throw new ItemError('dingtalk dentry location was incomplete', 'missing_storage_id', false);
  }
  return { spaceId: resolvedSpace, dentryId: resolvedId };
}

export async function requestDingtalkDownloadInfo(
  auth: DingtalkAuth,
  storage: { spaceId: string; dentryId: string },
  signal: AbortSignal | undefined,
): Promise<{ url: string; headers: Record<string, string> }> {
  const params = new URLSearchParams({ unionId: auth.settings.operatorUnionId });
  const response = await fetchJson(
    `${DINGTALK_BASE}/v1.0/storage/spaces/${encodeURIComponent(storage.spaceId)}/dentries/${encodeURIComponent(storage.dentryId)}/downloadInfos/query?${params.toString()}`,
    downloadInfoSchema,
    {
      ...dingtalkApiOptions(auth, signal),
      method: 'POST',
      body: JSON.stringify({ option: { version: 1, preferIntranet: false } }),
    },
    'dingtalk document download info',
  );
  const info = response.headerSignatureInfo;
  const url = info?.resourceUrls?.[0]?.trim() ?? '';
  if (!url) {
    throw new ItemError('dingtalk returned no download URL', 'content_unavailable', false);
  }
  return { url, headers: info?.headers ?? {} };
}

export async function readDingtalkUploadedDocument(
  config: SourceConfig,
  auth: DingtalkAuth,
  node: DingtalkNode,
  signal: AbortSignal | undefined,
): Promise<{ bytes: Buffer; contentType: string | null }> {
  const nodeUrl = node.url?.trim() ?? '';
  if (!nodeUrl) {
    throw new ItemError('dingtalk node has no document URL', 'missing_node_url', false);
  }
  const dentry = await queryDingtalkDentry(auth, nodeUrl, signal);
  const storage = await resolveDingtalkStorageIds(auth, dentry, signal);

  let lastError: unknown;
  // 预签名链接可能已过期；重新取一次 info 再下载，过期不是整源失败。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const info = await requestDingtalkDownloadInfo(auth, storage, signal);
      return await fetchDownload(config, info.url, info.headers, signal, 'dingtalk document');
    } catch (err) {
      rethrowAuth(err);
      if (err instanceof ItemError || isAbort(err, signal)) throw err;
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function readDingtalkBlocks(
  auth: DingtalkAuth,
  docKey: string,
  signal: AbortSignal | undefined,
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
      const params = new URLSearchParams({
        operatorId: auth.settings.operatorUnionId,
        startIndex: String(start),
        endIndex: String(start + BLOCK_PAGE_SIZE - 1),
      });
      const response = await fetchJson(
        `${DINGTALK_BASE}/v1.0/doc/suites/documents/${encodeURIComponent(docKey)}/blocks?${params.toString()}`,
        blocksSchema,
        dingtalkApiOptions(auth, signal),
        'dingtalk document blocks',
      );
      if (response.success !== true || !response.result) {
        throw new Error('dingtalk document blocks request was unsuccessful');
      }
      const data = response.result.data;
      if (data.length === 0) return { items: [], hasMore: false };

      const signature = JSON.stringify(data);
      if (seenPages.has(signature)) {
        throw new Error('dingtalk document block pagination repeated a page');
      }
      seenPages.add(signature);

      for (const block of data) {
        const id = asString(isRecord(block) ? block.id : undefined);
        if (!id) continue;
        if (seenIds.has(id)) throw new Error(`dingtalk document repeated block id ${id}`);
        seenIds.add(id);
      }
      const hasMore = data.length >= BLOCK_PAGE_SIZE;
      return { items: data, hasMore, ...(hasMore ? { next: String(page + 1) } : {}) };
    },
  });
}
