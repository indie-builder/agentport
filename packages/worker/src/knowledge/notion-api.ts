import { z } from 'zod';
import {
  type FileObject,
  fileObjectSchema,
  fileUrl,
  type Page,
  pageSchema,
  richTextSchema,
} from './notion-properties.js';
import { paginateHasMore, requireNonEmpty } from './source-connector-kit.js';
import {
  type FetchOptions,
  fetchJson,
  type SourceUrlOptions,
  sourceNetworkOptions,
  validateSourceUrl,
} from './source-http.js';
import type { SourceConfig } from './source-types.js';
import { SourceTruncatedError, signalOption } from './source-utils.js';

const NOTION_API = 'https://api.notion.com';
const NOTION_VERSION = '2026-03-11';
const MAX_BLOCKS = 50_000;
const DATA_SOURCE_RESULT_LIMIT = 10_000;

const settingsSchema = z.object({
  rangeKind: z.enum(['notion_page', 'notion_database', 'notion_data_source']),
  resourceId: z.string(),
});
export const databaseSchema = z.looseObject({
  id: z.string(),
  title: z.array(richTextSchema).optional(),
  // 官方 database 一定返回 data_sources；缺字段是部分对象，不能当成空数据库完整收尾。
  data_sources: z.array(z.looseObject({ id: z.string(), name: z.string().optional() })),
});
export const dataSourceSchema = z.looseObject({ id: z.string() });
export const markdownSchema = z.looseObject({
  id: z.string(),
  markdown: z.string(),
  truncated: z.boolean(),
  unknown_block_ids: z.array(z.string()),
  warnings: z.array(z.unknown()).optional(),
});
const blockSchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  has_children: z.boolean().optional(),
  file: fileObjectSchema.optional(),
  pdf: fileObjectSchema.optional(),
  image: fileObjectSchema.optional(),
  video: fileObjectSchema.optional(),
  audio: fileObjectSchema.optional(),
});
const requestStatusSchema = z
  .looseObject({ type: z.string(), incomplete_reason: z.string().optional() })
  .optional();
const blockListSchema = z.looseObject({
  results: z.array(blockSchema),
  has_more: z.boolean(),
  next_cursor: z.string().nullish(),
  request_status: requestStatusSchema,
});
const querySchema = z.looseObject({
  results: z.array(
    z.union([
      z.looseObject({ object: z.literal('data_source'), id: z.string() }),
      pageSchema.extend({ object: z.literal('page') }),
    ]),
  ),
  has_more: z.boolean(),
  next_cursor: z.string().nullish(),
  request_status: requestStatusSchema,
});

export type Block = z.infer<typeof blockSchema>;
export type NotionAuth = {
  base: string;
  resourceId: string;
  rangeKind: z.infer<typeof settingsSchema>['rangeKind'];
  options: FetchOptions;
  downloadOpts: FetchOptions;
  network: Pick<SourceUrlOptions, 'allowLoopback' | 'trustedHosts' | 'nodeEnv'>;
  signal: AbortSignal | undefined;
};

export const compactId = (id: string) => id.trim().toLowerCase().replace(/-/g, '');

export function normalizeUuid(raw: string): string {
  const compact = compactId(raw);
  if (!/^[0-9a-f]{32}$/.test(compact)) throw new Error(`invalid Notion UUID: ${raw}`);
  return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
}

