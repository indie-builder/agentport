import { join } from 'node:path';
import { listRepoFiles, parseRatchetArgs, readBaselineJson, sortRecord } from './lib/git-files.mjs';

const HARD_LIMIT = 3000;
const DEFAULT_SRC_LIMIT = 800;
const DEFAULT_TEST_LIMIT = 1500;
const TEST_FILE_RE = /(?:^|\/)(?:test|tests)\/|\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/;
const EXCLUDED_DIRS = [
  'packages/db/migrations/meta/',
  'packages/core/src/generated/',
  'scripts/baselines/',
];
const EXCLUDED_FILES = ['packages/web/src/routeTree.gen.ts', 'packages/web/src/lib/cn-tables.ts'];
const EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.json'];

const { root, baselinePath, tighten } = parseRatchetArgs(
  process.argv.slice(2),
  'scripts/baselines/file-lines.json',
);
const { exists: baselineExists, data: baseline } = await readBaselineJson(
  baselinePath,
  {},
  'file-lines',
);
const nextBaseline = { ...baseline };
let tightened = false;

const files = listRepoFiles(root, {
  extensions: EXTENSIONS,
  excludedDirs: EXCLUDED_DIRS,
  excludedFiles: EXCLUDED_FILES,
});
const checkedSet = new Set(files);
const problems = [];
const improved = [];

for (const file of files) {
  const text = await Bun.file(join(root, file)).text();
  const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  const baselineLimit = baseline[file];

  if (lines > HARD_LIMIT) {
    problems.push(
      `[file-lines] ${file}: ${lines} 行，超过 ${HARD_LIMIT} 行硬上限，请按领域/业务边界重构`,
    );
    continue;
  }
  if (file.endsWith('.json')) continue;

  const defaultLimit = TEST_FILE_RE.test(file) ? DEFAULT_TEST_LIMIT : DEFAULT_SRC_LIMIT;
  if (baselineLimit !== undefined) {
    if (lines > baselineLimit) {
      problems.push(
        `[file-lines] ${file}: ${lines} 行，超过棘轮基线 ${baselineLimit} 行（默认上限 ${defaultLimit} 行），请拆分重构而非继续膨胀`,
      );
    } else if (lines <= defaultLimit) {
      if (tighten) {
        delete nextBaseline[file];
        tightened = true;
      } else {
        problems.push(
          `[file-lines] ${file}: 已降至 ${lines} 行（<= 默认上限 ${defaultLimit} 行），请运行 bun run ratchet:tighten 从基线移除`,
        );
      }
    } else if (lines < baselineLimit) {
      if (tighten) {
        nextBaseline[file] = lines;
        tightened = true;
      } else {
        improved.push(file);
      }
    }
  } else if (lines > defaultLimit) {
    problems.push(
      `[file-lines] ${file}: ${lines} 行，超过默认上限 ${defaultLimit} 行，请按领域/业务边界拆分`,
    );
  }
}

for (const file of Object.keys(baseline)) {
  if (checkedSet.has(file)) continue;
  if (tighten) {
    delete nextBaseline[file];
    tightened = true;
  } else {
    problems.push(
      `[file-lines] ${file}: 基线中的文件已不存在，请运行 bun run ratchet:tighten 清理僵尸条目`,
    );
  }
}

if (tighten && tightened && (baselineExists || Object.keys(nextBaseline).length > 0)) {
  await Bun.write(baselinePath, `${JSON.stringify(sortRecord(nextBaseline), null, 2)}\n`);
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
if (!tighten && improved.length > 0) {
  console.log(`tip: ${improved.length} 个文件行数已下降，可运行 bun run ratchet:tighten 锁定收益`);
}
