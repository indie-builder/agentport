import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const EXCLUDED_DIRS = ['packages/db/migrations/', 'packages/core/src/generated/', 'scripts/baselines/'];
const EXCLUDED_FILES = [
  'packages/web/src/routeTree.gen.ts',
  'packages/web/src/lib/cn-tables.ts',
  'scripts/check-ratchets.mjs',
];
const EXTS = ['.ts', '.tsx', '.js', '.mjs'];
const WALK_IGNORE = new Set(['node_modules', '.git', 'dist', '.claude', '.agents']);
const PROD_SRC_RE = /^packages\/[^/]+\/src\//;
const SUPPRESSION_RE = /@ts-(?:ignore|nocheck|expect-error)\b|\b(?:eslint-disable|biome-ignore|oxlint-disable)\b/;
const DOUBLE_CAST_RE =
  /\bas(?:\s|\(|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*(?:\r\n?|\n|\u2028|\u2029))+unknown(?:\s|\)|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*(?:\r\n?|\n|\u2028|\u2029))+as\b/;

let babelParsePromise;
const getBabelParse = () => (babelParsePromise ??= import('@babel/parser').then((m) => m.parse));

function parseArgs(argv) {
  let root = process.cwd();
  let baselineRel = 'scripts/baselines/suppressions.json';
  let tighten = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tighten') tighten = true;
    else if (arg === '--root' || arg.startsWith('--root=')) {
      const val = arg === '--root' ? argv[++i] : arg.slice('--root='.length);
      if (!val) throw new Error('--root requires a directory path');
      root = resolve(val);
    } else if (arg === '--baseline' || arg.startsWith('--baseline=')) {
      const val = arg === '--baseline' ? argv[++i] : arg.slice('--baseline='.length);
      if (!val) throw new Error('--baseline requires a file path');
      baselineRel = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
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
  let rawFiles;
  if (existsSync(join(root, '.git'))) {
    const run = Bun.spawnSync(
      ['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.ts', '*.tsx', '*.js', '*.mjs'],
      { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    );
    if (!run.success) {
      console.error(run.stderr?.toString('utf8').trim() || `git ls-files failed (exit ${run.exitCode})`);
      process.exit(run.exitCode || 1);
    }
    rawFiles = run.stdout.toString('utf8').split('\0').filter(Boolean);
  } else {
    rawFiles = walkFiles(root);
  }
  return rawFiles
    .map((f) => f.replaceAll('\\', '/'))
    .filter(
      (f) => !EXCLUDED_DIRS.some((d) => f.startsWith(d)) && !EXCLUDED_FILES.includes(f) && existsSync(join(root, f)),
    )
    .sort();
}

function collectDoubleCasts(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectDoubleCasts(item, out);
    return;
  }
  if (
    node.type === 'TSAsExpression' &&
    node.expression?.type === 'TSAsExpression' &&
    node.expression.typeAnnotation?.type === 'TSUnknownKeyword' &&
    node.loc
  ) {
    out.push(node.loc.start.line);
  }
  for (const [k, v] of Object.entries(node)) {
    if (k !== 'loc' && k !== 'tokens' && k !== 'comments' && v && typeof v === 'object') {
      collectDoubleCasts(v, out);
    }
  }
}

async function inspectFile(file, src, checkDoubleCast) {
  const plugins = file.endsWith('.tsx')
    ? ['typescript', 'jsx', 'decorators-legacy']
    : ['typescript', 'decorators-legacy'];
  const parse = await getBabelParse();
  const ast = parse(src, { sourceType: 'unambiguous', errorRecovery: true, plugins });
  const problems = [];
  const suppressionLines = [];
  for (const c of ast.comments ?? []) {
    const startLine = c.loc?.start.line ?? 1;
    for (const [offset, lineText] of c.value.split('\n').entries()) {
      const line = startLine + offset;
      const forbidden = lineText.match(
        /(@ts-ignore\b|@ts-nocheck\b|\beslint-disable(?:-(?:next-)?line)?\b|\bbiome-ignore(?:-all)?\b)/,
      );
      if (forbidden) {
        problems.push(
          `[suppression-forbidden] ${file}:${line}: 禁止使用 ${forbidden[1]}，请修复根因或使用带说明的 @ts-expect-error / oxlint-disable-next-line`,
        );
      }
      const oxlint = lineText.match(/\b(oxlint-disable(?:-next-line|-line)?)\b(.*)$/);
      if (oxlint) {
        suppressionLines.push(line);
        if (!/(?:--|:)\s*\S/.test(oxlint[2]))
          problems.push(`[suppression-reason] ${file}:${line}: ${oxlint[1]} 必须附带具体原因说明`);
      }
      const tsExpect = lineText.match(/(@ts-expect-error)\b(.*)$/);
      if (tsExpect) {
        suppressionLines.push(line);
        if (tsExpect[2].replace(/^[\s:-]+/, '').replace(/\s+/g, '').length < 4) {
          problems.push(`[suppression-reason] ${file}:${line}: @ts-expect-error 必须附带具体原因说明`);
        }
      }
    }
  }
  const castLines = [];
  if (checkDoubleCast) collectDoubleCasts(ast.program, castLines);
  return { problems, suppressionLines, castLines };
}

const sortRecord = (rec) =>
  Object.fromEntries(
    Object.keys(rec)
      .sort()
      .map((k) => [k, rec[k]]),
  );

const { root, baselinePath, tighten } = parseArgs(process.argv.slice(2));
const baselineExists = existsSync(baselinePath);
const raw = baselineExists ? JSON.parse(await Bun.file(baselinePath).text()) : { suppressions: {}, doubleCasts: {} };
if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
  console.error(`[ratchets] invalid baseline format: ${baselinePath}`);
  process.exit(1);
}
const baseSup = raw.suppressions && typeof raw.suppressions === 'object' ? raw.suppressions : {};
const baseCast = raw.doubleCasts && typeof raw.doubleCasts === 'object' ? raw.doubleCasts : {};
const nextSup = { ...baseSup };
const nextCast = { ...baseCast };
let tightened = false;

