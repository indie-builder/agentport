import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export function resolveMainCheckoutRoot(worktreeRoot: string): string | null {
  const dotGitPath = join(worktreeRoot, '.git');
  let isDotGitFile = false;
  try {
    isDotGitFile = statSync(dotGitPath).isFile();
  } catch {
    return null;
  }
  if (!isDotGitFile) return null;

  let dotGitContent: string;
  try {
    dotGitContent = readFileSync(dotGitPath, 'utf8');
  } catch {
    return null;
  }

  const match = /^gitdir:\s*(.+)$/m.exec(dotGitContent);
  const rawGitdir = match?.[1]?.trim();
  if (!rawGitdir) return null;

  const gitdir = resolve(worktreeRoot, rawGitdir);
  const commonDirPath = join(gitdir, 'commondir');
  try {
    if (statSync(commonDirPath).isFile()) {
      const rawCommonDir = readFileSync(commonDirPath, 'utf8').trim();
      if (rawCommonDir) {
        const commonGitDir = resolve(gitdir, rawCommonDir);
        if (basename(commonGitDir) !== '.git') return null;
        const mainRoot = dirname(commonGitDir);
        return mainRoot === resolve(worktreeRoot) ? null : mainRoot;
      }
    }
  } catch {
    // commondir 缺失时回落到 .git/worktrees/<name> 结构推导
  }

  const worktreesDir = dirname(gitdir);
  const commonGitDir = dirname(worktreesDir);
  if (basename(worktreesDir) === 'worktrees' && basename(commonGitDir) === '.git') {
    const mainRoot = dirname(commonGitDir);
    return mainRoot === resolve(worktreeRoot) ? null : mainRoot;
  }

  return null;
}

export function resolveEnvFile(root: string): string | null {
  const localEnv = join(root, '.env');
  if (existsSync(localEnv)) return localEnv;

  const mainRoot = resolveMainCheckoutRoot(root);
  if (!mainRoot) return null;

  const mainEnv = join(mainRoot, '.env');
  return existsSync(mainEnv) ? mainEnv : null;
}

export function loadTestEnv(root: string): string | null {
  const envPath = resolveEnvFile(root);
  if (!envPath) return null;
  process.loadEnvFile(envPath);
  return envPath;
}
