import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { RuleModule } from './context.js';

const DB_RULES = [
  'db-no-process-env',
  'db-like-call',
  'db-like-sql',
  'db-enum-check',
  'db-schema-index-sync',
  'db-typeid-single-source',
] as const;
const likeFix = '改用 packages/db/src/repo/like.ts 的 ilikeContains / likePrefix / containsPattern';
const DB_ENUM_CHECK_ALLOWLIST = new Set([
  'packages/db/src/schema/chat.ts:channel_wakes_status_check',
  'packages/db/src/schema/governance.ts:budget_limits_scope_metric_check',
  'packages/db/src/schema/integrations.ts:webhook_deliveries_status_check',
  'packages/db/src/schema/knowledge-bases.ts:knowledge_model_profiles_dimensions_check',
  'packages/db/src/schema/knowledge-documents.ts:knowledge_document_tags_origin_check',
]);

const tplParts = (
  src: string,
  q: {
    quasis: { value: { cooked?: string | null; raw: string } }[];
    expressions: { start?: number | null; end?: number | null }[];
  },
) => ({
  staticText: q.quasis.map((el) => el.value.cooked ?? el.value.raw).join(' '),
  exprText: q.expressions.map((e) => src.slice(e.start ?? 0, e.end ?? 0)).join(' '),
});

export const dbRulesModule: RuleModule = {
  rules: DB_RULES,
  run(ctx) {
    if (ctx.hasRule('db-no-process-env')) {
      ctx.checkEnvAccess(ctx.dbFiles, null, (dp, line, src) =>
        ctx.report(
          'db-no-process-env',
          `${dp}:${line}: db 模块禁止直接访问 ${src}.env（连接串等配置由调用方经 createDb 或参数传入）`,
        ),
      );
    }
    if (ctx.hasAnyRule(['db-like-call', 'db-like-sql'])) {
      for (const file of ctx.dbFiles) {
        const dp = ctx.rel(file);
        if (dp === 'packages/db/src/repo/like.ts') continue;
        const src = ctx.read(file);
        if (!/like/i.test(src)) continue;
        if (ctx.hasRule('db-like-call')) {
          for (const m of src.matchAll(/\b(?:i?like)\s*\(/g)) {
            if (m.index !== undefined)
              ctx.report(
                'db-like-call',
                `${dp}:${ctx.lineAt(src, m.index)}: 直接调用 ${m[0].replace(/\($/, '')}（${likeFix}）`,
              );
          }
        }
        if (ctx.hasRule('db-like-sql') && /sql\s*`/.test(src)) {
          ctx.readModule(file).program.traverse({
            TaggedTemplateExpression({ node }) {
              if (node.tag.type !== 'Identifier' || node.tag.name !== 'sql' || !node.quasi.expressions.length) return;
              const { staticText, exprText } = tplParts(src, node.quasi);
              if (
                /\b(?:i?like)\b/i.test(staticText) &&
                !/\b(?:containsPattern|prefixPattern|escapeLike)\b/.test(exprText)
              ) {
                ctx.report(
                  'db-like-sql',
                  `${dp}:${node.loc?.start.line ?? 0}: sql 模板中未转义的 LIKE/ILIKE（${likeFix}）`,
                );
              }
            },
          });
        }
      }
    }
    if (ctx.hasRule('db-enum-check')) {
      for (const file of ctx.dbSchemaFiles) {
        const dp = ctx.rel(file);
        const src = ctx.read(file);
        if (!src.includes('check(')) continue;
        ctx.readModule(file).program.traverse({
          CallExpression({ node }) {
            if (node.callee.type !== 'Identifier' || node.callee.name !== 'check') return;
            const checkName = ctx.stringLiteral(node.arguments[0]);
            const arg1 = ctx.unwrapExpression(node.arguments[1]);
            if (
              !checkName ||
              arg1?.type !== 'TaggedTemplateExpression' ||
              arg1.tag.type !== 'Identifier' ||
              arg1.tag.name !== 'sql'
            )
              return;
            const { staticText, exprText } = tplParts(src, arg1.quasi);
            if (!/\bin\s*\(/i.test(staticText) && !/<@\s*array\s*\[/i.test(staticText)) return;
            const hardcoded = /\bin\s*\([^)]*'/i.test(staticText) || /<@\s*array\s*\[[^\]]*'/i.test(staticText);
            if ((hardcoded || !/\.options\b/.test(exprText)) && !DB_ENUM_CHECK_ALLOWLIST.has(`${dp}:${checkName}`)) {
              ctx.report(
                'db-enum-check',
                `${dp}:${node.loc?.start.line ?? 0}: DB check '${checkName}' 未从 @agentport/shared 的 *.options 派生（改用 \${schema}.options 派生枚举，或确认属 DB 内部约束后加入 DB_ENUM_CHECK_ALLOWLIST）`,
              );
            }
          },
        });
      }
    }
    if (ctx.hasRule('db-schema-index-sync')) {
      const indexPath = join(ctx.packagesDir, 'db/src/schema/index.ts');
      if (!existsSync(indexPath)) {
        ctx.report(
          'db-schema-index-sync',
          'packages/db/src/schema/index.ts 不存在（须统一 re-export 所有 schema 文件）',
        );
      } else {
        const exported = new Set<string>();
        for (const stmt of ctx.readModule(indexPath).program.node.body) {
          if (
            (stmt.type === 'ExportAllDeclaration' || stmt.type === 'ExportNamedDeclaration') &&
            stmt.exportKind !== 'type' &&
            stmt.source
          ) {
            const target = ctx.resolveModule(indexPath, stmt.source.value);
            if (target) exported.add(target);
          }
        }
        for (const file of ctx.dbSchemaFiles) {
          const dp = ctx.rel(file);
          if (dp === 'packages/db/src/schema/index.ts' || dp === 'packages/db/src/schema/helpers.ts') continue;
          if (!exported.has(file)) {
            ctx.report(
              'db-schema-index-sync',
              `${dp}: 未在 packages/db/src/schema/index.ts 中 re-export（在 index.ts 添加 export * from './...'）`,
            );
          }
        }
      }
    }
    if (ctx.hasRule('db-typeid-single-source')) {
      for (const file of ctx.allSrcFiles) {
        const dp = ctx.rel(file);
        if (dp === 'packages/db/src/id.ts') continue;
        for (const imp of ctx.getModuleImports(file)) {
          if (ctx.matchesPackage(imp.specifier, 'typeid-js')) {
            ctx.report(
              'db-typeid-single-source',
              `${dp}:${imp.line}: 禁止在 packages/db/src/id.ts 之外导入 ${imp.specifier}（改用 @agentport/db 导出的 newId / idPrefixes / idSuffix）`,
            );
          }
        }
      }
    }
  },
};