const files = listFiles(root);
const checkedSet = new Set(files);
const problems = [];
const supByFile = new Map();
const castByFile = new Map();

const results = await Promise.all(
  files.map(async (file) => {
    const src = await Bun.file(join(root, file)).text();
    const needSup = SUPPRESSION_RE.test(src);
    const needCast = PROD_SRC_RE.test(file) && DOUBLE_CAST_RE.test(src);
    if (!needSup && !needCast) {
      return { problems: [], suppressionLines: [], castLines: [] };
    }
    return inspectFile(file, src, needCast);
  }),
);
for (const [i, file] of files.entries()) {
  const { problems: fp, suppressionLines, castLines } = results[i];
  problems.push(...fp);
  if (suppressionLines.length) supByFile.set(file, suppressionLines);
  if (castLines.length) castByFile.set(file, castLines);
}

function checkBucket(tag, currentMap, baseline, next, label, fixHint, extraZombie) {
  const improved = [];
  for (const [file, lines] of currentMap) {
    const allowed = baseline[file] ?? 0;
    if (lines.length > allowed) {
      problems.push(
        `[${tag}] ${file}: 发现 ${lines.length} 处${label}，超过基线允许的 ${allowed} 处（行号: ${lines.join(', ')}），${fixHint}`,
      );
    } else if (lines.length < allowed) {
      if (tighten) {
        next[file] = lines.length;
        tightened = true;
      } else {
        improved.push(file);
      }
    }
  }
  for (const file of Object.keys(baseline)) {
    const count = currentMap.get(file)?.length ?? 0;
    if (!checkedSet.has(file) || extraZombie?.(file) || count === 0) {
      if (tighten) {
        delete next[file];
        tightened = true;
      } else {
        const reason = !checkedSet.has(file) ? '基线中的文件已不存在' : `${label}已归零`;
        problems.push(`[${tag}] ${file}: ${reason}，请运行 bun run ratchet:tighten 清理僵尸条目`);
      }
    }
  }
  return improved;
}

const improvedSup = checkBucket(
  'suppression-ratchet',
  supByFile,
  baseSup,
  nextSup,
  '抑制注释',
  '请修复根因而非新增抑制',
);
const improvedCast = checkBucket(
  'double-cast-ratchet',
  castByFile,
  baseCast,
  nextCast,
  'as unknown as',
  '请改用类型收窄或 schema 校验',
  (f) => !PROD_SRC_RE.test(f),
);

if (tighten && tightened && (baselineExists || Object.keys(nextSup).length > 0 || Object.keys(nextCast).length > 0)) {
  await Bun.write(
    baselinePath,
    `${JSON.stringify({ suppressions: sortRecord(nextSup), doubleCasts: sortRecord(nextCast) }, null, 2)}\n`,
  );
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(
  tighten
    ? `ratchets tighten OK (${files.length} files checked${tightened ? ', baseline updated' : ''})`
    : `ratchets OK (${files.length} files checked)`,
);
if (!tighten && (improvedSup.length || improvedCast.length)) {
  console.log(
    `tip: ${improvedSup.length} 个文件抑制注释与 ${improvedCast.length} 个文件双断言已下降，可运行 bun run ratchet:tighten 锁定收益`,
  );
}
