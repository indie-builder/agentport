import { z } from 'zod';
import { type DocxBlock, docxBlockSchema } from './feishu-docx.js';
import { paginateHasMore, requireNonEmpty } from './source-connector-kit.js';
import {
  BINARY_MIME_BY_EXTENSION,
  declaredMime,
  extensionForMime,
  extensionWithDot,
  mimeForExtension,
  textContentType,
} from './source-formats.js';
import {
  type FetchOptions,
  fetchBytes,
  fetchChecked,
  fetchJson,
  readCapped,
  SourceAuthError,
  type SourceUrlOptions,
  sourceNetworkOptions,
  validateSourceUrl,
} from './source-http.js';
import type { SourceConfig } from './source-types.js';
import { SourceTruncatedError, signalOption } from './source-utils.js';

/** Documented Feishu credential/token failures; extend only with codes Feishu documents as auth. */
const FEISHU_AUTH_CODES = new Set([99991661, 99991663, 99991668]);
const MAX_FEISHU_BLOCKS = 50_000;
const EXPORT_POLL_INTERVAL_MS = 1_000;
const EXPORT_MAX_POLLS = 60;

export const EXPORT_KINDS: Record<string, { extension: 'docx' | 'xlsx'; mimeType: string }> = {
  doc: { extension: 'docx', mimeType: BINARY_MIME_BY_EXTENSION['.docx'] },
  docx: { extension: 'docx', mimeType: BINARY_MIME_BY_EXTENSION['.docx'] },
  sheet: { extension: 'xlsx', mimeType: BINARY_MIME_BY_EXTENSION['.xlsx'] },
  bitable: { extension: 'xlsx', mimeType: BINARY_MIME_BY_EXTENSION['.xlsx'] },
};

const wikiNodeSchema = z
  .object({
    node_token: z.string(),
    obj_token: z.string(),
    obj_type: z.string(),
    title: z.string().optional(),
    has_child: z.boolean().optional(),
    space_id: z.string().optional(),
  })
  .passthrough();

const driveFileSchema = z
  .object({
    token: z.string(),
    name: z.string(),
    type: z.string(),
    url: z.string().optional(),
    shortcut_info: z
      .object({ target_token: z.string().optional(), target_type: z.string().optional() })
      .optional(),
  })
  .passthrough();

const wikiNodesDataSchema = z.object({
  items: z.array(wikiNodeSchema),
  has_more: z.boolean(),
  page_token: z.string().optional(),
});
const wikiNodeDataSchema = z.object({ node: wikiNodeSchema });
const docxBlocksDataSchema = z.object({
  items: z.array(docxBlockSchema),
  has_more: z.boolean().optional(),
  page_token: z.string().optional(),
});
const driveFilesDataSchema = z.object({
  files: z.array(driveFileSchema),
  has_more: z.boolean(),
  next_page_token: z.string().optional(),
});
const feishuEnvelopeSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  data: z.unknown().optional(),
});
const tenantTokenSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  tenant_access_token: z.string().optional(),
});
const exportTaskCreatedSchema = z.object({ ticket: z.string().min(1) });
const exportTaskStatusSchema = z.object({
  result: z.object({
    job_status: z.number(),
    job_error_msg: z.string().optional(),
    file_token: z.string().optional(),
  }),
});

const feishuSettingsSchema = z.object({
  spaceId: z.string().optional(),
  nodeToken: z.string().optional(),
  folderToken: z.string().optional(),
  region: z.enum(['feishu', 'lark']).optional(),
  exportFiles: z.boolean().optional(),
});

export type FeishuSettings = z.infer<typeof feishuSettingsSchema>;
export type WikiNode = z.infer<typeof wikiNodeSchema>;
export type DriveFile = z.infer<typeof driveFileSchema>;
export type FeishuAuth = {
  base: string;
  headers: Record<string, string>;
  origins: SourceUrlOptions;
  signal?: AbortSignal;
};

export function feishuFetchOptions(auth: FeishuAuth): FetchOptions {
  return {
    headers: auth.headers,
    authOrigin: new URL(auth.base).origin,
    ...auth.origins,
    ...signalOption(auth.signal),
  };
}

function assertFeishuCode(value: { code: number; msg?: string | undefined }, label: string): void {
  if (value.code === 0) return;
  const message = `feishu ${label} error: code=${value.code} msg=${value.msg ?? ''}`;
  throw FEISHU_AUTH_CODES.has(value.code) ? new SourceAuthError(message) : new Error(message);
}

