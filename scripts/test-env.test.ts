import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { loadTestEnv, resolveEnvFile, resolveMainCheckoutRoot } from './test-env.js';

const tempRoots: string[] = [];
const envBackup = new Map<string, string | undefined>();

const createTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'agentport-test-env-'));
  tempRoots.push(dir);
  return dir;
};

const rememberEnv = (...keys: string[]) => {
  for (const key of keys) {
    if (!envBackup.has(key)) {
      envBackup.set(key, process.env[key]);
    }
  }
};

const readEnv = (key: string): string | undefined => process.env[key];

afterEach(() => {
  for (const [key, value] of envBackup) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  envBackup.clear();

  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('test-env', () => {
  test('prefers local .env when present in current directory', () => {
    const base = createTempDir();
    const mainRoot = join(base, 'main');
    const worktreeRoot = join(base, 'wt1');
    const gitdir = join(mainRoot, '.git', 'worktrees', 'wt1');

    mkdirSync(gitdir, { recursive: true });
    mkdirSync(worktreeRoot, { recursive: true });
    writeFileSync(join(gitdir, 'commondir'), '../..\n');
    writeFileSync(join(worktreeRoot, '.git'), `gitdir: ${gitdir}\n`);
    writeFileSync(join(mainRoot, '.env'), 'TEST_ENV_LOCAL_PREF=from_main\n');
    writeFileSync(join(worktreeRoot, '.env'), 'TEST_ENV_LOCAL_PREF=from_worktree\n');

    rememberEnv('TEST_ENV_LOCAL_PREF');
    delete process.env.TEST_ENV_LOCAL_PREF;

    expect(resolveEnvFile(worktreeRoot)).toBe(join(worktreeRoot, '.env'));
    expect(loadTestEnv(worktreeRoot)).toBe(join(worktreeRoot, '.env'));
    expect(readEnv('TEST_ENV_LOCAL_PREF')).toBe('from_worktree');
  });

  test('falls back to main checkout .env in a git worktree via commondir', () => {
    const base = createTempDir();
    const mainRoot = join(base, 'main');
    const worktreeRoot = join(base, 'worktrees', 'wt1');
    const gitdir = join(mainRoot, '.git', 'worktrees', 'wt1');

    mkdirSync(gitdir, { recursive: true });
    mkdirSync(worktreeRoot, { recursive: true });
    writeFileSync(join(gitdir, 'commondir'), '../..\n');
    writeFileSync(join(worktreeRoot, '.git'), `gitdir: ${gitdir}\n`);
    writeFileSync(join(mainRoot, '.env'), 'TEST_ENV_FALLBACK_KEY=from_main_checkout\n');

    rememberEnv('TEST_ENV_FALLBACK_KEY');
    delete process.env.TEST_ENV_FALLBACK_KEY;

    expect(resolveMainCheckoutRoot(worktreeRoot)).toBe(mainRoot);
    expect(resolveEnvFile(worktreeRoot)).toBe(join(mainRoot, '.env'));
    expect(loadTestEnv(worktreeRoot)).toBe(join(mainRoot, '.env'));
    expect(readEnv('TEST_ENV_FALLBACK_KEY')).toBe('from_main_checkout');
  });

  test('supports relative gitdir and fallback without commondir', () => {
    const base = createTempDir();
    const mainRoot = join(base, 'main');
    const worktreeRoot = join(base, 'wt2');
    const gitdir = join(mainRoot, '.git', 'worktrees', 'wt2');

    mkdirSync(gitdir, { recursive: true });
    mkdirSync(worktreeRoot, { recursive: true });
    writeFileSync(join(worktreeRoot, '.git'), `gitdir: ${relative(worktreeRoot, gitdir)}\n`);
    writeFileSync(join(mainRoot, '.env'), 'TEST_ENV_RELATIVE=ok\n');

    expect(resolveMainCheckoutRoot(worktreeRoot)).toBe(mainRoot);
    expect(resolveEnvFile(worktreeRoot)).toBe(join(mainRoot, '.env'));
  });

  test('returns null when commondir points to a bare repository instead of .git', () => {
    const base = createTempDir();
    const bareRepo = join(base, 'agentport.git');
    const worktreeRoot = join(base, 'wt-bare');
    const gitdir = join(bareRepo, 'worktrees', 'wt-bare');

    mkdirSync(gitdir, { recursive: true });
    mkdirSync(worktreeRoot, { recursive: true });
    writeFileSync(join(gitdir, 'commondir'), '../..\n');
    writeFileSync(join(worktreeRoot, '.git'), `gitdir: ${gitdir}\n`);
    writeFileSync(join(base, '.env'), 'SHOULD_NOT_LOAD=1\n');

    expect(resolveMainCheckoutRoot(worktreeRoot)).toBeNull();
    expect(resolveEnvFile(worktreeRoot)).toBeNull();
  });

  test('returns null when .git is a directory and local .env is missing', () => {
    const repoRoot = createTempDir();
    mkdirSync(join(repoRoot, '.git'), { recursive: true });

    expect(resolveMainCheckoutRoot(repoRoot)).toBeNull();
    expect(resolveEnvFile(repoRoot)).toBeNull();
    expect(loadTestEnv(repoRoot)).toBeNull();
  });

  test('does not overwrite already-set process.env keys such as DATABASE_URL', () => {
    const root = createTempDir();
    writeFileSync(
      join(root, '.env'),
      'DATABASE_URL=postgres://from-dotenv@127.0.0.1:5432/other\nTEST_ENV_UNSET_KEY=loaded\n',
    );

    rememberEnv('DATABASE_URL', 'TEST_ENV_UNSET_KEY');
    process.env.DATABASE_URL = 'postgres://explicit@127.0.0.1:5432/explicit_db';
    delete process.env.TEST_ENV_UNSET_KEY;

    expect(loadTestEnv(root)).toBe(join(root, '.env'));
    expect(readEnv('DATABASE_URL')).toBe('postgres://explicit@127.0.0.1:5432/explicit_db');
    expect(readEnv('TEST_ENV_UNSET_KEY')).toBe('loaded');
  });
});
