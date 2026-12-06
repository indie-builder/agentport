import { lstat, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { listOutputFiles, readOutputFile } from '@agentport/core';
import { hasErrorCode, type OutputFile, type OutputList, outputOwnerIdSchema, slugSchema } from '@agentport/shared';

const PREVIEW_MAX_BYTES = 1024 * 1024;
const MAX_OUTPUT_CACHE_CONVS = 2048;
const MAX_PAGES_PER_CONV = 16;

type OutputListCacheEntry = {
  ino: bigint;
  mtimeNs: bigint;
  size: bigint;
  nlink: bigint;
  pages: Map<string, OutputList>;
};

const outputListCache = new Map<string, OutputListCacheEntry>();

function convCacheKey(root: string, slug: string, conversationId: string) {
  return `${resolve(root)}\0${slug}\0${conversationId}`;
}

function touchCacheEntry(key: string, entry: OutputListCacheEntry) {
  outputListCache.delete(key);
  outputListCache.set(key, entry);
  while (outputListCache.size > MAX_OUTPUT_CACHE_CONVS) {
    const oldest = outputListCache.keys().next().value;
    if (oldest === undefined) break;
    outputListCache.delete(oldest);
  }
}

export function invalidateWorkspaceOutputsCache(root: string, slug: string, conversationId: string): void {
  outputListCache.delete(convCacheKey(root, slug, conversationId));
}

export const OUTPUT_MISSING_MESSAGE = '成果文件不存在，可能已被清理';
export const SHARE_MISSING_MESSAGE = '分享不存在或已失效';

type WorkspaceContext = { config: { WORKSPACES_DIR: string } };

export function readWorkspaceOutput(
  context: WorkspaceContext,
  input: { slug: string; conversationId: string; runId: string; path: string },
): Promise<{ file: OutputFile; data: Buffer }> {
  return readOutputFile({ root: context.config.WORKSPACES_DIR, ...input });
}

export async function listWorkspaceOutputs(
  context: WorkspaceContext,
  input: { slug: string; conversationId: string; limit: number; before?: string; runId?: string },
): Promise<OutputList> {
  const root = context.config.WORKSPACES_DIR;
  if (
    !slugSchema.safeParse(input.slug).success ||
    !outputOwnerIdSchema.safeParse(input.conversationId).success ||
    !Number.isInteger(input.limit) ||
    input.limit < 1
  ) {
    return listOutputFiles({ root, ...input });
  }
  const rootDir = resolve(root);
  const runsDir = join(rootDir, input.slug, 'conversation-outputs', input.conversationId, 'runs');
  const convKey = convCacheKey(rootDir, input.slug, input.conversationId);
  const runsStat = await lstat(runsDir, { bigint: true }).catch((err: unknown) =>
    hasErrorCode(err, 'ENOENT') ? null : ('fallback' as const),
  );
  if (runsStat === null) {
    outputListCache.delete(convKey);
    if (input.before !== undefined) return listOutputFiles({ root, ...input });
    const rootExists = await stat(rootDir).then(
      () => true,
      () => false,
    );
    if (!rootExists) return listOutputFiles({ root, ...input });
    return { items: [], nextCursor: null };
  }
  if (runsStat === 'fallback' || runsStat.isSymbolicLink() || !runsStat.isDirectory()) {
    outputListCache.delete(convKey);
    return listOutputFiles({ root, ...input });
  }
  const pageKey = `${input.limit}\0${input.before ?? ''}\0${input.runId ?? ''}`;
  const existing = outputListCache.get(convKey);
  if (
    existing &&
    existing.ino === runsStat.ino &&
    existing.mtimeNs === runsStat.mtimeNs &&
    existing.size === runsStat.size &&
    existing.nlink === runsStat.nlink
  ) {
    const cached = existing.pages.get(pageKey);
    if (cached) {
      touchCacheEntry(convKey, existing);
      return { items: [...cached.items], nextCursor: cached.nextCursor };
    }
  }
  const fresh = await listOutputFiles({ root, ...input });
  const pages =
    existing &&
    existing.ino === runsStat.ino &&
    existing.mtimeNs === runsStat.mtimeNs &&
    existing.size === runsStat.size &&
    existing.nlink === runsStat.nlink
      ? existing.pages
      : new Map<string, OutputList>();
  pages.delete(pageKey);
  pages.set(pageKey, fresh);
  while (pages.size > MAX_PAGES_PER_CONV) {
    const oldest = pages.keys().next().value;
    if (oldest === undefined) break;
    pages.delete(oldest);
  }
  touchCacheEntry(convKey, {
    ino: runsStat.ino,
    mtimeNs: runsStat.mtimeNs,
    size: runsStat.size,
    nlink: runsStat.nlink,
    pages,
  });
  return { items: [...fresh.items], nextCursor: fresh.nextCursor };
}

function isTextPreview(mediaType: string): boolean {
  return mediaType.startsWith('text/') || mediaType === 'application/json' || mediaType === 'image/svg+xml';
}

function decodeUtf8(data: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return null;
  }
}

type PreviewResult =
  { ok: true; content: string } | { ok: false; code: 'PAYLOAD_TOO_LARGE' | 'UNSUPPORTED_MEDIA_TYPE'; message: string };

export function previewText(data: Buffer, mediaType: string): PreviewResult {
  if (data.length > PREVIEW_MAX_BYTES) {
    return { ok: false, code: 'PAYLOAD_TOO_LARGE', message: '文件超过 1MiB，请下载原件查看' };
  }
  if (!isTextPreview(mediaType)) {
    return { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: '该文件不能直接预览，请下载原件' };
  }
  const content = decodeUtf8(data);
  if (content === null) {
    return {
      ok: false,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: '该文件不是有效的 UTF-8 文本，请下载原件',
    };
  }
  return { ok: true, content };
}

export function safeMediaType(mediaType: string): string {
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(mediaType)
    ? mediaType
    : 'application/octet-stream';
}
