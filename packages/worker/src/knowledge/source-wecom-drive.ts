import * as K from './connector-kit.js';

const DEFAULT_BASE = 'https://qyapi.weixin.qq.com';
const AUTH_CODES = new Set([40001, 40013, 40014, 41001, 42001, 48001, 60011, 60020]);
const FILE_LIST_LIMIT = 100;
const FILE_TYPE_FOLDER = 1;
const FILE_TYPE_FILE = 2;

export type WecomFileItem = {
  fileId: string;
  fileName: string;
  spaceId: string;
  fatherId: string | undefined;
  fileType: number;
  fileStatus: number | undefined;
  fileSize: number | undefined;
  mtime: number | undefined;
  sha: string | undefined;
  md5: string | undefined;
  url: string | undefined;
};

export function parseWecomFileItem(raw: unknown, label = 'wecom_drive file'): WecomFileItem {
  const o = K.asObj(raw, label);
  const fileId = K.reqVal(o.fileid, `${label} missing fileid`);
  const fileName = K.reqVal(o.file_name, `${label} missing file_name`);
  const spaceId = K.str(o.spaceid).trim();
  const fileType = K.reqNum(o.file_type, label);
  return {
    fileId,
    fileName,
    spaceId,
    fatherId: K.optStr(o.fatherid)?.trim() || undefined,
    fileType,
    fileStatus: K.optNum(o.file_status),
    fileSize: K.optNum(o.file_size),
    mtime: K.optNum(o.mtime),
    sha: K.optStr(o.sha)?.trim() || undefined,
    md5: K.optStr(o.md5)?.trim() || undefined,
    url: K.optStr(o.url)?.trim() || undefined,
  };
}

export function parseWecomFileList(
  raw: Record<string, unknown>,
  label = 'wecom_drive file_list',
): {
  items: WecomFileItem[];
  hasMore: boolean;
  nextStart: number | undefined;
} {
  const container = K.rec(raw.file_list);
  const listRaw = container ? (container.item ?? []) : (raw.file_list ?? []);
  const items = K.asArr(listRaw, label).map((item) => parseWecomFileItem(item, label));
  return {
    items,
    hasMore: K.optBool(raw.has_more) === true,
    nextStart: K.optNum(raw.next_start),
  };
}

export function buildWecomDownloadHeaders(cookieName?: string, cookieValue?: string): Record<string, string> {
  const name = cookieName?.trim();
  const value = cookieValue?.trim();
  if (!name || !value || /[\r\n;=]/.test(name) || /[\r\n]/.test(value)) return {};
  return { cookie: `${name}=${value}` };
}

export function wecomFileRevision(item: Pick<WecomFileItem, 'fileId' | 'sha' | 'md5' | 'mtime' | 'fileSize'>): string {
  const parts = [item.sha ?? item.md5 ?? '', item.mtime ?? '', item.fileSize ?? ''].filter((v) => v !== '');
  return parts.length ? parts.join(':') : item.fileId;
}

function checkWecomCode(obj: Record<string, unknown>, label: string): void {
  const code = K.optNum(obj.errcode) ?? 0;
  K.assertApiCode(code, K.optStr(obj.errmsg), label, 'wecom_drive', AUTH_CODES, true);
}

async function authenticate(config: K.SourceConfig, signal?: AbortSignal) {
  const { settings: s, credentials: c } = config;
  const corpId = K.reqVal(s.corpId, 'wecom_drive settings.corpId is required');
  const corpSecret = K.reqVal(c.corpSecret, 'wecom_drive credentials.corpSecret is required');
  const rangeKind = K.oneOf(
    s.rangeKind,
    ['wecom_drive_space', 'wecom_drive_folder'] as const,
    'invalid wecom_drive rangeKind',
  );
  const resourceId = K.reqVal(s.resourceId, 'wecom_drive settings.resourceId is required');
  const net = K.netOpts(config);
  const { base } = await K.validateSiteUrl(config.url.trim() || DEFAULT_BASE, net, 'wecom_drive base URL');
  const http = K.createClient(base, {}, net, signal);
  const tokObj = await http.obj(
    `/cgi-bin/gettoken?${K.qs({ corpid: corpId, corpsecret: corpSecret })}`,
    'wecom_drive gettoken',
  );
  checkWecomCode(tokObj, 'gettoken');
  const accessToken = K.reqVal(tokObj.access_token, 'wecom_drive access_token was empty');
  const apiPost = async (endpoint: string, body: Record<string, unknown>, label: string) => {
    const res = await http.post(
      `/cgi-bin/wedrive/${endpoint}?${K.qs({ access_token: accessToken })}`,
      body,
      `wecom_drive ${label}`,
    );
    checkWecomCode(res, label);
    return res;
  };
  return { corpId, rangeKind, resourceId, apiPost };
}
type Auth = Awaited<ReturnType<typeof authenticate>>;

