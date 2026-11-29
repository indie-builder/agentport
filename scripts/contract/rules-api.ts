import { dirname, join } from 'node:path';
import traverse, { type NodePath } from '@babel/traverse';
import {
  type AstNode,
  importedBinding,
  isMember,
  type PackageRef,
  resolvePackageRef,
  resolveSingleExport,
  stringLiteral,
  unwrapExpression,
} from './ast-utils.js';
import { type ContractContext, matchesPackage, type RuleModule } from './context.js';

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
const apiInfraDirRe = /^packages\/api\/src\/(http|lib|queue)\//;
const apiRouterTargetRe = /^packages\/api\/src\/modules\/[^/]+\/router(?:\.(?:ts|js|tsx|jsx))?$/;
const errorFunctions = new Set(['fail', 'notFound']);
const dbNonTableExports = new Set(
  'createDb newId idSuffix idPrefixes repo schema isCanonicalTimestamp isPgCode default'.split(' '),
);
const sqlIdent = '(?:[a-z_][\\w$]*|"[^"]+"|__expr__)';
const sqlUpdateSetRe = new RegExp(
  `(?<![.\\w$])update\\s+(?:only\\s+)?${sqlIdent}(?:\\s*\\.\\s*${sqlIdent})?(?:\\s+(?:as\\s+)?${sqlIdent})?\\s+set\\b`,
  'i',
);

function resolveApiSpecPath(ctx: ContractContext, file: string, spec: string): string | null {
  const resolved = ctx.resolveModule(file, spec);
  if (resolved) return ctx.rel(resolved);
  if (spec.startsWith('./') || spec.startsWith('../')) return ctx.rel(join(dirname(file), spec));
  const ws = /^@agentport\/api(?:\/(.+))?$/.exec(spec);
  return ws ? `packages/api/src/${ws[1] ?? 'index'}` : null;
}

function isZodExpression(path: NodePath<AstNode | null>, seen = new Set<unknown>()): boolean {
  if (path.node === null) return false;
  if (path.isCallExpression() || path.isOptionalCallExpression())
    return isZodExpression(path.get('callee'), seen);
  if (path.isMemberExpression() || path.isOptionalMemberExpression())
    return isZodExpression(path.get('object'), seen);
  if (!path.isIdentifier()) return false;
  const b = path.scope.getBinding(path.node.name);
  if (!b) return false;
  const imp = importedBinding(b);
  if (imp?.source === 'zod' && imp.name === 'z') return true;
  const d = b.path;
  if (!b.constant || !d.isVariableDeclarator() || !d.get('id').isIdentifier() || seen.has(b))
    return false;
  seen.add(b);
  return isZodExpression(d.get('init'), seen);
}

function bannedThrownErrorKind(ref: PackageRef | null): 'ORPCError' | 'ZodError' | null {
  if (!ref) return null;
  const key = ref.path.join('.');
  if (ref.source.startsWith('@orpc/') && (key === 'ORPCError' || key === 'default.ORPCError'))
    return 'ORPCError';
  if (
    matchesPackage(ref.source, 'zod') &&
    ['ZodError', 'z.ZodError', 'default.ZodError', 'default.z.ZodError'].includes(key)
  )
    return 'ZodError';
  return null;
}

const isDbSchemaTableRef = (ref: PackageRef | null): boolean =>
  Boolean(
    ref &&
      ((ref.source === '@agentport/db' &&
        ((ref.path.length === 2 && ref.path[0] === 'schema') ||
          (ref.path.length === 1 &&
            ref.path[0] !== undefined &&
            !dbNonTableExports.has(ref.path[0])))) ||
        (matchesPackage(ref.source, '@agentport/db/schema') &&
          ref.path.length === 1 &&
          ref.path[0] !== 'default')),
  );

const isDrizzleSqlRef = (ref: PackageRef | null): boolean =>
  Boolean(
    ref &&
      matchesPackage(ref.source, 'drizzle-orm') &&
      (ref.path.join('.') === 'sql' || ref.path.join('.') === 'default.sql'),
  );

