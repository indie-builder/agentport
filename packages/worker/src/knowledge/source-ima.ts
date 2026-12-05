import { sha256Hex } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import * as K from './connector-kit.js';
import { sanitizeSegment } from './source-paths.js';

const BASE = 'https://ima.qq.com';
const MEDIA_EXTS: Record<number, readonly string[]> = {
  1: ['pdf'],
  2: ['html'],
  3: ['docx', 'doc'],
  4: ['pptx', 'ppt'],
  5: ['xlsx', 'xls', 'csv'],
  6: ['html'],
  7: ['md'],
  9: ['png', 'jpg', 'gif', 'webp'],
  13: ['txt'],
  20: ['html'],
  21: ['epub'],
};

function authenticate(config: K.SourceConfig, signal?: AbortSignal) {
  const clientId = K.reqVal(config.settings.clientId, 'ima settings.clientId is required');
  const kbId = K.reqVal(
    config.settings.knowledgeBaseId,
    'ima settings.knowledgeBaseId is required',
  );
  const apiKey = K.reqVal(config.credentials.apiKey, 'ima credentials.apiKey is required');
  const hdrs = {
    'ima-openapi-clientid': clientId,
    'ima-openapi-apikey': apiKey,
    'content-type': 'application/json; charset=utf-8',
  };
  return { kbId, http: K.createClient(BASE, hdrs, K.netOpts(config), signal) };
}
type Auth = ReturnType<typeof authenticate>;

async function callIma(a: Auth, path: string, body: Record<string, unknown>, label: string) {
  const o = await a.http.obj(path, label, { method: 'POST', body: JSON.stringify(body) });
  const code = K.reqNum(o.code, label);
  if (!Number.isInteger(code)) K.badSchema(label);
  if (code !== 0) {
    const msg = K.redactUrls(
      `ima ${label} error: code=${code}${K.optStr(o.msg) ? ` msg=${K.str(o.msg)}` : ''}`,
    );
    throw code === 110030 ? new K.SourceAuthError(msg) : new Error(msg);
  }
  try {
    return K.asObj(o.data ?? {}, label);
  } catch {
    throw K.itemErr(`ima ${label} response does not match the expected schema`, 'invalid_response');
  }
}

async function listKnowledge(a: Auth, folderId: string, cursor: string) {
  const body = {
    knowledge_base_id: a.kbId,
    ...(folderId ? { folder_id: folderId } : {}),
    cursor,
    limit: 50,
  };
  const o = await callIma(a, '/openapi/wiki/v1/get_knowledge_list', body, 'get_knowledge_list');
  const items = K.asArr(o.knowledge_list, 'get_knowledge_list');
  const isEnd = K.reqBool(o.is_end, 'get_knowledge_list');
  const next = K.optStr(o.next_cursor)?.trim() ?? '';
  if (!items.length && !isEnd)
    throw new Error('ima get_knowledge_list returned an empty page before the end');
  if (!isEnd && !next)
    throw new Error('ima get_knowledge_list set is_end=false without a next_cursor');
  return { items, isEnd, next };
}

function resolveExt(mediaType: number, contentType: string | null, title: string) {
  const allowed = MEDIA_EXTS[mediaType];
  const raw = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  const fromCt = K.extForMime(K.MIME_ALIASES[raw] ?? raw) ?? '';
  if (fromCt && allowed?.includes(fromCt)) return fromCt;
  const fromTitle = K.extName(title);
  return fromTitle && allowed?.includes(fromTitle) ? fromTitle : (allowed?.[0] ?? '');
}

const unknownId = (a: Auth, raw: unknown) => {
  const mid = K.str(isRecord(raw) ? raw.media_id : undefined).trim();
  return mid
    ? `ima:media:${a.kbId}:${mid}`
    : `ima:unknown:${a.kbId}:${sha256Hex(JSON.stringify(raw)).slice(0, 16)}`;
};

