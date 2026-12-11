import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { isInTypePosition, nameOf } from './ast-utils.js';
import type { ContractContext, RuleModule } from './context.js';

const WEB_RULES = [
  'web-banned-primitive',
  'web-no-openui-react-ui',
  'web-ui-sdk-subpath-only',
  'web-use-zod-form',
  'web-no-nested-form',
  'web-zustand-selector-required',
  'web-protected-create-fan',
  'web-markdown-clobber-prefix',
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
  const [
    chkPrim,
    chkOpenUi,
    chkUiSdkSubpath,
    chkUseZodForm,
    chkNoNestedForm,
    chkZustandSelector,
    chkIcon,
    chkHex,
    chkColorFn,
    chkTokenScope,
    chkBtn,
    chkStor,
    chkDark,
    chkTransAll,
  ] = [
    'web-banned-primitive',
    'web-no-openui-react-ui',
    'web-ui-sdk-subpath-only',
    'web-use-zod-form',
    'web-no-nested-form',
    'web-zustand-selector-required',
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
    !chkUiSdkSubpath &&
    !chkUseZodForm &&
    !chkNoNestedForm &&
    !chkZustandSelector &&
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
    if (chkPrim || chkOpenUi || chkUiSdkSubpath) {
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
        if (chkUiSdkSubpath && imp.specifier === '@ui-sdk/react') {
          ctx.report(
            'web-ui-sdk-subpath-only',
            `${dp}:${imp.line}: 禁止从 '@ui-sdk/react' 根入口导入（改用子路径 @ui-sdk/react/<component>）`,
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
    if (chkStor && dp !== 'packages/web/src/lib/storage.ts' && src.includes('localStorage')) {
      for (const m of src.matchAll(/\bwindow\.localStorage\b|\blocalStorage\./g)) {
        if (m.index !== undefined)
          ctx.report(
            'web-localstorage',
            `${dp}:${ctx.lineAt(src, m.index)}: 直接访问 localStorage（改用 packages/web/src/lib/storage.ts 的 readStorage / writeStorage）`,
          );
      }
    }
    const maybeBtn = chkBtn && src.includes('buttonVariants');
    const maybeZodForm =
      chkUseZodForm && dp !== 'packages/web/src/lib/use-zod-form.ts' && src.includes('react-hook-form');
    const maybeNestedForm = chkNoNestedForm && src.includes('<form');
    const maybeZustand = chkZustandSelector && src.includes('useChatStore');
    const stripped =
      maybeBtn ||
      maybeZodForm ||
      maybeNestedForm ||
      maybeZustand ||
      chkDark ||
      chkTransAll ||
      chkColorFn ||
      chkTokenScope
        ? ctx.readStripped(file)
        : '';

    const needBtn =
      maybeBtn && stripped.includes('buttonVariants') && (stripped.includes('${') || stripped.includes('+'));
    const needZodForm = maybeZodForm && stripped.includes('react-hook-form');
    const needNestedForm = maybeNestedForm && stripped.includes('<form');
    const needZustand = maybeZustand && stripped.includes('useChatStore');
    const needDark = chkDark && /dark:[a-z0-9![(\-@*]/i.test(stripped);
    const needTransAll = chkTransAll && transitionAllRe.test(stripped);
    const needColorFn = chkColorFn && !file.includes('/components/ui/') && colorFnRe.test(stripped);
    const forbidBadgeAccent = chkTokenScope && !badgeAccentAllowed.has(dp) && badgeAccentRe.test(stripped);
    const forbidChartRuns =
      chkTokenScope && !chartRunsAllowed.has(dp) && !/chart/i.test(dp) && chartRunsRe.test(stripped);
    const needLiterals = needDark || needTransAll || needColorFn || forbidBadgeAccent || forbidChartRuns;

    if (needBtn || needZodForm || needNestedForm || needZustand || needLiterals) {
      const btnLines = new Set<number>();
      let formDepth = 0;
      const isBtnCall = (n: { type: string; callee?: { type: string; name?: string } }) =>
        (n.type === 'CallExpression' || n.type === 'OptionalCallExpression') &&
        n.callee?.type === 'Identifier' &&
        n.callee.name === 'buttonVariants';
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
        ImportDeclaration({ node }) {
          if (!needZodForm || node.importKind === 'type' || node.source.value !== 'react-hook-form') return;
          for (const s of node.specifiers) {
            if (s.type === 'ImportSpecifier' && s.importKind !== 'type' && nameOf(s.imported) === 'useForm') {
              ctx.report(
                'web-use-zod-form',
                `${dp}:${s.loc?.start.line ?? node.loc?.start.line ?? 0}: 禁止直接从 'react-hook-form' 导入 useForm（改用 packages/web/src/lib/use-zod-form.ts 的 useZodForm）`,
              );
            }
          }
        },
        JSXElement: {
          enter(path) {
            if (!needNestedForm) return;
            const name = path.node.openingElement.name;
            if (name.type === 'JSXIdentifier' && name.name === 'form') {
              if (formDepth > 0) {
                ctx.report(
                  'web-no-nested-form',
                  `${dp}:${path.node.loc?.start.line ?? 0}: 禁止在 <form> 内嵌套 <form>（将内层或外层改为非表单容器，或拆出独立表单组件）`,
                );
              }
              formDepth += 1;
            }
          },
          exit(path) {
            if (!needNestedForm) return;
            const name = path.node.openingElement.name;
            if (name.type === 'JSXIdentifier' && name.name === 'form') formDepth -= 1;
          },
        },
        'CallExpression|OptionalCallExpression'({ node }) {
          if (!needZustand || node.arguments.length !== 0) return;
          const callee = ctx.unwrapExpression(node.callee);
          if (callee?.type === 'Identifier' && callee.name === 'useChatStore') {
            ctx.report(
              'web-zustand-selector-required',
              `${dp}:${node.loc?.start.line ?? 0}: 调用 useChatStore() 时禁止无参全量订阅（必须传入原子选择器，例如 useChatStore((s) => s.xxx) 或 useShallow）`,
            );
          }
        },
        TemplateLiteral({ node }) {
          if (!needBtn) return;
          for (const e of node.expressions) {
            if (isBtnCall(e) || src.slice(e.start ?? 0, e.end ?? 0).includes('buttonVariants(')) {
              btnLines.add(node.loc?.start.line ?? 0);
            }
          }
        },
        BinaryExpression({ node }) {
          if (needBtn && node.operator === '+' && (isBtnCall(node.left) || isBtnCall(node.right))) {
            btnLines.add(node.loc?.start.line ?? 0);
          }
        },
        StringLiteral(path) {
          if (needLiterals && !isInTypePosition(path)) checkLiteral(path.node.value, path.node.loc?.start.line ?? 0);
        },
        TemplateElement(path) {
          if (needLiterals && !isInTypePosition(path))
            checkLiteral(path.node.value.cooked ?? path.node.value.raw, path.node.loc?.start.line ?? 0);
        },
      });

      for (const line of [...btnLines].sort((a, b) => a - b)) {
        ctx.report(
          'button-variants-concat',
          `${dp}:${line}: 拼接 buttonVariants 类名（改用 cn(buttonVariants(...), ...)（见 packages/web/src/lib/cn.ts））`,
        );
      }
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

function checkProtectedWebFiles(ctx: ContractContext): void {
  if (ctx.hasRule('web-protected-create-fan')) {
    const dp = 'packages/web/src/pages/agents/agents-page.tsx';
    const file = join(ctx.root, dp);
    if (!existsSync(file)) {
      ctx.report(
        'web-protected-create-fan',
        `${dp}: 缺少受保护的创建入口页面（必须保留 agent-create-fan、新建专家 与 创建数字分身 双入口卡片）`,
      );
    } else {
      const src = ctx.readStripped(file);
      const bodyStart = src.indexOf('<PageBody');
      const fanStart = src.indexOf('agent-create-fan', bodyStart >= 0 ? bodyStart : 0);
      const endCandidates =
        fanStart >= 0 ? [src.indexOf('</>', fanStart), src.indexOf('</ul>', fanStart)].filter((i) => i > fanStart) : [];
      const fanEnd = endCandidates.length ? Math.min(...endCandidates) : src.length;
      const fanBlock = fanStart >= 0 ? src.slice(fanStart, fanEnd) : '';
      for (const token of ['agent-create-fan', '新建专家', '创建数字分身']) {
        if (!fanBlock.includes(token)) {
          ctx.report(
            'web-protected-create-fan',
            `${dp}: 缺少受保护的创建入口标记 "${token}"（禁止删除或合并 新建专家 / 创建数字分身 双入口卡片）`,
          );
        }
      }
    }
  }
  if (ctx.hasRule('web-markdown-clobber-prefix')) {
    const dp = 'packages/web/src/components/markdown.tsx';
    const file = join(ctx.root, dp);
    if (!existsSync(file)) {
      ctx.report(
        'web-markdown-clobber-prefix',
        `${dp}: 缺少 Markdown 组件文件，无法校验 clobberPrefix: ''（必须保留以防 rehype-sanitize 破坏 TOC 锚点）`,
      );
    } else if (!/clobberPrefix\s*:\s*(['"])\1/.test(ctx.readStripped(file))) {
      ctx.report(
        'web-markdown-clobber-prefix',
        `${dp}: rehype-sanitize 配置必须保留 clobberPrefix: ''（防止破坏 Markdown TOC 锚点）`,
      );
    }
  }
}

export const webRulesModule: RuleModule = {
  rules: WEB_RULES,
  run(ctx) {
    checkWebFiles(ctx);
    checkProtectedWebFiles(ctx);
    checkStyles(ctx);
  },
};
