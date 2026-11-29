#!/usr/bin/env bun
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const root = resolve(dirname(Bun.fileURLToPath(import.meta.url)), '..');
const skipTests = process.argv.includes('--no-tests');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const runStatus = (run) => (run.signalCode ? `signal ${run.signalCode}` : `exit ${run.exitCode}`);
const results = [];
const check = (label, detail, ok) => results.push({ label, ok, detail });

function installedPackage(name) {
  for (const base of ['packages/web', 'packages/core', '.']) {
    try {
      return readJson(resolve(root, base, 'node_modules', name, 'package.json'));
    } catch {}
  }
  return null;
}

function satisfiesRange(version, range) {
  const m = /^>=\s*([\d.]+)\s+<\s*([\d.]+)$/.exec((range ?? '').trim());
  if (!m || !version) return false;
  const [a, b, c] = version.split('.').map(Number);
  const [x, y, z] = m[1].split('.').map(Number);
  const [mx, my] = m[2].split('.').map(Number);
  return (a > x || (a === x && (b > y || (b === y && c >= z)))) && (a < mx || (a === mx && b < my));
}

function spawnChecked(cmd) {
  try {
    return {
      run: Bun.spawnSync(cmd, { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }),
      err: null,
    };
  } catch (error) {
    return { run: null, err: error instanceof Error ? error.message : String(error) };
  }
}

const tscRes = spawnChecked([
  'node',
  resolve(root, 'node_modules/typescript/bin/tsc'),
  '-b',
  'packages/shared',
  'packages/core',
  '--dry',
]);
if (tscRes.err || !tscRes.run?.success) {
  const detail =
    tscRes.err ||
    [tscRes.run?.stdout?.toString('utf8'), tscRes.run?.stderr?.toString('utf8')]
      .map((s) => s?.trim())
      .filter(Boolean)
      .join('\n');
  console.error(
    `FAIL  shared/core 构建检查执行失败：${detail || runStatus(tscRes.run)}\n先运行 bun run build，再重跑 bun run openui:check。`,
  );
  process.exit(1);
}
if (tscRes.run.stdout.toString('utf8').includes('would build')) {
  console.error(
    'FAIL  shared/core 构建产物过期；后续校验会读旧 dist。\n先运行 bun run build，再重跑 bun run openui:check。',
  );
  process.exit(1);
}
check('shared/core 构建产物是当前源码', '最新', true);