export async function readIma({
  config,
  cursor,
  signal,
  col,
}: K.ReadCtx): Promise<K.SourceSnapshot> {
  const prev = K.parseCursor(cursor);
  const auth = authenticate(config, signal);
  const visited = new Set<string>([auth.kbId]);
  const queue: Array<{ id: string; path: string[] }> = [{ id: '', path: [] }];
  const enqueue = (id: string, name: string, parent: string[]) => {
    if (visited.has(id)) return;
    visited.add(id);
    queue.push({ id, path: [...parent, sanitizeSegment(name, id)] });
  };
  const bad = (raw: unknown, title: string, msg: string) =>
    col.failRaw(unknownId(auth, raw), title, 'invalid_response', msg);

  while (queue.length) {
    const folder = queue.shift();
    if (!folder) break;
    await K.paginate<never>({
      label: 'ima get_knowledge_list',
      cursorName: 'next_cursor',
      initial: '',
      page: async (pageCursor) => {
        const res = await listKnowledge(auth, folder.id, pageCursor);
        for (const raw of res.items) {
          if (!isRecord(raw)) {
            bad(raw, 'unknown item', 'ima knowledge item was not an object');
            continue;
          }
          const fid = K.str(raw.folder_id).trim();
          if (fid) {
            const fname = K.str(raw.name).trim();
            if (!fname) bad(raw, K.str(raw.title), 'ima folder item had no name');
            else enqueue(fid, fname, folder.path);
            continue;
          }
          const mediaId = K.str(raw.media_id).trim();
          if (raw.media_type === 99) {
            if (!mediaId) bad(raw, K.str(raw.title), 'ima folder item had no media_id');
            else enqueue(mediaId, K.str(raw.title).trim() || mediaId, folder.path);
            continue;
          }
          if (!mediaId) {
            bad(raw, 'unknown item', 'ima knowledge item had no media_id');
            continue;
          }
          const title = K.str(raw.title).trim() || mediaId;
          const extId = `ima:media:${auth.kbId}:${mediaId}`;
          await col.guard(extId, title, signal, async () => {
            const info = await callIma(
              auth,
              '/openapi/wiki/v1/get_media_info',
              { media_id: mediaId },
              'get_media_info',
            );
            const mt = K.optNum(info.media_type);
            if (mt === undefined || !Number.isInteger(mt))
              throw K.itemErr(
                'ima get_media_info response does not match the expected schema',
                'invalid_response',
              );
            if (mt === 99) return enqueue(mediaId, title, folder.path);
            if (mt === 11) {
              const nbId = isRecord(info.notebook_ext_info)
                ? K.str(info.notebook_ext_info.notebook_id).trim()
                : '';
              if (!nbId) throw K.itemErr('ima note had no notebook_id', 'invalid_response');
              const doc = await callIma(
                auth,
                '/openapi/note/v1/get_doc_content',
                { note_id: nbId, target_content_format: 0 },
                'get_doc_content',
              );
              const content = K.str(doc.content);
              if (!content.trim()) throw K.itemErr('ima note body was empty', 'empty_content');
              const outTitle = K.titleWithExt(sanitizeSegment(title, mediaId), 'txt');
              col.bin(
                extId,
                outTitle,
                col.path(folder.path, outTitle, mediaId),
                Buffer.from(content, 'utf8'),
                'text/plain',
              );
              return;
            }
            const allowed = MEDIA_EXTS[mt];
            if (!allowed) throw K.itemErr(`unsupported ima media type ${mt}`, 'unsupported_type');
            const u = isRecord(info.url_info) ? info.url_info : undefined;
            const url = K.optStr(u?.url)?.trim() ?? '';
            if (!url) throw K.itemErr('ima media has no downloadable URL', 'content_unavailable');
            const { bytes, contentType } = await K.fetchDownload(
              config,
              url,
              K.strRec(u?.headers),
              signal,
              'ima media',
            );
            if (!bytes.length) throw K.itemErr('ima media download was empty', 'empty_content');
            const name = sanitizeSegment(title, mediaId);
            const ext = resolveExt(mt, contentType, name);
            const outTitle = K.titleWithExt(name, ext);
            const fallback = allowed[0] ? K.mimeForExt(`.${allowed[0]}`) : undefined;
            const mime =
              K.mimeForExt(`.${ext}`) ??
              K.declaredMime(contentType) ??
              fallback ??
              'application/octet-stream';
            col.bin(extId, outTitle, col.path(folder.path, outTitle, mediaId), bytes, mime);
          });
        }
        return res.isEnd
          ? { items: [], hasMore: false }
          : { items: [], ...(res.next ? { next: res.next } : {}), hasMore: true };
      },
    });
  }
  return col.snapshot(prev);
}

export async function probeIma(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  await listKnowledge(authenticate(config, signal), '', '');
}
