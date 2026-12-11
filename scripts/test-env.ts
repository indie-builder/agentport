import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const readFile = (p: string) => {
  try {
    return statSync(p).isFile() ? readFileSync(p, 'utf8') : null;
  } catch {
    return null;
  }
};

export function resolveMainCheckoutRoot(worktreeRoot: string): string | null {
  const raw = readFile(join(worktreeRoot, '.git'))
    ?.match(/^gitdir:\s*(.+)$/m)?.[1]
    ?.trim();
  if (!raw) return null;
  const gitdir = resolve(worktreeRoot, raw);
  const cRaw = readFile(join(gitdir, 'commondir'))?.trim();
  const common = cRaw
    ? resolve(gitdir, cRaw)
    : basename(dirname(gitdir)) === 'worktrees'
      ? dirname(dirname(gitdir))
      : null;
  if (!common || basename(common) !== '.git') return null;
  const main = dirname(common);
  return main === resolve(worktreeRoot) ? null : main;
}

export function resolveEnvFile(root: string): string | null {
  for (const dir of [root, resolveMainCheckoutRoot(root)])
    if (dir && existsSync(join(dir, '.env'))) return join(dir, '.env');
  return null;
}

export function loadTestEnv(root: string): string | null {
  const p = resolveEnvFile(root);
  if (p) process.loadEnvFile(p);
  return p;
}
