import { sha256Hex } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { z } from 'zod';
import { guardSourceItem, paginateHasMore, requireNonEmpty } from './source-connector-kit.js';
import { fetchDownload } from './source-download.js';
import {
  declaredMime,
  extensionForMime,
  MIME_ALIASES,
  mimeForExtension,
} from './source-formats.js';
import {
  fetchJson,
  SourceItemError as ItemError,
  redactUrls,
  SourceAuthError,
  type SourceUrlOptions,
  sourceNetworkOptions,
} from './source-http.js';
import { sanitizeSegment, uniquePath } from './source-paths.js';
import type { SourceConfig, SourceFailure, SourceItem, SourceSnapshot } from './source-types.js';
import {
  extensionName,
  failureOf,
  parseInitialCursor,
  signalOption,
  snapshotOf,
  textOf,
  titleWithExtension,
} from './source-utils.js';

const BASE = 'https://ima.qq.com';
const WIKI_PATH = '/openapi/wiki/v1';
const NOTE_PATH = '/openapi/note/v1';
const PAGE_SIZE = 50;
const NOTEBOOK_MEDIA_TYPE = 11;
const FOLDER_MEDIA_TYPE = 99;

const settingsSchema = z.object({
  clientId: z.string().trim().min(1),
  knowledgeBaseId: z.string().trim().min(1),
});
const envelopeSchema = z.object({
  code: z.number().int(),
  msg: z.string().optional(),
  data: z.unknown().optional(),
});
const listSchema = z.object({
  knowledge_list: z.array(z.unknown()),
  is_end: z.boolean(),
  next_cursor: z.string().optional(),
});
const mediaInfoSchema = z.object({
  media_type: z.number().int(),
  url_info: z
    .object({ url: z.string().optional(), headers: z.record(z.string(), z.string()).optional() })
    .optional(),
  notebook_ext_info: z.object({ notebook_id: z.string().optional() }).optional(),
});
const noteContentSchema = z.object({ content: z.string().optional() });

const MEDIA_SPECS: Record<number, { extension: string; allowed: readonly string[] }> = {
  1: { extension: 'pdf', allowed: ['pdf'] },
  2: { extension: 'html', allowed: ['html'] },
  3: { extension: 'docx', allowed: ['doc', 'docx'] },
  4: { extension: 'pptx', allowed: ['ppt', 'pptx'] },
  5: { extension: 'xlsx', allowed: ['xls', 'xlsx', 'csv'] },
  6: { extension: 'html', allowed: ['html'] },
  7: { extension: 'md', allowed: ['md'] },
  9: { extension: 'png', allowed: ['png', 'jpg', 'gif', 'webp'] },
  13: { extension: 'txt', allowed: ['txt'] },
  20: { extension: 'html', allowed: ['html'] },
  21: { extension: 'epub', allowed: ['epub'] },
};

type Auth = {
  knowledgeBaseId: string;
  headers: Record<string, string>;
  network: Pick<SourceUrlOptions, 'allowLoopback' | 'trustedHosts' | 'nodeEnv'>;
};

function authenticate(config: SourceConfig): Auth {
  const settings = settingsSchema.parse(config.settings);
  const apiKey = requireNonEmpty(config.credentials.apiKey, 'ima credentials.apiKey is required');
  return {
    knowledgeBaseId: settings.knowledgeBaseId,
    headers: {
      'ima-openapi-clientid': settings.clientId,
      'ima-openapi-apikey': apiKey,
      'content-type': 'application/json; charset=utf-8',
    },
    network: sourceNetworkOptions(config),
  };
}

async function callIma<T>(
  auth: Auth,
  path: string,
  body: Record<string, unknown>,
  schema: z.ZodType<T>,
  signal: AbortSignal | undefined,
  label: string,
): Promise<T> {
  const envelope = await fetchJson(
    `${BASE}${path}`,
    envelopeSchema,
    {
      method: 'POST' as const,
      headers: auth.headers,
      authOrigin: new URL(BASE).origin,
      ...auth.network,
      ...signalOption(signal),
      body: JSON.stringify(body),
    },
    label,
  );
  if (envelope.code !== 0) {
    const message = redactUrls(
      `ima ${label} error: code=${envelope.code}${envelope.msg ? ` msg=${envelope.msg}` : ''}`,
    );
    // 官方 110030 表示无权限：长期 API 明确失权按现有语义停用来源。
    throw envelope.code === 110030 ? new SourceAuthError(message) : new Error(message);
  }
  const parsed = schema.safeParse(envelope.data ?? {});
  if (!parsed.success) {
    throw new ItemError(
      `ima ${label} response does not match the expected schema`,
      'invalid_response',
      false,
    );
  }
  return parsed.data;
}

