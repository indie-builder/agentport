import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Logger } from '@agentport/core/logger';
import type { Database, DatabaseClient, schema } from '@agentport/db';
import * as S from '@agentport/shared';

import {
  captureNativeMemorySnapshots,
  recordNativeMemoryChanges,
  snapshotAgentMemoryDir,
} from '../src/memory/native-memory-ledger.js';

type MemoryChangeInsert = typeof schema.memoryChanges.$inferInsert;

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function makeTempWorkspacesDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'native-memory-ledger-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeAgentFile(root: string, slug: string, rel: string, content: string | Buffer): void {
  const fullPath = join(root, slug, 'agent-memory', rel);
  mkdirSync(join(fullPath, '..'), { recursive: true });
  writeFileSync(fullPath, content);
}

function makeRecordingLogger(): { logger: Logger; warnings: Array<{ obj: unknown; msg: string }> } {
  const warnings: Array<{ obj: unknown; msg: string }> = [];
  const noop = () => undefined;
  const logger = {
    level: 'silent',
    info: noop,
    debug: noop,
    trace: noop,
    error: noop,
    fatal: noop,
    warn: (obj: unknown, msg: string) => {
      warnings.push({ obj, msg });
    },
    child: () => logger,
  };
  return { logger: logger as unknown as Logger, warnings };
}

function makeFakeDb(opts?: {
  onInsert?: (row: MemoryChangeInsert) => void;
  recentRows?: () => Array<Pick<MemoryChangeInsert, 'target' | 'before' | 'after'>>;
}): {
  db: Database;
  inserted: MemoryChangeInsert[];
} {
  const inserted: MemoryChangeInsert[] = [];
  const db = {
    select: (_cols: unknown) => ({
      from: (_table: unknown) => ({
        where: (_cond: unknown) => ({
          orderBy: async () => opts?.recentRows?.() ?? [],
        }),
      }),
    }),
    insert: (_table: unknown) => ({
      values: (row: MemoryChangeInsert) => ({
        returning: async () => {
          opts?.onInsert?.(row);
          inserted.push(row);
          return [{ ...row, createdAt: new Date() }];
        },
      }),
    }),
  };
  return { db: db as unknown as Database, inserted };
}

function makeFakeAdvisoryClient(): {
  client: DatabaseClient;
  lockEvents: Array<{ action: 'lock' | 'unlock'; key: string }>;
} {
  const lockEvents: Array<{ action: 'lock' | 'unlock'; key: string }> = [];
  const held = new Map<string, Array<() => void>>();

  const acquire = async (key: string): Promise<void> => {
    const waiters = held.get(key);
    if (!waiters) {
      held.set(key, []);
      lockEvents.push({ action: 'lock', key });
      return;
    }
    await new Promise<void>((resolve) => waiters.push(resolve));
    lockEvents.push({ action: 'lock', key });
  };

  const releaseLock = (key: string): void => {
    lockEvents.push({ action: 'unlock', key });
    const waiters = held.get(key);
    const next = waiters?.shift();
    if (next) next();
    else held.delete(key);
  };

  const client = {
    reserve: async () => ({
      unsafe: async (text: string, values?: string[]) => {
        if (text.includes('current_setting')) return [{ s: '0', l: '0' }];
        if (text.includes('pg_advisory_lock')) {
          await acquire(values?.[0] ?? '');
          return [];
        }
        if (text.includes('pg_advisory_unlock')) {
          releaseLock(values?.[0] ?? '');
          return [{ unlocked: true }];
        }
        return [];
      },
      release: async () => undefined,
      close: async () => undefined,
    }),
  };

  return { client: client as unknown as DatabaseClient, lockEvents };
}