const committed = readJson(resolve(root, 'packages/core/src/generated/openui.spec.json'));
let regenerated = null;
const scratch = mkdtempSync(join(tmpdir(), 'openui-check-'));
try {
  const gen = spawnChecked([
    'node',
    resolve(root, 'node_modules/@openuidev/cli/dist/index.js'),
    'generate',
    resolve(root, 'packages/web/src/openui/library.tsx'),
    '--spec',
    '--out',
    join(scratch, 'spec.json'),
    '--no-telemetry',
  ]);
  if (gen.err || !gen.run?.success) {
    check(
      '现场重生成 spec',
      `官方 CLI 生成失败：${gen.err || gen.run?.stderr?.toString('utf8').trim() || gen.run?.stdout?.toString('utf8').trim() || runStatus(gen.run)}`,
      false,
    );
  } else regenerated = readJson(join(scratch, 'spec.json'));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

if (regenerated) {
  const drift = [
    ...(!same(Object.keys(regenerated.components), Object.keys(committed.components))
      ? ['组件集合或顺序']
      : []),
    ...Object.entries(regenerated.components)
      .filter(([n, c]) => !same(c, committed.components[n]))
      .map(([n]) => n),
    ...['componentGroups', 'schema', 'promptOptions'].filter(
      (k) => !same(regenerated[k], committed[k]),
    ),
  ];
  check(
    '提交的 spec 与当前库重生成结果一致',
    !drift.length
      ? `${Object.keys(committed.components).length} 个组件`
      : `差异：${drift.join(', ')}；运行 bun run openui:spec`,
    !drift.length,
  );
}

const official = await import(
  Bun.pathToFileURL(resolve(root, 'node_modules/@openuidev/react-ui/dist/genui-lib/index.mjs')).href
);
const officialLib = official.openuiChatLibrary;
const officialSpec = officialLib.toSpec();
const offNames = Object.keys(officialSpec.components);
const locNames = Object.keys(committed.components);
check(
  '组件名与注册顺序与官方 chat 库一致',
  !same(offNames, locNames)
    ? `官方 ${offNames.length} 个 / 本地 ${locNames.length} 个`
    : `${locNames.length} 个`,
  same(offNames, locNames),
);

const sigDrift = offNames.filter(
  (n) => !same(officialSpec.components[n]?.signature, committed.components[n]?.signature),
);
check(
  '组件签名与官方一致',
  !sigDrift.length ? '全部一致' : `漂移：${sigDrift.join(', ')}`,
  !sigDrift.length,
);

const descDrift = offNames.filter(
  (n) => officialSpec.components[n]?.description !== committed.components[n]?.description,
);
check(
  '组件描述与官方一致',
  !descDrift.length ? '全部一致' : `漂移：${descDrift.join(', ')}`,
  !descDrift.length,
);

check(
  '官方 12 个组件分组原样保留',
  same(officialSpec.componentGroups, committed.componentGroups)
    ? `${committed.componentGroups.length} 个分组`
    : '分组不一致；官方调整分组后需同步 meta.ts',
  same(officialSpec.componentGroups, committed.componentGroups),
);
check(
  'JSON Schema（default/min/record 值类型/refine）与官方一致',
  same(officialLib.toJSONSchema(), committed.schema)
    ? '一致'
    : 'schema 不一致：shared/definitions.ts 与官方 Zod 已漂移',
  same(officialLib.toJSONSchema(), committed.schema),
);

const promptOk =
  same(official.openuiChatPromptOptions.examples, committed.promptOptions?.examples) &&
  same(official.openuiChatPromptOptions.additionalRules, committed.promptOptions?.additionalRules);
check(
  '提示词示例与 40 条规则与官方一致',
  promptOk ? '原样保留' : '示例或规则被改动；平台追加项应走 extraRules',
  promptOk,
);

if (skipTests) {
  check('Zod/reactive 行为契约测试', '已跳过（--no-tests）', true);
} else {
  const testRes = spawnChecked([
    process.execPath,
    resolve(root, 'scripts/test-backend.ts'),
    'packages/core/test/workspace-and-security.test.ts',
  ]);
  if (!testRes.err && testRes.run?.success) check('Zod/reactive 行为契约测试', '1 个文件', true);
  else {
    const failed = (testRes.run?.stdout?.toString('utf8') ?? '')
      .split('\n')
      .filter((l) => l.includes('FAIL') || l.includes('AssertionError'))
      .slice(0, 6)
      .join(' | ');
    check(
      'Zod/reactive 行为契约测试',
      `未通过：${testRes.err || failed || testRes.run?.stderr?.toString('utf8').trim() || runStatus(testRes.run)}`,
      false,
    );
  }
}

const reactUi = installedPackage('@openuidev/react-ui');
const reactLang = installedPackage('@openuidev/react-lang');
const langCore = installedPackage('@openuidev/lang-core');
const peerRange = reactUi?.peerDependencies?.['@openuidev/react-lang'];
check(
  'react-ui 的 peer 范围覆盖实装 react-lang',
  `react-ui ${reactUi?.version ?? '缺失'} 要求 ${peerRange ?? '未声明'}，实装 ${reactLang?.version ?? '缺失'}`,
  Boolean(peerRange && satisfiesRange(reactLang?.version, peerRange)),
);
check(
  'lang-core 与 react-lang 同版本（运行时对）',
  `lang-core ${langCore?.version ?? '缺失'} / react-lang ${reactLang?.version ?? '缺失'}`,
  Boolean(langCore && reactLang && langCore.version === reactLang.version),
);

let failed = 0;
for (const item of results) {
  if (!item.ok) failed += 1;
  console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.label}  —  ${item.detail}`);
}
if (failed > 0) {
  console.log(`\n${failed} 项未通过：按 docs/OPENUI-UPGRADE.md 处理。`);
  process.exit(1);
}
console.log('\nspec、官方元数据与兼容范围一致。');