function listKnowledge(
  auth: Auth,
  folderId: string,
  cursor: string,
  signal: AbortSignal | undefined,
) {
  return callIma(
    auth,
    `${WIKI_PATH}/get_knowledge_list`,
    {
      knowledge_base_id: auth.knowledgeBaseId,
      ...(folderId ? { folder_id: folderId } : {}),
      cursor,
      limit: PAGE_SIZE,
    },
    listSchema,
    signal,
    'get_knowledge_list',
  );
}

function assertListPage(response: z.infer<typeof listSchema>): void {
  const next = response.next_cursor?.trim() ?? '';
  if (response.knowledge_list.length === 0 && !response.is_end) {
    throw new Error('ima get_knowledge_list returned an empty page before the end');
  }
  if (!response.is_end && !next) {
    throw new Error('ima get_knowledge_list set is_end=false without a next_cursor');
  }
}

function resolveMediaFormat(mediaType: number, contentType: string | null, title: string) {
  const spec = MEDIA_SPECS[mediaType];
  const rawMime = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  const fromContentType = extensionForMime(MIME_ALIASES[rawMime] ?? rawMime) ?? '';
  const fromTitle = extensionName(title);
  // 可信 MIME 优先；MediaType 5 同时涵盖 xls/xlsx/csv，MediaType 3/4 也含旧 Office 格式。
  const extension =
    fromContentType && spec?.allowed.includes(fromContentType)
      ? fromContentType
      : fromTitle && spec?.allowed.includes(fromTitle)
        ? fromTitle
        : (spec?.extension ?? '');
  const mimeType =
    mimeForExtension(`.${extension}`) ??
    declaredMime(contentType) ??
    (spec ? mimeForExtension(`.${spec.extension}`) : undefined) ??
    'application/octet-stream';
  return { extension, mimeType };
}

type Folder = { id: string; name: string };

function folderFromRaw(raw: Record<string, unknown>): Folder | undefined {
  const folderId = textOf(raw.folder_id).trim();
  if (folderId) {
    const name = textOf(raw.name).trim();
    if (!name) throw new ItemError('ima folder item had no name', 'invalid_response', false);
    return { id: folderId, name };
  }
  if (raw.media_type === FOLDER_MEDIA_TYPE) {
    const mediaId = textOf(raw.media_id).trim();
    if (!mediaId) throw new ItemError('ima folder item had no media_id', 'invalid_response', false);
    // 上游实测形状把目录名放在 title；缺标题时用目录 ID 仅作路径占位，不生成文档。
    return { id: mediaId, name: textOf(raw.title).trim() || mediaId };
  }
  return undefined;
}

async function readMedia(
  config: SourceConfig,
  auth: Auth,
  candidate: { mediaId: string; title: string },
  folderPath: string[],
  usedPaths: Set<string>,
  items: SourceItem[],
  failures: SourceFailure[],
  signal: AbortSignal | undefined,
): Promise<Folder | undefined> {
  const externalId = `ima:media:${auth.knowledgeBaseId}:${candidate.mediaId}`;
  return guardSourceItem(failures, externalId, candidate.title, signal, async () => {
    const info = await callIma(
      auth,
      `${WIKI_PATH}/get_media_info`,
      { media_id: candidate.mediaId },
      mediaInfoSchema,
      signal,
      'get_media_info',
    );
    if (info.media_type === FOLDER_MEDIA_TYPE) {
      return { id: candidate.mediaId, name: candidate.title };
    }
    const name = sanitizeSegment(candidate.title, candidate.mediaId);
    if (info.media_type === NOTEBOOK_MEDIA_TYPE) {
      const noteId = info.notebook_ext_info?.notebook_id?.trim() ?? '';
      if (!noteId) throw new ItemError('ima note had no notebook_id', 'invalid_response', false);
      const note = await callIma(
        auth,
        `${NOTE_PATH}/get_doc_content`,
        { note_id: noteId, target_content_format: 0 },
        noteContentSchema,
        signal,
        'get_doc_content',
      );
      const content = note.content ?? '';
      if (content.trim() === '')
        throw new ItemError('ima note body was empty', 'empty_content', false);
      const title = titleWithExtension(name, 'txt');
      items.push({
        externalId,
        title,
        path: uniquePath([...folderPath, title].join('/'), usedPaths, candidate.mediaId),
        sourceUrl: '',
        content: '',
        bytes: Buffer.from(content, 'utf8'),
        mimeType: 'text/plain',
      });
      return undefined;
    }

    if (!MEDIA_SPECS[info.media_type]) {
      throw new ItemError(
        `unsupported ima media type ${info.media_type}`,
        'unsupported_type',
        false,
      );
    }
    const url = info.url_info?.url?.trim() ?? '';
    if (!url) {
      // 官方允许 code=0 但无 url_info；没有公开原文能力，不能生成标题空文。
      throw new ItemError('ima media has no downloadable URL', 'content_unavailable', false);
    }
    const { bytes, contentType } = await fetchDownload(
      config,
      url,
      info.url_info?.headers ?? {},
      signal,
      'ima media',
    );
    if (bytes.length === 0)
      throw new ItemError('ima media download was empty', 'empty_content', false);
    const { extension, mimeType } = resolveMediaFormat(info.media_type, contentType, name);
    const title = titleWithExtension(name, extension);
    items.push({
      externalId,
      title,
      path: uniquePath([...folderPath, title].join('/'), usedPaths, candidate.mediaId),
      sourceUrl: '',
      content: '',
      bytes,
      mimeType,
    });
    return undefined;
  });
}