function findSqlDmlStatement(rawSqlText: string): string | null {
  const stripped = rawSqlText.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g, ' ');
  if (/(?<![.\w$])insert\s+into\b/i.test(stripped)) return 'INSERT INTO';
  if (/(?<![.\w$])delete\s+from\b/i.test(stripped)) return 'DELETE FROM';
  return sqlUpdateSetRe.test(stripped) ? 'UPDATE ... SET' : null;
}

function checkApiStaticRules(ctx: ContractContext) {
  ctx.checkRegexRules([
    {
      rule: 'router-safe-parse',
      files: ctx.apiFiles,
      pattern: /\binput\.(params|query|body)\.safeParse\b/g,
      stripped: true,
      filter: (_f, rel) => routerRe.test(rel),
      emit: (rel, line, m) =>
        ctx.report(
          'router-safe-parse',
          `${rel}:${line}: router 内对 input.${m[1] ?? ''} 使用 safeParse（校验只在 @agentport/contract 的 input schema 完成，不在 router.ts 重复 safeParse）`,
        ),
    },
  ]);

  const pinoHint =
    '改用 @agentport/core/logger 的 createServiceLogger / requestScopedLogger / runScopedLogger';
  const pinoFiles = [...ctx.apiFiles, ...ctx.workerFiles];
  ctx.checkImportRules([
    {
      rule: 'pino-dynamic',
      files: pinoFiles,
      match: (i) => matchesPackage(i.specifier, 'pino') && i.isDynamic,
      emit: (f, i) =>
        ctx.report('pino-dynamic', `${ctx.rel(f)}:${i.line}: 动态引入 pino（${pinoHint}）`),
    },
    {
      rule: 'pino-static',
      files: pinoFiles,
      match: (i) => matchesPackage(i.specifier, 'pino') && !i.isDynamic && !i.isTypeOnly,
      emit: (f, i) =>
        ctx.report('pino-static', `${ctx.rel(f)}:${i.line}: 直接引入 pino 值（${pinoHint}）`),
    },
  ]);

  if (
    ctx.hasAnyRule([
      'api-http-no-module-import',
      'api-no-cross-router-import',
      'api-no-raw-hono-bodylimit',
    ])
  ) {
    for (const file of ctx.apiFiles) {
      const rel = ctx.rel(file);
      const isInfra = apiInfraDirRe.test(rel);
      const isRoutesIdx = rel === 'packages/api/src/routes/index.ts';
      const isBodyLimit = rel === 'packages/api/src/http/body-limit.ts';
      for (const imp of ctx.getModuleImports(file)) {
        const target = resolveApiSpecPath(ctx, file, imp.specifier);
        if (
          isInfra &&
          target &&
          (target === 'packages/api/src/modules' || target.startsWith('packages/api/src/modules/'))
        ) {
          ctx.report(
            'api-http-no-module-import',
            `${rel}:${imp.line}: 基础设施层禁止引入业务模块 ${imp.specifier}（将共享能力下沉到 http/、lib/、@agentport/core 或 @agentport/db）`,
          );
        }
        if (!isRoutesIdx && target && apiRouterTargetRe.test(target)) {
          ctx.report(
            'api-no-cross-router-import',
            `${rel}:${imp.line}: 禁止在 routes/index.ts 之外导入 ${imp.specifier}（路由装配集中于 packages/api/src/routes/index.ts，共享逻辑抽取到同模块 helper 或 @agentport/core/@agentport/db）`,
          );
        }
        if (!isBodyLimit && matchesPackage(imp.specifier, 'hono/body-limit')) {
          ctx.report(
            'api-no-raw-hono-bodylimit',
            `${rel}:${imp.line}: 禁止直接导入 ${imp.specifier}（改用 packages/api/src/http/body-limit.ts 的 requestBodyLimit）`,
          );
        }
      }
    }
  }

  if (ctx.hasRule('api-no-process-env')) {
    ctx.checkEnvAccess(ctx.apiFiles, 'packages/api/src/config.ts', (rel, line, src) =>
      ctx.report(
        'api-no-process-env',
        `${rel}:${line}: 禁止在 config.ts 之外直接访问 ${src}.env（通过 packages/api/src/config.ts 的 Config 注入依赖）`,
      ),
    );
  }
}

