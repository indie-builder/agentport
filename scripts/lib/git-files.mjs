import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const WALK_IGNORE = new Set(['node_modules', '.git', 'dist', '.claude', '.agents']);

export function parseRatchetArgs(argv, defaultBaselineRel) {
  let root = process.cwd();
  let baselineRel = defaultBaselineRel;
  let tighten = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tighten') {
      tighten = true;
    } else if (arg === '--root' || arg === '--baseline') {
      const val = argv[++i];
      if (!val)
        throw new Error(`${arg} requires a ${arg === '--root' ? 'directory' : 'file'} path`);
      if (arg === '--root') root = resolve(val);
      else baselineRel = val;
    } else if (arg.startsWith('--root=')) {
      root = resolve(arg.slice('--root='.length));
    } else if (arg.startsWith('--baseline=')) {
      baselineRel = arg.slice('--baseline='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { root, baselinePath: resolve(root, baselineRel), tighten };
}

function walkFiles(dir, extensions, prefix = '') {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (WALK_IGNORE.has(name)) continue;
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...walkFiles(full, extensions, rel));
    else if (extensions.some((ext) => name.endsWith(ext))) out.push(rel);
  }
  return out;
}

export function listRepoFiles(root, { extensions, excludedDirs, excludedFiles }) {
  let rawFiles;
  if (existsSync(join(root, '.git'))) {
    const globs = extensions.map((ext) => `*${ext}`);
    const run = Bun.spawnSync(
      ['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...globs],
      { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    );
    if (!run.success) {
      const reason = run.signalCode ? `signal ${run.signalCode}` : `exit ${run.exitCode}`;
      console.error(run.stderr?.toString('utf8').trim() || `git ls-files failed (${reason})`);
      process.exit(run.exitCode || 1);
    }
    rawFiles = run.stdout.toString('utf8').split('\0').filter(Boolean);
  } else {
    rawFiles = walkFiles(root, extensions);
  }
  return rawFiles
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => !excludedDirs.some((dir) => file.startsWith(dir)))
    .filter((file) => !excludedFiles.includes(file))
    .filter((file) => existsSync(join(root, file)))
    .sort();
}

export function sortRecord(record) {
  const sorted = {};
  for (const key of Object.keys(record).sort()) sorted[key] = record[key];
  return sorted;
}

export async function readBaselineJson(baselinePath, fallback, tag) {
  const exists = existsSync(baselinePath);
  const raw = exists ? JSON.parse(await Bun.file(baselinePath).text()) : fallback;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    console.error(`[${tag}] invalid baseline format: ${baselinePath}`);
    process.exit(1);
  }
  return { exists, data: raw };
}
