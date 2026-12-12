#!/usr/bin/env bun
import { dirname, resolve } from 'node:path';

import { findStaleDistPackages } from './check-dist-fresh.js';

const root = resolve(dirname(Bun.fileURLToPath(import.meta.url)), '..');
const urlOf = (rel) => Bun.pathToFileURL(resolve(root, rel)).href;
const rj = (...p) => Bun.file(resolve(root, ...p)).json();
const [same, results] = [(a, b) => JSON.stringify(a) === JSON.stringify(b), []];
const check = (label, detail, ok) => results.push({ label, ok, detail });
const smoke = (label, cases, map = (c) => c) => {
  const bad = cases.map(map).filter(([, ok]) => !ok);
  check(label, bad.length ? `失败项：${bad.map(([n]) => n).join(', ')}` : `${cases.length} 项通过`, !bad.length);
};
const tryPkg = (b, n) => rj(b, 'node_modules', n, 'package.json').catch(() => null);
const pkgAt = async (n) =>
  (await Promise.all(['packages/web', 'packages/core', '.'].map((b) => tryPkg(b, n)))).find(Boolean);

const stale = process.env.AGENTPORT_DIST_FRESH_CHECKED === '1' ? null : findStaleDistPackages(root, ['shared', 'core']);
if (stale?.length) {
  const d = stale.map((i) => `${i.pkg} (${i.reason}: ${i.detail})`).join(', ');
  console.error(`FAIL  shared/core 构建产物过期或检查失败：${d}\n先运行 bun run build，再重跑 bun run openui:check。`);
  process.exit(1);
}
check('shared/core 构建产物是当前源码', stale ? '最新' : '已由本轮 emit:dist 校验', true);

const libMod = await import(urlOf('packages/web/src/openui/library.tsx')).catch((e) => e);
const [committed, official, { segmentOpenUi }, coreMod, { OPENUI_PROMPT_OPTIONS }, rUi, rLang, lCore] =
  await Promise.all([
    rj('packages/core/src/generated/openui.spec.json'),
    import(urlOf('node_modules/@openuidev/react-ui/dist/genui-lib/index.mjs')),
    import('@agentport/shared'),
    import('@agentport/core'),
    import('@agentport/shared/openui'),
    ...['@openuidev/react-ui', '@openuidev/react-lang', '@openuidev/lang-core'].map(pkgAt),
  ]);
const cKeys = Object.keys(committed.components);

if (libMod instanceof Error) check('现场重生成 spec', `现场加载 library.tsx 生成 spec 失败：${libMod.message}`, false);
else {
  const reg = { ...libMod.library.toSpec(), ...(libMod.promptOptions && { promptOptions: libMod.promptOptions }) };
  const cDiff = Object.entries(reg.components).flatMap(([n, c]) => (same(c, committed.components[n]) ? [] : [n]));
  const kDiff = ['componentGroups', 'schema', 'promptOptions'].filter((k) => !same(reg[k], committed[k]));
  const drift = [...(!same(Object.keys(reg.components), cKeys) ? ['组件集合或顺序'] : []), ...cDiff, ...kDiff];
  const lc = libMod.library.components;
  const miss = cKeys.filter((n) => lc[n]?.component === undefined);
  const d = drift.length ? `差异：${drift.join(', ')}；运行 bun run openui:spec` : `${cKeys.length} 个组件`;
  const m = miss.length ? `缺失渲染器：${miss.join(', ')}` : `${Object.keys(lc).length} 个已注册`;
  check('提交的 spec 与当前库重生成结果一致', d, !drift.length);
  check('84 个组件渲染器均已注册且非 undefined', m, Object.keys(lc).length === 84 && !miss.length);
}

