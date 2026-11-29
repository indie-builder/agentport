import { mkdir, readdir } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import {
  hasErrorCode,
  type OutputFile,
  type OutputManifest,
  outputManifestSchema,
  outputOwnerIdSchema,
  outputPathSchema,
  slugSchema,
} from '@agentport/shared';
import * as Bun from 'bun';
import { AGENT_DIR_SLUG_INVALID_MESSAGE } from '../domain-messages.js';
import { fail } from '../errors.js';
import {
  assertRegularFileInfo,
  lstatOrNull,
  readRegularFile,
  resolvePhysicalRoot,
  resolveTrustedPath,
  type SafeFileMessages,
  type SafePathMessages,
} from '../safe-fs.js';

const CONVERSATION_OUTPUTS = 'conversation-outputs';
export const DRAFTS = 'drafts';
export const RUNS = 'runs';
export const FILES = 'files';
export const MANIFEST = 'manifest.json';

const LINK_MESSAGE = '产出路径不能经过符号链接';
const MISSING_ROOT_MESSAGE = '产出根目录不存在';

const OUTPUT_PATH_MESSAGES: SafePathMessages = {
  missingRoot: MISSING_ROOT_MESSAGE,
  link: LINK_MESSAGE,
  outside: LINK_MESSAGE,
};

export const OUTPUT_FILE_MESSAGES: SafeFileMessages = {
  missing: '产出文件不存在',
  notRegular: '产出文件不是普通文件',
  hardlink: '产出文件不允许硬链接',
  tooLarge: '产出文件超过单文件上限',
};

const MEDIA_TYPES: Record<string, string> = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  log: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  html: 'text/html',
  htm: 'text/html',
  svg: 'image/svg+xml',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  doc: 'application/msword',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
};

export interface ConversationIdentity {
  root: string;
  slug: string;
  conversationId: string;
}

export function mediaTypeOf(path: string): string {
  const ext = extname(path).slice(1).toLowerCase();
  return (
    (Object.hasOwn(MEDIA_TYPES, ext) ? MEDIA_TYPES[ext] : undefined) ?? 'application/octet-stream'
  );
}

function ownerId(value: string, field: string): string {
  if (!outputOwnerIdSchema.safeParse(value).success) {
    fail('INVALID_INPUT', `${field} 不能用作产出目录名`, { path: `/${field}` });
  }
  return value;
}

export const runIdOf = (value: string): string => ownerId(value, 'runId');

export function conversationSegments(input: { slug: string; conversationId: string }): string[] {
  if (!slugSchema.safeParse(input.slug).success) {
    fail('INVALID_INPUT', AGENT_DIR_SLUG_INVALID_MESSAGE, { path: '/slug' });
  }
  ownerId(input.conversationId, 'conversationId');
  return [input.slug, CONVERSATION_OUTPUTS, input.conversationId];
}

export function safePath(value: string): string {
  const parsed = outputPathSchema.safeParse(value);
  if (!parsed.success)
    fail('INVALID_INPUT', '产出路径必须是不逃逸的安全相对路径', { path: '/path' });
  return parsed.data;
}

export const compareText = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);

export function fileOf(
  manifest: OutputManifest,
  file: OutputManifest['files'][number],
): OutputFile {
  return {
    runId: manifest.runId,
    path: file.path,
    size: file.size,
    sha256: file.sha256,
    mediaType: file.mediaType,
    createdAt: manifest.createdAt,
    status: manifest.status,
    userMessageId: manifest.userMessageId,
    afterMessageId: manifest.afterMessageId,
  };
}

export function trustedOutputPath(
  identity: ConversationIdentity,
  segments: readonly string[],
  label: string,
  physicalRoot?: string,
): Promise<string> {
  return resolveTrustedPath({
    root: identity.root,
    segments,
    label,
    messages: OUTPUT_PATH_MESSAGES,
    ...(physicalRoot === undefined ? {} : { physicalRoot }),
  });
}

