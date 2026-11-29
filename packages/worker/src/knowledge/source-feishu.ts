import { z } from 'zod';
import { type DocxBlock, docxBlockSchema, docxToMarkdown } from './feishu-docx.js';
import {
  BINARY_MIME_BY_EXTENSION,
  createOriginClient,
  declaredMime,
  extensionForMime,
  extensionWithDot,
  type FetchOptions,
  failureOf,
  fetchBytes,
  fetchChecked,
  fetchEnvelopeJson,
  guardSourceItem,
  mimeForExtension,
  optBool,
  optString,
  paginateHasMore,
  parseCursor,
  parseJsonResponse,
  readBytesCapped,
  readCapped,
  requireNonEmpty,
  SourceAuthError,
  type SourceConfig,
  type SourceFailure,
  type SourceItem,
  type SourceSnapshot,
  SourceTruncatedError,
  signalOption,
  snapshotOf,
  sourceCursorSchema,
  sourceNetworkOptions,
  textContentType,
  titleWithExtension,
  validateSourceUrl,
} from './source-connector-kit.js';
import { sanitizeSegment, uniquePath } from './source-paths.js';

const FEISHU_AUTH_CODES = new Set([99991661, 99991663, 99991668]);
const MAX_FEISHU_BLOCKS = 50_000;
const EXPORT_KINDS: Record<string, { extension: 'docx' | 'xlsx'; mimeType: string }> = {
  doc: { extension: 'docx', mimeType: BINARY_MIME_BY_EXTENSION['.docx'] },
  docx: { extension: 'docx', mimeType: BINARY_MIME_BY_EXTENSION['.docx'] },
  sheet: { extension: 'xlsx', mimeType: BINARY_MIME_BY_EXTENSION['.xlsx'] },
  bitable: { extension: 'xlsx', mimeType: BINARY_MIME_BY_EXTENSION['.xlsx'] },
};

const wikiNodeSchema = z.looseObject({
  node_token: z.string(),
  obj_token: z.string(),
  obj_type: z.string(),
  title: optString,
  has_child: optBool,
  space_id: optString,
});
const driveFileSchema = z.looseObject({
  token: z.string(),
  name: z.string(),
  type: z.string(),
  url: optString,
  shortcut_info: z.object({ target_token: optString, target_type: optString }).optional(),
});
const wikiNodesDataSchema = z.object({
  items: z.array(wikiNodeSchema),
  has_more: z.boolean(),
  page_token: optString,
});
const wikiNodeDataSchema = z.object({ node: wikiNodeSchema });
const docxBlocksDataSchema = z.object({
  items: z.array(docxBlockSchema),
  has_more: optBool,
  page_token: optString,
});
const driveFilesDataSchema = z.object({
  files: z.array(driveFileSchema),
  has_more: z.boolean(),
  next_page_token: optString,
});
const feishuEnvelopeSchema = z.object({
  code: z.number(),
  msg: optString,
  data: z.unknown().optional(),
});
const tenantTokenSchema = z.object({
  code: z.number(),
  msg: optString,
  tenant_access_token: optString,
});
const exportTaskCreatedSchema = z.object({ ticket: z.string().min(1) });
const exportTaskStatusSchema = z.object({
  result: z.object({ job_status: z.number(), job_error_msg: optString, file_token: optString }),
});
const feishuSettingsSchema = z.object({
  spaceId: optString,
  nodeToken: optString,
  folderToken: optString,
  region: z.enum(['feishu', 'lark']).optional(),
  exportFiles: optBool,
});

function assertFeishuCode(value: { code: number; msg?: string | undefined }, label: string): void {
  if (value.code === 0) return;
  const msg = `feishu ${label} error: code=${value.code} msg=${value.msg ?? ''}`;
  throw FEISHU_AUTH_CODES.has(value.code) ? new SourceAuthError(msg) : new Error(msg);
}

type FeishuAuth = Awaited<ReturnType<typeof feishuAuthFor>>['auth'];