const { openuiChatLibrary: offLib, openuiChatPromptOptions: offP } = official;
const [offSpec, cP, offNames] = [offLib.toSpec(), committed.promptOptions, Object.keys(offLib.toSpec().components)];
const dk = (k) => offNames.filter((n) => !same(offSpec.components[n]?.[k], committed.components[n]?.[k]));
const [sigD, descD, namesOk] = [dk('signature'), dk('description'), same(offNames, cKeys)];
const grpOk = same(offSpec.componentGroups, committed.componentGroups);
const schOk = same(offLib.toJSONSchema(), committed.schema);
const pmtOk = same([offP.examples, offP.additionalRules], [cP?.examples, cP?.additionalRules]);
const [peer, v] = [rUi?.peerDependencies?.['@openuidev/react-lang'], (p) => p?.version ?? '缺失'];
const peerOk = Boolean(peer && rLang?.version && Bun.semver.satisfies(rLang.version, peer));
const sameV = Boolean(lCore && rLang && lCore.version === rLang.version);
const nMsg = namesOk ? `${offNames.length} 个` : `官方 ${offNames.length} 个 / 本地 ${cKeys.length} 个`;
for (const c of [
  ['组件名与注册顺序与官方 chat 库一致', nMsg, namesOk],
  ['组件签名与官方一致', sigD.length ? `漂移：${sigD.join(', ')}` : '全部一致', !sigD.length],
  ['组件描述与官方一致', descD.length ? `漂移：${descD.join(', ')}` : '全部一致', !descD.length],
  ['官方 12 个组件分组原样保留', grpOk ? `${committed.componentGroups.length} 个分组` : '分组不一致', grpOk],
  ['JSON Schema（default/min/record 值类型/refine）与官方一致', schOk ? '一致' : 'schema 不一致', schOk],
  ['提示词示例与 40 条规则与官方一致', pmtOk ? '原样保留' : '示例或规则被改动', pmtOk],
  ['react-ui 的 peer 范围覆盖实装 react-lang', `react-ui ${v(rUi)} 要求 ${peer ?? '未声明'}，实装 ${v(rLang)}`, peerOk],
  ['lang-core 与 react-lang 同版本（运行时对）', `lang-core ${v(lCore)} / react-lang ${v(rLang)}`, sameV],
])
  check(...c);

const { openuiSystemPrompt, resolveOpenUiResponseDetailed: resolveUi, declaredOpenUiTools } = coreMod;
const mk = OPENUI_PROMPT_OPTIONS.examples[0]?.split('\n')[0] ?? 'Example 1';
const mkT = (name, description, p = {}) => ({ name, description, inputSchema: { type: 'object', properties: p } });
const tA = mkT('mcp__demo__list_items', 'List demo items');
const tB = mkT('mcp__demo__create_item', 'Create demo item', { title: { type: 'string' } });
const [p0, pAB, pBA] = [openuiSystemPrompt(), openuiSystemPrompt([tA, tB]), openuiSystemPrompt([tB, tA])];
const ord = (s, a, b) => s.indexOf(a) > 0 && s.indexOf(a) < s.indexOf(b);
smoke('openuiSystemPrompt 无工具与有工具模式均保留示例与工具顺序', [
  ['plain-non-empty', p0.length > 0],
  ['plain-general-examples', p0.includes(mk)],
  ['plain-no-tool-examples', !p0.includes('mcp__support__list_tickets')],
  ['tool-non-empty', pAB.length > 0],
  ['tool-keeps-general-examples', pAB.includes(mk)],
  ['tool-includes-tool-examples', pAB.includes('Example 6') && pAB.includes('mcp__support__list_tickets')],
  ['tool-order-AB', ord(pAB, tA.name, tB.name)],
  ['tool-order-BA', ord(pBA, tB.name, tA.name)],
]);

const [f, tc] = [(b) => `\`\`\`openui-lang\n${b}\n\`\`\``, (x) => `TextContent("${x}")`];
const [card, allMd] = [(x) => f(`root = Card([${x}])`), (s) => s.every((x) => x.kind === 'markdown')];
const oneUi = (sub) => (s) => s.length === 1 && s[0]?.kind === 'openui' && s[0]?.text.includes(sub);
const std = 'root = Card([t])\nt = TextContent("hi")';
const isStd = (s) =>
  s.map((x) => x.kind).join() === 'markdown,openui,markdown' && s[1]?.blockKey === 's0' && s[1]?.text === std;
const isMulti = (s) => s.flatMap((x) => (x.kind === 'openui' ? [x.blockKey] : [])).join() === 's0,s1';
const isStrm = (s) => s.length === 2 && s[1]?.kind === 'openui' && s[1]?.text === 'root = Card([])';
const dq = f('# don\'t break\nroot = Card([md])\nmd = MarkDownRenderer("before\n```\ncode\n```\nafter")');
const sq = f("root = Card([md])\nmd = MarkDownRenderer('before\n```\ncode\n```\nafter')");
const segCases = [
  ['standard-block', `Before\n${f(std)}\nAfter`, isStd],
  ['multi-blocks-s0-s1', `${card('')}\nmid\n\`\`\`openui\nroot = Card([${tc('2')}])\n\`\`\``, isMulti],
  ['unclosed-streaming', 'Intro\n```openui-lang\nroot = Card([])', isStrm],
  ['skip-backtick-info', '```openui-lang `inline`\nroot = Card([])\n```', allMd],
  ['skip-trailing-info-attrs', '```openui-lang title="x"\nroot = Card([])\n```', allMd],
  ['double-quote-multiline-fence', dq, oneUi('after")')],
  ['single-quote-multiline-fence', sq, oneUi("after')")],
  ['skip-nested-longer-backtick', `\`\`\`\`markdown\n${card('')}\n\`\`\`\``, allMd],
  ['skip-nested-tilde', `~~~markdown\n${card('')}\n~~~`, allMd],
];
smoke('segmentOpenUi 围栏边界与字符串状态追踪', segCases, ([n, src, fn]) => [n, fn(segmentOpenUi(src))]);

