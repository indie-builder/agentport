import { existsSync } from 'node:fs';
import { join } from 'node:path';

import * as A from './context.js';
import type { AstNode, ContractContext, RuleModule } from './context.js';

const webDarkRe =
  /(?:^|[\s'"`])(?:(?:[a-z0-9_*\-@]+(?:\/[a-z0-9_-]+)?(?:\[[^\]]*\])?(?:\/[a-z0-9_-]+)?|\[[^\]]+\]):)*dark:[a-z0-9![(\-@*]/i;
const reducedRe =
  /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{\s*\*\s*,\s*\*::before\s*,\s*\*::after\s*\{[^}]*animation-duration\s*:\s*0\.01ms/;
const colorFnRe = /\b(?:rgba?|hsla?|oklch)\s*\(/i;
const badgeRe = /\bbadge-accent(?:-soft)?\b/;
const pfx = (s: string) => `packages/web/src/${s}`;
const badgeAllowed = new Set(['pages/agents/agents-page.tsx', 'components/ui/avatar.tsx'].map(pfx));
const chartAllowed = new Set(
  'pages/overview-trend-chart.tsx pages/eval/runs-tab.tsx components/chat/chat-thread/data-domain-result.tsx components/agent/agent-overview.tsx openui/components/charts.tsx'
    .split(' ')
    .map(pfx),
);
const isBtnCall = (n: AstNode) => {
  const u = A.unwrap(n);
  return u?.type === 'CallExpression' && u.callee.type === 'Identifier' && u.callee.name === 'buttonVariants';
};
const isForm = (n: AstNode) =>
  n.type === 'JSXElement' && n.openingElement.name.type === 'JSXIdentifier' && n.openingElement.name.name === 'form';
const cssToken = (css: string, name: string) => {
  const m = css.match(new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*([^;]+);`));
  return m?.[1] !== undefined && m.index !== undefined ? { value: m[1].trim(), line: A.lineAt(css, m.index) } : null;
};

function checkWebFiles(ctx: ContractContext): void {
  const { flag, report, hasRule: chk } = ctx;
  const webFiles = ctx.pkgFiles('web/src');
  const formOpt = { named: 'useForm', skip: (dp: string) => dp === pfx('lib/use-zod-form.ts') };
  const hexOpt = { filter: (dp: string, s: string) => !dp.includes('/components/ui/') && s.includes('#') };
  const storOpt = { filter: (dp: string, s: string) => dp !== pfx('lib/storage.ts') && s.includes('localStorage') };
  ctx.importRules([
    ['web-banned-primitive', webFiles, ['@radix-ui', '@base-ui'], '改用 @ui-sdk/react 或 components/ui/'],
    ['web-no-openui-react-ui', webFiles, ['@openuidev/react-ui'], '改用 openui/ 或 @openuidev/react-lang'],
    ['web-ui-sdk-subpath-only', webFiles, (s) => s === '@ui-sdk/react', '须用子路径 @ui-sdk/react/<component>'],
    ['web-use-zod-form', webFiles, (s) => s === 'react-hook-form', '禁直接导入 useForm（改用 useZodForm）', formOpt],
  ]);
  ctx.regexRules([
    ['web-hardcoded-hex', webFiles, /#[0-9a-fA-F]{3,8}\b/g, (m) => `硬编码色值 ${m[0]}`, hexOpt],
    ['web-localstorage', webFiles, /\bwindow\.localStorage\b|\blocalStorage\./g, '禁直接访问 localStorage', storOpt],
  ]);
  const loopRules =
    'lucide-icon-size web-no-nested-form web-zustand-selector-required button-variants-concat web-no-dark-variant web-no-transition-all web-hardcoded-color-fn web-token-scope';
  if (!loopRules.split(' ').some(chk)) return;
  const iconRe = /import\s*\{([^}]*)\}\s*from\s*['"]lucide-react['"]/;
  for (const file of webFiles) {
    const [dp, src, st] = [ctx.rel(file), ctx.read(file), ctx.readStripped(file)];
    if (chk('lucide-icon-size') && !file.endsWith('App.tsx') && src.includes('lucide-react'))
      for (const name of (src.match(iconRe)?.[1] ?? '').match(/\b\w+(?=\s*(?:,|$))/g) ?? [])
        for (const t of src.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'g')))
          if (t.index !== undefined && /\b(strokeWidth|size)=/.test(t[0]))
            report('lucide-icon-size', `${dp}:${A.lineAt(src, t.index)}: lucide ${name} 禁传 strokeWidth/size`);
    const nBtn =
      chk('button-variants-concat') && st.includes('buttonVariants') && (st.includes('${') || st.includes('+'));
    const nNest = chk('web-no-nested-form') && st.includes('<form');
    const nZus = chk('web-zustand-selector-required') && st.includes('useChatStore');
    const nDark = chk('web-no-dark-variant') && /dark:[a-z0-9![(\-@*]/i.test(st);
    const nTrans = chk('web-no-transition-all') && /\btransition-all\b/.test(st);
    const nColor = chk('web-hardcoded-color-fn') && !file.includes('/components/ui/') && colorFnRe.test(st);
    const noBadge = chk('web-token-scope') && !badgeAllowed.has(dp) && badgeRe.test(st);
    const noChart = chk('web-token-scope') && !chartAllowed.has(dp) && !/chart/i.test(dp) && /\bchart-runs\b/.test(st);
    const nLits = nDark || nTrans || nColor || noBadge || noChart;
    if (!nBtn && !nNest && !nZus && !nLits) continue;
    const btnLines = new Set<number>();
    let depth = 0;
    const isBtnConcat = (n: AstNode) =>
      (n.type === 'TemplateLiteral' &&
        n.expressions.some((e) => isBtnCall(e) || src.slice(e.start, e.end).includes('buttonVariants('))) ||
      (n.type === 'BinaryExpression' && n.operator === '+' && (isBtnCall(n.left) || isBtnCall(n.right)));
    A.walkModule(
      ctx.parseOxc(file).program,
      (n, { inType }) => {
        if (nNest && isForm(n)) {
          if (depth++ > 0) flag('web-no-nested-form', file, n.start, '禁嵌套 <form>');
        } else if (
          nZus &&
          n.type === 'CallExpression' &&
          !n.arguments.length &&
          A.nameOf(A.unwrap(n.callee)) === 'useChatStore'
        ) {
          flag('web-zustand-selector-required', file, n.start, 'useChatStore() 须传选择器');
        } else if (nBtn && isBtnConcat(n)) {
          const l = ctx.lineOf(file, n.start);
          if (!btnLines.has(l)) {
            btnLines.add(l);
            flag('button-variants-concat', file, n.start, '禁拼接 buttonVariants（改用 cn）');
          }
        } else if (nLits && !inType) {
          const val = A.strText(n);
          if (val === null) return;
          if (nDark && webDarkRe.test(val)) flag('web-no-dark-variant', file, n.start, '禁使用 dark: 变体类');
          if (nTrans && /\btransition-all\b/.test(val))
            flag('web-no-transition-all', file, n.start, '禁使用 transition-all');
          const cm = nColor ? colorFnRe.exec(val) : null;
          if (cm) flag('web-hardcoded-color-fn', file, n.start, `禁硬编码颜色函数 ${cm[0].trim()}...`);
          if (noBadge && badgeRe.test(val)) flag('web-token-scope', file, n.start, 'badge-accent 仅限工牌与 Avatar');
          if (noChart && /\bchart-runs\b/.test(val)) flag('web-token-scope', file, n.start, 'chart-runs 仅限图表组件');
        }
      },
      (n) => {
        if (nNest && isForm(n)) depth -= 1;
      },
    );
  }
}

function checkStylesAndProtected(ctx: ContractContext): void {
  const { report } = ctx;
  const stylesPath = join(ctx.root, pfx('styles.css'));
  if (existsSync(stylesPath)) {
    const css = A.stripCssComments(ctx.read(stylesPath));
    const ln = (i: number) => A.lineAt(css, i);
    const [uiL, twI] = [/@layer\s+ui-sdk\s*;/.exec(css), /@import\s+['"]tailwindcss['"]\s*;/.exec(css)];
    if (!uiL) report('styles-ui-sdk-layer-order', 'styles.css: 缺少 @layer ui-sdk;');
    else if (twI && uiL.index > twI.index)
      report('styles-ui-sdk-layer-order', `styles.css:${ln(uiL.index)}: @layer ui-sdk; 须在 tailwindcss 之前`);
    if (!reducedRe.test(css)) report('styles-reduced-motion', 'styles.css: 缺少 prefers-reduced-motion 降级规则');
    if (!css.includes('@custom-variant dark (&:where(.dark, .dark *));'))
      report('styles-dark-variant', 'styles.css: 缺少 @custom-variant dark');
    for (const m of css.matchAll(/\.dark(?![\w-])[^;{}]*\{/g))
      if (m.index !== undefined) report('styles-dark-block', `styles.css:${ln(m.index)}: 禁定义 .dark 块`);
    for (const m of css.matchAll(/--color-muted\s*:\s*var\(\s*--color-muted-foreground\s*\)\s*;/g))
      if (m.index !== undefined)
        report('styles-muted-token', `styles.css:${ln(m.index)}: --color-muted 不得等于 muted-foreground`);
    const r4 = cssToken(css, '--radius-4xl');
    if (r4?.value !== 'var(--radius-tag)')
      report('styles-radius-4xl', `styles.css:${r4?.line ?? 1}: --radius-4xl 须等于 var(--radius-tag)`);
    for (const v of ['--shadow-md', '--shadow-lg']) {
      const t = cssToken(css, v);
      if (t?.value !== 'var(--shadow-overlay)')
        report('styles-shadow', `styles.css:${t?.line ?? 1}: ${v} 须等于 var(--shadow-overlay)`);
    }
  }
  if (ctx.hasRule('collapsible-panel-visibility'))
    for (const f of A.walkDir(join(ctx.root, 'packages/web/src'), /\.css$/)) {
      const css = A.stripCssComments(ctx.read(f));
      for (const m of css.matchAll(/[^{};]*collapsible-panel[^{};]*\{/g)) {
        if (m.index === undefined) continue;
        let i = m.index + m[0].length;
        for (let d = 1; i < css.length && d > 0; i += 1) d += css[i] === '{' ? 1 : css[i] === '}' ? -1 : 0;
        if (/\bcontent-visibility\s*:/.test(css.slice(m.index + m[0].length, i)))
          report(
            'collapsible-panel-visibility',
            `${ctx.rel(f)}:${A.lineAt(css, m.index)}: collapsible-panel 禁设 content-visibility`,
          );
      }
    }
  const fanDp = pfx('pages/agents/agents-page.tsx');
  const fanFile = join(ctx.root, fanDp);
  if (!existsSync(fanFile)) report('web-protected-create-fan', `${fanDp}: 缺少受保护创建入口`);
  else {
    const s = ctx.readStripped(fanFile);
    const fan = s.indexOf('agent-create-fan', Math.max(0, s.indexOf('<PageBody')));
    const ends = fan >= 0 ? [s.indexOf('</>', fan), s.indexOf('</ul>', fan)].filter((i) => i > fan) : [];
    const blk = fan >= 0 ? s.slice(fan, ends.length ? Math.min(...ends) : s.length) : '';
    for (const tok of ['agent-create-fan', '新建专家', '创建数字分身'])
      if (!blk.includes(tok)) report('web-protected-create-fan', `${fanDp}: 缺少创建入口标记 "${tok}"`);
  }
  const mdDp = pfx('components/markdown.tsx');
  const mdFile = join(ctx.root, mdDp);
  if (!existsSync(mdFile) || !/clobberPrefix\s*:\s*(['"])\1/.test(ctx.readStripped(mdFile)))
    report('web-markdown-clobber-prefix', `${mdDp}: 须保留 clobberPrefix: ''`);
}

export const webMod: RuleModule = {
  rules:
    'web-banned-primitive web-no-openui-react-ui web-ui-sdk-subpath-only web-use-zod-form web-no-nested-form web-zustand-selector-required web-protected-create-fan web-markdown-clobber-prefix lucide-icon-size web-hardcoded-hex web-hardcoded-color-fn web-token-scope button-variants-concat web-localstorage web-no-dark-variant web-no-transition-all styles-dark-variant styles-dark-block styles-muted-token styles-radius-4xl styles-shadow styles-ui-sdk-layer-order styles-reduced-motion collapsible-panel-visibility'.split(
      ' ',
    ),
  run(ctx) {
    checkWebFiles(ctx);
    checkStylesAndProtected(ctx);
  },
};
