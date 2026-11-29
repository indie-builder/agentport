import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import {
  collectTestFiles,
  filterTestFiles,
  isBackupTestFile,
  isDockerTestFile,
  loadTimings,
  parseShardedArgs,
  partitionShards,
} from './test-backend-sharded.js';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SCRIPT_PATH = join(import.meta.dir, 'test-backend-sharded.ts');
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

const createEmptyTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'test-backend-sharded-'));
  tempRoots.push(dir);
  return dir;
};

const createTempWorktree = (opts: {
  localTimingsRaw?: string;
  mainTimingsRaw?: string;
  useRelativeGitdir?: boolean;
}): { mainRoot: string; worktreeRoot: string } => {
  const base = createEmptyTempDir();
  const mainRoot = join(base, 'main');
  const worktreeRoot = join(base, 'worktrees', 'wt1');
  const gitdir = join(mainRoot, '.git', 'worktrees', 'wt1');

  mkdirSync(gitdir, { recursive: true });
  mkdirSync(worktreeRoot, { recursive: true });
  writeFileSync(join(gitdir, 'commondir'), '../..\n');
  const gitdirTarget = opts.useRelativeGitdir ? relative(worktreeRoot, gitdir) : gitdir;
  writeFileSync(join(worktreeRoot, '.git'), `gitdir: ${gitdirTarget}\n`);

  if (opts.mainTimingsRaw !== undefined) {
    mkdirSync(join(mainRoot, 'tmp'), { recursive: true });
    writeFileSync(join(mainRoot, 'tmp', 'ci-test-timings.json'), opts.mainTimingsRaw);
  }
  if (opts.localTimingsRaw !== undefined) {
    mkdirSync(join(worktreeRoot, 'tmp'), { recursive: true });
    writeFileSync(join(worktreeRoot, 'tmp', 'ci-test-timings.json'), opts.localTimingsRaw);
  }

  return { mainRoot, worktreeRoot };
};