const base = f('root = Card([h, b])\nh = CardHeader("Old")\nb = TextContent("Body")');
const cond = f(`$m = "a"\na = Card([${tc('A')}])\nb = Card([${tc('B')}])\nroot = $m == "a" ? a : b`);
const two = `${card(tc('S0'))}\n\n${f(`root = Card([b])\nb = ${tc('S1')}`)}`;
const chk = (r, w, o = {}) => {
  const hasD = ([c, s]) => r.diagnostics.some((d) => d.code === c && (!s || d.message.includes(s)));
  const tOk = w.every((x) => r.text.includes(x)) && (o.no ?? []).every((x) => !r.text.includes(x));
  const dOk = (!o.c || !r.diagnostics.length) && (o.d ?? []).every(hasD);
  return r.usable === (o.u ?? true) && tOk && dOk && (!o.eq || r.text === o.eq);
};
const [C, oldH, badO] = [{ c: 1 }, ['CardHeader("Old")'], { d: [['invalid-program']] }];
const noRoot = { u: false, d: [['missing-baseline']] };
const valO = { d: ['unknown-component', 'missing-required'].map((m) => ['validation-error', m]) };
const typo = f(`root = Card([h, b])\nh = CardHeader("New")\nbd = ${tc('Typo')}`);
const [fb0, fb1] = [f(`c = Card([${tc('Fallback')}])`), f(`c = Card([${tc('Patched')}])`)];
const resCases = [
  ['full-replace', base, card(tc('New')), ['"New"'], { c: 1, no: ['"Old"'] }],
  ['trimmed-complete-fence', '', f(`\nroot = Card([${tc('Trimmed')}])\n`), [], { eq: card(tc('Trimmed')) }],
  ['root-expression', '', cond, ['root = $m == "a" ? a : b'], C],
  ['root-expression-patch', cond, f(`b = Card([${tc('B2')}])`), [tc('B2')], C],
  ['incremental-patch', base, f('h = CardHeader("Updated")'), ['CardHeader("Updated")', tc('Body')], C],
  ['redeclared-root-patch', base, f(`root = Card([h, e])\ne = ${tc('Added')}`), [...oldH, tc('Added')], C],
  ['empty-fence-backfills-baseline', two, `${f('')}\n\n${f(`b = ${tc('S1-next')}`)}`, [tc('S0'), tc('S1-next')]],
  ['invalid-patch-preserves-baseline', base, f('???'), oldH, badO],
  ['typo-root-preserves-baseline', base, typo, oldH, badO],
  ['incomplete-root-preserves-baseline', base, f('root = Card([h])\nh = CardHeader("Hal'), oldH, badO],
  ['no-root-baseline-filtered', fb0, fb1, [], noRoot],
  ['validation-errors-diagnostic', '', card('UnknownWidget("x"), Button()'), [], valO],
];
const runRes = ([n, b, x, w, o]) => [n, chk(resolveUi(b, x), w, o)];
smoke('resolveOpenUiResponseDetailed 解析、合并与诊断回归', resCases, runRes);

const qm = `$s = "open"\nq = Query("mcp__srv__list", { status: $s })\nm = Mutation("mcp__srv__create", { title: "x" })`;
const decl = declaredOpenUiTools(`${qm}\nroot = Card([${tc('ok')}])`);
const declOk = decl.size === 2 && decl.has('mcp__srv__list') && decl.has('mcp__srv__create');
check('declaredOpenUiTools 正确提取 Query/Mutation 工具名', [...decl].join(', '), declOk);

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.label}  —  ${r.detail}`);
const failed = results.filter((r) => !r.ok).length;
if (failed) console.log(`\n${failed} 项未通过：按 docs/ARCHITECTURE.md#生成式-uiopenui接入与升级 处理。`);
else console.log('\nspec、官方元数据与兼容范围一致。');
if (failed) process.exit(1);
