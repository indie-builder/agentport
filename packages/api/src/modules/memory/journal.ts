import { constants } from 'node:fs';
import { chmod, lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fail, sha256Hex } from '@agentport/core';
import { hasErrorCode, type MemoryContentSnapshot, memoryFileNameSchema } from '@agentport/shared';
import { z } from 'zod';
import type { AgentMemoryTarget } from './ledger.js';
import {
  deleteMemoryFile,
  readMemoryFileBytes,
  restoreMemoryFile,
  withMemoryJournalDir,
  writeMemoryFile,
} from './memory-files.js';

export interface MemoryWriteLogger {
  warn(obj: unknown, msg?: string): void;
}

const MAX_JOURNAL_BYTES = 512 * 1024;
const operationIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;

const journalFileSchema = z
  .object({
    name: memoryFileNameSchema,
    beforeSha256: z.string().regex(sha256Pattern).nullable(),
    afterSha256: z.string().regex(sha256Pattern).nullable(),
    beforeBase64: z.string().nullable(),
  })
  .strict();

const journalSchema = z
  .object({
    operation: z.enum(['review', 'rollback', 'manual']),
    operationId: z.string().regex(operationIdPattern),
    businessId: z.string().min(1),
    target: z
      .object({
        kind: z.literal('agent_memory'),
        agentId: z.string().min(1),
        name: memoryFileNameSchema,
      })
      .strict(),
    files: z.array(journalFileSchema).min(1).max(2),
  })
  .strict();

export type MemoryJournalEntry = z.infer<typeof journalSchema>;

export function bufferSha256(content: Buffer | null): string | null {
  return content === null ? null : sha256Hex(content);
}

export function fileContent(
  target: AgentMemoryTarget,
  snapshot: MemoryContentSnapshot,
  name: string,
): string | null {
  return name === target.name ? snapshot.content : (snapshot.index?.content ?? null);
}

export function contentBytes(content: string | null): Buffer | null {
  return content === null ? null : Buffer.from(content, 'utf8');
}

function journalName(operationId: string): string {
  if (!operationIdPattern.test(operationId)) fail('INVALID_INPUT', '记忆写入操作 ID 非法');
  return `${operationId}.json`;
}

function corrupt(file: string): Error {
  return new Error(`Memory write journal is invalid: ${file}`);
}

async function readJournalFile(dir: string, operationId: string): Promise<MemoryJournalEntry> {
  const file = join(dir, journalName(operationId));
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile()) throw corrupt(file);
  if (info.size > MAX_JOURNAL_BYTES) throw corrupt(file);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text: string;
  try {
    text = await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw corrupt(file);
  }
  const entry = journalSchema.safeParse(parsed);
  if (!entry.success || entry.data.operationId !== operationId) throw corrupt(file);
  return entry.data;
}

export async function listMemoryJournals(
  workspacesDir: string,
  slug: string,
): Promise<MemoryJournalEntry[]> {
  try {
    return await withMemoryJournalDir(workspacesDir, slug, false, async (dir) => {
      const entries: MemoryJournalEntry[] = [];
      for (const name of await readdir(dir)) {
        if (!name.endsWith('.json')) continue;
        const operationId = name.slice(0, -'.json'.length);
        if (!operationIdPattern.test(operationId)) continue;
        entries.push(await readJournalFile(dir, operationId));
      }
      return entries;
    });
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return [];
    throw error;
  }
}

export function journalMatchesTarget(
  entry: MemoryJournalEntry,
  target: AgentMemoryTarget,
): boolean {
  return entry.target.agentId === target.agentId && entry.target.name === target.name;
}

export async function writeMemoryJournal(
  workspacesDir: string,
  slug: string,
  entry: MemoryJournalEntry,
): Promise<void> {
  journalSchema.parse(entry);
  if (Buffer.byteLength(JSON.stringify(entry), 'utf8') > MAX_JOURNAL_BYTES) {
    throw new Error('memory write journal exceeds its size limit');
  }
  const name = journalName(entry.operationId);
  await withMemoryJournalDir(workspacesDir, slug, true, async (dir) => {
    await chmod(dir, 0o700);
    const temp = join(dir, `.${name}.${crypto.randomUUID()}.tmp`);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(
        temp,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      await handle.writeFile(JSON.stringify(entry), 'utf8');
      await handle.close();
      handle = undefined;
      await rename(temp, join(dir, name));
    } finally {
      await handle?.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
    }
  });
}

