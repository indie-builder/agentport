import type { ContractContext, RuleModule } from './context.js';
import { lineAt, scanTemplateLiteral, skipBalanced } from './scanner.js';

const DB_RULES = ['db-no-process-env', 'db-like-call', 'db-like-sql', 'db-enum-check'] as const;
const likeFix = '改用 packages/db/src/repo/like.ts 的 ilikeContains / likePrefix / containsPattern';
const DB_ENUM_CHECK_ALLOWLIST = new Set([
  'packages/db/src/schema/chat.ts:channel_wakes_status_check',
  'packages/db/src/schema/governance.ts:budget_limits_scope_metric_check',
  'packages/db/src/schema/integrations.ts:webhook_deliveries_status_check',
  'packages/db/src/schema/knowledge-bases.ts:knowledge_model_profiles_dimensions_check',
  'packages/db/src/schema/knowledge-documents.ts:knowledge_document_tags_origin_check',
]);

export const dbRulesModule: RuleModule = {
  rules: DB_RULES,
  run(ctx: ContractContext) {
    if (ctx.hasRule('db-no-process-env')) {
      ctx.checkEnvAccess(ctx.dbFiles, null, (displayPath, line, source) =>
        ctx.report(
          'db-no-process-env',
          `${displayPath}:${line}: db 模块禁止直接访问 ${source}.env（连接串等配置由调用方经 createDb 或参数传入）`,
        ),
      );
    }

    ctx.checkRegexRules([
      {
        rule: 'db-like-call',
        files: ctx.dbFiles,
        pattern: /\b(?:i?like)\s*\(/g,
        filter: (_f, rel) => rel !== 'packages/db/src/repo/like.ts',
        emit: (rel, line, m) =>
          ctx.report(
            'db-like-call',
            `${rel}:${line}: 直接调用 ${m[0].replace(/\($/, '')}（${likeFix}）`,
          ),
      },
      {
        rule: 'db-like-sql',
        files: ctx.dbFiles,
        pattern: /(?<![\w$.])sql\s*`/g,
        filter: (_f, rel) => rel !== 'packages/db/src/repo/like.ts',
        emit: (rel, line, m) => {
          const src = m.input ?? '';
          if (m.index === undefined) return;
          const tpl = scanTemplateLiteral(src, m.index + m[0].length - 1);
          if (
            tpl.expressions.length > 0 &&
            /\b(?:i?like)\b/i.test(tpl.staticText) &&
            !/\b(?:containsPattern|prefixPattern|escapeLike)\b/.test(tpl.exprText)
          ) {
            ctx.report(
              'db-like-sql',
              `${rel}:${line}: sql 模板中未转义的 LIKE/ILIKE（${likeFix}）`,
            );
          }
        },
      },
    ]);

    if (!ctx.hasRule('db-enum-check')) return;
    for (const file of ctx.dbSchemaFiles) {
      const displayPath = ctx.rel(file);
      const code = ctx.readStripped(file);
      for (const m of code.matchAll(/\bcheck\s*\(\s*(['"])([^'"]+)\1\s*,/g)) {
        const checkName = m[2];
        if (!checkName || m.index === undefined) continue;
        const callBody = code.slice(
          m.index,
          skipBalanced(code, m.index + m[0].indexOf('(') + 1, '(', ')'),
        );
        const sqlMatch = callBody.match(/(?<![\w$.])sql\s*`/);
        if (!sqlMatch || sqlMatch.index === undefined) continue;
        const tpl = scanTemplateLiteral(callBody, sqlMatch.index + sqlMatch[0].length - 1);
        if (!/\bin\s*\(/i.test(tpl.staticText) && !/<@\s*array\s*\[/i.test(tpl.staticText))
          continue;
        const hasHardcoded =
          /\bin\s*\([^)]*'/i.test(tpl.staticText) || /<@\s*array\s*\[[^\]]*'/i.test(tpl.staticText);
        if (
          (hasHardcoded || !/\.options\b/.test(tpl.exprText)) &&
          !DB_ENUM_CHECK_ALLOWLIST.has(`${displayPath}:${checkName}`)
        ) {
          ctx.report(
            'db-enum-check',
            `${displayPath}:${lineAt(code, m.index)}: DB check '${checkName}' 未从 @agentport/shared 的 *.options 派生（改用 \${schema}.options 派生枚举，或确认属 DB 内部约束后加入 DB_ENUM_CHECK_ALLOWLIST）`,
          );
        }
      }
    }
  },
};
