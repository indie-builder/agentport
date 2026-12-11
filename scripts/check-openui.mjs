#!/usr/bin/env bun
import { dirname, resolve } from 'node:path';

import { findStaleDistPackages } from './check-dist-fresh.js';

const root = resolve(dirname(Bun.fileURLToPath(import.meta.url)), '..');
const readJson = (p) => Bun.file(p).json();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const results = [];
const check = (label, detail, ok) => results.push({ label, ok, detail });

const installedPkg = async (name) => {
  for (const base of ['packages/web', 'packages/core', '.']) {
    try {
      return await readJson(resolve(root, base, 'node_modules', name, 'package.json'));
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

if (process.env.AGENTPORT_DIST_FRESH_CHECKED === '1') {
  check('shared/core 构建产物是当前源码', '已由本轮 emit:dist 校验', true);
} else {
  const stale = findStaleDistPackages(root, ['shared', 'core']);
  if (stale.length) {
    console.error(
      `FAIL  shared/core 构建产物过期或检查失败：${stale.map((i) => `${i.pkg} (${i.reason}: ${i.detail})`).join(', ')}`,
    );
    console.error('先运行 bun run build，再重跑 bun run openui:check。');
    process.exit(1);
  }
  check('shared/core 构建产物是当前源码', '最新', true);
}

const committed = await readJson(resolve(root, 'packages/core/src/generated/openui.spec.json'));
const generateSpec = async () => {
  try {
    const mod = await import(Bun.pathToFileURL(resolve(root, 'packages/web/src/openui/library.tsx')).href);
    return {
      ok: true,
      detail: '',
      mod,
      data: {
        ...mod.library.toSpec(),
        ...(mod.promptOptions ? { promptOptions: mod.promptOptions } : {}),
      },
    };
  } catch (e) {
    return {
      ok: false,
      detail: `现场加载 library.tsx 生成 spec 失败：${e instanceof Error ? e.message : String(e)}`,
      mod: null,
      data: null,
    };
  }
};
const [genRes, official, sharedMod, coreMod, sharedOpenUiMod] = await Promise.all([
  generateSpec(),
  import(Bun.pathToFileURL(resolve(root, 'node_modules/@openuidev/react-ui/dist/genui-lib/index.mjs')).href),
  import('@agentport/shared'),
  import('@agentport/core'),
  import('@agentport/shared/openui'),
]);

if (!genRes.ok) check('现场重生成 spec', genRes.detail, false);
else {
  const reg = genRes.data;
  const drift = [
    ...(!same(Object.keys(reg.components), Object.keys(committed.components)) ? ['组件集合或顺序'] : []),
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
  const libComps = genRes.mod.library.components;
  const missingRenderers = Object.keys(committed.components).filter((n) => libComps[n]?.component === undefined);
  check(
    '84 个组件渲染器均已注册且非 undefined',
    missingRenderers.length ? `缺失渲染器：${missingRenderers.join(', ')}` : `${Object.keys(libComps).length} 个已注册`,
    Object.keys(libComps).length === 84 && missingRenderers.length === 0,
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
const sigDrift = offNames.filter((n) => !same(offSpec.components[n]?.signature, committed.components[n]?.signature));
check('组件签名与官方一致', sigDrift.length ? `漂移：${sigDrift.join(', ')}` : '全部一致', !sigDrift.length);
const descDrift = offNames.filter((n) => offSpec.components[n]?.description !== committed.components[n]?.description);
check('组件描述与官方一致', descDrift.length ? `漂移：${descDrift.join(', ')}` : '全部一致', !descDrift.length);
const groupsOk = same(offSpec.componentGroups, committed.componentGroups);
check('官方 12 个组件分组原样保留', groupsOk ? `${committed.componentGroups.length} 个分组` : '分组不一致', groupsOk);
const schemaOk = same(offLib.toJSONSchema(), committed.schema);
check('JSON Schema（default/min/record 值类型/refine）与官方一致', schemaOk ? '一致' : 'schema 不一致', schemaOk);
const offPrompt = official.openuiChatPromptOptions;
const promptOk =
  same(offPrompt.examples, committed.promptOptions?.examples) &&
  same(offPrompt.additionalRules, committed.promptOptions?.additionalRules);
check('提示词示例与 40 条规则与官方一致', promptOk ? '原样保留' : '示例或规则被改动', promptOk);

const [reactUi, reactLang, langCore] = await Promise.all(
  ['@openuidev/react-ui', '@openuidev/react-lang', '@openuidev/lang-core'].map(installedPkg),
);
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

const runSmoke = (label, cases) => {
  const bad = cases.filter(([, ok]) => !ok).map(([name]) => name);
  check(label, bad.length ? `失败项：${bad.join(', ')}` : `${cases.length} 项通过`, bad.length === 0);
};

const { segmentOpenUi } = sharedMod;
const { openuiSystemPrompt, resolveOpenUiResponseDetailed, declaredOpenUiTools } = coreMod;
const generalExampleMarker = sharedOpenUiMod.OPENUI_PROMPT_OPTIONS.examples[0]?.split('\n')[0] ?? 'Example 1';
const toolA = {
  name: 'mcp__demo__list_items',
  description: 'List demo items',
  inputSchema: { type: 'object', properties: {} },
};
const toolB = {
  name: 'mcp__demo__create_item',
  description: 'Create demo item',
  inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
};
const plainPrompt = openuiSystemPrompt();
const toolPromptAB = openuiSystemPrompt([toolA, toolB]);
const toolPromptBA = openuiSystemPrompt([toolB, toolA]);
runSmoke('openuiSystemPrompt 无工具与有工具模式均保留示例与工具顺序', [
  ['plain-non-empty', plainPrompt.length > 0],
  ['plain-general-examples', plainPrompt.includes(generalExampleMarker)],
  ['plain-no-tool-examples', !plainPrompt.includes('mcp__support__list_tickets')],
  ['tool-non-empty', toolPromptAB.length > 0],
  ['tool-keeps-general-examples', toolPromptAB.includes(generalExampleMarker)],
  [
    'tool-includes-tool-examples',
    toolPromptAB.includes('Example 6') && toolPromptAB.includes('mcp__support__list_tickets'),
  ],
  [
    'tool-order-AB',
    toolPromptAB.indexOf(toolA.name) > 0 && toolPromptAB.indexOf(toolA.name) < toolPromptAB.indexOf(toolB.name),
  ],
  [
    'tool-order-BA',
    toolPromptBA.indexOf(toolB.name) > 0 && toolPromptBA.indexOf(toolB.name) < toolPromptBA.indexOf(toolA.name),
  ],
]);

const stdSegs = segmentOpenUi('Before\n```openui-lang\nroot = Card([t])\nt = TextContent("hi")\n```\nAfter');
const multiSegs = segmentOpenUi(
  '```openui-lang\nroot = Card([])\n```\nmid\n```openui\nroot = Card([TextContent("2")])\n```',
);
const streamSegs = segmentOpenUi('Intro\n```openui-lang\nroot = Card([])');
const backtickInfoSegs = segmentOpenUi('```openui-lang `inline`\nroot = Card([])\n```');
const attrInfoSegs = segmentOpenUi('```openui-lang title="x"\nroot = Card([])\n```');
const dblQuoteSegs = segmentOpenUi(
  '```openui-lang\n# don\'t break\nroot = Card([md])\nmd = MarkDownRenderer("before\n```\ncode\n```\nafter")\n```',
);
const sglQuoteSegs = segmentOpenUi(
  "```openui-lang\nroot = Card([md])\nmd = MarkDownRenderer('before\n```\ncode\n```\nafter')\n```",
);
const nestedLongFenceSegs = segmentOpenUi('````markdown\n```openui-lang\nroot = Card([])\n```\n````');
const nestedTildeFenceSegs = segmentOpenUi('~~~markdown\n```openui-lang\nroot = Card([])\n```\n~~~');
runSmoke('segmentOpenUi 围栏边界与字符串状态追踪', [
  [
    'standard-block',
    stdSegs.length === 3 &&
      stdSegs[0]?.kind === 'markdown' &&
      stdSegs[1]?.kind === 'openui' &&
      stdSegs[1]?.blockKey === 's0' &&
      stdSegs[1]?.text === 'root = Card([t])\nt = TextContent("hi")' &&
      stdSegs[2]?.kind === 'markdown',
  ],
  [
    'multi-blocks-s0-s1',
    multiSegs
      .filter((s) => s.kind === 'openui')
      .map((s) => s.blockKey)
      .join(',') === 's0,s1',
  ],
  [
    'unclosed-streaming',
    streamSegs.length === 2 && streamSegs[1]?.kind === 'openui' && streamSegs[1]?.text === 'root = Card([])',
  ],
  ['skip-backtick-info', backtickInfoSegs.every((s) => s.kind === 'markdown')],
  ['skip-trailing-info-attrs', attrInfoSegs.every((s) => s.kind === 'markdown')],
  [
    'double-quote-multiline-fence',
    dblQuoteSegs.length === 1 && dblQuoteSegs[0]?.kind === 'openui' && dblQuoteSegs[0]?.text.includes('after")'),
  ],
  [
    'single-quote-multiline-fence',
    sglQuoteSegs.length === 1 && sglQuoteSegs[0]?.kind === 'openui' && sglQuoteSegs[0]?.text.includes("after')"),
  ],
  ['skip-nested-longer-backtick', nestedLongFenceSegs.every((s) => s.kind === 'markdown')],
  ['skip-nested-tilde', nestedTildeFenceSegs.every((s) => s.kind === 'markdown')],
]);

const uiBase = '```openui-lang\nroot = Card([h, b])\nh = CardHeader("Old")\nb = TextContent("Body")\n```';
const uiReplaced = resolveOpenUiResponseDetailed(uiBase, '```openui-lang\nroot = Card([TextContent("New")])\n```');
const uiCondSrc =
  '```openui-lang\n$m = "a"\na = Card([TextContent("A")])\nb = Card([TextContent("B")])\nroot = $m == "a" ? a : b\n```';
const uiCond = resolveOpenUiResponseDetailed('', uiCondSrc);
const uiCondPatched = resolveOpenUiResponseDetailed(uiCondSrc, '```openui-lang\nb = Card([TextContent("B2")])\n```');
const uiPatch = resolveOpenUiResponseDetailed(uiBase, '```openui-lang\nh = CardHeader("Updated")\n```');
const uiPatchRoot = resolveOpenUiResponseDetailed(
  uiBase,
  '```openui-lang\nroot = Card([h, extra])\nextra = TextContent("Added")\n```',
);
const uiTwoBase =
  '```openui-lang\nroot = Card([TextContent("S0")])\n```\n\n```openui-lang\nroot = Card([b])\nb = TextContent("S1")\n```';
const uiEmptyFirst = resolveOpenUiResponseDetailed(
  uiTwoBase,
  '```openui-lang\n\n```\n\n```openui-lang\nb = TextContent("S1-next")\n```',
);
const uiBadSyntax = resolveOpenUiResponseDetailed(uiBase, '```openui-lang\n???\n```');
const uiTypoRoot = resolveOpenUiResponseDetailed(
  uiBase,
  '```openui-lang\nroot = Card([h, b])\nh = CardHeader("New")\nbd = TextContent("Typo")\n```',
);
const uiValidationErr = resolveOpenUiResponseDetailed(
  '',
  '```openui-lang\nroot = Card([UnknownWidget("x"), Button()])\n```',
);
const uiNoRootBaseline = resolveOpenUiResponseDetailed(
  '```openui-lang\nc = Card([TextContent("Fallback")])\n```',
  '```openui-lang\nc = Card([TextContent("Patched")])\n```',
);
const uiIncompleteRoot = resolveOpenUiResponseDetailed(
  uiBase,
  '```openui-lang\nroot = Card([h])\nh = CardHeader("Hal\n```',
);
const uiPadded = resolveOpenUiResponseDetailed('', '```openui-lang\n\nroot = Card([TextContent("Trimmed")])\n\n```');
runSmoke('resolveOpenUiResponseDetailed 解析、合并与诊断回归', [
  [
    'full-replace',
    uiReplaced.usable &&
      uiReplaced.diagnostics.length === 0 &&
      uiReplaced.text.includes('"New"') &&
      !uiReplaced.text.includes('"Old"'),
  ],
  [
    'trimmed-complete-fence',
    uiPadded.usable && uiPadded.text === '```openui-lang\nroot = Card([TextContent("Trimmed")])\n```',
  ],
  [
    'root-expression',
    uiCond.usable && uiCond.diagnostics.length === 0 && uiCond.text.includes('root = $m == "a" ? a : b'),
  ],
  [
    'root-expression-patch',
    uiCondPatched.usable && uiCondPatched.diagnostics.length === 0 && uiCondPatched.text.includes('TextContent("B2")'),
  ],
  [
    'incremental-patch',
    uiPatch.usable &&
      uiPatch.diagnostics.length === 0 &&
      uiPatch.text.includes('CardHeader("Updated")') &&
      uiPatch.text.includes('TextContent("Body")'),
  ],
  [
    'redeclared-root-patch',
    uiPatchRoot.usable &&
      uiPatchRoot.diagnostics.length === 0 &&
      uiPatchRoot.text.includes('CardHeader("Old")') &&
      uiPatchRoot.text.includes('TextContent("Added")'),
  ],
  [
    'empty-fence-backfills-baseline',
    uiEmptyFirst.usable &&
      uiEmptyFirst.text.includes('TextContent("S0")') &&
      uiEmptyFirst.text.includes('TextContent("S1-next")'),
  ],
  [
    'invalid-patch-preserves-baseline',
    uiBadSyntax.usable &&
      uiBadSyntax.text.includes('CardHeader("Old")') &&
      uiBadSyntax.diagnostics.some((d) => d.code === 'invalid-program'),
  ],
  [
    'typo-root-preserves-baseline',
    uiTypoRoot.usable &&
      uiTypoRoot.text.includes('CardHeader("Old")') &&
      uiTypoRoot.diagnostics.some((d) => d.code === 'invalid-program'),
  ],
  [
    'incomplete-root-preserves-baseline',
    uiIncompleteRoot.usable &&
      uiIncompleteRoot.text.includes('CardHeader("Old")') &&
      uiIncompleteRoot.diagnostics.some((d) => d.code === 'invalid-program'),
  ],
  [
    'no-root-baseline-filtered',
    !uiNoRootBaseline.usable && uiNoRootBaseline.diagnostics.some((d) => d.code === 'missing-baseline'),
  ],
  [
    'validation-errors-diagnostic',
    uiValidationErr.usable &&
      uiValidationErr.diagnostics.some(
        (d) => d.code === 'validation-error' && d.message.includes('unknown-component'),
      ) &&
      uiValidationErr.diagnostics.some((d) => d.code === 'validation-error' && d.message.includes('missing-required')),
  ],
]);

const declared = declaredOpenUiTools(
  '$s = "open"\nq = Query("mcp__srv__list", { status: $s })\nm = Mutation("mcp__srv__create", { title: "x" })\nroot = Card([TextContent("ok")])',
);
check(
  'declaredOpenUiTools 正确提取 Query/Mutation 工具名',
  [...declared].join(', '),
  declared.size === 2 && declared.has('mcp__srv__list') && declared.has('mcp__srv__create'),
);

let failed = 0;
for (const r of results) {
  if (!r.ok) failed += 1;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.label}  —  ${r.detail}`);
}
if (failed) {
  console.log(`\n${failed} 项未通过：按 docs/ARCHITECTURE.md#生成式-uiopenui接入与升级 处理。`);
  process.exit(1);
}
console.log('\nspec、官方元数据与兼容范围一致。');