async function fetchFeishuData<T>(
  url: string,
  dataSchema: z.ZodType<T>,
  options: FetchOptions,
  label: string,
): Promise<T> {
  const envelope = await fetchJson(url, feishuEnvelopeSchema, options, label);
  assertFeishuCode(envelope, label);
  const parsed = dataSchema.safeParse(envelope.data);
  if (!parsed.success) throw new Error(`${label} response does not match the expected schema`);
  return parsed.data;
}

function waitForExportPoll(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, EXPORT_POLL_INTERVAL_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function dispositionFilename(disposition: string | null): string | undefined {
  if (!disposition) return undefined;
  const extended = /filename\*\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disposition);
  const encoded = extended?.[1] ?? extended?.[2]?.trim();
  if (encoded) {
    const value = encoded.split("''").at(-1) ?? encoded;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disposition);
  return (plain?.[1] ?? plain?.[2])?.trim() || undefined;
}

type DownloadFormat = { mimeType: string; extension: string };

function downloadFormat(extension: string): DownloadFormat | null {
  const mimeType = mimeForExtension(extension);
  return mimeType ? { extension: extension.slice(1), mimeType } : null;
}

export function wikiDownloadFormat(
  downloadedName: string | undefined,
  contentType: string | null,
): DownloadFormat | 'conflict' | null {
  const named = downloadedName ? downloadFormat(extensionWithDot(downloadedName)) : null;
  const mime = declaredMime(contentType);
  const declaredExtension = extensionForMime(mime);
  const declared =
    mime && declaredExtension ? { extension: declaredExtension, mimeType: mime } : null;
  if (!named) return declared;
  if (!declared || named.mimeType === declared.mimeType) return named;
  const namedText = textContentType(named.mimeType);
  const declaredText = textContentType(declared.mimeType);
  if (namedText === declaredText) return namedText ? named : 'conflict';
  return declaredText ? named : declared;
}

export async function exportFeishuFile(
  auth: FeishuAuth,
  objToken: string,
  objType: string,
  signal: AbortSignal | undefined,
  label: string,
): Promise<{ bytes: Buffer; mimeType: string; extension: string }> {
  const kind = EXPORT_KINDS[objType];
  if (!kind) throw new Error(`unsupported export type ${objType}`);
  const { ticket } = await fetchFeishuData(
    `${auth.base}/open-apis/drive/v1/export_tasks`,
    exportTaskCreatedSchema,
    {
      ...feishuFetchOptions(auth),
      method: 'POST',
      body: JSON.stringify({ token: objToken, type: objType, file_extension: kind.extension }),
      headers: { ...auth.headers, 'content-type': 'application/json; charset=utf-8' },
    },
    `${label} export task`,
  );

  for (let poll = 0; poll < EXPORT_MAX_POLLS; poll += 1) {
    const { result } = await fetchFeishuData(
      `${auth.base}/open-apis/drive/v1/export_tasks/${encodeURIComponent(ticket)}?token=${encodeURIComponent(objToken)}`,
      exportTaskStatusSchema,
      feishuFetchOptions(auth),
      `${label} export status`,
    );
    if (result.job_status === 1 || result.job_status === 2) {
      await waitForExportPoll(signal);
      continue;
    }
    if (result.job_status !== 0) {
      throw new Error(
        `${label} export failed: ${result.job_error_msg ?? `job_status=${result.job_status}`}`,
      );
    }
    if (!result.file_token) throw new Error(`${label} export finished without a file_token`);
    const bytes = await fetchBytes(
      `${auth.base}/open-apis/drive/v1/export_tasks/file/${encodeURIComponent(result.file_token)}/download`,
      { ...feishuFetchOptions(auth), authFailure: 'item' },
      `${label} export download`,
    );
    return { bytes, mimeType: kind.mimeType, extension: kind.extension };
  }
  throw new Error(`${label} export did not finish after ${EXPORT_MAX_POLLS} polls`);
}

export function listWikiNodes(
  auth: FeishuAuth,
  spaceId: string,
  parentToken: string | undefined,
  firstPageOnly = false,
): Promise<WikiNode[]> {
  return paginateHasMore<WikiNode>({
    label: 'feishu wiki pagination',
    cursorName: 'page_token',
    firstPageOnly,
    emptyWithMoreError: () =>
      new Error('feishu wiki pagination returned an empty page with has_more'),
    fetchPage: async (pageToken) => {
      const params = new URLSearchParams({ page_size: '50' });
      if (parentToken) params.set('parent_node_token', parentToken);
      if (pageToken) params.set('page_token', pageToken);
      const data = await fetchFeishuData(
        `${auth.base}/open-apis/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes?${params}`,
        wikiNodesDataSchema,
        feishuFetchOptions(auth),
        'wiki nodes',
      );
      return { items: data.items, hasMore: data.has_more, next: data.page_token };
    },
  });
}