const fetchFeishuData = <T>(
  auth: FeishuAuth,
  path: string,
  dataSchema: z.ZodType<T>,
  label: string,
  overrides?: Partial<FetchOptions>,
) =>
  fetchEnvelopeJson(
    `${auth.base}${path}`,
    feishuEnvelopeSchema,
    dataSchema,
    auth.api.opts(overrides),
    label,
    (env) => assertFeishuCode(env, label),
  );

function dispositionFilename(disposition: string | null): string | undefined {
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

function wikiDownloadFormat(downloadedName: string | undefined, contentType: string | null) {
  const namedExt = downloadedName ? extensionWithDot(downloadedName) : '';
  const namedMime = namedExt ? mimeForExtension(namedExt) : undefined;
  const named = namedMime ? { extension: namedExt.slice(1), mimeType: namedMime } : null;
  const mime = declaredMime(contentType);
  const declaredExt = extensionForMime(mime);
  const declared = mime && declaredExt ? { extension: declaredExt, mimeType: mime } : null;
  if (!named) return declared;
  if (!declared || named.mimeType === declared.mimeType) return named;
  const namedText = textContentType(named.mimeType);
  return namedText === textContentType(declared.mimeType)
    ? namedText
      ? named
      : 'conflict'
    : namedText
      ? declared
      : named;
}

const feishuPaginate = <T>(
  label: string,
  cursorName: string,
  emptyMsg: string,
  fetchPage: (
    cursor: string,
    collected: readonly T[],
  ) => Promise<{ items: readonly T[]; hasMore: boolean; next?: string | undefined }>,
  firstPageOnly = false,
  truncated = false,
) =>
  paginateHasMore<T>({
    label,
    cursorName,
    firstPageOnly,
    emptyWithMoreError: () =>
      truncated ? new SourceTruncatedError(emptyMsg) : new Error(emptyMsg),
    fetchPage: (cursor, { collected }) => fetchPage(cursor, collected),
  });

const listWikiNodes = (
  auth: FeishuAuth,
  spaceId: string,
  parentToken: string | undefined,
  firstPageOnly = false,
) =>
  feishuPaginate(
    'feishu wiki pagination',
    'page_token',
    'feishu wiki pagination returned an empty page with has_more',
    async (pageToken) => {
      const q = new URLSearchParams({
        page_size: '50',
        ...(parentToken ? { parent_node_token: parentToken } : {}),
        ...(pageToken ? { page_token: pageToken } : {}),
      });
      const data = await fetchFeishuData(
        auth,
        `/open-apis/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes?${q}`,
        wikiNodesDataSchema,
        'wiki nodes',
      );
      return { items: data.items, hasMore: data.has_more, next: data.page_token };
    },
    firstPageOnly,
  );

const listDriveFiles = (auth: FeishuAuth, folderToken: string, firstPageOnly = false) =>
  feishuPaginate(
    'feishu drive pagination',
    'next_page_token',
    'feishu drive pagination returned an empty page with has_more',
    async (pageToken) => {
      const q = new URLSearchParams({
        folder_token: folderToken,
        page_size: '200',
        order_by: 'EditedTime',
        direction: 'DESC',
        ...(pageToken ? { page_token: pageToken } : {}),
      });
      const data = await fetchFeishuData(
        auth,
        `/open-apis/drive/v1/files?${q}`,
        driveFilesDataSchema,
        'drive files',
      );
      return { items: data.files, hasMore: data.has_more, next: data.next_page_token };
    },
    firstPageOnly,
  );

async function feishuAuthFor(config: SourceConfig, signal: AbortSignal | undefined) {
  const settings = feishuSettingsSchema.parse(config.settings);
  if (settings.folderToken && (settings.spaceId || settings.nodeToken))
    throw new Error('feishu settings must select either a wiki space/node or a drive folder');
  if (!settings.folderToken && !settings.spaceId && !settings.nodeToken)
    throw new Error('feishu settings need spaceId or folderToken');
  const origins = sourceNetworkOptions(config);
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
  const parsed = parseJsonResponse(
    await readCapped(response, 'feishu token'),
    tenantTokenSchema,
    'feishu token',
  );
  assertFeishuCode(parsed, 'token');
  if (!parsed.tenant_access_token)
    throw new Error('feishu token response had no tenant_access_token');
  return {
    base,
    settings,
    auth: {
      base,
      api: createOriginClient(
        base,
        { authorization: `Bearer ${parsed.tenant_access_token}` },
        origins,
        signal,
      ),
      ...signalOption(signal),
    },
  };
}

function sleepAbort(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? new Error('aborted'));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function emitExportOrDocx(target: {
  auth: FeishuAuth;
  exportFiles: boolean;
  objToken: string;
  objType: string;
  externalId: string;
  baseTitle: string;
  label: string;
  pushBinary: (title: string, bytes: Uint8Array, mimeType: string) => void;
  pushMarkdown: (title: string, content: string) => void;
  failures: SourceFailure[];
  signal: AbortSignal | undefined;
}): Promise<boolean> {
  const kind = EXPORT_KINDS[target.objType];
  if (target.exportFiles && kind) {
    await guardSourceItem(
      target.failures,
      target.externalId,
      target.baseTitle,
      target.signal,
      async () => {
        const { ticket } = await fetchFeishuData(
          target.auth,
          '/open-apis/drive/v1/export_tasks',
          exportTaskCreatedSchema,
          `${target.label} export task`,
          {
            method: 'POST',
            body: JSON.stringify({
              token: target.objToken,
              type: target.objType,
              file_extension: kind.extension,
            }),
            headers: { 'content-type': 'application/json; charset=utf-8' },
          },
        );
        let fileToken: string | undefined;
        for (let poll = 0; poll < 60; poll += 1) {
          const { result } = await fetchFeishuData(
            target.auth,
            `/open-apis/drive/v1/export_tasks/${encodeURIComponent(ticket)}?token=${encodeURIComponent(target.objToken)}`,
            exportTaskStatusSchema,
            `${target.label} export status`,
          );
          if (result.job_status === 1 || result.job_status === 2) {
            await sleepAbort(1_000, target.signal);
            continue;
          }
          if (result.job_status !== 0)
            throw new Error(
              `${target.label} export failed: ${result.job_error_msg ?? `job_status=${result.job_status}`}`,
            );
          if (!result.file_token)
            throw new Error(`${target.label} export finished without a file_token`);
          fileToken = result.file_token;
          break;
        }
        if (!fileToken) throw new Error(`${target.label} export did not finish after 60 polls`);
        const bytes = await fetchBytes(
          `${target.auth.base}/open-apis/drive/v1/export_tasks/file/${encodeURIComponent(fileToken)}/download`,
          target.auth.api.opts({ authFailure: 'item' }),
          `${target.label} export download`,
        );
        target.pushBinary(
          titleWithExtension(target.baseTitle, kind.extension),
          bytes,
          kind.mimeType,
        );
      },
    );
    return true;
  }
  if (!target.exportFiles && target.objType === 'docx') {
    await guardSourceItem(
      target.failures,
      target.externalId,
      target.baseTitle,
      target.signal,
      async () => {
        const blocks = await feishuPaginate<DocxBlock>(
          'feishu docx pagination',
          'page_token',
          'feishu docx blocks returned an empty page with has_more',
          async (pageToken, collected) => {
            const q = new URLSearchParams({
              page_size: '500',
              document_revision_id: '-1',
              ...(pageToken ? { page_token: pageToken } : {}),
            });
            const data = await fetchFeishuData(
              target.auth,
              `/open-apis/docx/v1/documents/${encodeURIComponent(target.objToken)}/blocks?${q}`,
              docxBlocksDataSchema,
              'docx blocks',
            );
            const hasMore = data.has_more === true;
            if (hasMore && collected.length + data.items.length >= MAX_FEISHU_BLOCKS)
              throw new SourceTruncatedError(
                `feishu docx blocks truncated at the ${MAX_FEISHU_BLOCKS} block limit`,
              );
            return { items: data.items, hasMore, next: data.page_token };
          },
          false,
          true,
        );
        target.pushMarkdown(`${target.baseTitle}.md`, docxToMarkdown(blocks));
      },
    );
    return true;
  }
  return false;
}

export async function readFeishu(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseCursor('feishu', sourceCursorSchema, cursor);
  const { auth, settings, base } = await feishuAuthFor(config, signal);
  const namespace = settings.region === 'lark' ? 'lark' : 'feishu';
  const exportFiles = settings.exportFiles === true;
  const webBase = new URL(base).hostname.endsWith('larksuite.com')
    ? { wiki: 'https://larksuite.com/wiki', docx: 'https://larksuite.com/docx' }
    : { wiki: 'https://feishu.cn/wiki', docx: 'https://feishu.cn/docx' };
  const usedPaths = new Set<string>();
  const items: SourceItem[] = [];
  const failures: SourceFailure[] = [];
  const pushHelpers = (
    externalId: string,
    baseTitle: string,
    prefix: string[],
    pathToken: string,
    sourceUrl: string,
  ) => ({
    pushBinary: (title: string, bytes: Uint8Array, mimeType: string) =>
      items.push({
        externalId,
        title,
        path: uniquePath([...prefix, title].join('/'), usedPaths, pathToken),
        sourceUrl,
        content: '',
        bytes,
        mimeType,
      }),
    pushMarkdown: (fileName: string, content: string) =>
      items.push({
        externalId,
        title: baseTitle,
        path: uniquePath([...prefix, fileName].join('/'), usedPaths, pathToken),
        sourceUrl,
        content,
        mimeType: 'text/markdown',
      }),
  });

  if (settings.folderToken) {
    const visited = new Set<string>();
    const emitDriveItem = async (file: z.infer<typeof driveFileSchema>, prefix: string[]) => {
      const baseTitle = sanitizeSegment(file.name, file.token);
      const externalId = `${namespace}:drive:${file.token}`;
      const helpers = pushHelpers(
        externalId,
        baseTitle,
        prefix,
        file.token,
        file.url ?? `${webBase.docx}/${file.token}`,
      );
      if (
        await emitExportOrDocx({
          auth,
          exportFiles,
          objToken: file.token,
          objType: file.type,
          externalId,
          baseTitle,
          label: `feishu drive ${file.token}`,
          ...helpers,
          failures,
          signal,
        })
      )
        return;
      if (file.type === 'file') {
        await guardSourceItem(failures, externalId, baseTitle, signal, async () => {
          const response = await auth.api.fetch(
            `/open-apis/drive/v1/files/${encodeURIComponent(file.token)}/download`,
            { authFailure: 'item' },
          );
          const bytes = await readBytesCapped(response, `feishu drive file ${file.name}`);
          helpers.pushBinary(
            baseTitle,
            bytes,
            mimeForExtension(extensionWithDot(file.name)) ??
              declaredMime(response.headers.get('content-type')) ??
              'application/octet-stream',
          );
        });
        return;
      }
      failures.push(
        failureOf(externalId, baseTitle, new Error(`unsupported drive type ${file.type}`), false),
      );
    };
    const walk = async (folderToken: string, prefix: string[]): Promise<void> => {
      if (visited.has(folderToken)) return;
      visited.add(folderToken);
      for (const file of await listDriveFiles(auth, folderToken)) {
        if (file.type === 'folder')
          await walk(file.token, [...prefix, sanitizeSegment(file.name, file.token)]);
        else if (file.type === 'shortcut') {
          const target = file.shortcut_info?.target_token;
          const targetType = file.shortcut_info?.target_type;
          if (!target || !targetType)
            failures.push(
              failureOf(
                `${namespace}:drive:${file.token}`,
                sanitizeSegment(file.name, file.token),
                new Error(`shortcut ${file.token} has no readable target`),
                false,
              ),
            );
          else if (targetType === 'folder') await walk(target, prefix);
          else await emitDriveItem({ ...file, token: target, type: targetType }, prefix);
        } else await emitDriveItem(file, prefix);
      }
    };
    await walk(settings.folderToken, []);
  } else {
    const walk = async (
      node: z.infer<typeof wikiNodeSchema>,
      prefix: string[],
      spaceId: string,
    ): Promise<void> => {
      const baseTitle = sanitizeSegment(node.title ?? '', node.node_token);
      const externalId = `${namespace}:wiki:${node.node_token}`;
      const helpers = pushHelpers(
        externalId,
        baseTitle,
        prefix,
        node.node_token,
        `${webBase.wiki}/${encodeURIComponent(node.node_token)}`,
      );
      if (
        !(await emitExportOrDocx({
          auth,
          exportFiles,
          objToken: node.obj_token,
          objType: node.obj_type,
          externalId,
          baseTitle,
          label: `feishu wiki ${node.node_token}`,
          ...helpers,
          failures,
          signal,
        }))
      ) {
        if (exportFiles && node.obj_type === 'file') {
          const keepWalking = await guardSourceItem(
            failures,
            externalId,
            baseTitle,
            signal,
            async () => {
              const response = await auth.api.fetch(
                `/open-apis/drive/v1/files/${encodeURIComponent(node.obj_token)}/download`,
                { authFailure: 'item' },
              );
              const metadata = wikiDownloadFormat(
                dispositionFilename(response.headers.get('content-disposition')),
                response.headers.get('content-type'),
              );
              const ext = extensionWithDot(baseTitle);
              const fallbackMime = BINARY_MIME_BY_EXTENSION[ext]
                ? mimeForExtension(ext)
                : undefined;
              const format =
                metadata === 'conflict'
                  ? 'conflict'
                  : (metadata ??
                    (fallbackMime ? { extension: ext.slice(1), mimeType: fallbackMime } : null));
              if (format === 'conflict' || !format) {
                failures.push(
                  failureOf(
                    externalId,
                    baseTitle,
                    new Error(
                      format === 'conflict'
                        ? `feishu wiki file ${node.node_token} download name and type disagree`
                        : `feishu wiki file ${node.node_token} has no trustworthy download format`,
                    ),
                    false,
                  ),
                );
                return false;
              }
              helpers.pushBinary(
                `${ext ? baseTitle.slice(0, -ext.length) : baseTitle}.${format.extension}`,
                await readBytesCapped(response, `feishu wiki file ${node.node_token}`),
                format.mimeType,
              );
              return true;
            },
          );
          if (keepWalking === false) return;
        } else {
          failures.push(
            failureOf(
              externalId,
              baseTitle,
              new Error(`unsupported obj_type ${node.obj_type}`),
              false,
            ),
          );
        }
      }
      if (node.has_child)
        for (const child of await listWikiNodes(auth, spaceId, node.node_token))
          await walk(child, [...prefix, baseTitle], spaceId);
    };
    if (settings.nodeToken) {
      const root = (
        await fetchFeishuData(
          auth,
          `/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(settings.nodeToken)}`,
          wikiNodeDataSchema,
          'wiki node',
        )
      ).node;
      const spaceId = settings.spaceId ?? root.space_id;
      if (!spaceId) throw new Error('feishu wiki node did not report a space_id');
      await walk(root, [], spaceId);
    } else if (settings.spaceId) {
      for (const node of await listWikiNodes(auth, settings.spaceId, undefined))
        await walk(node, [], settings.spaceId);
    }
  }
  return snapshotOf(items, failures, previous);
}

export async function probeFeishu(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { auth, settings } = await feishuAuthFor(config, signal);
  if (settings.folderToken) await listDriveFiles(auth, settings.folderToken, true);
  else if (settings.nodeToken)
    await fetchFeishuData(
      auth,
      `/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(settings.nodeToken)}`,
      wikiNodeDataSchema,
      'wiki node',
    );
  else if (settings.spaceId) await listWikiNodes(auth, settings.spaceId, undefined, true);
}
