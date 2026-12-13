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

type AttachmentUploadStatus = 'uploading' | 'done' | 'fallback';

interface AttachmentUploadEntry {
  status: AttachmentUploadStatus;
  uploaded?: UploadedChatAttachment;
  promise: Promise<UploadedChatAttachment | null>;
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

export async function uploadChatAttachment(
  file: File,
  opts?: { fetchImpl?: FetchLike; signal?: AbortSignal },
): Promise<UploadedChatAttachment | null> {
  const fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') return null;
  const form = new FormData();
  form.append('file', file, file.name);
  try {
    const res = await fetchImpl('/api/chat/attachments', {
      method: 'POST',
      credentials: 'include',
      body: form,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) return null;
    const json: unknown = await res.json().catch(() => null);
    return parseUploadedAttachment(json);
  } catch {
    return null;
  }
}

export function preuploadChatAttachments(files: readonly File[], opts?: { fetchImpl?: FetchLike }): void {
  for (const file of files) {
    if (uploadEntries.has(file)) continue;
    const entry: AttachmentUploadEntry = {
      status: 'uploading',
      promise: Promise.resolve(null),
    };
    const promise = uploadChatAttachment(file, opts).then((uploaded) => {
      if (uploaded) {
        entry.status = 'done';
        entry.uploaded = uploaded;
      } else {
        entry.status = 'fallback';
      }
      notifyUploadChange();
      return uploaded;
    });
    entry.promise = promise;
    uploadEntries.set(file, entry);
    notifyUploadChange();
  }
}

export async function resolveChatAttachmentsPayload(
  files: readonly File[],
  opts?: {
    fetchImpl?: FetchLike;
    readBase64?: (file: File) => Promise<string>;
  },
): Promise<{
  attachmentIds: string[];
  attachments: { filename: string; dataBase64: string }[];
}> {
  if (!files.length) return { attachmentIds: [], attachments: [] };
  const readBase64 = opts?.readBase64 ?? readFileBase64;
  const attachmentIds: string[] = [];
  const attachments: { filename: string; dataBase64: string }[] = [];

  const resolved = await Promise.all(
    files.map(async (file) => {
      const existing = uploadEntries.get(file);
      const uploaded = existing ? await existing.promise : await uploadChatAttachment(file, opts);
      if (uploaded) return { kind: 'id' as const, attachmentId: uploaded.attachmentId };
      return {
        kind: 'base64' as const,
        filename: file.name,
        dataBase64: await readBase64(file),
      };
    }),
  );

  for (const item of resolved) {
    if (item.kind === 'id') attachmentIds.push(item.attachmentId);
    else attachments.push({ filename: item.filename, dataBase64: item.dataBase64 });
  }
  return { attachmentIds, attachments };
}