function checkApiAstRules(ctx: ContractContext) {
  if (!ctx.hasAnyRule(['api-no-orpc-zod-throw', 'api-no-raw-dml'])) return;
  const dmlSuffix = '（全部写操作收口至 @agentport/db/src/repo/）';
  for (const file of ctx.apiFiles) {
    const rel = ctx.rel(file);
    const isApiModule = rel.startsWith('packages/api/src/modules/');
    traverse(ctx.readModule(file).ast, {
      NewExpression(path) {
        const kind = isApiModule
          ? bannedThrownErrorKind(resolvePackageRef(path.get('callee')))
          : null;
        if (kind) {
          ctx.report(
            'api-no-orpc-zod-throw',
            `${rel}:${path.node.loc?.start.line ?? 0}: 业务模块禁止直接抛出 new ${kind}()（统一使用 @agentport/core 的 AppError / fail()（含 extra 扩展负载）走 http/orpc.ts 唯一错误与日志管道）`,
          );
        }
      },
      'CallExpression|OptionalCallExpression'(path) {
        const { callee, arguments: args, loc } = path.node;
        const line = loc?.start.line ?? 0;
        if (
          isMember(callee, 'raw') &&
          isDrizzleSqlRef(resolvePackageRef(path.get('callee.object')))
        ) {
          const rawSql = stringLiteral(args[0]);
          const stmt = rawSql === undefined ? null : findSqlDmlStatement(rawSql);
          if (stmt)
            ctx.report(
              'api-no-raw-dml',
              `${rel}:${line}: 禁止在 API 层 sql.raw() 中直接执行 ${stmt}${dmlSuffix}`,
            );
          return;
        }
        const method = ['insert', 'update', 'delete'].find((name) => isMember(callee, name));
        if (!method || !args.length) return;
        const calleeObj = path.get('callee.object');
        const objRef = Array.isArray(calleeObj) ? null : resolvePackageRef(calleeObj);
        if (objRef?.source === '@agentport/db' && objRef.path[0] === 'repo') return;
        const arg0 = path.get('arguments.0');
        if (!arg0 || Array.isArray(arg0) || !isDbSchemaTableRef(resolvePackageRef(arg0))) return;
        ctx.report(
          'api-no-raw-dml',
          `${rel}:${line}: 禁止在 API 层直接调用 Drizzle 表 DML .${method}()${dmlSuffix}`,
        );
      },
      TaggedTemplateExpression(path) {
        if (!isDrizzleSqlRef(resolvePackageRef(path.get('tag')))) return;
        const stmt = findSqlDmlStatement(
          path.node.quasi.quasis.map((q) => q.value.cooked ?? q.value.raw).join(' __expr__ '),
        );
        if (stmt)
          ctx.report(
            'api-no-raw-dml',
            `${rel}:${path.node.loc?.start.line ?? 0}: 禁止在 API 层 sql 模板中直接执行 ${stmt}${dmlSuffix}`,
          );
      },
    });
  }
}