export async function resolveDraftContext(input: ConversationIdentity & { runId: string }) {
  const segments = conversationSegments(input);
  const conversationRoot = await trustedOutputPath(input, segments, 'conversationId');
  const runId = runIdOf(input.runId);
  const draftDir = await trustedOutputPath(input, [...segments, DRAFTS, runId], runId);
  return { segments, conversationRoot, runId, draftDir };
}

export async function readOutputRegularFile(
  identity: ConversationIdentity,
  full: string,
  path: string,
  maxBytes?: number,
): Promise<Buffer> {
  await trustedOutputPath(identity, relative(resolve(identity.root), full).split(sep), path);
  return readRegularFile(full, `/${path}`, OUTPUT_FILE_MESSAGES, maxBytes);
}

export async function loadManifest(
  identity: ConversationIdentity,
  runId: string,
  physicalRoot?: string,
): Promise<OutputManifest | null> {
  const full = await trustedOutputPath(
    identity,
    [...conversationSegments(identity), RUNS, runIdOf(runId), MANIFEST],
    MANIFEST,
    physicalRoot,
  );
  const info = await lstatOrNull(full);
  if (info === null) return null;
  assertRegularFileInfo(info, `/${MANIFEST}`, OUTPUT_FILE_MESSAGES);
  const bytes = await Bun.file(full)
    .bytes()
    .catch((error: unknown) => {
      if (hasErrorCode(error, 'ENOENT'))
        fail('NOT_FOUND', OUTPUT_FILE_MESSAGES.missing, { path: `/${MANIFEST}` });
      throw error;
    });
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes));
  } catch {
    fail('INTERNAL_ERROR', '产出快照索引损坏，拒绝读取', { path: `/${runId}/${MANIFEST}` });
  }
  const parsed = outputManifestSchema.safeParse(json);
  if (!parsed.success || parsed.data.runId !== runId) {
    fail('INTERNAL_ERROR', '产出快照索引损坏，拒绝读取', { path: `/${runId}/${MANIFEST}` });
  }
  return parsed.data;
}

export async function publishedVersions(
  identity: ConversationIdentity,
): Promise<Array<{ runId: string; manifest: OutputManifest }>> {
  const physicalRoot = await resolvePhysicalRoot(identity.root, MISSING_ROOT_MESSAGE, RUNS);
  const runsDir = await trustedOutputPath(
    identity,
    [...conversationSegments(identity), RUNS],
    RUNS,
    physicalRoot,
  );
  const entries = await readdir(runsDir, { withFileTypes: true }).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) return [];
    throw error;
  });
  const versions: Array<{ runId: string; manifest: OutputManifest }> = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isSymbolicLink()) fail('INVALID_INPUT', LINK_MESSAGE, { path: `/${entry.name}` });
    if (!entry.isDirectory()) continue;
    const manifest = await loadManifest(identity, entry.name, physicalRoot);
    if (manifest !== null) versions.push({ runId: entry.name, manifest });
  }
  return versions.sort(
    (a, b) =>
      compareText(b.manifest.createdAt, a.manifest.createdAt) || compareText(b.runId, a.runId),
  );
}

export async function writeStagingFiles(
  dir: string,
  files: ReadonlyArray<{ path: string; data: Uint8Array }>,
): Promise<void> {
  for (const file of files) {
    const destination = join(dir, ...file.path.split('/'));
    await mkdir(dirname(destination), { recursive: true });
    await Bun.write(destination, file.data);
  }
}

export async function copySnapshot(
  identity: ConversationIdentity,
  manifest: OutputManifest,
  target: string,
): Promise<void> {
  const convDir = join(resolve(identity.root), ...conversationSegments(identity));
  for (const file of manifest.files) {
    const source = join(convDir, RUNS, manifest.runId, FILES, ...file.path.split('/'));
    const data = await readOutputRegularFile(identity, source, file.path);
    const destination = await trustedOutputPath(
      identity,
      [...relative(resolve(identity.root), target).split(sep), ...file.path.split('/')],
      file.path,
    );
    await mkdir(dirname(destination), { recursive: true });
    await Bun.write(destination, data);
  }
}