export async function initNotion(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<NotionAuth> {
  const settings = settingsSchema.parse(config.settings);
  const apiKey = requireNonEmpty(
    config.credentials.apiKey,
    'notion credentials.apiKey is required',
  );
  const base = (config.url.trim() || NOTION_API).replace(/\/+$/, '');
  const network = sourceNetworkOptions(config);
  await validateSourceUrl(base, { ...network, ...signalOption(signal) });
  const sig = signalOption(signal);
  return {
    base,
    resourceId: normalizeUuid(settings.resourceId),
    rangeKind: settings.rangeKind,
    network,
    signal,
    options: {
      headers: { authorization: `Bearer ${apiKey}`, 'notion-version': NOTION_VERSION },
      authOrigin: new URL(base).origin,
      ...network,
      ...sig,
    },
    downloadOpts: { ...network, ...sig, authFailure: 'item' },
  };
}

export async function collectNotionBlocks(auth: NotionAuth, rootId: string): Promise<Block[]> {
  const result: Block[] = [];
  const pending = [rootId];
  const visited = new Set<string>();
  for (let index = 0; index < pending.length; index += 1) {
    const containerId = pending[index] as string;
    if (visited.has(containerId)) continue;
    visited.add(containerId);
    const children = await paginateHasMore<Block>({
      label: `notion block pagination for ${containerId}`,
      cursorName: 'next_cursor',
      allowEmptyWithMore: true,
      fetchPage: async (cursor, { collected }) => {
        const params = new URLSearchParams({ page_size: '100' });
        if (cursor) params.set('start_cursor', cursor);
        const res = await fetchJson(
          `${auth.base}/v1/blocks/${encodeURIComponent(containerId)}/children?${params}`,
          blockListSchema,
          auth.options,
          'notion block children',
        );
        if (res.request_status?.type === 'incomplete') {
          throw new SourceTruncatedError(
            `notion block children for ${containerId} are incomplete (${res.request_status.incomplete_reason ?? 'unknown reason'})`,
          );
        }
        if (collected.length + res.results.length > MAX_BLOCKS) {
          throw new SourceTruncatedError(`notion block tree exceeded ${MAX_BLOCKS} blocks`);
        }
        return { items: res.results, hasMore: res.has_more, next: res.next_cursor ?? undefined };
      },
    });
    for (const block of children) {
      if (result.length >= MAX_BLOCKS) {
        throw new SourceTruncatedError(`notion block tree exceeded ${MAX_BLOCKS} blocks`);
      }
      result.push(block);
      if (
        block.has_children === true &&
        block.type !== 'child_page' &&
        block.type !== 'child_database'
      ) {
        pending.push(block.id);
      }
    }
  }
  return result;
}

export async function queryNotionDataSource(
  auth: NotionAuth,
  visitedDataSources: Set<string>,
  dataSourceId: string,
): Promise<Page[]> {
  const sourceKey = compactId(dataSourceId);
  if (visitedDataSources.has(sourceKey)) return [];
  visitedDataSources.add(sourceKey);

  return paginateHasMore<Page>({
    label: `notion data source ${dataSourceId} pagination`,
    cursorName: 'next_cursor',
    allowEmptyWithMore: true,
    fetchPage: async (cursor, { collected }) => {
      const body = JSON.stringify({ page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
      const res = await fetchJson(
        `${auth.base}/v1/data_sources/${encodeURIComponent(dataSourceId)}/query`,
        querySchema,
        {
          ...auth.options,
          method: 'POST',
          headers: { ...auth.options.headers, 'content-type': 'application/json' },
          body,
        },
        'notion data source query',
      );
      if (res.request_status?.type === 'incomplete') {
        throw new SourceTruncatedError(
          `notion data source ${dataSourceId} query is incomplete (${res.request_status.incomplete_reason ?? 'unknown reason'}); split the range`,
        );
      }
      const pageRows: Page[] = [];
      for (const result of res.results) {
        // Wiki data source 的查询结果可以是子 data_source；按 object 递归，绝不能拿它的 ID 当 page 读。
        if (result.object === 'data_source') {
          pageRows.push(...(await queryNotionDataSource(auth, visitedDataSources, result.id)));
        } else {
          pageRows.push(result);
        }
      }
      if (collected.length + pageRows.length >= DATA_SOURCE_RESULT_LIMIT) {
        throw new SourceTruncatedError(
          `notion data source ${dataSourceId} reached the ${DATA_SOURCE_RESULT_LIMIT} result limit; split the range`,
        );
      }
      return { items: pageRows, hasMore: res.has_more, next: res.next_cursor ?? undefined };
    },
  });
}

export const fetchNotionPage = (auth: NotionAuth, pageId: string): Promise<Page> =>
  fetchJson(
    `${auth.base}/v1/pages/${encodeURIComponent(pageId)}`,
    pageSchema,
    auth.options,
    'notion page',
  );

export async function fetchNotionBlockFile(auth: NotionAuth, block: Block): Promise<FileObject> {
  const resolved = await fetchJson(
    `${auth.base}/v1/blocks/${encodeURIComponent(block.id)}`,
    blockSchema,
    auth.options,
    'notion block',
  );
  const parsed = fileObjectSchema.safeParse((resolved as Record<string, unknown>)[resolved.type]);
  if (!parsed.success)
    throw new Error(`notion block ${block.id} file upload has no readable shape`);
  if (!fileUrl(parsed.data)) {
    throw new Error(`notion block ${block.id} file upload did not resolve to a URL`);
  }
  return parsed.data;
}
