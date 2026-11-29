import { dirname, join } from 'node:path';
import type { NodePath } from '@babel/traverse';
import { type AstNode, type PackageRef, resolveExports, resolvePackageRef } from './ast-utils.js';
import { type ContractContext, matchesPackage, type RuleModule, scanJs } from './context.js';

const API_RULES = [
  'router-safe-parse',
  'pino-static',
  'pino-dynamic',
  'api-http-no-module-import',
  'api-no-cross-router-import',
  'api-no-raw-hono-bodylimit',
  'api-no-process-env',
  'api-no-orpc-zod-throw',
  'api-no-raw-dml',
  'error-message-duplicate',
] as const;

const routerRe = /^packages\/api\/src\/modules\/[^/]+\/router\.ts$/;
const routerSafeParseRe = /\binput\.(params|query|body)\.safeParse\b/g;
const apiInfraDirRe = /^packages\/api\/src\/(http|lib|queue)\//;
const apiRouterTargetRe = /^packages\/api\/src\/modules\/[^/]+\/router(?:\.(?:ts|js|tsx|jsx))?$/;

const errorFunctions = new Set(['fail', 'notFound']);
const dbNonTableExports = new Set(
  'createDb newId idSuffix idPrefixes repo schema isCanonicalTimestamp isPgCode default'.split(' '),
);
const sqlIdent = '(?:[a-z_][\\w$]*|"[^"]+"|__expr__)';
const sqlInsertRe = /(?<![.\w$])insert\s+into\b/i;
const sqlDeleteRe = /(?<![.\w$])delete\s+from\b/i;
const sqlUpdateSetRe = new RegExp(
  `(?<![.\\w$])update\\s+(?:only\\s+)?${sqlIdent}(?:\\s*\\.\\s*${sqlIdent})?(?:\\s+(?:as\\s+)?${sqlIdent})?\\s+set\\b`,
  'i',
);
const dmlMethods = ['insert', 'update', 'delete'];

function resolveApiSpecPath(ctx: ContractContext, file: string, specifier: string): string | null {
  const resolved = ctx.resolveModule(file, specifier);
  if (resolved) return ctx.rel(resolved);
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    return ctx.rel(join(dirname(file), specifier));
  }
  const ws = /^@agentport\/api(?:\/(.+))?$/.exec(specifier);
  if (ws) return `packages/api/src/${ws[1] ?? 'index'}`;
  return null;
}

function isZodExpression(
  ctx: ContractContext,
  path: NodePath<AstNode | null>,
  seen = new Set<unknown>(),
): boolean {
  if (path.node === null) return false;
  if (path.isCallExpression() || path.isOptionalCallExpression()) {
    return isZodExpression(ctx, path.get('callee'), seen);
  }
  if (path.isMemberExpression() || path.isOptionalMemberExpression()) {
    return isZodExpression(ctx, path.get('object'), seen);
  }
  if (!path.isIdentifier()) return false;
  const binding = path.scope.getBinding(path.node.name);
  if (!binding) return false;
  const imported = ctx.importedBinding(binding);
  if (imported?.source === 'zod' && imported.name === 'z') return true;
  const declaration = binding.path;
  if (
    !binding.constant ||
    !declaration.isVariableDeclarator() ||
    !declaration.get('id').isIdentifier()
  ) {
    return false;
  }
  if (seen.has(binding)) return false;
  seen.add(binding);
  return isZodExpression(ctx, declaration.get('init'), seen);
}

function bannedThrownErrorKind(ref: PackageRef | null): 'ORPCError' | 'ZodError' | null {
  if (!ref) return null;
  if (
    ref.source.startsWith('@orpc/') &&
    ((ref.path.length === 1 && ref.path[0] === 'ORPCError') ||
      (ref.path.length === 2 && ref.path[0] === 'default' && ref.path[1] === 'ORPCError'))
  ) {
    return 'ORPCError';
  }
  if (
    matchesPackage(ref.source, 'zod') &&
    ref.path.at(-1) === 'ZodError' &&
    (ref.path.length === 1 ||
      (ref.path.length === 2 && (ref.path[0] === 'z' || ref.path[0] === 'default')) ||
      (ref.path.length === 3 && ref.path[0] === 'default' && ref.path[1] === 'z'))
  ) {
    return 'ZodError';
  }
  return null;
}

function isDbSchemaTableRef(ref: PackageRef | null): boolean {
  if (!ref) return false;
  if (ref.source === '@agentport/db') {
    return (
      (ref.path.length === 2 && ref.path[0] === 'schema') ||
      (ref.path.length === 1 && ref.path[0] !== undefined && !dbNonTableExports.has(ref.path[0]))
    );
  }
  if (matchesPackage(ref.source, '@agentport/db/schema')) {
    return ref.path.length === 1 && ref.path[0] !== 'default';
  }
  return false;
}