async function resolveRoot(auth: Auth) {
  if (auth.rangeKind === 'wecom_drive_space') {
    const res = await auth.apiPost('space_info', { spaceid: auth.resourceId }, 'space_info');
    const info = K.asObj(res.space_info, 'wecom_drive space_info');
    const spaceId = K.optStr(info.spaceid)?.trim() || auth.resourceId;
    if (spaceId !== auth.resourceId)
      throw new Error('wecom_drive space_info response did not match the requested space');
    return { spaceId, fatherId: spaceId, file: undefined as WecomFileItem | undefined };
  }
  const res = await auth.apiPost('file_info', { fileid: auth.resourceId }, 'file_info');
  const file = parseWecomFileItem(res.file_info, 'wecom_drive file_info');
  if (file.fileId !== auth.resourceId)
    throw new Error('wecom_drive file_info response did not match the requested folder');
  if (!file.spaceId) throw new Error('wecom_drive file_info did not report a spaceid');
  return { spaceId: file.spaceId, fatherId: file.fileId, file };
}

const listFolder = (auth: Auth, spaceId: string, fatherId: string, firstOnly = false) =>
  K.paginate(
    'wecom_drive file_list pagination',
    0,
    async (start) => {
      const res = await auth.apiPost(
        'file_list',
        { spaceid: spaceId, fatherid: fatherId, sort_type: 1, start, limit: FILE_LIST_LIMIT },
        'file_list',
      );
      const parsed = parseWecomFileList(res, 'wecom_drive file_list');
      if (parsed.hasMore && (parsed.nextStart === undefined || parsed.nextStart <= start))
        throw new Error(`wecom_drive file_list pagination did not advance (start ${start})`);
      return { items: parsed.items, next: parsed.nextStart, hasMore: parsed.hasMore };
    },
    { cursorName: 'start', firstOnly, rejectEmpty: 'wecom_drive file_list returned an empty page with has_more=true' },
  );

export async function readWecomDrive({ config, signal, col }: K.ReadCtx): Promise<void> {
  const auth = await authenticate(config, signal);
  const root = await resolveRoot(auth);
  const [seenDir, seenFile] = [K.once(), K.once()];

  const emitFile = async (item: WecomFileItem, pre: string[]): Promise<void> => {
    const id = `wecom_drive:${item.fileId}`;
    if (!seenFile(id)) return;
    const safeName = K.sanitizeSegment(item.fileName, item.fileId);
    const mime = K.mimeOf(item.fileName);
    if (!mime) return col.unsupported(id, item.fileName, 'wecom_drive');
    await col.guard(id, item.fileName, signal, async () => {
      const dlInfo = await auth.apiPost('file_download', { fileid: item.fileId }, 'file_download');
      const downloadUrl = K.reqVal(dlInfo.download_url, 'wecom_drive file_download returned no download_url');
      const headers = buildWecomDownloadHeaders(K.optStr(dlInfo.cookie_name), K.optStr(dlInfo.cookie_value));
      const dl = await K.fetchDownload(config, downloadUrl, headers, signal, 'wecom_drive file');
      K.checkBytes(dl.bytes, 'wecom_drive file', item.fileSize);
      col.bin(id, item.fileName, col.path(pre, safeName, item.fileId), dl.bytes, mime, {
        url: item.url,
        rev: wecomFileRevision(item),
      });
    });
  };

  const walk = async (spaceId: string, fatherId: string, pre: string[]): Promise<void> => {
    if (!seenDir(`${spaceId}:${fatherId}`)) return;
    const children = await listFolder(auth, spaceId, fatherId);
    const active = children.filter((c) => c.fileStatus === undefined || c.fileStatus === 1);
    const folders: WecomFileItem[] = [];
    const files: WecomFileItem[] = [];
    for (const item of active) {
      if (item.fileType === FILE_TYPE_FOLDER) folders.push(item);
      else if (item.fileType === FILE_TYPE_FILE) files.push(item);
      else col.unsupported(`wecom_drive:${item.fileId}`, item.fileName, 'wecom_drive');
    }
    await K.mapConcurrent(files, (f) => emitFile(f, pre), signal, 6);
    for (const folder of folders) {
      const seg = K.sanitizeSegment(folder.fileName, folder.fileId);
      await walk(folder.spaceId || spaceId, folder.fileId, [...pre, seg]);
    }
  };

  if (root.file && root.file.fileType !== FILE_TYPE_FOLDER) {
    if (root.file.fileType === FILE_TYPE_FILE) await emitFile(root.file, []);
    else col.unsupported(`wecom_drive:${root.file.fileId}`, root.file.fileName, 'wecom_drive');
    return;
  }
  await walk(root.spaceId, root.fatherId, []);
}

export async function probeWecomDrive(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  const auth = await authenticate(config, signal);
  const root = await resolveRoot(auth);
  if (root.file && root.file.fileType !== FILE_TYPE_FOLDER) return;
  await listFolder(auth, root.spaceId, root.fatherId, true);
}