function isTrackedErrorCall(
  ctx: ContractContext,
  file: string,
  rel: string,
  path: NodePath,
  coreErrors: string,
  mcpErrors: string,
): boolean {
  if (!path.isCallExpression() && !path.isOptionalCallExpression() && !path.isNewExpression())
    return false;
  const callee = path.node.callee;
  const id = callee.type === 'Identifier' ? callee.name : undefined;
  if (!id)
    return (
      !path.isNewExpression() &&
      isMember(callee, 'refine') &&
      isZodExpression(path.get('callee.object'))
    );
  const binding = path.scope.getBinding(id);
  const imp = importedBinding(binding);
  const matchesDecl = (targetFile: string, name: string, kind: 'class' | 'fn') => {
    const entry = imp ? resolveSingleExport(ctx, file, imp.source, imp.name) : null;
    if (!entry || entry.file !== targetFile) return false;
    return kind === 'class'
      ? entry.path.isClassDeclaration() && entry.path.node.id?.name === name
      : entry.path.isFunctionDeclaration() && entry.path.node.id?.name === name;
  };
  if (path.isNewExpression()) {
    if (!imp)
      return (
        file === coreErrors &&
        id === 'AppError' &&
        Boolean(binding?.scope.path.isProgram() && binding.path.isClassDeclaration())
      );
    return (
      (imp.source === '@agentport/core' && imp.name === 'AppError') ||
      matchesDecl(coreErrors, 'AppError', 'class')
    );
  }
  if (imp?.name === 'toolError')
    return (
      ctx.resolveModule(file, imp.source) === mcpErrors && matchesDecl(mcpErrors, 'toolError', 'fn')
    );
  if (imp)
    return (
      errorFunctions.has(imp.name) &&
      (imp.source === '@agentport/core' ||
        (rel.startsWith('packages/core/src/') &&
          ctx.resolveModule(file, imp.source) === coreErrors))
    );
  return (
    file === coreErrors &&
    errorFunctions.has(id) &&
    Boolean(binding?.scope.path.isProgram() && binding.path.isFunctionDeclaration())
  );
}

function checkDuplicateErrorMessages(ctx: ContractContext) {
  if (!ctx.hasRule('error-message-duplicate')) return;
  const errorFiles = [
    ctx.apiFiles,
    ctx.workerFiles,
    ctx.coreFiles,
    ctx.sharedFiles,
    ctx.contractFiles,
  ]
    .flat()
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
  const callsByMsg = new Map<
    string,
    { constant: AstNode | undefined; path: string; line: number }[]
  >();
  const coreErrors = join(ctx.root, 'packages/core/src/errors.ts');
  const mcpErrors = join(ctx.root, 'packages/api/src/lib/mcp.ts');

  for (const file of errorFiles) {
    const rel = ctx.rel(file);
    traverse(ctx.readModule(file).ast, {
      'CallExpression|OptionalCallExpression|NewExpression'(path) {
        if (!isTrackedErrorCall(ctx, file, rel, path, coreErrors, mcpErrors)) return;
        let msg = unwrapExpression(path.node.arguments[1]);
        while (
          msg?.type === 'LogicalExpression' &&
          (msg.operator === '??' || msg.operator === '||')
        )
          msg = unwrapExpression(msg.right);
        if (!msg) return;
        let constant: AstNode | undefined;
        if (msg.type === 'Identifier') {
          let b = path.scope.getBinding(msg.name);
          const impConst = importedBinding(b);
          if (impConst) b = resolveSingleExport(ctx, file, impConst.source, impConst.name)?.binding;
          if (
            b?.constant &&
            b.path.isVariableDeclarator() &&
            b.path.node.id.type === 'Identifier' &&
            (!impConst || b.kind === 'const')
          )
            constant = b.path.node;
        }
        const value = stringLiteral(
          constant && constant.type === 'VariableDeclarator' ? constant.init : msg,
        );
        if (value == null) return;
        const list = callsByMsg.get(value) ?? [];
        list.push({ constant, path: rel, line: path.node.loc?.start.line ?? 0 });
        callsByMsg.set(value, list);
      },
    });
  }

  for (const [value, calls] of callsByMsg) {
    if (new Set(calls.map((c) => c.path)).size < 2) continue;
    const first = calls[0]?.constant;
    if (first && calls.every((c) => c.constant === first)) continue;
    const locations = [...new Set(calls.map((c) => `${c.path}:${c.line}`))].sort();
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
