import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { isInTypePosition } from './ast-utils.js';
import type { ContractContext, RuleModule } from './context.js';

const WEB_RULES = [
  'web-banned-primitive',
  'web-no-openui-react-ui',
  'lucide-icon-size',
  'web-hardcoded-hex',
  'web-hardcoded-color-fn',
  'web-token-scope',
  'button-variants-concat',
  'web-localstorage',
  'web-no-dark-variant',
  'web-no-transition-all',
  'styles-dark-variant',
  'styles-dark-block',
  'styles-muted-token',
  'styles-radius-4xl',
  'styles-shadow',
  'styles-ui-sdk-layer-order',
  'styles-reduced-motion',
  'collapsible-panel-visibility',
] as const;

const iconRe = /import\s*\{([^}]*)\}\s*from\s*['"]lucide-react['"]/;
const webDarkVariantRe =
  /(?:^|[\s'"`])(?:(?:[a-z0-9_*\-@]+(?:\/[a-z0-9_-]+)?(?:\[[^\]]*\])?(?:\/[a-z0-9_-]+)?|\[[^\]]+\]):)*dark:[a-z0-9![(\-@*]/i;
const transitionAllRe = /\btransition-all\b/;
const colorFnRe = /\b(?:rgba?|hsla?|oklch)\s*\(/i;
const badgeAccentRe = /\bbadge-accent(?:-soft)?\b/;
const chartRunsRe = /\bchart-runs\b/;
const badgeAccentAllowed = new Set([
  'packages/web/src/pages/agents/agents-page.tsx',
  'packages/web/src/components/ui/avatar.tsx',
]);
const chartRunsAllowed = new Set([
  'packages/web/src/pages/overview-trend-chart.tsx',
  'packages/web/src/pages/eval/runs-tab.tsx',
  'packages/web/src/components/chat/chat-thread/data-domain-result.tsx',
  'packages/web/src/components/agent/agent-overview.tsx',
  'packages/web/src/openui/components/charts.tsx',
]);

function readCssToken(ctx: ContractContext, css: string, name: string) {
  const m = css.match(new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*([^;]+);`));
  return m?.[1] !== undefined && m.index !== undefined ? { value: m[1].trim(), line: ctx.lineAt(css, m.index) } : null;
}

function checkWebFiles(ctx: ContractContext): void {
  const [chkPrim, chkOpenUi, chkIcon, chkHex, chkColorFn, chkTokenScope, chkBtn, chkStor, chkDark, chkTransAll] = [
    'web-banned-primitive',
    'web-no-openui-react-ui',
    'lucide-icon-size',
    'web-hardcoded-hex',
    'web-hardcoded-color-fn',
    'web-token-scope',
    'button-variants-concat',
    'web-localstorage',
    'web-no-dark-variant',
    'web-no-transition-all',
  ].map((r) => ctx.hasRule(r));
  if (
    !chkPrim &&
    !chkOpenUi &&
    !chkIcon &&
    !chkHex &&
    !chkColorFn &&
    !chkTokenScope &&
    !chkBtn &&
    !chkStor &&
    !chkDark &&
    !chkTransAll
  )
    return;

  for (const file of ctx.webFiles) {
    const dp = ctx.rel(file);
    if (chkPrim || chkOpenUi) {
      for (const imp of ctx.getModuleImports(file)) {
        if (
          chkPrim &&
          (ctx.matchesPackage(imp.specifier, '@radix-ui') || ctx.matchesPackage(imp.specifier, '@base-ui'))
        ) {
          ctx.report(
            'web-banned-primitive',
            `${dp}:${imp.line}: 引入 ${imp.specifier}（改用 @ui-sdk/react 或 packages/web/src/components/ui/）`,
          );
        }
        if (chkOpenUi && ctx.matchesPackage(imp.specifier, '@openuidev/react-ui')) {
          ctx.report(
            'web-no-openui-react-ui',
            `${dp}:${imp.line}: 禁止引入 ${imp.specifier}（改用 packages/web/src/openui/ 或 @openuidev/react-lang）`,
          );
        }
      }
    }
    const src = ctx.read(file);
    if (chkIcon && !file.endsWith('App.tsx') && src.includes('lucide-react')) {
      const m = src.match(iconRe);
      for (const name of (m?.[1] ?? '')
        .split(',')
        .map(
          (s) =>
            s
              .trim()
              .split(/\s+as\s+/)
              .pop() ?? '',
        )
        .filter(Boolean)) {
        for (const t of src.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'g'))) {
          if (t.index !== undefined && /\b(strokeWidth|size)=/.test(t[0])) {
            ctx.report(
              'lucide-icon-size',
              `${dp}:${ctx.lineAt(src, t.index)}: lucide 图标 ${name} 逐个传 strokeWidth/size`,
            );
          }
        }
      }
    }
    if (chkHex && !file.includes('/components/ui/') && src.includes('#')) {
      for (const m of src.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
        if (m.index !== undefined)
          ctx.report('web-hardcoded-hex', `${dp}:${ctx.lineAt(src, m.index)}: 硬编码色值 ${m[0]}（用 @theme token）`);
      }
    }
    const stripped =
      (chkBtn && src.includes('buttonVariants')) || chkDark || chkTransAll || chkColorFn || chkTokenScope
        ? ctx.readStripped(file)
        : '';
    if (chkBtn && stripped.includes('buttonVariants') && (stripped.includes('${') || stripped.includes('+'))) {
      const lines = new Set<number>();
      const isBtnCall = (n: { type: string; callee?: { type: string; name?: string } }) =>
        (n.type === 'CallExpression' || n.type === 'OptionalCallExpression') &&
        n.callee?.type === 'Identifier' &&
        n.callee.name === 'buttonVariants';
      ctx.traverseAst(file, {
        TemplateLiteral({ node }) {
          for (const e of node.expressions) {
            if (isBtnCall(e) || src.slice(e.start ?? 0, e.end ?? 0).includes('buttonVariants(')) {
              lines.add(node.loc?.start.line ?? 0);
            }
          }
        },
        BinaryExpression({ node }) {
          if (node.operator === '+' && (isBtnCall(node.left) || isBtnCall(node.right))) {
            lines.add(node.loc?.start.line ?? 0);
          }
        },
      });
      for (const line of [...lines].sort((a, b) => a - b)) {
        ctx.report(
          'button-variants-concat',
          `${dp}:${line}: 拼接 buttonVariants 类名（改用 cn(buttonVariants(...), ...)（见 packages/web/src/lib/cn.ts））`,
        );
      }
    }
    if (chkStor && dp !== 'packages/web/src/lib/storage.ts' && src.includes('localStorage')) {
      for (const m of src.matchAll(/\bwindow\.localStorage\b|\blocalStorage\./g)) {
        if (m.index !== undefined)
          ctx.report(
            'web-localstorage',
            `${dp}:${ctx.lineAt(src, m.index)}: 直接访问 localStorage（改用 packages/web/src/lib/storage.ts 的 readStorage / writeStorage）`,
          );
      }
    }
    const needDark = chkDark && /dark:[a-z0-9![(\-@*]/i.test(stripped);
    const needTransAll = chkTransAll && transitionAllRe.test(stripped);
    const needColorFn = chkColorFn && !file.includes('/components/ui/') && colorFnRe.test(stripped);
    const forbidBadgeAccent = chkTokenScope && !badgeAccentAllowed.has(dp) && badgeAccentRe.test(stripped);
    const forbidChartRuns =
      chkTokenScope && !chartRunsAllowed.has(dp) && !/chart/i.test(dp) && chartRunsRe.test(stripped);
    if (needDark || needTransAll || needColorFn || forbidBadgeAccent || forbidChartRuns) {
      const checkLiteral = (val: string, line: number) => {
        if (needDark && webDarkVariantRe.test(val)) {
          ctx.report('web-no-dark-variant', `${dp}:${line}: 禁止使用 dark: 变体类（本项目仅亮色，删除无用 dark: 类）`);
        }
        if (needTransAll && transitionAllRe.test(val)) {
          ctx.report(
            'web-no-transition-all',
            `${dp}:${line}: 禁止使用 transition-all（改用 transition-colors / transition-opacity / transition-shadow / transition-[...] 明确指定过渡属性）`,
          );
        }
        if (needColorFn) {
          const m = colorFnRe.exec(val);
          if (m) {
            ctx.report(
              'web-hardcoded-color-fn',
              `${dp}:${line}: 禁止硬编码颜色函数 ${m[0].trim()}...（改用 packages/web/src/styles.css @theme tokens）`,
            );
          }
        }
        if (forbidBadgeAccent && badgeAccentRe.test(val)) {
          ctx.report(
            'web-token-scope',
            `${dp}:${line}: badge-accent / badge-accent-soft 仅限工牌与 Avatar 使用（改用 bg-chip / bg-hover / bg-selected / text-fg 等中性令牌）`,
          );
        }
        if (forbidChartRuns && chartRunsRe.test(val)) {
          ctx.report(
            'web-token-scope',
            `${dp}:${line}: chart-runs 仅限图表组件使用（改用 bg-chip / bg-hover / text-fg / text-muted-foreground 等中性令牌）`,
          );
        }
      };
      ctx.traverseAst(file, {
        StringLiteral(path) {
          if (!isInTypePosition(path)) checkLiteral(path.node.value, path.node.loc?.start.line ?? 0);
        },
        TemplateElement(path) {
          if (!isInTypePosition(path))
            checkLiteral(path.node.value.cooked ?? path.node.value.raw, path.node.loc?.start.line ?? 0);
        },
      });
    }
  }
}

function checkStyles(ctx: ContractContext): void {
  const stylesPath = join(ctx.root, 'packages/web/src/styles.css');
  if (
    existsSync(stylesPath) &&
    ctx.hasAnyRule([
      'styles-dark-variant',
      'styles-dark-block',
      'styles-muted-token',
      'styles-radius-4xl',
      'styles-shadow',
      'styles-ui-sdk-layer-order',
      'styles-reduced-motion',
    ])
  ) {
    const css = ctx.stripCssComments(ctx.read(stylesPath));
    const uiSdkLayer = /@layer\s+ui-sdk\s*;/.exec(css);
    const tailwindImport = /@import\s+['"]tailwindcss['"]\s*;/.exec(css);
    if (!uiSdkLayer) {
      ctx.report(
        'styles-ui-sdk-layer-order',
        'packages/web/src/styles.css: 缺少 @layer ui-sdk;（须声明在 @import "tailwindcss"; 之前）',
      );
    } else if (tailwindImport && uiSdkLayer.index > tailwindImport.index) {
      ctx.report(
        'styles-ui-sdk-layer-order',
        `packages/web/src/styles.css:${ctx.lineAt(css, uiSdkLayer.index)}: @layer ui-sdk; 必须声明在 @import "tailwindcss"; 之前`,
      );
    }
    if (
      !/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{\s*\*\s*,\s*\*::before\s*,\s*\*::after\s*\{[^}]*animation-duration\s*:\s*0\.01ms/.test(
        css,
      )
    ) {
      ctx.report(
        'styles-reduced-motion',
        'packages/web/src/styles.css: 缺少全局 @media (prefers-reduced-motion: reduce) 降级规则（须包含 *, *::before, *::after 与 animation-duration: 0.01ms）',
      );
    }
    if (!css.includes('@custom-variant dark (&:where(.dark, .dark *));')) {
      ctx.report(
        'styles-dark-variant',
        'packages/web/src/styles.css: 缺少 @custom-variant dark (&:where(.dark, .dark *));',
      );
    }
    for (const m of css.matchAll(/\.dark(?![\w-])[^;{}]*\{/g)) {
      if (m.index !== undefined)
        ctx.report(
          'styles-dark-block',
          `packages/web/src/styles.css:${ctx.lineAt(css, m.index)}: 禁止定义 .dark 主题块`,
        );
    }
    for (const m of css.matchAll(/--color-muted\s*:\s*var\(\s*--color-muted-foreground\s*\)\s*;/g)) {
      if (m.index !== undefined)
        ctx.report(
          'styles-muted-token',
          `packages/web/src/styles.css:${ctx.lineAt(css, m.index)}: --color-muted 不得等于 var(--color-muted-foreground)`,
        );
    }
    const r4 = readCssToken(ctx, css, '--radius-4xl');
    if (r4?.value !== 'var(--radius-tag)')
      ctx.report(
        'styles-radius-4xl',
        `packages/web/src/styles.css:${r4?.line ?? 1}: --radius-4xl 必须等于 var(--radius-tag)`,
      );
    for (const v of ['--shadow-md', '--shadow-lg']) {
      const t = readCssToken(ctx, css, v);
      if (t?.value !== 'var(--shadow-overlay)')
        ctx.report('styles-shadow', `packages/web/src/styles.css:${t?.line ?? 1}: ${v} 必须等于 var(--shadow-overlay)`);
    }
  }
  if (ctx.hasRule('collapsible-panel-visibility')) {
    for (const file of ctx.walk(join(ctx.root, 'packages/web/src'), /\.css$/)) {
      const css = ctx.stripCssComments(ctx.read(file));
      for (const m of css.matchAll(/[^{};]*collapsible-panel[^{};]*\{/g)) {
        if (m.index === undefined) continue;
        let i = m.index + m[0].length;
        for (let depth = 1; i < css.length && depth > 0; i += 1) {
          if (css[i] === '{') depth += 1;
          else if (css[i] === '}') depth -= 1;
        }
        if (/\bcontent-visibility\s*:/.test(css.slice(m.index + m[0].length, i))) {
          ctx.report(
            'collapsible-panel-visibility',
            `${ctx.rel(file)}:${ctx.lineAt(css, m.index)}: 禁止在 collapsible-panel 上设置 content-visibility`,
          );
        }
      }
    }
  }
}

export const webRulesModule: RuleModule = {
  rules: WEB_RULES,
  run(ctx) {
    checkWebFiles(ctx);
    checkStyles(ctx);
  },
};
