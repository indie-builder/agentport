import { existsSync } from 'node:fs';
import { join } from 'node:path';
import traverse from '@babel/traverse';
import { isInTypePosition } from './ast-utils.js';
import type { ContractContext, RuleModule } from './context.js';
import { lineAt, scanTemplateLiteral, skipBalanced, skipQuoted, stripComments } from './scanner.js';

const WEB_RULES = [
  'web-banned-primitive',
  'lucide-icon-size',
  'web-hardcoded-hex',
  'button-variants-concat',
  'web-localstorage',
  'web-no-dark-variant',
  'styles-dark-variant',
  'styles-dark-block',
  'styles-muted-token',
  'styles-radius-4xl',
  'styles-shadow',
  'collapsible-panel-visibility',
] as const;

const iconRe = /import\s*\{([^}]*)\}\s*from\s*['"]lucide-react['"]/;
const webDarkVariantRe =
  /(?:^|[\s'"`])(?:(?:[a-z0-9_*\-@]+(?:\/[a-z0-9_-]+)?(?:\[[^\]]*\])?(?:\/[a-z0-9_-]+)?|\[[^\]]+\]):)*dark:[a-z0-9![(\-@*]/i;

function findButtonVariantsConcatViolations(code: string): number[] {
  const lines = new Set<number>();
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === "'" || ch === '"') i = skipQuoted(code, i, ch) - 1;
    else if (ch === '`') {
      const tpl = scanTemplateLiteral(code, i);
      for (const expr of tpl.expressions)
        if (/\bbuttonVariants\s*\(/.test(expr.expr)) lines.add(lineAt(code, i));
      i = tpl.end - 1;
    }
  }
  for (const m of code.matchAll(/\+\s*buttonVariants\s*\(/g))
    if (m.index !== undefined) lines.add(lineAt(code, m.index));
  for (const m of code.matchAll(/\bbuttonVariants\s*\(/g)) {
    if (
      m.index !== undefined &&
      /^\s*\+/.test(code.slice(skipBalanced(code, m.index + m[0].length, '(', ')')))
    ) {
      lines.add(lineAt(code, m.index));
    }
  }
  return [...lines].sort((a, b) => a - b);
}

function readCssToken(css: string, name: string) {
  const m = css.match(
    new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*([^;]+);`),
  );
  return m && m[1] !== undefined && m.index !== undefined
    ? { value: m[1].trim(), line: lineAt(css, m.index) }
    : null;
}

function checkWebFiles(ctx: ContractContext) {
  ctx.checkImportRules([
    {
      rule: 'web-banned-primitive',
      files: ctx.webFiles,
      forbidden: ['@radix-ui', '@base-ui'],
      emit: (f, imp) =>
        ctx.report(
          'web-banned-primitive',
          `${ctx.rel(f)}:${imp.line}: 引入 ${imp.specifier}（改用 @ui-sdk/react 或 packages/web/src/components/ui/）`,
        ),
    },
  ]);
  ctx.checkRegexRules([
    {
      rule: 'web-hardcoded-hex',
      files: ctx.webFiles,
      pattern: /#[0-9a-fA-F]{3,8}\b/g,
      filter: (f) => !f.includes('/components/ui/'),
      emit: (rel, line, m) =>
        ctx.report('web-hardcoded-hex', `${rel}:${line}: 硬编码色值 ${m[0]}（用 @theme token）`),
    },
    {
      rule: 'web-localstorage',
      files: ctx.webFiles,
      pattern: /\bwindow\.localStorage\b|\blocalStorage\./g,
      filter: (_f, rel) => rel !== 'packages/web/src/lib/storage.ts',
      emit: (rel, line) =>
        ctx.report(
          'web-localstorage',
          `${rel}:${line}: 直接访问 localStorage（改用 packages/web/src/lib/storage.ts 的 readStorage / writeStorage）`,
        ),
    },
  ]);

  const checkIcon = ctx.hasRule('lucide-icon-size');
  const checkBtn = ctx.hasRule('button-variants-concat');
  const checkDark = ctx.hasRule('web-no-dark-variant');
  if (!checkIcon && !checkBtn && !checkDark) return;

  for (const file of ctx.webFiles) {
    const rel = ctx.rel(file);
    if (checkIcon && !file.endsWith('App.tsx')) {
      const src = ctx.read(file);
      const m = src.match(iconRe);
      if (m?.[1]) {
        for (const name of m[1]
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
                `${rel}:${lineAt(src, t.index)}: lucide 图标 ${name} 逐个传 strokeWidth/size`,
              );
            }
          }
        }
      }
    }
    if (checkBtn) {
      for (const line of findButtonVariantsConcatViolations(ctx.readStripped(file))) {
        ctx.report(
          'button-variants-concat',
          `${rel}:${line}: 拼接 buttonVariants 类名（改用 cn(buttonVariants(...), ...)（见 packages/web/src/lib/cn.ts））`,
        );
      }
    }
    if (checkDark) {
      const reportDark = (line: number) =>
        ctx.report(
          'web-no-dark-variant',
          `${rel}:${line}: 禁止使用 dark: 变体类（本项目仅亮色，删除无用 dark: 类）`,
        );
      traverse(ctx.readModule(file).ast, {
        StringLiteral(p) {
          if (!isInTypePosition(p) && webDarkVariantRe.test(p.node.value))
            reportDark(p.node.loc?.start.line ?? 0);
        },
        TemplateElement(p) {
          if (
            !isInTypePosition(p) &&
            webDarkVariantRe.test(p.node.value.cooked ?? p.node.value.raw)
          )
            reportDark(p.node.loc?.start.line ?? 0);
        },
      });
    }
  }
}

function checkStyles(ctx: ContractContext) {
  const stylesPath = join(ctx.root, 'packages/web/src/styles.css');
  if (
    existsSync(stylesPath) &&
    ctx.hasAnyRule([
      'styles-dark-variant',
      'styles-dark-block',
      'styles-muted-token',
      'styles-radius-4xl',
      'styles-shadow',
    ])
  ) {
    const css = stripComments(ctx.read(stylesPath), true);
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
          `packages/web/src/styles.css:${lineAt(css, m.index)}: 禁止定义 .dark 主题块`,
        );
    }
    for (const m of css.matchAll(
      /--color-muted\s*:\s*var\(\s*--color-muted-foreground\s*\)\s*;/g,
    )) {
      if (m.index !== undefined)
        ctx.report(
          'styles-muted-token',
          `packages/web/src/styles.css:${lineAt(css, m.index)}: --color-muted 不得等于 var(--color-muted-foreground)`,
        );
    }
    const radius4xl = readCssToken(css, '--radius-4xl');
    if (radius4xl?.value !== 'var(--radius-tag)') {
      ctx.report(
        'styles-radius-4xl',
        `packages/web/src/styles.css:${radius4xl?.line ?? 1}: --radius-4xl 必须等于 var(--radius-tag)`,
      );
    }
    for (const shadowVar of ['--shadow-md', '--shadow-lg']) {
      const tok = readCssToken(css, shadowVar);
      if (tok?.value !== 'var(--shadow-overlay)') {
        ctx.report(
          'styles-shadow',
          `packages/web/src/styles.css:${tok?.line ?? 1}: ${shadowVar} 必须等于 var(--shadow-overlay)`,
        );
      }
    }
  }

  if (!ctx.hasRule('collapsible-panel-visibility')) return;
  for (const file of ctx.walk(join(ctx.root, 'packages/web/src'), /\.css$/)) {
    const css = stripComments(ctx.read(file), true);
    for (const m of css.matchAll(/[^{};]*collapsible-panel[^{};]*\{/g)) {
      if (m.index === undefined) continue;
      const start = m.index + m[0].length;
      if (/\bcontent-visibility\s*:/.test(css.slice(start, skipBalanced(css, start, '{', '}')))) {
        ctx.report(
          'collapsible-panel-visibility',
          `${ctx.rel(file)}:${lineAt(css, m.index)}: 禁止在 collapsible-panel 上设置 content-visibility`,
        );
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