export const getWikiNode = (auth: FeishuAuth, nodeToken: string): Promise<WikiNode> =>
  fetchFeishuData(
    `${auth.base}/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(nodeToken)}`,
    wikiNodeDataSchema,
    feishuFetchOptions(auth),
    'wiki node',
  ).then((data) => data.node);

export function readDocxBlocks(auth: FeishuAuth, documentId: string): Promise<DocxBlock[]> {
  return paginateHasMore<DocxBlock>({
    label: 'feishu docx pagination',
    cursorName: 'page_token',
    emptyWithMoreError: () =>
      new SourceTruncatedError('feishu docx blocks returned an empty page with has_more'),
    fetchPage: async (pageToken, { collected }) => {
      const params = new URLSearchParams({ page_size: '500', document_revision_id: '-1' });
      if (pageToken) params.set('page_token', pageToken);
      const data = await fetchFeishuData(
        `${auth.base}/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks?${params}`,
        docxBlocksDataSchema,
        feishuFetchOptions(auth),
        'docx blocks',
      );
      const hasMore = data.has_more === true;
      if (hasMore && collected.length + data.items.length >= MAX_FEISHU_BLOCKS) {
        throw new SourceTruncatedError(
          `feishu docx blocks truncated at the ${MAX_FEISHU_BLOCKS} block limit`,
        );
      }
      return { items: data.items, hasMore, next: data.page_token };
    },
  });
}

export function listDriveFiles(
  auth: FeishuAuth,
  folderToken: string,
  firstPageOnly = false,
): Promise<DriveFile[]> {
  return paginateHasMore<DriveFile>({
    label: 'feishu drive pagination',
    cursorName: 'next_page_token',
    firstPageOnly,
    emptyWithMoreError: () =>
      new Error('feishu drive pagination returned an empty page with has_more'),
    fetchPage: async (pageToken) => {
      const params = new URLSearchParams({
        folder_token: folderToken,
        page_size: '200',
        order_by: 'EditedTime',
        direction: 'DESC',
      });
      if (pageToken) params.set('page_token', pageToken);
      const data = await fetchFeishuData(
        `${auth.base}/open-apis/drive/v1/files?${params}`,
        driveFilesDataSchema,
        feishuFetchOptions(auth),
        'drive files',
      );
      return { items: data.files, hasMore: data.has_more, next: data.next_page_token };
    },
  });
}

export async function feishuAuthFor(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<{ auth: FeishuAuth; settings: FeishuSettings; base: string }> {
  const settings = feishuSettingsSchema.parse(config.settings);
  if (settings.folderToken && (settings.spaceId || settings.nodeToken)) {
    throw new Error('feishu settings must select either a wiki space/node or a drive folder');
  }
  if (!settings.folderToken && !settings.spaceId && !settings.nodeToken) {
    throw new Error('feishu settings need spaceId or folderToken');
  }
  const origins = sourceNetworkOptions(config);
  // Lark 应用与飞书应用互相独立：region 只由 bridge 固定，配置不能改接口域名。
  const base = (
    settings.region === 'lark'
      ? 'https://open.larksuite.com'
      : config.url || 'https://open.feishu.cn'
  ).replace(/\/$/, '');
  await validateSourceUrl(base, origins);

  const appId = requireNonEmpty(
    typeof config.settings.appId === 'string'
      ? config.settings.appId
      : String(config.settings.appId ?? ''),
    'feishu requires settings.appId and credentials.appSecret',
  );
  const appSecret = requireNonEmpty(
    config.credentials.appSecret,
    'feishu requires settings.appId and credentials.appSecret',
  );
  const response = await fetchChecked(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    headers: { 'content-type': 'application/json; charset=utf-8' },
    authOrigin: new URL(base).origin,
    ...origins,
    ...signalOption(signal),
  });
  const parsed = tenantTokenSchema.safeParse(
    JSON.parse(await readCapped(response, 'feishu token')),
  );
  if (!parsed.success) throw new Error('feishu token response does not match the expected schema');
  assertFeishuCode(parsed.data, 'token');
  const token = parsed.data.tenant_access_token;
  if (!token) throw new Error('feishu token response had no tenant_access_token');

  return {
    base,
    settings,
    auth: { base, headers: { authorization: `Bearer ${token}` }, origins, ...signalOption(signal) },
  };
}
