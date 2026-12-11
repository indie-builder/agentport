import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const WALK_SKIP = /(?:^|\/)(?:node_modules|\.git|dist|\.claude|\.agents)\//;
const GIT_LS = 'git ls-files -z --cached --others --exclude-standard --'.split(' ');
const die = (msg, code = 1) => (console.error(msg), process.exit(code));

export function parseRatchetArgs(argv, defaultBaseline) {
  let [root, baselineRel, tighten] = [process.cwd(), defaultBaseline, false];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--tighten') tighten = true;
    else if (/^--(?:root|baseline)(?:=|$)/.test(a)) {
      const isRoot = a.startsWith('--root');
      const v = a === (isRoot ? '--root' : '--baseline') ? argv[++i] : a.slice(isRoot ? 7 : 11);
      if (!v) throw new Error(isRoot ? '--root requires a directory path' : '--baseline requires a file path');
      if (isRoot) root = resolve(v);
      else baselineRel = v;
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return { root, baselinePath: resolve(root, baselineRel), tighten };
}

export function listRepoFiles(root, exts, exclDirs, exclFiles) {
  let raw;
  if (existsSync(join(root, '.git'))) {
    const args = [...GIT_LS, ...exts.map((e) => `*${e}`)];
    const run = Bun.spawnSync(args, { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    if (!run.success)
      die(run.stderr?.toString('utf8').trim() || `git ls-files failed (exit ${run.exitCode})`, run.exitCode || 1);
    raw = run.stdout.toString('utf8').split('\0').filter(Boolean);
  } else {
    const pat = `**/*.{${exts.map((e) => e.slice(1)).join(',')}}`;
    raw = [...new Bun.Glob(pat).scanSync({ cwd: root, onlyFiles: true })].filter((f) => !WALK_SKIP.test(f));
  }
  const ok = (f) => !exclDirs.some((d) => f.startsWith(d)) && !exclFiles.includes(f) && existsSync(join(root, f));
  return raw
    .map((f) => f.replaceAll('\\', '/'))
    .filter(ok)
    .sort();
}

export async function loadBaseline(path, tag, fallback) {
  const exists = existsSync(path);
  const data = exists ? JSON.parse(await Bun.file(path).text()) : fallback;
  if (!data || typeof data !== 'object' || Array.isArray(data)) die(`[${tag}] invalid baseline format: ${path}`);
  return { exists, data };
}

export const sortRec = (r) => Object.fromEntries(Object.entries(r).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

export async function finishRatchet(name, count, problems, opt) {
  const { tighten, tightened, path, write, payload, tip } = opt;
  if (tighten && tightened && write) await Bun.write(path, `${JSON.stringify(payload, null, 2)}\n`);
  if (problems.length) die(problems.join('\n'));
  const sfx = tighten && tightened ? ', baseline updated' : '';
  console.log(`${name}${tighten ? ' tighten' : ''} OK (${count} files checked${sfx})`);
  if (!tighten && tip) console.log(tip);
}
