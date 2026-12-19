import { constants as C } from 'node:fs';
import * as F from 'node:fs/promises';
import { join } from 'node:path';

import type { Logger } from '@agentport/core/logger';
import { type Database, type DatabaseClient, repo } from '@agentport/db';
import * as S from '@agentport/shared';

export type NativeMemoryTarget = {
  agentId: string;
  slug: string;
};

export type AgentMemoryDirSnapshot = {
  files: Map<string, string>;
  skipped: Set<string>;
};

export type NativeMemoryCapture = {
  capturedAt: Date;
  snapshots: Map<string, AgentMemoryDirSnapshot>;
};

const R_F = C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK;
const D_F = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;

const isExpectedSkipError = (err: unknown): boolean =>
  S.hasErrorCode(err, 'ENOENT') || S.hasErrorCode(err, 'ELOOP') || S.hasErrorCode(err, 'ENOTDIR');

const noSkip = <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((err) => (isExpectedSkipError(err) ? null : Promise.reject(err)));

async function dirPath(h: F.FileHandle): Promise<string> {
  if (process.platform === 'linux') return `/proc/self/fd/${h.fd}`;
  if (process.platform === 'darwin') {
    const { dev, ino } = await h.stat();
    return `/.vol/${dev}/${ino}`;
  }
  throw new Error('Secure memory directory handles are unsupported on this platform');
}

async function openChildDir(parent: F.FileHandle, name: string): Promise<F.FileHandle | null> {
  const target = join(await dirPath(parent), name);
  const info = await noSkip(F.lstat(target));
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return null;
  return noSkip(F.open(target, D_F));
}