const runCli = (
  args: string[],
  env: Record<string, string | undefined> = {},
): { exitCode: number | null; stdout: string; stderr: string } => {
  const result = Bun.spawnSync([process.execPath, SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: result.exitCode,
    stdout: Buffer.from(result.stdout).toString('utf8'),
    stderr: Buffer.from(result.stderr).toString('utf8'),
  };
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

const DOCKER_FILES = [
  'packages/worker/test/runtime-environment-build-docker.test.ts',
  'packages/worker/test/runtime-environment-lifecycle-docker.test.ts',
  'packages/worker/test/runtime-environment-verify-docker.test.ts',
  'packages/worker/test/session-cleanup-docker.test.ts',
  'packages/worker/test/session-sandbox-docker-lifecycle.test.ts',
  'packages/worker/test/session-sandbox-docker-reuse.test.ts',
  'packages/worker/test/session-sandbox-sdk-bash-parent.test.ts',
  'packages/worker/test/session-sandbox-sdk-lifecycle-recycle.test.ts',
  'packages/worker/test/session-sandbox-sdk-lifecycle-reuse.test.ts',
  'packages/worker/test/session-sandbox-sdk-memory-boundary.test.ts',
  'packages/worker/test/session-sandbox-sdk-subagent-bash.test.ts',
] as const;

const BACKUP_FILES = [
  'packages/worker/test/backup-script-backup.test.ts',
  'packages/worker/test/backup-script-restore-basics.test.ts',
  'packages/worker/test/backup-script-restore-failures.test.ts',
] as const;

const FAST_FILES = [
  'packages/api/test/agents.test.ts',
  'packages/core/test/agent-md.test.ts',
  'packages/db/test/runs.test.ts',
  'packages/sandbox/test/runner.test.ts',
  'packages/shared/test/memory.test.ts',
  'packages/worker/test/docker-provider.test.ts',
  'packages/worker/test/cancel.test.ts',
  'tests/support/dataset-ownership.test.ts',
] as const;

const SAMPLE_CORPUS = [...FAST_FILES, ...DOCKER_FILES, ...BACKUP_FILES];

describe('tier predicates', () => {
  test('isDockerTestFile matches all 11 real Docker/SDK container tests and skips docker-provider.test.ts', () => {
    for (const file of DOCKER_FILES) {
      expect(isDockerTestFile(file)).toBe(true);
      expect(isBackupTestFile(file)).toBe(false);
    }
    expect(isDockerTestFile('packages/worker/test/docker-provider.test.ts')).toBe(false);
    expect(isDockerTestFile('packages/api/test/agents.test.ts')).toBe(false);
    expect(isDockerTestFile('packages/worker/test/backup-script-backup.test.ts')).toBe(false);
  });

  test('isBackupTestFile matches the 3 worker backup-script tests only', () => {
    for (const file of BACKUP_FILES) {
      expect(isBackupTestFile(file)).toBe(true);
      expect(isDockerTestFile(file)).toBe(false);
    }
    expect(isBackupTestFile('packages/api/test/backup-script-fake.test.ts')).toBe(false);
    expect(isBackupTestFile('packages/worker/test/cancel.test.ts')).toBe(false);
  });
});

describe('parseShardedArgs', () => {
  test('parses defaults and supported flags in both equals and space forms', () => {
    expect(parseShardedArgs([])).toEqual({
      autoBuild: false,
      packages: [],
      excludeDocker: false,
      excludeBackup: false,
      onlyDocker: false,
      onlyBackup: false,
      shards: undefined,
    });

    expect(
      parseShardedArgs([
        '--auto-build',
        '--packages=api,db',
        '--packages',
        'tests,db',
        '--exclude-docker',
        '--exclude-backup',
        '--shards=4',
      ]),
    ).toEqual({
      autoBuild: true,
      packages: ['api', 'db', 'tests'],
      excludeDocker: true,
      excludeBackup: true,
      onlyDocker: false,
      onlyBackup: false,
      shards: 4,
    });

    expect(parseShardedArgs(['--only-docker', '--only-backup', '--shards', '2'])).toEqual({
      autoBuild: false,
      packages: [],
      excludeDocker: false,
      excludeBackup: false,
      onlyDocker: true,
      onlyBackup: true,
      shards: 2,
    });
  });

  test('rejects mutually exclusive flags, invalid values, and unknown flags', () => {
    expect(() => parseShardedArgs(['--exclude-docker', '--only-docker'])).toThrow(
      /exclude-docker.*only-docker/,
    );
    expect(() => parseShardedArgs(['--exclude-backup', '--only-backup'])).toThrow(
      /exclude-backup.*only-backup/,
    );
    expect(() => parseShardedArgs(['--unknown-flag'])).toThrow(/Unknown argument/);
    expect(() => parseShardedArgs(['--packages='])).toThrow(/Invalid --packages/);
    expect(() => parseShardedArgs(['--packages', 'api,,db'])).toThrow(/Invalid --packages/);
    expect(() => parseShardedArgs(['--packages', '--auto-build'])).toThrow(/Missing value/);
    expect(() => parseShardedArgs(['--packages=../escape'])).toThrow(/Invalid package name/);
    expect(() => parseShardedArgs(['--packages=web'])).toThrow(/Invalid backend package.*"web"/);
    expect(() => parseShardedArgs(['--packages', 'api,web'])).toThrow(
      /Invalid backend package.*"web"/,
    );
    expect(() => parseShardedArgs(['--shards=0'])).toThrow(/Invalid --shards/);
    expect(() => parseShardedArgs(['--shards=-2'])).toThrow(/Invalid --shards/);
    expect(() => parseShardedArgs(['--shards', '1.5'])).toThrow(/Invalid --shards/);
    expect(() => parseShardedArgs(['--shards'])).toThrow(/Missing value/);
  });
});

describe('filterTestFiles', () => {
  test('supports unfiltered, excludeDocker, excludeBackup, and combined exclusions', () => {
    expect(filterTestFiles(SAMPLE_CORPUS, {})).toEqual(SAMPLE_CORPUS);

    const noDocker = filterTestFiles(SAMPLE_CORPUS, { excludeDocker: true });
    expect(noDocker).toEqual([...FAST_FILES, ...BACKUP_FILES]);
    expect(noDocker).toContain('packages/worker/test/docker-provider.test.ts');

    const noBackup = filterTestFiles(SAMPLE_CORPUS, { excludeBackup: true });
    expect(noBackup).toEqual([...FAST_FILES, ...DOCKER_FILES]);

    const fastOnly = filterTestFiles(SAMPLE_CORPUS, {
      excludeDocker: true,
      excludeBackup: true,
    });
    expect(fastOnly).toEqual([...FAST_FILES]);
  });

  test('supports onlyDocker, onlyBackup, and their union', () => {
    expect(filterTestFiles(SAMPLE_CORPUS, { onlyDocker: true })).toEqual([...DOCKER_FILES]);
    expect(filterTestFiles(SAMPLE_CORPUS, { onlyBackup: true })).toEqual([...BACKUP_FILES]);
    expect(filterTestFiles(SAMPLE_CORPUS, { onlyDocker: true, onlyBackup: true })).toEqual([
      ...DOCKER_FILES,
      ...BACKUP_FILES,
    ]);
  });

  test('supports package filtering including tests/ and union with onlyDocker/onlyBackup', () => {
    expect(filterTestFiles(SAMPLE_CORPUS, { packages: ['api', 'db'] })).toEqual([
      'packages/api/test/agents.test.ts',
      'packages/db/test/runs.test.ts',
    ]);

    expect(filterTestFiles(SAMPLE_CORPUS, { packages: ['tests'] })).toEqual([
      'tests/support/dataset-ownership.test.ts',
    ]);

    expect(
      filterTestFiles(SAMPLE_CORPUS, {
        packages: ['worker'],
        excludeDocker: true,
        excludeBackup: true,
      }),
    ).toEqual([
      'packages/worker/test/docker-provider.test.ts',
      'packages/worker/test/cancel.test.ts',
    ]);

    expect(
      filterTestFiles(SAMPLE_CORPUS, {
        packages: ['api'],
        onlyDocker: true,
      }),
    ).toEqual(['packages/api/test/agents.test.ts', ...DOCKER_FILES]);

    expect(
      filterTestFiles(SAMPLE_CORPUS, {
        packages: ['api'],
        onlyDocker: true,
        onlyBackup: true,
      }),
    ).toEqual(['packages/api/test/agents.test.ts', ...DOCKER_FILES, ...BACKUP_FILES]);

    expect(
      filterTestFiles(SAMPLE_CORPUS, {
        packages: ['api'],
        onlyDocker: true,
        excludeBackup: true,
      }),
    ).toEqual(['packages/api/test/agents.test.ts', ...DOCKER_FILES]);

    expect(filterTestFiles(SAMPLE_CORPUS, { packages: ['contract'] })).toEqual([]);
  });

  test('throws on contradictory options passed directly', () => {
    expect(() =>
      filterTestFiles(SAMPLE_CORPUS, { excludeDocker: true, onlyDocker: true }),
    ).toThrow();
    expect(() =>
      filterTestFiles(SAMPLE_CORPUS, { excludeBackup: true, onlyBackup: true }),
    ).toThrow();
  });
});

describe('loadTimings', () => {
  test('prefers local tmp/ci-test-timings.json over main checkout timings', () => {
    const { worktreeRoot } = createTempWorktree({
      localTimingsRaw: JSON.stringify({ 'packages/core/test/a.test.ts': 1234 }),
      mainTimingsRaw: JSON.stringify({ 'packages/core/test/a.test.ts': 9999 }),
    });

    expect(loadTimings(worktreeRoot)).toEqual({
      timings: { 'packages/core/test/a.test.ts': 1234 },
      source: 'local',
    });
  });

  test('falls back read-only to main checkout timings in a git worktree', () => {
    const mainRaw = JSON.stringify({ 'packages/core/test/a.test.ts': 2500 });
    const { mainRoot, worktreeRoot } = createTempWorktree({
      mainTimingsRaw: mainRaw,
      useRelativeGitdir: true,
    });

    expect(loadTimings(worktreeRoot)).toEqual({
      timings: { 'packages/core/test/a.test.ts': 2500 },
      source: 'main',
    });
    expect(readFileSync(join(mainRoot, 'tmp', 'ci-test-timings.json'), 'utf8')).toBe(mainRaw);
  });

  test('returns none when timings are missing, empty, or corrupt JSON', () => {
    const emptyDir = createEmptyTempDir();
    expect(loadTimings(emptyDir)).toEqual({ timings: {}, source: 'none' });

    const { worktreeRoot: corruptMain } = createTempWorktree({
      mainTimingsRaw: '{not valid json',
    });
    expect(loadTimings(corruptMain)).toEqual({ timings: {}, source: 'none' });

    const { worktreeRoot: emptyObj } = createTempWorktree({
      mainTimingsRaw: '{}',
    });
    expect(loadTimings(emptyObj)).toEqual({ timings: {}, source: 'none' });

    const { worktreeRoot: mixedValues } = createTempWorktree({
      localTimingsRaw: JSON.stringify({
        'packages/a.test.ts': 800,
        'packages/bad.test.ts': 'nope',
        'packages/neg.test.ts': -5,
      }),
    });
    expect(loadTimings(mixedValues)).toEqual({
      timings: { 'packages/a.test.ts': 800 },
      source: 'local',
    });
  });
});

describe('test-backend-sharded CLI boundaries', () => {
  test('exits 0 cleanly when filter matches 0 files (e.g. packages=contract)', () => {
    const res = runCli(['--packages=contract'], { AGENTPORT_DIST_FRESH_CHECKED: '1' });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('test shards: 0 matching backend test files; skipping');
  });

  test('exits 1 on invalid flags or unknown package name', () => {
    const conflict = runCli(['--exclude-docker', '--only-docker']);
    expect(conflict.exitCode).toBe(1);
    expect(conflict.stderr).toContain('Cannot combine');

    const unknownFlag = runCli(['--bogus-flag']);
    expect(unknownFlag.exitCode).toBe(1);
    expect(unknownFlag.stderr).toContain('Unknown argument');

    const unknownPkg = runCli(['--packages=nonexistent_pkg'], {
      AGENTPORT_DIST_FRESH_CHECKED: '1',
    });
    expect(unknownPkg.exitCode).toBe(1);
    expect(unknownPkg.stderr).toContain('unknown package "nonexistent_pkg"');

    const webPkg = runCli(['--packages=web'], {
      AGENTPORT_DIST_FRESH_CHECKED: '1',
    });
    expect(webPkg.exitCode).toBe(1);
    expect(webPkg.stderr).toContain('Invalid backend package in --packages: "web"');
  });
});
