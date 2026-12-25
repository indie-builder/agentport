import { existsSync } from 'node:fs';
import { join } from 'node:path';

import * as A from './context.js';
import type { AstNode, RuleModule } from './context.js';

const DB_ENUM_CHECK_ALLOWLIST = new Set(
  'chat.ts:channel_wakes_status_check governance.ts:budget_limits_scope_metric_check integrations.ts:webhook_deliveries_status_check knowledge-bases.ts:knowledge_model_profiles_dimensions_check knowledge-documents.ts:knowledge_document_tags_origin_check'
    .split(' ')
    .map((s) => `packages/db/src/schema/${s}`),
);
const tplParts = (s: string, q: Extract<AstNode, { type: 'TemplateLiteral' }>) =>
  [
    q.quasis.map((e) => e.value.cooked ?? e.value.raw).join(' '),
    q.expressions.map((e) => s.slice(e.start, e.end)).join(' '),
  ] as const;

export const dbMod: RuleModule = {
  rules: 'db-no-process-env db-like-call db-like-sql db-enum-check db-schema-index-sync db-typeid-single-source'.split(
    ' ',
  ),
  run(ctx) {
    const { flag, report } = ctx;
    const [dbFiles, schemaFiles] = [ctx.pkgFiles('db/src|\\.ts$'), ctx.pkgFiles('db/src/schema|\\.ts$')];
    const likeOpt = { filter: (dp: string, s: string) => dp !== 'packages/db/src/repo/like.ts' && /like/i.test(s) };
    const likeMsg = (m: RegExpExecArray) => `禁直接调 ${m[0].replace(/\($/, '')}`;
    ctx.checkEnv('db-no-process-env', dbFiles, null, 'db 配置须经 createDb 参数传入');
    ctx.regexRules([['db-like-call', dbFiles, /\b(?:i?like)\s*\(/g, likeMsg, likeOpt]]);
    ctx.importRules([
      [
        'db-typeid-single-source',
        ctx.allSrcFiles,
        ['typeid-js'],
        '禁用 typeid-js，统一用 @agentport/db 的 newId / idSuffix',
      ],
    ]);
    if (ctx.hasRule('db-like-sql'))
      for (const f of dbFiles) {
        const src = ctx.read(f);
        if (ctx.rel(f) === 'packages/db/src/repo/like.ts' || !/like/i.test(src) || !/sql\s*`/.test(src)) continue;
        ctx.visit(f, {
          TaggedTemplateExpression(n) {
            if (n.tag.type !== 'Identifier' || n.tag.name !== 'sql' || !n.quasi.expressions.length) return;
            const [st, ex] = tplParts(src, n.quasi);
            if (/\b(?:i?like)\b/i.test(st) && !/\b(?:containsPattern|prefixPattern|escapeLike)\b/.test(ex))
              flag('db-like-sql', f, n.start, 'sql 模板未转义 LIKE/ILIKE');
          },
        });
      }
    if (ctx.hasRule('db-enum-check'))
      for (const f of schemaFiles) {
        const [dp, src] = [ctx.rel(f), ctx.read(f)];
        if (!src.includes('check(')) continue;
        ctx.visit(f, {
          CallExpression(n) {
            if (n.callee.type !== 'Identifier' || n.callee.name !== 'check') return;
            const [name, a1] = [A.strLit(n.arguments[0]), A.unwrap(n.arguments[1])];
            if (!name || a1?.type !== 'TaggedTemplateExpression' || A.nameOf(a1.tag) !== 'sql') return;
            const [st, ex] = tplParts(src, a1.quasi);
            if (!/\bin\s*\(/i.test(st) && !/<@\s*array\s*\[/i.test(st)) return;
            const hardcoded = /\bin\s*\([^)]*'/i.test(st) || /<@\s*array\s*\[[^\]]*'/i.test(st);
            if ((hardcoded || !/\.options\b/.test(ex)) && !DB_ENUM_CHECK_ALLOWLIST.has(`${dp}:${name}`))
              flag('db-enum-check', f, n.start, `check '${name}' 未从 *.options 派生`);
          },
        });
      }
    const idx = join(ctx.root, 'packages/db/src/schema/index.ts');
    if (!existsSync(idx)) return report('db-schema-index-sync', 'packages/db/src/schema/index.ts 不存在');
    const exported = new Set<string>();
    for (const st of ctx.parseOxc(idx).program.body)
      if (
        (st.type === 'ExportAllDeclaration' || st.type === 'ExportNamedDeclaration') &&
        st.exportKind !== 'type' &&
        st.source
      ) {
        const t = ctx.resolveModule(idx, st.source.value);
        if (t) exported.add(t);
      }
    for (const f of schemaFiles) {
      const dp = ctx.rel(f);
      if (dp !== 'packages/db/src/schema/index.ts' && dp !== 'packages/db/src/schema/helpers.ts' && !exported.has(f))
        report('db-schema-index-sync', `${dp}: 未在 schema/index.ts 中 re-export`);
    }
  },
};
