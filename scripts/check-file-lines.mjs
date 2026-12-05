import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const HARD_LIMIT = 3000;
const DEFAULT_SRC_LIMIT = 800;
const DEFAULT_TEST_LIMIT = 1500;
const TEST_RE = /(?:^|\/)(?:test|tests)\/|\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/;
const EXCLUDED_DIRS = [
  'packages/db/migrations/meta/',
  'packages/core/src/generated/',
  'scripts/baselines/',
];
const EXCLUDED_FILES = ['packages/web/src/routeTree.gen.ts', 'packages/web/src/lib/cn-tables.ts'];
const EXTS = ['.ts', '.tsx', '.js', '.mjs', '.json'];
const WALK_IGNORE = new Set(['node_modules', '.git', 'dist', '.claude', '.agents']);

function parseArgs(argv) {
  let root = process.cwd();
  let baselineRel = 'scripts/baselines/file-lines.json';
  let tighten = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--tighten') tighten = true;
    else if (a === '--root' || a.startsWith('--root=')) {
      const v = a === '--root' ? argv[++i] : a.slice(7);
      if (!v) throw new Error('--root requires a directory path');
      root = resolve(v);
    } else if (a === '--baseline' || a.startsWith('--baseline=')) {
      const v = a === '--baseline' ? argv[++i] : a.slice(11);
      if (!v) throw new Error('--baseline requires a file path');
      baselineRel = v;
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return { root, baselinePath: resolve(root, baselineRel), tighten };
}

function walkFiles(dir, prefix = '') {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (WALK_IGNORE.has(name)) continue;
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...walkFiles(full, rel));
    else if (EXTS.some((ext) => name.endsWith(ext))) out.push(rel);
  }
  return out;
}

function listFiles(root) {
  let raw;
  if (existsSync(join(root, '.git'))) {
    const run = Bun.spawnSync(
      [
        'git',
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
        '--',
        '*.ts',
        '*.tsx',
        '*.js',
        '*.mjs',
        '*.json',
      ],
      { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    );
    if (!run.success) {
      console.error(
        run.stderr?.toString('utf8').trim() || `git ls-files failed (exit ${run.exitCode})`,
      );
      process.exit(run.exitCode || 1);
    }
    raw = run.stdout.toString('utf8').split('\0').filter(Boolean);
  } else raw = walkFiles(root);
  return raw
    .map((f) => f.replaceAll('\\', '/'))
    .filter(
      (f) =>
        !EXCLUDED_DIRS.some((d) => f.startsWith(d)) &&
        !EXCLUDED_FILES.includes(f) &&
        existsSync(join(root, f)),
    )
    .sort();
}

const { root, baselinePath, tighten } = parseArgs(process.argv.slice(2));
const baselineExists = existsSync(baselinePath);
const baseline = baselineExists ? JSON.parse(await Bun.file(baselinePath).text()) : {};
if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
  console.error(`[file-lines] invalid baseline format: ${baselinePath}`);
  process.exit(1);
}
const next = { ...baseline };
let tightened = false;
const files = listFiles(root);
const checked = new Set(files);
const problems = [];
const improved = [];

for (const file of files) {
  const text = await Bun.file(join(root, file)).text();
  const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  if (lines > HARD_LIMIT) {
    problems.push(
      `[file-lines] ${file}: ${lines} 行，超过 ${HARD_LIMIT} 行硬上限，请按领域/业务边界重构`,
    );
    continue;
  }
  if (file.endsWith('.json')) continue;
  const defLimit = TEST_RE.test(file) ? DEFAULT_TEST_LIMIT : DEFAULT_SRC_LIMIT;
  const baseLimit = baseline[file];
  if (baseLimit !== undefined) {
    if (lines > baseLimit)
      problems.push(
        `[file-lines] ${file}: ${lines} 行，超过棘轮基线 ${baseLimit} 行（默认上限 ${defLimit} 行）`,
      );
    else if (lines <= defLimit) {
      if (tighten) {
        delete next[file];
        tightened = true;
      } else
        problems.push(
          `[file-lines] ${file}: 已降至 ${lines} 行（<= 默认上限 ${defLimit} 行），请运行 bun run ratchet:tighten 从基线移除`,
        );
    } else if (lines < baseLimit) {
      if (tighten) {
        next[file] = lines;
        tightened = true;
      } else improved.push(file);
    }
  } else if (lines > defLimit) {
    problems.push(
      `[file-lines] ${file}: ${lines} 行，超过默认上限 ${defLimit} 行，请按领域/业务边界拆分`,
    );
  }
}

for (const file of Object.keys(baseline)) {
  if (!checked.has(file)) {
    if (tighten) {
      delete next[file];
      tightened = true;
    } else
      problems.push(
        `[file-lines] ${file}: 基线中的文件已不存在，请运行 bun run ratchet:tighten 清理僵尸条目`,
      );
  }
}

if (tighten && tightened && (baselineExists || Object.keys(next).length > 0)) {
  const sorted = Object.fromEntries(
    Object.keys(next)
      .sort()
      .map((k) => [k, next[k]]),
  );
  await Bun.write(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(
  tighten
    ? `file lines tighten OK (${files.length} files checked${tightened ? ', baseline updated' : ''})`
    : `file lines OK (${files.length} files checked)`,
);
if (!tighten && improved.length)
  console.log(`tip: ${improved.length} 个文件行数已下降，可运行 bun run ratchet:tighten 锁定收益`);
