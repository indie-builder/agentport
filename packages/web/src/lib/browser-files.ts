export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

export const downloadJson = (value: unknown, filename: string): void =>
  downloadBlob(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }), filename);

export const readFileBase64 = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () =>
      typeof r.result === 'string'
        ? resolve(r.result.slice(r.result.indexOf(',') + 1))
        : reject(new Error(`无法读取「${file.name}」`));
    r.onerror = () => reject(r.error ?? new Error(`无法读取「${file.name}」`));
    r.readAsDataURL(file);
  });

interface UploadedChatAttachment {
  attachmentId: string;
  name: string;
  mediaType: string;
  size: number;
}

type AttachmentUploadStatus = 'uploading' | 'done' | 'error';

interface AttachmentUploadEntry {
  status: AttachmentUploadStatus;
  uploaded?: UploadedChatAttachment;
  error?: string;
  promise: Promise<UploadedChatAttachment>;
}

const uploadEntries = new WeakMap<File, AttachmentUploadEntry>();
const uploadListeners = new Set<() => void>();
let uploadVersion = 0;

function notifyUploadChange(): void {
  uploadVersion += 1;
  for (const listener of uploadListeners) listener();
}

export function subscribeAttachmentUploads(listener: () => void): () => void {
  uploadListeners.add(listener);
  return () => uploadListeners.delete(listener);
}

export function getAttachmentUploadVersion(): number {
  return uploadVersion;
}

export function getAttachmentUploadStatus(file: File): AttachmentUploadStatus | null {
  return uploadEntries.get(file)?.status ?? null;
}

function parseUploadedAttachment(data: unknown): UploadedChatAttachment | null {
  if (typeof data !== 'object' || data === null) return null;
  const r = data as Record<string, unknown>;
  if (
    typeof r.attachmentId !== 'string' ||
    r.attachmentId.length === 0 ||
    typeof r.name !== 'string' ||
    typeof r.mediaType !== 'string' ||
    typeof r.size !== 'number'
  ) {
    return null;
  }
  return {
    attachmentId: r.attachmentId,
    name: r.name,
    mediaType: r.mediaType,
    size: r.size,
  };
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

async function readUploadError(file: File, res: Response): Promise<string> {
  const body: unknown = await res.json().catch(() => null);
  const msg =
    typeof body === 'object' &&
    body !== null &&
    'message' in body &&
    typeof body.message === 'string' &&
    body.message.trim()
      ? body.message.trim()
      : null;
  return msg ? `上传「${file.name}」失败：${msg}` : `上传「${file.name}」失败（HTTP ${res.status}）`;
}

export async function uploadChatAttachment(
  file: File,
  opts?: { fetchImpl?: FetchLike; signal?: AbortSignal },
): Promise<UploadedChatAttachment> {
  const fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error(`上传「${file.name}」失败：当前环境不支持文件上传`);
  const form = new FormData();
  form.append('file', file, file.name);
  let res: Response;
  try {
    res = await fetchImpl('/api/chat/attachments', {
      method: 'POST',
      credentials: 'include',
      body: form,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    const detail = err instanceof Error && err.message ? err.message : '网络异常';
    throw new Error(`上传「${file.name}」失败：${detail}`, { cause: err });
  }
  if (!res.ok) throw new Error(await readUploadError(file, res));
  const json: unknown = await res.json().catch(() => null);
  const uploaded = parseUploadedAttachment(json);
  if (!uploaded) throw new Error(`上传「${file.name}」失败：服务端返回格式无效`);
  return uploaded;
}

function startAttachmentUpload(
  file: File,
  opts?: { fetchImpl?: FetchLike; signal?: AbortSignal; onError?: (error: Error, file: File) => void },
): AttachmentUploadEntry {
  let entry!: AttachmentUploadEntry;
  const promise = uploadChatAttachment(file, opts).then(
    (uploaded) => {
      entry.status = 'done';
      entry.uploaded = uploaded;
      delete entry.error;
      notifyUploadChange();
      return uploaded;
    },
    (err: unknown) => {
      const error = err instanceof Error ? err : new Error(`上传「${file.name}」失败`);
      entry.status = 'error';
      entry.error = error.message;
      notifyUploadChange();
      opts?.onError?.(error, file);
      throw error;
    },
  );
  // Pre-upload rejects before submit awaits `entry.promise`; attach noop catch to avoid unhandled rejection.
  void promise.catch(() => {});
  entry = { status: 'uploading', promise };
  uploadEntries.set(file, entry);
  notifyUploadChange();
  return entry;
}

export function preuploadChatAttachments(
  files: readonly File[],
  opts?: { fetchImpl?: FetchLike; onError?: (error: Error, file: File) => void },
): void {
  for (const file of files) {
    const existing = uploadEntries.get(file);
    if (existing && existing.status !== 'error') continue;
    startAttachmentUpload(file, opts);
  }
}

export async function resolveChatAttachmentsPayload(
  files: readonly File[],
  opts?: { fetchImpl?: FetchLike; signal?: AbortSignal },
): Promise<{ attachmentIds: string[] }> {
  if (!files.length) return { attachmentIds: [] };
  const uploaded = await Promise.all(
    files.map((file) => {
      const existing = uploadEntries.get(file);
      if (existing && existing.status !== 'error') return existing.promise;
      return startAttachmentUpload(file, opts).promise;
    }),
  );
  return { attachmentIds: uploaded.map((item) => item.attachmentId) };
}