export async function deleteMemoryJournal(
  workspacesDir: string,
  slug: string,
  operationId: string,
): Promise<void> {
  const name = journalName(operationId);
  try {
    await withMemoryJournalDir(workspacesDir, slug, false, async (dir) => {
      try {
        await unlink(join(dir, name));
      } catch (error) {
        if (!hasErrorCode(error, 'ENOENT')) throw error;
      }
    });
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error;
  }
}

export async function discardJournalQuietly(
  workspacesDir: string,
  slug: string,
  operationId: string,
  logger?: MemoryWriteLogger,
): Promise<void> {
  try {
    await deleteMemoryJournal(workspacesDir, slug, operationId);
  } catch (error) {
    logger?.warn({ err: error }, 'failed to remove memory write journal');
  }
}

export async function currentFileHashes(
  workspacesDir: string,
  slug: string,
  entry: MemoryJournalEntry,
): Promise<Map<string, string | null>> {
  const entries = await Promise.all(
    entry.files.map(
      async (file) =>
        [
          file.name,
          bufferSha256(await readMemoryFileBytes(workspacesDir, slug, file.name)),
        ] as const,
    ),
  );
  return new Map(entries);
}

export async function restoreJournalFiles(
  workspacesDir: string,
  slug: string,
  entry: MemoryJournalEntry,
): Promise<void> {
  for (const file of entry.files) {
    const bytes = file.beforeBase64 === null ? null : Buffer.from(file.beforeBase64, 'base64');
    if (bytes === null) await deleteMemoryFile(workspacesDir, slug, file.name);
    else await restoreMemoryFile(workspacesDir, slug, file.name, bytes);
  }
  const restored = await currentFileHashes(workspacesDir, slug, entry);
  for (const file of entry.files) {
    if ((restored.get(file.name) ?? null) !== file.beforeSha256) {
      throw new Error('memory write journal restore did not restore the baseline bytes');
    }
  }
}

export async function commitWithMemoryJournal<R>(options: {
  workspacesDir: string;
  slug: string;
  operation: MemoryJournalEntry['operation'];
  operationId: string;
  businessId: string;
  target: AgentMemoryTarget;
  ordered: string[];
  after: MemoryContentSnapshot;
  logger?: MemoryWriteLogger;
  commit: () => Promise<R>;
}): Promise<R> {
  const { workspacesDir, slug, operation, operationId, target, ordered, after, logger } = options;
  const entry: MemoryJournalEntry = {
    operation,
    operationId,
    businessId: options.businessId,
    target,
    files: await Promise.all(
      ordered.map(async (name) => {
        const beforeBytes = await readMemoryFileBytes(workspacesDir, slug, name);
        const afterBytes = contentBytes(fileContent(target, after, name));
        return {
          name,
          beforeSha256: bufferSha256(beforeBytes),
          afterSha256: bufferSha256(afterBytes),
          beforeBase64: beforeBytes?.toString('base64') ?? null,
        };
      }),
    ),
  };
  await writeMemoryJournal(workspacesDir, slug, entry);
  try {
    for (const name of ordered) {
      const content = fileContent(target, after, name);
      if (content === null) await deleteMemoryFile(workspacesDir, slug, name);
      else await writeMemoryFile(workspacesDir, slug, name, content);
    }
    const result = await options.commit();
    await discardJournalQuietly(workspacesDir, slug, operationId, logger);
    return result;
  } catch (error) {
    try {
      await restoreJournalFiles(workspacesDir, slug, entry);
      await discardJournalQuietly(workspacesDir, slug, operationId, logger);
    } catch (restoreError) {
      throw new AggregateError(
        [error, restoreError],
        'memory write failed and the original files could not be restored; journal kept',
      );
    }
    throw error;
  }
}