describe('snapshotAgentMemoryDir', () => {
  test('reads flat and nested markdown files up to 4 subdirectories and skips deeper files', async () => {
    const root = makeTempWorkspacesDir();
    writeAgentFile(root, 'alpha', 'MEMORY.md', '# Index\n');
    writeAgentFile(root, 'alpha', 'topics/deploy.md', 'deploy notes');
    writeAgentFile(root, 'alpha', 'a/b/c/d/level4.md', 'depth 4 ok');
    writeAgentFile(root, 'alpha', 'a/b/c/d/e/level5.md', 'depth 5 too deep');

    const snap = await snapshotAgentMemoryDir(root, 'alpha');

    expect([...snap.files.entries()].sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ['a/b/c/d/level4.md', 'depth 4 ok'],
      ['MEMORY.md', '# Index\n'],
      ['topics/deploy.md', 'deploy notes'],
    ]);
    expect(snap.skipped.size).toBe(0);
  });

  test('skips dot-files, temp files, invalid names, oversized files, and symlinks', async () => {
    const root = makeTempWorkspacesDir();
    const outsideDir = makeTempWorkspacesDir();
    writeFileSync(join(outsideDir, 'secret.md'), 'outside secret');
    const outsideSubdir = join(outsideDir, 'linked-dir');
    mkdirSync(outsideSubdir, { recursive: true });
    writeFileSync(join(outsideSubdir, 'nested.md'), 'outside nested');

    writeAgentFile(root, 'alpha', 'MEMORY.md', '# Valid\n');
    writeAgentFile(root, 'alpha', '.DS_Store', 'junk');
    writeAgentFile(root, 'alpha', '.hidden.md', 'hidden');
    writeAgentFile(root, 'alpha', '.memory.1234.tmp', 'tmp');
    writeAgentFile(root, 'alpha', 'topics/.hidden-topic.md', 'hidden nested');
    writeAgentFile(root, 'alpha', 'bad name.md', 'space in name');
    writeAgentFile(root, 'alpha', 'notes.txt', 'not markdown');
    writeAgentFile(root, 'alpha', 'oversized.md', Buffer.alloc(S.MEMORY_FILE_MAX_BYTES + 1, 'a'));

    const memDir = join(root, 'alpha', 'agent-memory');
    symlinkSync(join(outsideDir, 'secret.md'), join(memDir, 'linked-file.md'));
    symlinkSync(outsideSubdir, join(memDir, 'linked-subdir'));

    const snap = await snapshotAgentMemoryDir(root, 'alpha');
    expect([...snap.files.entries()]).toEqual([['MEMORY.md', '# Valid\n']]);
    expect([...snap.skipped].sort()).toEqual(['linked-file.md', 'oversized.md']);
  });

  test('records unreadable valid markdown file in skipped without failing remaining files', async () => {
    const root = makeTempWorkspacesDir();
    writeAgentFile(root, 'alpha', 'MEMORY.md', '# Valid\n');
    writeAgentFile(root, 'alpha', 'unreadable.md', 'secret');
    const unreadablePath = join(root, 'alpha', 'agent-memory', 'unreadable.md');
    chmodSync(unreadablePath, 0o000);
    cleanups.push(() => chmodSync(unreadablePath, 0o600));

    const snap = await snapshotAgentMemoryDir(root, 'alpha');
    expect([...snap.files.entries()]).toEqual([['MEMORY.md', '# Valid\n']]);
    expect([...snap.skipped]).toEqual(['unreadable.md']);
  });

  test('returns empty snapshot when agent-memory is missing, symlinked, or slug is invalid', async () => {
    const root = makeTempWorkspacesDir();
    const outsideDir = makeTempWorkspacesDir();
    writeFileSync(join(outsideDir, 'MEMORY.md'), 'symlinked root');

    expect((await snapshotAgentMemoryDir(root, 'missing-agent')).files.size).toBe(0);
    expect((await snapshotAgentMemoryDir(root, '../escape')).files.size).toBe(0);

    mkdirSync(join(root, 'symlink-mem'), { recursive: true });
    symlinkSync(outsideDir, join(root, 'symlink-mem', 'agent-memory'));
    expect((await snapshotAgentMemoryDir(root, 'symlink-mem')).files.size).toBe(0);

    symlinkSync(outsideDir, join(root, 'symlink-agent'));
    expect((await snapshotAgentMemoryDir(root, 'symlink-agent')).files.size).toBe(0);
  });
});

