import { sha256Hex } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { z } from 'zod';
import {
  createOriginClient,
  declaredMime,
  errItem,
  extensionForMime,
  extensionName,
  failureOf,
  fetchDownload,
  fetchEnvelopeJson,
  guardSourceItem,
  MIME_ALIASES,
  mimeForExtension,
  optString,
  paginateHasMore,
  parseInitialCursor,
  redactUrls,
  requireNonEmpty,
  SourceAuthError,
  type SourceConfig,
  type SourceFailure,
  type SourceItem,
  type SourceSnapshot,
  snapshotOf,
  sourceNetworkOptions,
  textOf,
  titleWithExtension,
} from './source-connector-kit.js';
import { sanitizeSegment, uniquePath } from './source-paths.js';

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
  msg: optString,
  data: z.unknown().optional(),
});
const listSchema = z.object({
  knowledge_list: z.array(z.unknown()),
  is_end: z.boolean(),
  next_cursor: optString,
});
const mediaInfoSchema = z.object({
  media_type: z.number().int(),
  url_info: z
    .object({ url: optString, headers: z.record(z.string(), z.string()).optional() })
    .optional(),
  notebook_ext_info: z.object({ notebook_id: optString }).optional(),
});
const noteContentSchema = z.object({ content: optString });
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

type Auth = { knowledgeBaseId: string; api: ReturnType<typeof createOriginClient> };
type Folder = { id: string; name: string };

function authenticate(config: SourceConfig, signal: AbortSignal | undefined): Auth {
  const settings = settingsSchema.parse(config.settings);
  const apiKey = requireNonEmpty(config.credentials.apiKey, 'ima credentials.apiKey is required');
  return {
    knowledgeBaseId: settings.knowledgeBaseId,
    api: createOriginClient(
      BASE,
      {
        'ima-openapi-clientid': settings.clientId,
        'ima-openapi-apikey': apiKey,
        'content-type': 'application/json; charset=utf-8',
      },
      sourceNetworkOptions(config),
      signal,
    ),
  };
}

const callIma = <T>(
  auth: Auth,
  path: string,
  body: Record<string, unknown>,
  schema: z.ZodType<T>,
  label: string,
): Promise<T> =>
  fetchEnvelopeJson(
    `${BASE}${path}`,
    envelopeSchema,
    schema,
    auth.api.opts({ method: 'POST', body: JSON.stringify(body) }),
    label,
    (envelope) => {
      if (envelope.code === 0) return;
      const message = redactUrls(
        `ima ${label} error: code=${envelope.code}${envelope.msg ? ` msg=${envelope.msg}` : ''}`,
      );
      // 官方 110030 表示无权限：长期 API 明确失权按现有语义停用来源。
      throw envelope.code === 110030 ? new SourceAuthError(message) : new Error(message);
    },
    () => errItem(`ima ${label} response does not match the expected schema`, 'invalid_response'),
  );

const listKnowledge = (auth: Auth, folderId: string, cursor: string) =>
  callIma(
    auth,
    `${WIKI_PATH}/get_knowledge_list`,
    {
      knowledge_base_id: auth.knowledgeBaseId,
      ...(folderId ? { folder_id: folderId } : {}),
      cursor,
      limit: PAGE_SIZE,
    },
    listSchema,
    'get_knowledge_list',
  );

function assertListPage(response: z.infer<typeof listSchema>): void {
  const next = response.next_cursor?.trim() ?? '';
  if (response.knowledge_list.length === 0 && !response.is_end)
    throw new Error('ima get_knowledge_list returned an empty page before the end');
  if (!response.is_end && !next)
    throw new Error('ima get_knowledge_list set is_end=false without a next_cursor');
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

function folderFromRaw(raw: Record<string, unknown>): Folder | undefined {
  const folderId = textOf(raw.folder_id).trim();
  if (folderId) {
    const name = textOf(raw.name).trim();
    if (!name) throw errItem('ima folder item had no name', 'invalid_response');
    return { id: folderId, name };
  }
  if (raw.media_type === FOLDER_MEDIA_TYPE) {
    const mediaId = textOf(raw.media_id).trim();
    if (!mediaId) throw errItem('ima folder item had no media_id', 'invalid_response');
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
      'get_media_info',
    );
    if (info.media_type === FOLDER_MEDIA_TYPE)
      return { id: candidate.mediaId, name: candidate.title };
    const name = sanitizeSegment(candidate.title, candidate.mediaId);
    let title: string;
    let bytes: Buffer;
    let mimeType: string;
    if (info.media_type === NOTEBOOK_MEDIA_TYPE) {
      const noteId = info.notebook_ext_info?.notebook_id?.trim() ?? '';
      if (!noteId) throw errItem('ima note had no notebook_id', 'invalid_response');
      const note = await callIma(
        auth,
        `${NOTE_PATH}/get_doc_content`,
        { note_id: noteId, target_content_format: 0 },
        noteContentSchema,
        'get_doc_content',
      );
      const content = note.content ?? '';
      if (content.trim() === '') throw errItem('ima note body was empty', 'empty_content');
      title = titleWithExtension(name, 'txt');
      bytes = Buffer.from(content, 'utf8');
      mimeType = 'text/plain';
    } else {
      if (!MEDIA_SPECS[info.media_type])
        throw errItem(`unsupported ima media type ${info.media_type}`, 'unsupported_type');
      const url = info.url_info?.url?.trim() ?? '';
      // 官方允许 code=0 但无 url_info；没有公开原文能力，不能生成标题空文。
      if (!url) throw errItem('ima media has no downloadable URL', 'content_unavailable');
      const downloaded = await fetchDownload(
        config,
        url,
        info.url_info?.headers ?? {},
        signal,
        'ima media',
      );
      if (downloaded.bytes.length === 0)
        throw errItem('ima media download was empty', 'empty_content');
      const fmt = resolveMediaFormat(info.media_type, downloaded.contentType, name);
      title = titleWithExtension(name, fmt.extension);
      bytes = downloaded.bytes;
      mimeType = fmt.mimeType;
    }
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
  return mediaId
    ? `ima:media:${auth.knowledgeBaseId}:${mediaId}`
    : `ima:unknown:${auth.knowledgeBaseId}:${sha256Hex(JSON.stringify(raw)).slice(0, 16)}`;
}

export async function readIma(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseInitialCursor(cursor);
  const auth = authenticate(config, signal);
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
        const response = await listKnowledge(auth, folder.id, pageCursor);
        assertListPage(response);
        for (const raw of response.knowledge_list) {
          if (!isRecord(raw)) {
            failures.push(
              failureOf(
                unknownFailureId(auth, raw),
                'unknown item',
                errItem('ima knowledge item was not an object', 'invalid_response'),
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
                errItem('ima knowledge item had no media_id', 'invalid_response'),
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
  assertListPage(await listKnowledge(authenticate(config, signal), '', ''));
}
