import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { collectTestFiles, partitionShards } from './test-backend-sharded.js';

const tempRoots: string[] = [];

const makeTempRepo = (files: readonly string[]): string => {
  const dir = mkdtempSync(join(tmpdir(), 'test-backend-sharded-'));
  tempRoots.push(dir);
  for (const rel of files) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, '// test\n');
  }
  return dir;
};

afterAll(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('collectTestFiles', () => {
  test('ignores dist/ compiled test files as well as web, scripts, and fixtures', () => {
    const root = makeTempRepo([
      'packages/core/src/a.test.ts',
      'packages/core/test/b.test.ts',
      'packages/core/dist/a.test.js',
      'packages/db/dist/test/b.spec.js',
      'packages/api/test/c.spec.ts',
      'packages/web/test/web.test.ts',
      'scripts/ci-planner.test.ts',
      'tests/fixtures/helper.test.ts',
      'packages/core/src/not-a-test.ts',
    ]);

    expect(collectTestFiles(root)).toEqual([
      'packages/api/test/c.spec.ts',
      'packages/core/src/a.test.ts',
      'packages/core/test/b.test.ts',
    ]);
  });
});

describe('partitionShards', () => {
  test('spreads untimed files evenly across shards instead of piling into one shard', () => {
    const files = Array.from({ length: 14 }, (_, index) =>
      index < 2
        ? `packages/api/test/timed-${index}.test.ts`
        : `packages/api/test/untimed-${String(index).padStart(2, '0')}.test.ts`,
    );
    const timings = {
      'packages/api/test/timed-0.test.ts': 4_000,
      'packages/api/test/timed-1.test.ts': 2_000,
    };

    const shards = partitionShards(files, timings, 4);
    const counts = shards.map((shard) => shard.files.length);

    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
    expect(shards.every((shard) => shard.load > 0)).toBe(true);
    const assigned = shards.flatMap((shard) => shard.files);
    expect(assigned).toHaveLength(files.length);
    expect(new Set(assigned)).toEqual(new Set(files));
  });

  test('breaks equal-load ties by fewest assigned files when all timings are missing or zero', () => {
    const files = Array.from({ length: 12 }, (_, i) => `packages/core/test/f-${i}.test.ts`);

    const missingTimingsShards = partitionShards(files, { 'unrelated.test.ts': 100 }, 4);
    expect(missingTimingsShards.map((shard) => shard.files.length)).toEqual([3, 3, 3, 3]);
    expect(missingTimingsShards.every((shard) => shard.load === 3 * 500)).toBe(true);

    const zeroTimings = Object.fromEntries(files.map((file) => [file, 0]));
    const zeroTimingsShards = partitionShards(files, zeroTimings, 4);
    expect(zeroTimingsShards.map((shard) => shard.files.length)).toEqual([3, 3, 3, 3]);
    expect(zeroTimingsShards.every((shard) => shard.load === 3 * 1_000)).toBe(true);
  });

  test('assigns every file once without duplicates in both LPT and round-robin modes', () => {
    const files = [
      'packages/a.test.ts',
      'packages/b.test.ts',
      'packages/c.test.ts',
      'packages/d.test.ts',
      'packages/e.test.ts',
      'packages/f.test.ts',
      'packages/g.test.ts',
    ];

    const roundRobin = partitionShards(files, {}, 3);
    const rrAssigned = roundRobin.flatMap((shard) => shard.files);
    expect(rrAssigned).toHaveLength(files.length);
    expect(new Set(rrAssigned)).toEqual(new Set(files));
    expect(roundRobin.map((shard) => shard.files.length)).toEqual([3, 2, 2]);

    const lpt = partitionShards(
      files,
      { 'packages/a.test.ts': 5_000, 'packages/b.test.ts': 3_000, 'packages/c.test.ts': 1_500 },
      3,
    );
    const lptAssigned = lpt.flatMap((shard) => shard.files);
    expect(lptAssigned).toHaveLength(files.length);
    expect(new Set(lptAssigned)).toEqual(new Set(files));
  });
});
