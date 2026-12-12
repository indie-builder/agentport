import { ATTACHMENT_LIMITS, attachmentMimeForFilename, type TerminalRunStatus } from '@agentport/shared';

import { formatBytes } from './format.js';

export type ComposerSubmitMode = 'send' | 'queue' | 'steer' | 'blocked';

const MIME_EXT_FALLBACK: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'application/json': 'json',
};

function attachmentSizeLimit(filename: string): number | null {
  const mime = attachmentMimeForFilename(filename);
  if (!mime) return null;
  if (mime === 'application/pdf') return ATTACHMENT_LIMITS.pdfBytes;
  if (mime.startsWith('image/')) return ATTACHMENT_LIMITS.imageBytes;
  return ATTACHMENT_LIMITS.textBytes;
}

export function validateAttachmentFiles(
  existing: readonly File[],
  incoming: readonly File[],
): { ok: true; files: File[] } | { ok: false; error: string } {
  if (!incoming.length) return { ok: true, files: [...existing] };
  if (existing.length + incoming.length > ATTACHMENT_LIMITS.count)
    return { ok: false, error: `最多添加 ${ATTACHMENT_LIMITS.count} 个资料` };
  let total = existing.reduce((sum, f) => sum + f.size, 0);
  for (const f of incoming) {
    const limit = attachmentSizeLimit(f.name);
    if (limit === null) return { ok: false, error: `不支持「${f.name}」的文件类型` };
    if (f.size > limit) return { ok: false, error: `「${f.name}」超过 ${formatBytes(limit)}` };
    total += f.size;
  }
  if (total > ATTACHMENT_LIMITS.totalBytes)
    return { ok: false, error: `资料合计不能超过 ${formatBytes(ATTACHMENT_LIMITS.totalBytes)}` };
  return { ok: true, files: [...existing, ...incoming] };
}

export function normalizeClipboardFile(file: File, index: number, now = Date.now()): File {
  const trimmed = file.name.trim();
  const genericName = !trimmed || /^image\.(png|jpe?g|gif|webp)$/i.test(trimmed);
  if (!genericName && attachmentMimeForFilename(trimmed) !== null) return file;
  const ext = MIME_EXT_FALLBACK[file.type.toLowerCase()];
  if (!ext) return file;
  const prefix = file.type.toLowerCase().startsWith('image/') ? 'pasted-image' : 'pasted-file';
  return new File([file], `${prefix}-${now}-${index + 1}.${ext}`, {
    type: file.type,
    lastModified: file.lastModified || now,
  });
}

type ClipboardLike = {
  items?: ArrayLike<{ kind: string; getAsFile: () => File | null }> | null;
  files?: ArrayLike<File> | null;
};

export function extractClipboardFiles(clipboard: ClipboardLike | null | undefined, now = Date.now()): File[] {
  if (!clipboard) return [];
  const raw: File[] = [];
  if (clipboard.items && clipboard.items.length > 0) {
    for (let i = 0; i < clipboard.items.length; i += 1) {
      const item = clipboard.items[i];
      if (item?.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) raw.push(file);
    }
  } else if (clipboard.files && clipboard.files.length > 0) {
    for (let i = 0; i < clipboard.files.length; i += 1) {
      const file = clipboard.files[i];
      if (file) raw.push(file);
    }
  }
  return raw.map((f, idx) => normalizeClipboardFile(f, idx, now));
}

export function resolveComposerSubmitMode(params: {
  running: boolean;
  hasRunId: boolean;
  altKey: boolean;
  allowQueue: boolean;
  hasSteer: boolean;
}): ComposerSubmitMode {
  if (!params.running) return 'send';
  if (params.altKey && params.hasRunId && params.hasSteer) return 'steer';
  if (params.allowQueue) return 'queue';
  return 'blocked';
}

export function shouldAutoFlushQueuedMessage(params: {
  phaseKind: string;
  queuedCount: number;
  lastTerminalStatus: TerminalRunStatus | null;
  conversationId: string | null;
  hydratedConversationId: string | null;
  agentId: string | null;
}): boolean {
  if (params.phaseKind !== 'idle' || params.queuedCount <= 0) return false;
  if (params.lastTerminalStatus !== 'succeeded') return false;
  if (
    params.conversationId !== null &&
    (params.hydratedConversationId !== params.conversationId || params.agentId === null)
  )
    return false;
  return true;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
