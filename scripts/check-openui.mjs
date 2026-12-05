#!/usr/bin/env bun
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const root = resolve(dirname(Bun.fileURLToPath(import.meta.url)), '..');
const skipTests = process.argv.includes('--no-tests');
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const results = [];
const check = (label, detail, ok) => results.push({ label, ok, detail });

const installedPkg = (name) => {
  for (const base of ['packages/web', 'packages/core', '.']) {
    try {
      return readJson(resolve(root, base, 'node_modules', name, 'package.json'));
    } catch {}
  }
  return null;
};

function satisfiesRange(ver, range) {
  const m = /^>=\s*([\d.]+)\s+<\s*([\d.]+)$/.exec((range ?? '').trim());
  if (!m || !ver) return false;
  const [a, b, c] = ver.split('.').map(Number);
  const [x, y, z] = m[1].split('.').map(Number);
  const [mx, my] = m[2].split('.').map(Number);
  return (a > x || (a === x && (b > y || (b === y && c >= z)))) && (a < mx || (a === mx && b < my));
}

async function runCmd(cmd) {
  const p = Bun.spawn(cmd, { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return {
    ok: code === 0 && p.signalCode == null,
    status: p.signalCode ? `signal ${p.signalCode}` : `exit ${code}`,
    stdout,
    stderr,
  };
}

if (process.env.AGENTPORT_DIST_FRESH_CHECKED === '1') {
  check('shared/core 构建产物是当前源码', '已由本轮 typecheck:backend 校验', true);
} else {
  const tscRun = await runCmd([
    'node',
    resolve(root, 'node_modules/typescript/bin/tsc'),
    '-b',
    'packages/shared',
    'packages/core',
    '--dry',
  ]);
  if (!tscRun.ok || tscRun.stdout.includes('would build')) {
    console.error(
      `FAIL  shared/core 构建产物过期或检查失败：${
        [tscRun.stdout, tscRun.stderr]
          .map((s) => s.trim())
          .filter(Boolean)
          .join('\n') || tscRun.status
      }`,
    );
    console.error('先运行 bun run build，再重跑 bun run openui:check。');
    process.exit(1);
  }
  check('shared/core 构建产物是当前源码', '最新', true);
}

const committed = readJson(resolve(root, 'packages/core/src/generated/openui.spec.json'));
const scratch = mkdtempSync(join(tmpdir(), 'openui-check-'));
const generateSpec = async () => {
  try {
    const out = join(scratch, 'spec.json');
    const r = await runCmd([
      process.execPath,
      resolve(root, 'node_modules/@openuidev/cli/dist/index.js'),
      'generate',
      resolve(root, 'packages/web/src/openui/library.tsx'),
      '--spec',
      '--out',
      out,
      '--no-telemetry',
    ]);
    return r.ok
      ? { ok: true, detail: '', data: readJson(out) }
      : {
          ok: false,
          detail: `官方 CLI 生成失败：${r.stderr.trim() || r.stdout.trim() || r.status}`,
          data: null,
        };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};
const runTests = async () => {
  if (skipTests) return null;
  const r = await runCmd([
    process.execPath,
    resolve(root, 'scripts/test-backend.ts'),
    'packages/core/test/workspace-and-security.test.ts',
  ]);
  if (r.ok) return { ok: true, detail: '1 个文件' };
  const bad = r.stdout
    .split('\n')
    .filter((l) => l.includes('FAIL') || l.includes('AssertionError'))
    .slice(0, 6)
    .join(' | ');
  return { ok: false, detail: `未通过：${bad || r.stderr.trim() || r.status}` };
};

const [genRes, official, testRes] = await Promise.all([
  generateSpec(),
  import(
    Bun.pathToFileURL(resolve(root, 'node_modules/@openuidev/react-ui/dist/genui-lib/index.mjs'))
      .href
  ),
  runTests(),
]);

if (!genRes.ok) check('现场重生成 spec', genRes.detail, false);
else {
  const reg = genRes.data;
  const drift = [
    ...(!same(Object.keys(reg.components), Object.keys(committed.components))
      ? ['组件集合或顺序']
      : []),
    ...Object.entries(reg.components)
      .filter(([n, c]) => !same(c, committed.components[n]))
      .map(([n]) => n),
    ...['componentGroups', 'schema', 'promptOptions'].filter((k) => !same(reg[k], committed[k])),
  ];
  check(
    '提交的 spec 与当前库重生成结果一致',
    drift.length
      ? `差异：${drift.join(', ')}；运行 bun run openui:spec`
      : `${Object.keys(committed.components).length} 个组件`,
    !drift.length,
  );
}

const offLib = official.openuiChatLibrary;
const offSpec = offLib.toSpec();
const offNames = Object.keys(offSpec.components);
const namesOk = same(offNames, Object.keys(committed.components));
check(
  '组件名与注册顺序与官方 chat 库一致',
  namesOk
    ? `${offNames.length} 个`
    : `官方 ${offNames.length} 个 / 本地 ${Object.keys(committed.components).length} 个`,
  namesOk,
);
const sigDrift = offNames.filter(
  (n) => !same(offSpec.components[n]?.signature, committed.components[n]?.signature),
);
check(
  '组件签名与官方一致',
  sigDrift.length ? `漂移：${sigDrift.join(', ')}` : '全部一致',
  !sigDrift.length,
);
const descDrift = offNames.filter(
  (n) => offSpec.components[n]?.description !== committed.components[n]?.description,
);
check(
  '组件描述与官方一致',
  descDrift.length ? `漂移：${descDrift.join(', ')}` : '全部一致',
  !descDrift.length,
);
const groupsOk = same(offSpec.componentGroups, committed.componentGroups);
check(
  '官方 12 个组件分组原样保留',
  groupsOk ? `${committed.componentGroups.length} 个分组` : '分组不一致',
  groupsOk,
);
const schemaOk = same(offLib.toJSONSchema(), committed.schema);
check(
  'JSON Schema（default/min/record 值类型/refine）与官方一致',
  schemaOk ? '一致' : 'schema 不一致',
  schemaOk,
);
const offPrompt = official.openuiChatPromptOptions;
const promptOk =
  same(offPrompt.examples, committed.promptOptions?.examples) &&
  same(offPrompt.additionalRules, committed.promptOptions?.additionalRules);
check('提示词示例与 40 条规则与官方一致', promptOk ? '原样保留' : '示例或规则被改动', promptOk);
check(
  'Zod/reactive 行为契约测试',
  skipTests ? '已跳过（--no-tests）' : testRes.detail,
  skipTests ? true : testRes.ok,
);

const [reactUi, reactLang, langCore] = [
  '@openuidev/react-ui',
  '@openuidev/react-lang',
  '@openuidev/lang-core',
].map(installedPkg);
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
for (const r of results) {
  if (!r.ok) failed += 1;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.label}  —  ${r.detail}`);
}
if (failed) {
  console.log(`\n${failed} 项未通过：按 docs/OPENUI-UPGRADE.md 处理。`);
  process.exit(1);
}
console.log('\nspec、官方元数据与兼容范围一致。');