function unknownFailureId(auth: Auth, raw: unknown): string {
  const mediaId = textOf(isRecord(raw) ? raw.media_id : undefined).trim();
  if (mediaId) return `ima:media:${auth.knowledgeBaseId}:${mediaId}`;
  return `ima:unknown:${auth.knowledgeBaseId}:${sha256Hex(JSON.stringify(raw)).slice(0, 16)}`;
}

export async function readIma(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseInitialCursor(cursor);
  const auth = authenticate(config);
  const items: SourceItem[] = [];
  const failures: SourceFailure[] = [];
  const usedPaths = new Set<string>();
  // 根目录的 folder_id 等于 KB ID；把它当作已访问，避免列表回指根时再枚举一次。
  const visitedFolders = new Set<string>([auth.knowledgeBaseId]);
  const queue: Array<{ id: string; path: string[] }> = [{ id: '', path: [] }];
  const enqueueFolder = (folder: Folder, parentPath: string[]) => {
    if (visitedFolders.has(folder.id)) return;
    visitedFolders.add(folder.id);
    queue.push({ id: folder.id, path: [...parentPath, sanitizeSegment(folder.name, folder.id)] });
  };

  while (queue.length > 0) {
    const folder = queue.shift();
    if (!folder) break;
    await paginateHasMore<unknown>({
      label: 'ima get_knowledge_list',
      cursorName: 'next_cursor',
      fetchPage: async (pageCursor) => {
        const response = await listKnowledge(auth, folder.id, pageCursor, signal);
        assertListPage(response);
        for (const raw of response.knowledge_list) {
          if (!isRecord(raw)) {
            failures.push(
              failureOf(
                unknownFailureId(auth, raw),
                'unknown item',
                new ItemError('ima knowledge item was not an object', 'invalid_response', false),
              ),
            );
            continue;
          }
          let child: Folder | undefined;
          try {
            child = folderFromRaw(raw);
          } catch (err) {
            failures.push(failureOf(unknownFailureId(auth, raw), textOf(raw.title), err));
            continue;
          }
          if (child) {
            enqueueFolder(child, folder.path);
            continue;
          }
          const mediaId = textOf(raw.media_id).trim();
          if (!mediaId) {
            failures.push(
              failureOf(
                unknownFailureId(auth, raw),
                'unknown item',
                new ItemError('ima knowledge item had no media_id', 'invalid_response', false),
              ),
            );
            continue;
          }
          const resolved = await readMedia(
            config,
            auth,
            { mediaId, title: textOf(raw.title).trim() || mediaId },
            folder.path,
            usedPaths,
            items,
            failures,
            signal,
          );
          if (resolved) enqueueFolder(resolved, folder.path);
        }
        return {
          items: response.knowledge_list,
          hasMore: !response.is_end,
          next: response.next_cursor?.trim(),
        };
      },
    });
  }

  return snapshotOf(items, failures, previous);
}

export async function probeIma(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<void> {
  assertListPage(await listKnowledge(authenticate(config), '', '', signal));
}