describe('captureNativeMemorySnapshots & recordNativeMemoryChanges', () => {
  test('records added topic before modified MEMORY.md while preserving beforeIndex on topic change', async () => {
    const root = makeTempWorkspacesDir();
    const initialIndex = '# Index\n- old note\n';
    const updatedIndex = '# Index\n- old note\n- [topics/deploy.md](topics/deploy.md)\n';
    writeAgentFile(root, 'alpha', 'MEMORY.md', initialIndex);

    const targets = [{ agentId: 'agt_root', slug: 'alpha' }];
    const { logger, warnings } = makeRecordingLogger();
    const beforeCapture = await captureNativeMemorySnapshots(root, targets, logger);

    writeAgentFile(root, 'alpha', 'topics/deploy.md', 'Use blue/green deploy');
    writeAgentFile(root, 'alpha', 'MEMORY.md', updatedIndex);

    const { db, inserted } = makeFakeDb();
    const { client, lockEvents } = makeFakeAdvisoryClient();
    const count = await recordNativeMemoryChanges({
      db,
      client,
      workspacesDir: root,
      businessId: 'biz_1',
      targets,
      beforeCapture,
      logger,
    });

    expect(count).toBe(2);
    expect(warnings).toEqual([]);
    expect(lockEvents).toEqual([
      { action: 'lock', key: 'agent:agt_root' },
      { action: 'unlock', key: 'agent:agt_root' },
    ]);
    expect(inserted).toEqual([
      {
        id: expect.stringMatching(/^mch_/),
        state: 'applied',
        businessId: 'biz_1',
        agentId: 'agt_root',
        target: { kind: 'agent_memory', agentId: 'agt_root', name: 'topics/deploy.md' },
        before: { content: null, globs: null, index: { content: initialIndex } },
        after: { content: 'Use blue/green deploy', globs: null, index: { content: initialIndex } },
        sourceReviewRunId: null,
        reversesChangeId: null,
      },
      {
        id: expect.stringMatching(/^mch_/),
        state: 'applied',
        businessId: 'biz_1',
        agentId: 'agt_root',
        target: { kind: 'agent_memory', agentId: 'agt_root', name: 'MEMORY.md' },
        before: { content: initialIndex, globs: null, index: null },
        after: { content: updatedIndex, globs: null, index: null },
        sourceReviewRunId: null,
        reversesChangeId: null,
      },
    ]);
  });

  test('records modified and deleted files independently for root agent and bound subagent', async () => {
    const root = makeTempWorkspacesDir();
    writeAgentFile(root, 'root-agent', 'MEMORY.md', '# Root\n');
    writeAgentFile(root, 'root-agent', 'obsolete.md', 'remove me');
    writeAgentFile(root, 'sub-agent', 'notes/api.md', 'v1');

    const targets = [
      { agentId: 'agt_root', slug: 'root-agent' },
      { agentId: 'agt_sub', slug: 'sub-agent' },
      { agentId: 'agt_sub', slug: 'sub-agent' },
    ];
    const { logger, warnings } = makeRecordingLogger();
    const beforeCapture = await captureNativeMemorySnapshots(root, targets, logger);

    rmSync(join(root, 'root-agent', 'agent-memory', 'obsolete.md'));
    writeAgentFile(root, 'sub-agent', 'notes/api.md', 'v2');

    const { db, inserted } = makeFakeDb();
    const { client } = makeFakeAdvisoryClient();
    const count = await recordNativeMemoryChanges({
      db,
      client,
      workspacesDir: root,
      businessId: 'biz_2',
      targets,
      beforeCapture,
      logger,
    });

    expect(count).toBe(2);
    expect(warnings).toEqual([]);
    expect(inserted).toEqual([
      {
        id: expect.stringMatching(/^mch_/),
        state: 'applied',
        businessId: 'biz_2',
        agentId: 'agt_root',
        target: { kind: 'agent_memory', agentId: 'agt_root', name: 'obsolete.md' },
        before: { content: 'remove me', globs: null, index: { content: '# Root\n' } },
        after: { content: null, globs: null, index: { content: '# Root\n' } },
        sourceReviewRunId: null,
        reversesChangeId: null,
      },
      {
        id: expect.stringMatching(/^mch_/),
        state: 'applied',
        businessId: 'biz_2',
        agentId: 'agt_sub',
        target: { kind: 'agent_memory', agentId: 'agt_sub', name: 'notes/api.md' },
        before: { content: 'v1', globs: null, index: { content: null } },
        after: { content: 'v2', globs: null, index: { content: null } },
        sourceReviewRunId: null,
        reversesChangeId: null,
      },
    ]);
  });

  test('inserts 0 rows when memory files are unchanged', async () => {
    const root = makeTempWorkspacesDir();
    writeAgentFile(root, 'alpha', 'MEMORY.md', '# Stable\n');
    writeAgentFile(root, 'alpha', 'topics/keep.md', 'unchanged');

    const targets = [{ agentId: 'agt_root', slug: 'alpha' }];
    const { logger, warnings } = makeRecordingLogger();
    const beforeCapture = await captureNativeMemorySnapshots(root, targets, logger);

    const { db, inserted } = makeFakeDb();
    const { client } = makeFakeAdvisoryClient();
    const count = await recordNativeMemoryChanges({
      db,
      client,
      workspacesDir: root,
      businessId: 'biz_1',
      targets,
      beforeCapture,
      logger,
    });

    expect(count).toBe(0);
    expect(inserted).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test('never records a spurious deletion when a file grows beyond MEMORY_FILE_MAX_BYTES during a run', async () => {
    const root = makeTempWorkspacesDir();
    writeAgentFile(root, 'alpha', 'MEMORY.md', '# Index\n');
    writeAgentFile(root, 'alpha', 'growing.md', 'x'.repeat(100));

    const targets = [{ agentId: 'agt_root', slug: 'alpha' }];
    const { logger, warnings } = makeRecordingLogger();
    const beforeCapture = await captureNativeMemorySnapshots(root, targets, logger);

    writeAgentFile(root, 'alpha', 'growing.md', Buffer.alloc(S.MEMORY_FILE_MAX_BYTES + 1, 'x'));

    const after = await snapshotAgentMemoryDir(root, 'alpha');
    expect(after.skipped.has('growing.md')).toBe(true);
    expect(after.files.has('growing.md')).toBe(false);

    const { db, inserted } = makeFakeDb();
    const { client } = makeFakeAdvisoryClient();
    const count = await recordNativeMemoryChanges({
      db,
      client,
      workspacesDir: root,
      businessId: 'biz_1',
      targets,
      beforeCapture,
      logger,
    });

    expect(count).toBe(0);
    expect(inserted).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test('reconciles concurrent native_auto runs under advisory lock without duplicate change rows', async () => {
    const root = makeTempWorkspacesDir();
    writeAgentFile(root, 'alpha', 'MEMORY.md', 'v0');

    const targets = [{ agentId: 'agt_root', slug: 'alpha' }];
    const { logger, warnings } = makeRecordingLogger();
    const beforeRunA = await captureNativeMemorySnapshots(root, targets, logger);
    const beforeRunB = await captureNativeMemorySnapshots(root, targets, logger);

    // Run B writes topics/b.md and MEMORY.md = 'v2', then finishes and records first.
    writeAgentFile(root, 'alpha', 'topics/b.md', 'note from B');
    writeAgentFile(root, 'alpha', 'MEMORY.md', 'v2');

    const committed: MemoryChangeInsert[] = [];
    const { db } = makeFakeDb({
      onInsert: (row) => committed.push(row),
      recentRows: () => committed,
    });
    const { client, lockEvents } = makeFakeAdvisoryClient();

    const countB = await recordNativeMemoryChanges({
      db,
      client,
      workspacesDir: root,
      businessId: 'biz_1',
      targets,
      beforeCapture: beforeRunB,
      logger,
    });

    expect(countB).toBe(2);
    expect(committed.map((r) => r.target)).toEqual([
      { kind: 'agent_memory', agentId: 'agt_root', name: 'topics/b.md' },
      { kind: 'agent_memory', agentId: 'agt_root', name: 'MEMORY.md' },
    ]);

    // Run A writes only its own topic file and finishes after Run B.
    writeAgentFile(root, 'alpha', 'topics/a.md', 'note from A');
    const countA = await recordNativeMemoryChanges({
      db,
      client,
      workspacesDir: root,
      businessId: 'biz_1',
      targets,
      beforeCapture: beforeRunA,
      logger,
    });

    expect(countA).toBe(1);
    expect(warnings).toEqual([]);
    expect(committed).toHaveLength(3);
    expect(committed[2]).toEqual({
      id: expect.stringMatching(/^mch_/),
      state: 'applied',
      businessId: 'biz_1',
      agentId: 'agt_root',
      target: { kind: 'agent_memory', agentId: 'agt_root', name: 'topics/a.md' },
      before: { content: null, globs: null, index: { content: 'v2' } },
      after: { content: 'note from A', globs: null, index: { content: 'v2' } },
      sourceReviewRunId: null,
      reversesChangeId: null,
    });
    expect(lockEvents).toEqual([
      { action: 'lock', key: 'agent:agt_root' },
      { action: 'unlock', key: 'agent:agt_root' },
      { action: 'lock', key: 'agent:agt_root' },
      { action: 'unlock', key: 'agent:agt_root' },
    ]);
  });

  test('isolates pre-run capture failure, logs warning, and skips recording that target while sibling records', async () => {
    const root = makeTempWorkspacesDir();
    writeAgentFile(root, 'unreadable', 'existing.md', 'do not report as newly created');
    writeAgentFile(root, 'sibling', 'MEMORY.md', '# Sibling\n');

    const unreadableMemDir = join(root, 'unreadable', 'agent-memory');
    chmodSync(unreadableMemDir, 0o000);
    cleanups.push(() => chmodSync(unreadableMemDir, 0o700));

    const targets = [
      { agentId: 'agt_unreadable', slug: 'unreadable' },
      { agentId: 'agt_sibling', slug: 'sibling' },
    ];
    const { logger, warnings } = makeRecordingLogger();
    const beforeCapture = await captureNativeMemorySnapshots(root, targets, logger);

    expect(beforeCapture.snapshots.has('agt_unreadable')).toBe(false);
    expect(beforeCapture.snapshots.has('agt_sibling')).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      msg: 'failed to snapshot agent memory before run',
      obj: { agentId: 'agt_unreadable', slug: 'unreadable' },
    });

    // Restore permissions before post-run recording to prove existing files are still not misreported as created.
    chmodSync(unreadableMemDir, 0o700);
    writeAgentFile(root, 'sibling', 'ok.md', 'sibling survived');

    const { db, inserted } = makeFakeDb();
    const { client, lockEvents } = makeFakeAdvisoryClient();
    const count = await recordNativeMemoryChanges({
      db,
      client,
      workspacesDir: root,
      businessId: 'biz_1',
      targets,
      beforeCapture,
      logger,
    });

    expect(count).toBe(1);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.agentId).toBe('agt_sibling');
    expect(inserted[0]?.target).toEqual({ kind: 'agent_memory', agentId: 'agt_sibling', name: 'ok.md' });
    expect(lockEvents).toEqual([
      { action: 'lock', key: 'agent:agt_sibling' },
      { action: 'unlock', key: 'agent:agt_sibling' },
    ]);
  });

  test('logs warning and continues recording sibling targets when one target fails', async () => {
    const root = makeTempWorkspacesDir();
    const targets = [
      { agentId: 'agt_failing', slug: 'failing' },
      { agentId: 'agt_sibling', slug: 'sibling' },
    ];
    const { logger, warnings } = makeRecordingLogger();
    const beforeCapture = await captureNativeMemorySnapshots(root, targets, logger);

    writeAgentFile(root, 'failing', 'fail.md', 'will fail db insert');
    writeAgentFile(root, 'sibling', 'ok.md', 'sibling survived');

    const { db, inserted } = makeFakeDb({
      onInsert: (row) => {
        if (row.agentId === 'agt_failing') throw new Error('db write failed');
      },
    });
    const { client } = makeFakeAdvisoryClient();

    const count = await recordNativeMemoryChanges({
      db,
      client,
      workspacesDir: root,
      businessId: 'biz_1',
      targets,
      beforeCapture,
      logger,
    });

    expect(count).toBe(1);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.agentId).toBe('agt_sibling');
    expect(inserted[0]?.target).toEqual({ kind: 'agent_memory', agentId: 'agt_sibling', name: 'ok.md' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.obj).toMatchObject({ agentId: 'agt_failing', slug: 'failing' });
  });
});
