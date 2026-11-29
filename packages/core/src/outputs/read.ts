import { join } from 'node:path';
import { type OutputFile, type OutputList, outputPathSchema } from '@agentport/shared';
import { z } from 'zod';
import { INVALID_CURSOR_MESSAGE } from '../domain-messages.js';
import { fail } from '../errors.js';
import {
  type ConversationIdentity,
  compareText,
  conversationSegments,
  FILES,
  fileOf,
  loadManifest,
  OUTPUT_FILE_MESSAGES,
  publishedVersions,
  RUNS,
  readOutputRegularFile,
  runIdOf,
  safePath,
  trustedOutputPath,
} from './shared.js';

const cursorSchema = z.object({
  createdAt: z.string().min(1),
  runId: z.string().min(1),
  path: outputPathSchema,
});

type Cursor = z.infer<typeof cursorSchema>;

function encodeCursor(item: OutputFile): string {
  return Buffer.from(
    JSON.stringify({ createdAt: item.createdAt, runId: item.runId, path: item.path }),
  ).toString('base64url');
}

function decodeCursor(value: string): Cursor {
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(value, 'base64url').toString('utf8')),
    );
    if (parsed.success) return parsed.data;
  } catch {}
  fail('INVALID_INPUT', INVALID_CURSOR_MESSAGE, { path: '/cursor' });
}

function afterCursor(item: OutputFile, cursor: Cursor): boolean {
  if (item.createdAt !== cursor.createdAt) return compareText(item.createdAt, cursor.createdAt) < 0;
  if (item.runId !== cursor.runId) return compareText(item.runId, cursor.runId) < 0;
  return compareText(item.path, cursor.path) > 0;
}

export async function outputMessageAnchors(identity: ConversationIdentity): Promise<string[]> {
  const ids = new Set<string>();
  for (const { manifest } of await publishedVersions(identity)) {
    ids.add(manifest.userMessageId);
    ids.add(manifest.afterMessageId);
  }
  return [...ids];
}

export async function listOutputFiles(input: {
  root: string;
  slug: string;
  conversationId: string;
  limit: number;
  before?: string;
  runId?: string;
}): Promise<OutputList> {
  if (!Number.isInteger(input.limit) || input.limit < 1) {
    fail('INVALID_INPUT', 'limit 必须是正整数', { path: '/limit' });
  }
  const cursor = input.before === undefined ? null : decodeCursor(input.before);
  let cursorFound = cursor === null;

  const items: OutputFile[] = [];
  for (const { manifest } of await publishedVersions(input)) {
    if (input.runId !== undefined && manifest.runId !== input.runId) continue;
    const changed = manifest.files
      .filter((file) => file.changed)
      .map((file) => fileOf(manifest, file))
      .sort((a, b) => compareText(a.path, b.path));
    for (const item of changed) {
      if (cursor !== null) {
        if (
          item.createdAt === cursor.createdAt &&
          item.runId === cursor.runId &&
          item.path === cursor.path
        ) {
          cursorFound = true;
          continue;
        }
        if (!afterCursor(item, cursor)) continue;
      }
      items.push(item);
    }
  }
  if (!cursorFound) fail('INVALID_INPUT', INVALID_CURSOR_MESSAGE, { path: '/cursor' });

  const page = items.slice(0, input.limit);
  const last = page.at(-1);
  return {
    items: page,
    nextCursor: last !== undefined && items.length > page.length ? encodeCursor(last) : null,
  };
}

export async function readOutputFile(input: {
  root: string;
  slug: string;
  conversationId: string;
  runId: string;
  path: string;
}): Promise<{ file: OutputFile; data: Buffer }> {
  const conversationRoot = await trustedOutputPath(
    input,
    conversationSegments(input),
    'conversationId',
  );
  const runId = runIdOf(input.runId);
  const path = safePath(input.path);
  const manifest = await loadManifest(input, runId);
  if (manifest === null) fail('NOT_FOUND', '产出快照不存在', { path: `/${runId}` });
  const entry = manifest.files.find((file) => file.path === path);
  if (entry === undefined) fail('NOT_FOUND', OUTPUT_FILE_MESSAGES.missing, { path: `/${path}` });

  const full = join(conversationRoot, RUNS, runId, FILES, ...path.split('/'));
  return { file: fileOf(manifest, entry), data: await readOutputRegularFile(input, full, path) };
}