async function readBoundedUtf8(filePath: string): Promise<string | null> {
  try {
    const h = await F.open(filePath, R_F);
    try {
      const info = await h.stat();
      const lim = S.MEMORY_FILE_MAX_BYTES;
      if (!info.isFile() || info.size > lim) return null;
      const buf = Buffer.alloc(lim + 1);
      let sz = 0;
      while (sz < buf.length) {
        const { bytesRead } = await h.read(buf, sz, buf.length - sz, sz);
        if (!bytesRead) break;
        sz += bytesRead;
      }
      if (sz > lim) return null;
      return buf.subarray(0, sz).toString('utf8');
    } finally {
      await h.close().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

function dedupeTargets(targets: readonly NativeMemoryTarget[]): NativeMemoryTarget[] {
  const seen = new Set<string>();
  const unique: NativeMemoryTarget[] = [];
  for (const target of targets) {
    if (seen.has(target.agentId)) continue;
    seen.add(target.agentId);
    unique.push(target);
  }
  return unique;
}

/**
 * Snapshot all valid Markdown files under `<workspacesDir>/<slug>/agent-memory/`
 * without following symlinks at any segment.
 */
export async function snapshotAgentMemoryDir(workspacesDir: string, slug: string): Promise<AgentMemoryDirSnapshot> {
  const files = new Map<string, string>();
  const skipped = new Set<string>();
  if (!S.slugSchema.safeParse(slug).success) return { files, skipped };

  const wsReal = await noSkip(F.realpath(workspacesDir));
  if (!wsReal) return { files, skipped };
  const wsHandle = await noSkip(F.open(wsReal, D_F));
  if (!wsHandle) return { files, skipped };

  try {
    const slugHandle = await openChildDir(wsHandle, slug);
    if (!slugHandle) return { files, skipped };
    try {
      const memHandle = await openChildDir(slugHandle, 'agent-memory');
      if (!memHandle) return { files, skipped };
      try {
        const walk = async (handle: F.FileHandle, prefix: string, depth: number): Promise<void> => {
          const dir = await dirPath(handle);
          for (const name of await F.readdir(dir)) {
            if (name.startsWith('.')) continue;
            const entryPath = join(dir, name);
            const info = await noSkip(F.lstat(entryPath));
            if (!info) continue;
            const rel = prefix ? `${prefix}/${name}` : name;
            if (info.isSymbolicLink()) {
              if (S.isValidMemoryFileName(rel)) skipped.add(rel);
              continue;
            }
            if (info.isDirectory()) {
              if (depth >= S.MEMORY_SUBDIR_MAX_DEPTH || !S.MEMORY_SUBDIR_SEGMENT_PATTERN.test(name)) continue;
              const subHandle = await noSkip(F.open(entryPath, D_F));
              if (!subHandle) continue;
              try {
                await walk(subHandle, rel, depth + 1);
              } finally {
                await subHandle.close().catch(() => undefined);
              }
              continue;
            }
            if (!S.isValidMemoryFileName(rel)) continue;
            if (!info.isFile() || info.size > S.MEMORY_FILE_MAX_BYTES) {
              skipped.add(rel);
              continue;
            }
            const content = await readBoundedUtf8(entryPath);
            if (content === null) {
              skipped.add(rel);
              continue;
            }
            files.set(rel, content);
          }
        };
        await walk(memHandle, '', 0);
      } finally {
        await memHandle.close().catch(() => undefined);
      }
    } finally {
      await slugHandle.close().catch(() => undefined);
    }
  } finally {
    await wsHandle.close().catch(() => undefined);
  }
  return { files, skipped };
}

export async function captureNativeMemorySnapshots(
  workspacesDir: string,
  targets: readonly NativeMemoryTarget[],
  logger: Logger,
): Promise<NativeMemoryCapture> {
  const capturedAt = new Date();
  const snapshots = new Map<string, AgentMemoryDirSnapshot>();
  await Promise.all(
    dedupeTargets(targets).map(async (target) => {
      try {
        snapshots.set(target.agentId, await snapshotAgentMemoryDir(workspacesDir, target.slug));
      } catch (err) {
        logger.warn({ err, agentId: target.agentId, slug: target.slug }, 'failed to snapshot agent memory before run');
      }
    }),
  );
  return { capturedAt, snapshots };
}

export async function recordNativeMemoryChanges(input: {
  db: Database;
  client: DatabaseClient;
  workspacesDir: string;
  businessId: string;
  targets: readonly NativeMemoryTarget[];
  beforeCapture: NativeMemoryCapture;
  logger: Logger;
}): Promise<number> {
  const { db, client, workspacesDir, businessId, targets, beforeCapture, logger } = input;
  let inserted = 0;
  for (const target of dedupeTargets(targets)) {
    const before = beforeCapture.snapshots.get(target.agentId);
    if (!before) continue;
    try {
      const key = repo.locks.memoryTargetLockKey({ kind: 'agent_memory', agentId: target.agentId }, '');
      inserted += await repo.locks.withAdvisoryLock(client, key, async () => {
        const recent = await repo.memory.latestAgentMemoryContentsSince(db, target.agentId, beforeCapture.capturedAt);
        const effectiveBefore = new Map(before.files);
        for (const [name, content] of recent) {
          if (content === null) effectiveBefore.delete(name);
          else effectiveBefore.set(name, content);
        }
        const after = await snapshotAgentMemoryDir(workspacesDir, target.slug);
        const skipped = new Set([...before.skipped, ...after.skipped]);
        const diffs = S.diffAgentMemorySnapshots(effectiveBefore, after.files, skipped);
        let count = 0;
        for (const diff of diffs) {
          await repo.memory.insertChange(db, {
            businessId,
            agentId: target.agentId,
            target: { kind: 'agent_memory', agentId: target.agentId, name: diff.name },
            before: diff.before,
            after: diff.after,
            sourceReviewRunId: null,
            reversesChangeId: null,
          });
          count += 1;
        }
        return count;
      });
    } catch (err) {
      logger.warn({ err, agentId: target.agentId, slug: target.slug }, 'failed to record native memory changes');
    }
  }
  return inserted;
}