function isDbRepoRef(ref: PackageRef | null): boolean {
  return ref?.source === '@agentport/db' && ref.path[0] === 'repo';
}

function isDrizzleSqlRef(ref: PackageRef | null): boolean {
  if (!ref || !matchesPackage(ref.source, 'drizzle-orm')) return false;
  return (
    (ref.path.length === 1 && ref.path[0] === 'sql') ||
    (ref.path.length === 2 && ref.path[0] === 'default' && ref.path[1] === 'sql')
  );
}

function findSqlDmlStatement(rawSqlText: string): string | null {
  const stripped = rawSqlText.replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*(?:'|$)/g, ' ');
  if (sqlInsertRe.test(stripped)) return 'INSERT INTO';
  if (sqlDeleteRe.test(stripped)) return 'DELETE FROM';
  if (sqlUpdateSetRe.test(stripped)) return 'UPDATE ... SET';
  return null;
}

function checkApiStaticRules(ctx: ContractContext): void {
  if (ctx.hasRule('router-safe-parse')) {
    for (const file of ctx.apiFiles) {
      const displayPath = ctx.rel(file);
      if (!routerRe.test(displayPath)) continue;
      const code = ctx.readStripped(file);
      for (const m of code.matchAll(routerSafeParseRe)) {
        if (m.index !== undefined && m[1]) {
          ctx.report(
            'router-safe-parse',
            `${displayPath}:${ctx.lineAt(code, m.index)}: router 内对 input.${m[1]} 使用 safeParse（校验只在 @agentport/contract 的 input schema 完成，不在 router.ts 重复 safeParse）`,
          );
        }
      }
    }
  }

  if (ctx.hasAnyRule(['pino-static', 'pino-dynamic'])) {
    for (const file of [...ctx.apiFiles, ...ctx.workerFiles]) {
      for (const imp of ctx.getModuleImports(file)) {
        if (!ctx.matchesPackage(imp.specifier, 'pino')) continue;
        if (imp.isDynamic) {
          ctx.report(
            'pino-dynamic',
            `${ctx.rel(file)}:${imp.line}: 动态引入 pino（改用 @agentport/core/logger 的 createServiceLogger / requestScopedLogger / runScopedLogger）`,
          );
        } else if (!imp.isTypeOnly) {
          ctx.report(
            'pino-static',
            `${ctx.rel(file)}:${imp.line}: 直接引入 pino 值（改用 @agentport/core/logger 的 createServiceLogger / requestScopedLogger / runScopedLogger）`,
          );
        }
      }
    }
  }

  if (
    ctx.hasAnyRule([
      'api-http-no-module-import',
      'api-no-cross-router-import',
      'api-no-raw-hono-bodylimit',
    ])
  ) {
    for (const file of ctx.apiFiles) {
      const displayPath = ctx.rel(file);
      const isInfra = apiInfraDirRe.test(displayPath);
      const isRoutesIndex = displayPath === 'packages/api/src/routes/index.ts';
      const isBodyLimitWrapper = displayPath === 'packages/api/src/http/body-limit.ts';

      for (const imp of ctx.getModuleImports(file)) {
        if (!isBodyLimitWrapper && ctx.matchesPackage(imp.specifier, 'hono/body-limit')) {
          ctx.report(
            'api-no-raw-hono-bodylimit',
            `${displayPath}:${imp.line}: 禁止直接导入 ${imp.specifier}（改用 packages/api/src/http/body-limit.ts 的 requestBodyLimit）`,
          );
        }
        if (!isInfra && isRoutesIndex) continue;
        const targetRel =
          imp.specifier.startsWith('.') || imp.specifier.startsWith('@agentport/api')
            ? resolveApiSpecPath(ctx, file, imp.specifier)
            : null;
        if (!targetRel) continue;
        if (
          isInfra &&
          (targetRel === 'packages/api/src/modules' ||
            targetRel.startsWith('packages/api/src/modules/'))
        ) {
          ctx.report(
            'api-http-no-module-import',
            `${displayPath}:${imp.line}: 基础设施层禁止引入业务模块 ${imp.specifier}（将共享能力下沉到 http/、lib/、@agentport/core 或 @agentport/db）`,
          );
        }
        if (!isRoutesIndex && apiRouterTargetRe.test(targetRel)) {
          ctx.report(
            'api-no-cross-router-import',
            `${displayPath}:${imp.line}: 禁止在 routes/index.ts 之外导入 ${imp.specifier}（路由装配集中于 packages/api/src/routes/index.ts，共享逻辑抽取到同模块 helper 或 @agentport/core/@agentport/db）`,
          );
        }
      }
    }
  }

  if (ctx.hasRule('api-no-process-env')) {
    ctx.checkEnvAccess(ctx.apiFiles, 'packages/api/src/config.ts', (displayPath, line, source) =>
      ctx.report(
        'api-no-process-env',
        `${displayPath}:${line}: 禁止在 config.ts 之外直接访问 ${source}.env（通过 packages/api/src/config.ts 的 Config 注入依赖）`,
      ),
    );
  }
}

function mayHaveDbTableRef(stripped: string): boolean {
  if (!stripped.includes('@agentport/db')) return false;
  if (
    /@agentport\/db\/schema|\b(?:require\s*(?:\?\.\s*)?|import)\s*\(\s*['"`]@agentport\/db/.test(
      stripped,
    )
  ) {
    return true;
  }
  const importRe =
    /\bimport\s*(?:(type)\b\s*)?(\{[^}]*\}|\*\s*as\s+[a-zA-Z_$][\w$]*|[a-zA-Z_$][\w$]*)\s*from\s*(['"])@agentport\/db\3/g;
  let count = 0;
  for (const m of stripped.matchAll(importRe)) {
    count += 1;
    if (m[1]) continue;
    const clause = m[2]?.trim();
    if (!clause?.startsWith('{') || !clause.endsWith('}')) return true;
    for (const rawSpec of clause.slice(1, -1).split(',')) {
      const spec = rawSpec.trim();
      if (!spec || spec.startsWith('type ')) continue;
      const origName = spec.split(/\s+as\s+/)[0]?.trim();
      if (!origName || origName === 'schema' || !dbNonTableExports.has(origName)) return true;
    }
  }
  return count === 0 || count !== (stripped.match(/@agentport\/db/g)?.length ?? 0);
}

function checkApiAstRules(ctx: ContractContext): void {
  const hasThrowRule = ctx.hasRule('api-no-orpc-zod-throw');
  const hasDmlRule = ctx.hasRule('api-no-raw-dml');
  if (!hasThrowRule && !hasDmlRule) return;

  for (const file of ctx.apiFiles) {
    const displayPath = ctx.rel(file);
    const stripped = ctx.readStripped(file);
    const needThrow =
      hasThrowRule &&
      displayPath.startsWith('packages/api/src/modules/') &&
      /\bnew\b/.test(stripped) &&
      /(?:@orpc\/|['"`]zod(?:\/|['"`]))/.test(stripped) &&
      /(?:ORPCError|ZodError)/.test(stripped);
    const hasDmlCall = /(?:\.\s*|\[\s*['"`])(?:insert|update|delete)\b/.test(stripped);
    const needDml =
      hasDmlRule &&
      ((hasDmlCall && mayHaveDbTableRef(stripped)) ||
        (stripped.includes('drizzle-orm') &&
          /\bsql\b/.test(stripped) &&
          (/\braw\b/.test(stripped) || stripped.includes('`')) &&
          /\b(?:insert|update|delete)\b/i.test(stripped)));
    if (!needThrow && !needDml) continue;

    ctx.readModule(file).program.traverse({
      NewExpression(path) {
        if (!needThrow) return;
        const kind = bannedThrownErrorKind(resolvePackageRef(path.get('callee')));
        if (kind) {
          ctx.report(
            'api-no-orpc-zod-throw',
            `${displayPath}:${path.node.loc?.start.line ?? 0}: 业务模块禁止直接抛出 new ${kind}()（统一使用 @agentport/core 的 AppError / fail()（含 extra 扩展负载）走 http/orpc.ts 唯一错误与日志管道）`,
          );
        }
      },
      'CallExpression|OptionalCallExpression'(path) {
        if (!needDml) return;
        const { arguments: args, loc } = path.node;
        const calleePath = ctx.unwrapNodePath(path.get('callee'));
        if (!calleePath.isMemberExpression() && !calleePath.isOptionalMemberExpression()) return;
        const callee = calleePath.node;
        const line = loc?.start.line ?? 0;
        if (
          ctx.isMember(callee, 'raw') &&
          isDrizzleSqlRef(resolvePackageRef(calleePath.get('object')))
        ) {
          const rawSql = ctx.stringLiteral(args[0]);
          const stmt = rawSql === undefined ? null : findSqlDmlStatement(rawSql);
          if (stmt) {
            ctx.report(
              'api-no-raw-dml',
              `${displayPath}:${line}: 禁止在 API 层 sql.raw() 中直接执行 ${stmt}（全部写操作收口至 @agentport/db/src/repo/）`,
            );
          }
          return;
        }
        const method = dmlMethods.find((name) => ctx.isMember(callee, name));
        if (!method || args.length === 0) return;
        if (isDbRepoRef(resolvePackageRef(calleePath.get('object')))) return;
        const arg0 = path.get('arguments.0');
        if (!arg0 || Array.isArray(arg0) || !isDbSchemaTableRef(resolvePackageRef(arg0))) return;
        ctx.report(
          'api-no-raw-dml',
          `${displayPath}:${line}: 禁止在 API 层直接调用 Drizzle 表 DML .${method}()（全部写操作收口至 @agentport/db/src/repo/）`,
        );
      },
      TaggedTemplateExpression(path) {
        if (!needDml || !isDrizzleSqlRef(resolvePackageRef(path.get('tag')))) return;
        const rawSql = path.node.quasi.quasis
          .map((q) => q.value.cooked ?? q.value.raw)
          .join(' __expr__ ');
        const stmt = findSqlDmlStatement(rawSql);
        if (stmt) {
          ctx.report(
            'api-no-raw-dml',
            `${displayPath}:${path.node.loc?.start.line ?? 0}: 禁止在 API 层 sql 模板中直接执行 ${stmt}（全部写操作收口至 @agentport/db/src/repo/）`,
          );
        }
      },
    });
  }
}

type ErrorCallRecord = { constKey?: string; path: string; line: number };
type ResolvedConst = { canonicalKey: string; value: string };

const errAliasOrExoticRe =
  /\b(?:fail|notFound|toolError|AppError|refine|superRefine|z)\s+(?:as|satisfies)\b|\[['"`](?:refine|superRefine)['"`]\]|\b(?:fail|notFound|toolError)\s*(?:\?\.\s*(?:\(|<)|!\s*\(|<)|\.\s*(?:refine|superRefine)\s*(?:\)|!|\?\.\s*(?:\(|<)|<)|\bnew\s+AppError\s*(?:<|!)|\(\s*(?:fail|notFound|toolError|AppError)\b/;
const errIdentRe = /^[a-zA-Z_$][\w$]*$/;
const errCallRe = /^[a-zA-Z_$][\w$]*(?:\??\.[a-zA-Z_$][\w$]*)*\s*\(/;
const memberChainRe = /^[a-zA-Z_$][\w$]*(?:\??\.[a-zA-Z_$][\w$]*|\[[^\]\n]+\])+$/;
const stickyErrCallRe = /(?:fail|notFound|toolError)\s*\(|new\s+AppError\s*\(|\.\s*refine\s*\(/y;

function classifyArg1(ctx: ContractContext, raw: string) {
  let expr = raw.trim();
  while (expr.startsWith('(') && expr.endsWith(')')) {
    if (expr.includes('/')) return { kind: 'babel' as const };
    if (ctx.skipBalancedParens(expr, 1) !== expr.length) break;
    expr = expr.slice(1, -1).trim();
  }
  let splitIdx = -1;
  let hasTernary = false;
  const end = scanJs(expr, 0, {
    onChar(i, ch) {
      if ((ch === '?' && expr[i + 1] === '?') || (ch === '|' && expr[i + 1] === '|')) {
        splitIdx = i + 2;
        hasTernary = false;
        return i + 2;
      }
      if (ch === '?' && expr[i + 1] !== '.') hasTernary = true;
      return undefined;
    },
  });
  if (end < 0) return { kind: 'babel' as const };
  if (splitIdx !== -1) return classifyArg1(ctx, expr.slice(splitIdx));
  if (hasTernary) return { kind: 'skip' as const };
  const q = expr[0];
  if (
    (q === "'" || q === '"' || q === '`') &&
    expr.at(-1) === q &&
    !expr.includes('\\') &&
    !expr.includes('${') &&
    ctx.skipQuoted(expr, 0, q) === expr.length
  ) {
    return { kind: 'literal' as const, value: expr.slice(1, -1) };
  }
  const callHead = errCallRe.exec(expr);
  if ((q === '{' || callHead) && expr.includes('/')) return { kind: 'babel' as const };
  if (
    (q === '`' &&
      expr.at(-1) === '`' &&
      expr.includes('${') &&
      ctx.scanTemplateLiteral(expr, 0).end === expr.length) ||
    (q === '{' && ctx.skipBalancedBraces(expr, 1) === expr.length) ||
    memberChainRe.test(expr) ||
    (callHead && ctx.skipBalancedParens(expr, callHead[0].length) === expr.length)
  ) {
    return { kind: 'skip' as const };
  }
  return errIdentRe.test(expr)
    ? { kind: 'ident' as const, name: expr }
    : { kind: 'babel' as const };
}

function readStaticInit(ctx: ContractContext, src: string, start: number) {
  const ch = src[start];
  if (ch !== "'" && ch !== '"' && ch !== '`' && ch !== '(') return 'non-literal' as const;
  if (ch === '(') return 'complex' as const;
  const end = ch === '`' ? ctx.scanTemplateLiteral(src, start).end : ctx.skipQuoted(src, start, ch);
  const raw = src.slice(start, end);
  const tail = src.slice(end).trimStart();
  if (tail.startsWith('+')) return 'non-literal' as const;
  const clean = /^(?:(?:as\s+const|!)\s*)?(?:;|$|\n)/.test(tail);
  if (ch === '`' && raw.includes('${') && clean) return 'non-literal' as const;
  return raw.includes('\\') || raw.includes('${') || !clean
    ? ('complex' as const)
    : raw.slice(1, -1);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasLocalShadow(src: string, name: string): boolean {
  const id = escapeRegExp(name);
  return new RegExp(
    `\\b(?:const|let|var|using)\\s+(?:\\{[^};]*|\\[[^\\];]*|[^=;\\n]*)(?<![.\\w$])${id}(?![\\w$])` +
      `|\\b(?:function(?:\\s*\\*)?|class)\\s+${id}(?![\\w$])` +
      `|\\b(?:function\\b[^{;]*\\(|catch\\s*\\()[^)]*(?<![.\\w$])${id}(?![\\w$])` +
      `|\\([^()\\n]*(?<![.\\w$])${id}(?![\\w$])[^()\\n]*\\)\\s*(?::[^=>\\n]+)?=>` +
      `|(?<![.\\w$])${id}\\s*=>` +
      `|(?<![.\\w$])${id}\\s*\\??\\s*:(?!:)` +
      `|(?<![.\\w$])${id}(?![\\w$])(?:\\s*:[^=;\\n]+)?\\s*(?<![=!<>])=(?![=>])`,
  ).test(src);
}

function resolveSimpleExportConst(
  ctx: ContractContext,
  file: string,
  name: string,
  cache: Map<string, ResolvedConst | null>,
  seen = new Set<string>(),
): ResolvedConst | null {
  const key = `${file}:${name}`;
  if (cache.has(key) || seen.has(file)) return cache.get(key) ?? null;
  seen.add(file);
  const stripped = ctx.readStripped(file);
  const save = (val: ResolvedConst | null) => {
    cache.set(key, val);
    return val;
  };
  const id = escapeRegExp(name);
  const direct = new RegExp(
    `\\bexport\\s+const\\s+${id}(?![\\w$])(?:\\s*:[^=;\\n]+)?\\s*=\\s*`,
  ).exec(stripped);
  if (direct) {
    const val = readStaticInit(ctx, stripped, direct.index + direct[0].length);
    if (val === 'non-literal') return save(null);
    if (val !== 'complex') return save({ canonicalKey: `e:${file}:${name}`, value: val });
  }
  for (const m of stripped.matchAll(/\bexport\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2/g)) {
    for (const part of (m[1] ?? '').split(',').map((s) => s.trim())) {
      if (!part || part.startsWith('type ')) continue;
      const as = /^([a-zA-Z_$][\w$]*)\s+as\s+([a-zA-Z_$][\w$]*)$/.exec(part);
      const local = as?.[1] ?? (errIdentRe.test(part) ? part : undefined);
      if ((as?.[2] ?? local) === name && local && m[3]) {
        const next = ctx.resolveModule(file, m[3]);
        return save(next ? resolveSimpleExportConst(ctx, next, local, cache, seen) : null);
      }
    }
  }
  if (!new RegExp(`(?<![\\w$])${id}(?![\\w$])`).test(stripped)) {
    const subs: ResolvedConst[] = [];
    for (const m of stripped.matchAll(/\bexport\s*\*\s*from\s*(['"])([^'"]+)\1/g)) {
      const next = m[2] ? ctx.resolveModule(file, m[2]) : undefined;
      const sub = next ? resolveSimpleExportConst(ctx, next, name, cache, seen) : null;
      if (sub) subs.push(sub);
    }
    if (subs.length <= 1) return save(subs[0] ?? null);
  }
  const entry = resolveExports(ctx.readModule, ctx.resolveModule, file, name)[0];
  const rb = entry?.binding;
  if (
    entry &&
    rb?.constant &&
    rb.kind === 'const' &&
    rb.path.isVariableDeclarator() &&
    rb.path.node.id.type === 'Identifier'
  ) {
    const value = ctx.stringLiteral(rb.path.node.init);
    if (value != null)
      return save({ canonicalKey: `e:${entry.file}:${rb.path.node.id.name}`, value });
  }
  return save(null);
}

function checkLocalIdentAssigns(ctx: ContractContext, src: string, name: string) {
  const id = escapeRegExp(name);
  const assignRe = new RegExp(
    `(?<![.\\w$])${id}(?![\\w$])(?:\\s*:[^=;]+)?\\s*(?<![=!<>])=(?![=>])`,
    'g',
  );
  const assigns = [...src.matchAll(assignRe)];
  const typeDeclCount = [
    ...src.matchAll(new RegExp(`\\b(?:const|let|var)\\s+${id}(?![\\w$])\\s*:`, 'g')),
  ].length;
  if (assigns.length === 0 && typeDeclCount === 0) return { needsBabel: false };
  const declRe = new RegExp(
    `\\b(export\\s+)?const\\s+${id}(?![\\w$])(?:\\s*:[^=;]+)?\\s*(?<![=!<>])=(?![=>])\\s*`,
    'g',
  );
  const decls = [...src.matchAll(declRe)];
  if (decls.length !== assigns.length || decls.length < typeDeclCount) {
    return { needsBabel: true };
  }
  let literal: string | undefined;
  let isExportedConst = false;
  for (const m of decls) {
    const val = readStaticInit(ctx, src, m.index + m[0].length);
    if (val === 'non-literal') continue;
    if (val === 'complex' || decls.length > 1) return { needsBabel: true };
    literal = val;
    isExportedConst = Boolean(m[1]);
  }
  return { needsBabel: false, literal, isExportedConst };
}

function scanErrorCalls(ctx: ContractContext, file: string, stripped: string) {
  const literals: string[] = [];
  const importedRefs: { target: string; origName: string }[] = [];
  if (errAliasOrExoticRe.test(stripped)) return { needsBabel: true, literals, importedRefs };
  let imports: Map<string, { spec: string; origName: string }> | null = null;
  let exoticImport = false;
  const getImports = () => {
    if (imports) return imports;
    imports = new Map();
    const impRe = /\bimport\s*(?:[a-zA-Z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2/g;
    for (const m of stripped.matchAll(impRe)) {
      const body = m[1] ?? '';
      if (body.includes("'") || body.includes('"')) exoticImport = true;
      for (const raw of body.split(',')) {
        const p = raw.trim();
        if (!p || p.startsWith('type ') || !m[3]) continue;
        const as = /^([a-zA-Z_$][\w$]*)\s+as\s+([a-zA-Z_$][\w$]*)$/.exec(p);
        if (as?.[1] && as[2]) imports.set(as[2], { spec: m[3], origName: as[1] });
        else if (errIdentRe.test(p)) imports.set(p, { spec: m[3], origName: p });
      }
    }
    return imports;
  };
  let needsBabel = false;
  const end = scanJs(stripped, 0, {
    onCallHit(i, ch, wasDot) {
      if (ch !== '.' && (wasDot || (ch !== 'f' && ch !== 'n' && ch !== 't'))) return undefined;
      stickyErrCallRe.lastIndex = i;
      const m = stickyErrCallRe.exec(stripped);
      if (!m) return undefined;
      const openParen = i + m[0].length - 1;
      let argIdx = 0;
      let arg1Start = -1;
      const arg1End = scanJs(stripped, openParen + 1, {
        onChar(idx, c) {
          if (c === ',') {
            argIdx += 1;
            if (argIdx === 1) arg1Start = idx + 1;
            else if (argIdx === 2) return 'stop';
          } else if (c === ')') return 'stop';
          return undefined;
        },
      });
      if (arg1End < 0) {
        needsBabel = true;
        return 'stop';
      }
      if (arg1Start !== -1 && (argIdx === 1 || argIdx === 2)) {
        const cls = classifyArg1(ctx, stripped.slice(arg1Start, arg1End));
        if (cls.kind === 'literal') literals.push(cls.value);
        else if (cls.kind === 'babel') {
          needsBabel = true;
          return 'stop';
        } else if (cls.kind === 'ident') {
          const imp = getImports().get(cls.name);
          if (exoticImport) {
            needsBabel = true;
            return 'stop';
          }
          if (imp) {
            if (hasLocalShadow(stripped, cls.name)) {
              needsBabel = true;
              return 'stop';
            }
            const target = ctx.resolveModule(file, imp.spec);
            if (target) importedRefs.push({ target, origName: imp.origName });
          } else {
            const local = checkLocalIdentAssigns(ctx, stripped, cls.name);
            if (local.needsBabel) {
              needsBabel = true;
              return 'stop';
            }
            if (local.literal !== undefined) {
              if (local.isExportedConst) importedRefs.push({ target: file, origName: cls.name });
              else literals.push(local.literal);
            }
          }
        }
      }
      return openParen;
    },
  });
  if (needsBabel || end < 0) return { needsBabel: true, literals: [], importedRefs: [] };
  return { needsBabel: false, literals, importedRefs };
}

function collectErrorCallsBabel(
  ctx: ContractContext,
  file: string,
  displayPath: string,
  coreErrors: string,
  mcpErrors: string,
  constCache: Map<string, ResolvedConst | null>,
  callsByMessage: Map<string, ErrorCallRecord[]>,
) {
  const emitted: { value: string; canonicalKey: string }[] = [];
  const matchesDecl = (
    target: string | undefined,
    name: string,
    expectFile: string,
    isClass: boolean,
  ) => {
    const entry = resolveExports(ctx.readModule, ctx.resolveModule, target, name)[0];
    if (!entry || entry.file !== expectFile) return false;
    return isClass
      ? entry.path.isClassDeclaration() && entry.path.node.id?.name === name
      : entry.path.isFunctionDeclaration() && entry.path.node.id?.name === name;
  };
  ctx.readModule(file).program.traverse({
    'CallExpression|OptionalCallExpression|NewExpression'(path) {
      const { arguments: args, loc } = path.node;
      let message = ctx.unwrapExpression(args[1]);
      if (!message) return;
      const calleePath = ctx.unwrapNodePath(path.get('callee'));
      const callee = calleePath.node;
      if (!callee) return;
      const id = callee.type === 'Identifier' ? callee.name : undefined;
      const binding = id ? calleePath.scope.getBinding(id) : undefined;
      const imp = ctx.importedBinding(binding);
      const localCore = file === coreErrors && Boolean(binding?.scope.path.isProgram());
      const valid = path.isNewExpression()
        ? !imp
          ? localCore && binding?.path.isClassDeclaration() && id === 'AppError'
          : (imp.source === '@agentport/core' && imp.name === 'AppError') ||
            matchesDecl(ctx.resolveModule(file, imp.source), imp.name, coreErrors, true)
        : !id
          ? (calleePath.isMemberExpression() || calleePath.isOptionalMemberExpression()) &&
            ctx.isMember(callee, 'refine') &&
            isZodExpression(ctx, calleePath.get('object'))
          : imp?.name === 'toolError'
            ? ctx.resolveModule(file, imp.source) === mcpErrors &&
              matchesDecl(mcpErrors, 'toolError', mcpErrors, false)
            : imp
              ? errorFunctions.has(imp.name) &&
                (imp.source === '@agentport/core' ||
                  (displayPath.startsWith('packages/core/src/') &&
                    ctx.resolveModule(file, imp.source) === coreErrors))
              : errorFunctions.has(id) && localCore && binding?.path.isFunctionDeclaration();
      if (!valid) return;
      while (
        message.type === 'LogicalExpression' &&
        (message.operator === '??' || message.operator === '||')
      ) {
        message = ctx.unwrapExpression(message.right);
        if (!message) return;
      }
      let value: string | undefined;
      let constKey: string | undefined;
      if (message.type === 'Identifier') {
        const rb = path.scope.getBinding(message.name);
        const ic = ctx.importedBinding(rb);
        if (ic) {
          const target = ctx.resolveModule(file, ic.source);
          const res = target ? resolveSimpleExportConst(ctx, target, ic.name, constCache) : null;
          if (res) ({ value, canonicalKey: constKey } = res);
        } else if (
          rb?.constant &&
          rb.path.isVariableDeclarator() &&
          rb.path.node.id.type === 'Identifier'
        ) {
          value = ctx.stringLiteral(rb.path.node.init);
          if (value != null) {
            constKey = rb.scope.path.isProgram()
              ? `e:${file}:${rb.path.node.id.name}`
              : `l:${file}:${rb.path.node.start ?? -1}`;
          }
        }
      } else value = ctx.stringLiteral(message);
      if (value == null) return;
      const calls = callsByMessage.get(value) ?? [];
      calls.push({
        ...(constKey !== undefined ? { constKey } : {}),
        path: displayPath,
        line: loc?.start.line ?? 0,
      });
      callsByMessage.set(value, calls);
      emitted.push({ value, canonicalKey: constKey ?? `f:${file}` });
    },
  });
  return emitted;
}

function checkDuplicateErrorMessages(ctx: ContractContext): void {
  if (!ctx.hasRule('error-message-duplicate')) return;
  const groups = [ctx.apiFiles, ctx.workerFiles, ctx.coreFiles, ctx.sharedFiles, ctx.contractFiles];
  const errorFiles = groups.flat().filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
  const coreErrors = join(ctx.root, 'packages/core/src/errors.ts');
  const mcpErrors = join(ctx.root, 'packages/api/src/lib/mcp.ts');
  let hasRenamedAppError = false;
  const babelFiles = new Set<string>();
  const newOnlyFiles: string[] = [];
  const importedRefs: { caller: string; target: string; origName: string }[] = [];
  const candidates = new Map<string, { files: Set<string>; keys: Set<string> }>();
  const addCandidate = (value: string, key: string, file: string) => {
    const entry = candidates.get(value) ?? { files: new Set(), keys: new Set() };
    entry.files.add(file);
    entry.keys.add(key);
    candidates.set(value, entry);
  };

  for (const file of errorFiles) {
    const stripped = ctx.readStripped(file);
    if (
      !hasRenamedAppError &&
      file !== coreErrors &&
      stripped.includes('AppError') &&
      /\bexport\s*\{[^}]*\bAppError\s+as\b/.test(stripped)
    ) {
      hasRenamedAppError = true;
    }
    const maybeFn =
      /\b(?:fail|notFound)\b/.test(stripped) &&
      (file === coreErrors ||
        stripped.includes('@agentport/core') ||
        (ctx.rel(file).startsWith('packages/core/src/') && stripped.includes('errors')));
    const maybeTool = /\btoolError\b/.test(stripped) && stripped.includes('mcp');
    const hasNew = /\bnew\b/.test(stripped);
    const maybeAppErr = hasNew && /\bAppError\b/.test(stripped);
    const maybeRefine = /\brefine\b/.test(stripped) && /['"`]zod['"`]/.test(stripped);
    if (!maybeFn && !maybeTool && !maybeAppErr && !maybeRefine) {
      if (hasNew) newOnlyFiles.push(file);
      continue;
    }
    const scanned = scanErrorCalls(ctx, file, stripped);
    if (scanned.needsBabel) babelFiles.add(file);
    else {
      for (const val of scanned.literals) addCandidate(val, `f:${file}`, file);
      for (const ref of scanned.importedRefs) importedRefs.push({ caller: file, ...ref });
    }
  }
  if (hasRenamedAppError) for (const file of newOnlyFiles) babelFiles.add(file);

  const constCache = new Map<string, ResolvedConst | null>();
  for (const ref of importedRefs) {
    const res = resolveSimpleExportConst(ctx, ref.target, ref.origName, constCache);
    if (res) addCandidate(res.value, res.canonicalKey, ref.caller);
  }

  const callsByMessage = new Map<string, ErrorCallRecord[]>();
  const babelVisited = new Set<string>();
  const visitBabel = (file: string, recordCandidates = false): void => {
    if (babelVisited.has(file)) return;
    babelVisited.add(file);
    const relPath = ctx.rel(file);
    const items = collectErrorCallsBabel(
      ctx,
      file,
      relPath,
      coreErrors,
      mcpErrors,
      constCache,
      callsByMessage,
    );
    if (recordCandidates)
      for (const item of items) addCandidate(item.value, item.canonicalKey, file);
  };
  for (const file of babelFiles) visitBabel(file, true);
  for (const entry of candidates.values()) {
    if (entry.files.size >= 2 && entry.keys.size >= 2) {
      for (const f of entry.files) visitBabel(f);
    }
  }
  for (const [value, calls] of callsByMessage) {
    if (new Set(calls.map(({ path }) => path)).size < 2) continue;
    const firstKey = calls[0]?.constKey;
    if (firstKey && calls.every((call) => call.constKey === firstKey)) continue;
    const locations = [...new Set(calls.map(({ path, line }) => `${path}:${line}`))].sort();
    ctx.report(
      'error-message-duplicate',
      `错误文案 ${JSON.stringify(value)} 在多个文件重复出现（${locations.join('、')}）；提取到 packages/core/src/errors.ts 或 packages/shared 的命名常量后再引用，API 内部可用 packages/api/src/http/errors.ts`,
    );
  }
}

export const apiRulesModule: RuleModule = {
  rules: API_RULES,
  run(ctx) {
    checkApiStaticRules(ctx);
    checkApiAstRules(ctx);
    checkDuplicateErrorMessages(ctx);
  },
};
