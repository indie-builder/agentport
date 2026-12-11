import { dirname, join } from 'node:path';

import type { NodePath } from '@babel/traverse';

import {
  type AstNode,
  isInTypePosition,
  nameOf,
  type PackageRef,
  resolveExports,
  resolvePackageRef,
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
  'contract-no-api-prefix',
  'bun-serve-idle-timeout',
  'api-no-sdk-or-worker-queue',
  'api-no-x-idempotency-key',
  'queue-name-from-shared',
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
const dmlMethods = ['insert', 'update', 'delete'];
const apiPrefixRe = /^\/api(?:\/|$)/;
const routeSpecRe = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)(?::\d{3})?\s+(\S+)$/;

function resolveApiSpecPath(ctx: ContractContext, file: string, spec: string): string | null {
  const resolved = ctx.resolveModule(file, spec);
  if (resolved) return ctx.rel(resolved);
  if (spec.startsWith('./') || spec.startsWith('../')) return ctx.rel(join(dirname(file), spec));
  const ws = /^@agentport\/api(?:\/(.+))?$/.exec(spec);
  return ws ? `packages/api/src/${ws[1] ?? 'index'}` : null;
}

function isZodExpression(ctx: ContractContext, path: NodePath<AstNode | null>, seen = new Set<unknown>()): boolean {
  if (!path.node) return false;
  if (path.isCallExpression() || path.isOptionalCallExpression()) return isZodExpression(ctx, path.get('callee'), seen);
  if (path.isMemberExpression() || path.isOptionalMemberExpression())
    return isZodExpression(ctx, path.get('object'), seen);
  if (!path.isIdentifier()) return false;
  const b = path.scope.getBinding(path.node.name);
  if (!b) return false;
  const imp = ctx.importedBinding(b);
  if (imp?.source === 'zod' && imp.name === 'z') return true;
  if (!b.constant || !b.path.isVariableDeclarator() || !b.path.get('id').isIdentifier() || seen.has(b)) return false;
  seen.add(b);
  return isZodExpression(ctx, b.path.get('init'), seen);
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

const isDbSchemaTableRef = (ref: PackageRef | null): boolean =>
  Boolean(
    ref &&
    ((ref.source === '@agentport/db' &&
      ((ref.path.length === 2 && ref.path[0] === 'schema') ||
        (ref.path.length === 1 && ref.path[0] !== undefined && !dbNonTableExports.has(ref.path[0])))) ||
      (matchesPackage(ref.source, '@agentport/db/schema') && ref.path.length === 1 && ref.path[0] !== 'default')),
  );

const isDrizzleSqlRef = (ref: PackageRef | null): boolean =>
  Boolean(
    ref &&
    matchesPackage(ref.source, 'drizzle-orm') &&
    ((ref.path.length === 1 && ref.path[0] === 'sql') ||
      (ref.path.length === 2 && ref.path[0] === 'default' && ref.path[1] === 'sql')),
  );

function findSqlDmlStatement(rawSql: string): string | null {
  const s = rawSql.replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*(?:'|$)/g, ' ');
  return /(?<![.\w$])insert\s+into\b/i.test(s)
    ? 'INSERT INTO'
    : /(?<![.\w$])delete\s+from\b/i.test(s)
      ? 'DELETE FROM'
      : sqlUpdateSetRe.test(s)
        ? 'UPDATE ... SET'
        : null;
}

function checkApiStaticRules(ctx: ContractContext): void {
  if (ctx.hasRule('router-safe-parse')) {
    for (const file of ctx.apiFiles) {
      const displayPath = ctx.rel(file);
      if (!routerRe.test(displayPath)) continue;
      const code = ctx.readStripped(file);
      for (const m of code.matchAll(/\binput\.(params|query|body)\.safeParse\b/g)) {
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
        if (imp.isDynamic)
          ctx.report(
            'pino-dynamic',
            `${ctx.rel(file)}:${imp.line}: 动态引入 pino（改用 @agentport/core/logger 的 createServiceLogger / requestScopedLogger / runScopedLogger）`,
          );
        else if (!imp.isTypeOnly)
          ctx.report(
            'pino-static',
            `${ctx.rel(file)}:${imp.line}: 直接引入 pino 值（改用 @agentport/core/logger 的 createServiceLogger / requestScopedLogger / runScopedLogger）`,
          );
      }
    }
  }
  if (ctx.hasAnyRule(['api-http-no-module-import', 'api-no-cross-router-import', 'api-no-raw-hono-bodylimit'])) {
    for (const file of ctx.apiFiles) {
      const dp = ctx.rel(file);
      const isInfra = apiInfraDirRe.test(dp);
      const isRoutesIndex = dp === 'packages/api/src/routes/index.ts';
      const isBodyLimit = dp === 'packages/api/src/http/body-limit.ts';
      for (const imp of ctx.getModuleImports(file)) {
        if (!isBodyLimit && ctx.matchesPackage(imp.specifier, 'hono/body-limit')) {
          ctx.report(
            'api-no-raw-hono-bodylimit',
            `${dp}:${imp.line}: 禁止直接导入 ${imp.specifier}（改用 packages/api/src/http/body-limit.ts 的 requestBodyLimit）`,
          );
        }
        if (!isInfra && isRoutesIndex) continue;
        const target =
          imp.specifier.startsWith('.') || imp.specifier.startsWith('@agentport/api')
            ? resolveApiSpecPath(ctx, file, imp.specifier)
            : null;
        if (!target) continue;
        if (isInfra && (target === 'packages/api/src/modules' || target.startsWith('packages/api/src/modules/'))) {
          ctx.report(
            'api-http-no-module-import',
            `${dp}:${imp.line}: 基础设施层禁止引入业务模块 ${imp.specifier}（将共享能力下沉到 http/、lib/、@agentport/core 或 @agentport/db）`,
          );
        }
        if (!isRoutesIndex && apiRouterTargetRe.test(target)) {
          ctx.report(
            'api-no-cross-router-import',
            `${dp}:${imp.line}: 禁止在 routes/index.ts 之外导入 ${imp.specifier}（路由装配集中于 packages/api/src/routes/index.ts，共享逻辑抽取到同模块 helper 或 @agentport/core/@agentport/db）`,
          );
        }
      }
    }
  }
  if (ctx.hasRule('api-no-process-env')) {
    ctx.checkEnvAccess(ctx.apiFiles, 'packages/api/src/config.ts', (dp, line, src) =>
      ctx.report(
        'api-no-process-env',
        `${dp}:${line}: 禁止在 config.ts 之外直接访问 ${src}.env（通过 packages/api/src/config.ts 的 Config 注入依赖）`,
      ),
    );
  }
  if (ctx.hasRule('api-no-sdk-or-worker-queue')) {
    for (const file of ctx.apiFiles) {
      const dp = ctx.rel(file);
      let hasBullmqImport = false;
      for (const imp of ctx.getModuleImports(file)) {
        if (matchesPackage(imp.specifier, '@anthropic-ai/claude-agent-sdk')) {
          ctx.report(
            'api-no-sdk-or-worker-queue',
            `${dp}:${imp.line}: API 层禁止导入 ${imp.specifier}（Agent SDK 执行仅归属于 @agentport/worker / @agentport/sandbox）`,
          );
        } else if (!imp.isTypeOnly && matchesPackage(imp.specifier, 'bullmq')) {
          hasBullmqImport = true;
        }
      }
      if (hasBullmqImport) {
        ctx.traverseAst(file, {
          ImportDeclaration({ node }) {
            if (node.importKind === 'type' || !matchesPackage(node.source.value, 'bullmq')) return;
            for (const s of node.specifiers) {
              if (s.type === 'ImportSpecifier' && s.importKind !== 'type' && nameOf(s.imported) === 'Worker') {
                ctx.report(
                  'api-no-sdk-or-worker-queue',
                  `${dp}:${s.loc?.start.line ?? node.loc?.start.line ?? 0}: API 层禁止从 bullmq 值导入 Worker（API 只通过 Queue 入队，消费 Worker 归属 @agentport/worker）`,
                );
              }
            }
          },
        });
      }
    }
  }
}

function checkIdempotencyAndQueueNames(ctx: ContractContext): void {
  if (ctx.hasRule('api-no-x-idempotency-key')) {
    for (const file of [...ctx.apiFiles, ...ctx.contractFiles, ...ctx.sharedFiles, ...ctx.webFiles]) {
      const dp = ctx.rel(file);
      if (!/x-idempotency-key/i.test(ctx.readStripped(file))) continue;
      ctx.readModule(file).program.traverse({
        StringLiteral(path) {
          if (isInTypePosition(path)) return;
          if (path.node.value.toLowerCase().includes('x-idempotency-key')) {
            ctx.report(
              'api-no-x-idempotency-key',
              `${dp}:${path.node.loc?.start.line ?? 0}: 禁止使用非标准头 "x-idempotency-key"（统一改为标准 "Idempotency-Key"）`,
            );
          }
        },
        TemplateElement(path) {
          if (isInTypePosition(path)) return;
          const text = path.node.value.cooked ?? path.node.value.raw;
          if (text.toLowerCase().includes('x-idempotency-key')) {
            ctx.report(
              'api-no-x-idempotency-key',
              `${dp}:${path.node.loc?.start.line ?? 0}: 禁止使用非标准头 "x-idempotency-key"（统一改为标准 "Idempotency-Key"）`,
            );
          }
        },
      });
    }
  }
  if (ctx.hasRule('queue-name-from-shared')) {
    for (const file of [...ctx.apiFiles, ...ctx.workerFiles]) {
      const dp = ctx.rel(file);
      const stripped = ctx.readStripped(file);
      if (!/\bnew\b/.test(stripped) || !/\b(?:Queue|Worker|QueueEvents)\b/.test(stripped)) continue;
      ctx.readModule(file).program.traverse({
        NewExpression(path) {
          const ref = resolvePackageRef(path.get('callee'));
          const cls = ref && matchesPackage(ref.source, 'bullmq') ? ref.path.at(-1) : undefined;
          if (!cls || (cls !== 'Queue' && cls !== 'Worker' && cls !== 'QueueEvents')) return;
          const arg0 = path.node.arguments[0];
          const lit = ctx.stringLiteral(arg0);
          if (lit !== undefined) {
            ctx.report(
              'queue-name-from-shared',
              `${dp}:${path.node.loc?.start.line ?? 0}: new ${cls}(${JSON.stringify(lit)}, ...) 禁止硬编码队列名字面量（改用 @agentport/shared 导出的队列名常量）`,
            );
          }
        },
      });
    }
  }
}

function checkApiAstRules(ctx: ContractContext): void {
  const hasThrow = ctx.hasRule('api-no-orpc-zod-throw');
  const hasDml = ctx.hasRule('api-no-raw-dml');
  if (!hasThrow && !hasDml) return;
  for (const file of ctx.apiFiles) {
    const dp = ctx.rel(file);
    const stripped = ctx.readStripped(file);
    const needThrow =
      hasThrow &&
      dp.startsWith('packages/api/src/modules/') &&
      /\bnew\b/.test(stripped) &&
      /(?:ORPCError|ZodError)/.test(stripped);
    const needDml =
      hasDml &&
      ((stripped.includes('@agentport/db') && /(?:\.\s*|\[\s*['"`])(?:insert|update|delete)\b/.test(stripped)) ||
        (stripped.includes('drizzle-orm') &&
          /\bsql\b/.test(stripped) &&
          /\b(?:insert|update|delete)\b/i.test(stripped)));
    if (!needThrow && !needDml) continue;
    ctx.readModule(file).program.traverse({
      NewExpression(path) {
        if (!needThrow) return;
        const kind = bannedThrownErrorKind(resolvePackageRef(path.get('callee')));
        if (kind)
          ctx.report(
            'api-no-orpc-zod-throw',
            `${dp}:${path.node.loc?.start.line ?? 0}: 业务模块禁止直接抛出 new ${kind}()（统一使用 @agentport/core 的 AppError / fail()（含 extra 扩展负载）走 http/orpc.ts 唯一错误与日志管道）`,
          );
      },
      'CallExpression|OptionalCallExpression'(path) {
        if (!needDml) return;
        const { arguments: args, loc } = path.node;
        const calleePath = ctx.unwrapNodePath(path.get('callee'));
        if (!calleePath.isMemberExpression() && !calleePath.isOptionalMemberExpression()) return;
        const line = loc?.start.line ?? 0;
        if (ctx.isMember(calleePath.node, 'raw') && isDrizzleSqlRef(resolvePackageRef(calleePath.get('object')))) {
          const raw = ctx.stringLiteral(args[0]);
          const stmt = raw === undefined ? null : findSqlDmlStatement(raw);
          if (stmt)
            ctx.report(
              'api-no-raw-dml',
              `${dp}:${line}: 禁止在 API 层 sql.raw() 中直接执行 ${stmt}（全部写操作收口至 @agentport/db/src/repo/）`,
            );
          return;
        }
        const method = dmlMethods.find((n) => ctx.isMember(calleePath.node, n));
        if (!method || !args.length) return;
        const objRef = resolvePackageRef(calleePath.get('object'));
        if (objRef?.source === '@agentport/db' && objRef.path[0] === 'repo') return;
        const arg0 = path.get('arguments.0');
        if (!arg0 || Array.isArray(arg0) || !isDbSchemaTableRef(resolvePackageRef(arg0))) return;
        ctx.report(
          'api-no-raw-dml',
          `${dp}:${line}: 禁止在 API 层直接调用 Drizzle 表 DML .${method}()（全部写操作收口至 @agentport/db/src/repo/）`,
        );
      },
      TaggedTemplateExpression(path) {
        if (!needDml || !isDrizzleSqlRef(resolvePackageRef(path.get('tag')))) return;
        const stmt = findSqlDmlStatement(
          path.node.quasi.quasis.map((q) => q.value.cooked ?? q.value.raw).join(' __expr__ '),
        );
        if (stmt)
          ctx.report(
            'api-no-raw-dml',
            `${dp}:${path.node.loc?.start.line ?? 0}: 禁止在 API 层 sql 模板中直接执行 ${stmt}（全部写操作收口至 @agentport/db/src/repo/）`,
          );
      },
    });
  }
}

function checkContractApiPrefix(ctx: ContractContext): void {
  if (!ctx.hasRule('contract-no-api-prefix')) return;
  for (const file of ctx.contractFiles) {
    const dp = ctx.rel(file);
    const stripped = ctx.readStripped(file);
    if (!stripped.includes('/api')) continue;
    ctx.traverseAst(file, {
      'CallExpression|OptionalCallExpression'(path) {
        const line = path.node.loc?.start.line ?? 0;
        const calleePath = ctx.unwrapNodePath(path.get('callee'));
        const isRouteCall =
          (calleePath.isMemberExpression() || calleePath.isOptionalMemberExpression()) &&
          (ctx.isMember(calleePath.node, 'route') || ctx.isMember(calleePath.node, '$route'));
        if (isRouteCall) {
          const arg0 = ctx.unwrapExpression(path.node.arguments[0]);
          if (arg0?.type !== 'ObjectExpression') return;
          for (const prop of arg0.properties) {
            if (prop.type !== 'ObjectProperty') continue;
            const key = !prop.computed && prop.key.type === 'Identifier' ? prop.key.name : ctx.stringLiteral(prop.key);
            if (key !== 'path') continue;
            const pathVal = ctx.stringLiteral(prop.value);
            if (pathVal && apiPrefixRe.test(pathVal)) {
              ctx.report(
                'contract-no-api-prefix',
                `${dp}:${prop.loc?.start.line ?? line}: 契约路由 path 禁止以 /api 开头（${JSON.stringify(pathVal)}）；统一在 packages/api/src/routes/index.ts 挂载 /api 前缀`,
              );
            }
          }
          return;
        }
        const arg0 = ctx.stringLiteral(path.node.arguments[0]);
        if (!arg0) return;
        const isScopeCall =
          (calleePath.isIdentifier() && (calleePath.node.name === 'scope' || calleePath.node.name === 'scopeA')) ||
          ((calleePath.isMemberExpression() || calleePath.isOptionalMemberExpression()) &&
            (ctx.isMember(calleePath.node, 'scope') || ctx.isMember(calleePath.node, 'scopeA')));
        const routePath = isScopeCall ? arg0 : routeSpecRe.exec(arg0)?.[1];
        if (routePath && apiPrefixRe.test(routePath)) {
          ctx.report(
            'contract-no-api-prefix',
            `${dp}:${line}: 契约路由禁止以 /api 开头（${JSON.stringify(arg0)}）；统一在 packages/api/src/routes/index.ts 挂载 /api 前缀`,
          );
        }
      },
    });
  }
}

function checkBunServeIdleTimeout(ctx: ContractContext): void {
  if (!ctx.hasRule('bun-serve-idle-timeout')) return;
  for (const file of [...ctx.apiFiles, ...ctx.workerFiles]) {
    const dp = ctx.rel(file);
    const stripped = ctx.readStripped(file);
    if (!/\bBun\b/.test(stripped) || !/\bserve\b/.test(stripped)) continue;
    ctx.readModule(file).program.traverse({
      'CallExpression|OptionalCallExpression'(path) {
        const calleePath = ctx.unwrapNodePath(path.get('callee'));
        if (!calleePath.isMemberExpression() && !calleePath.isOptionalMemberExpression()) return;
        if (!ctx.isMember(calleePath.node, 'serve') || !ctx.isUnboundGlobalOrMember(calleePath.get('object'), 'Bun'))
          return;
        const arg0 = ctx.unwrapExpression(path.node.arguments[0]);
        if (arg0?.type !== 'ObjectExpression') return;
        let idleTimeoutProp: (typeof arg0.properties)[number] | undefined;
        for (const prop of arg0.properties) {
          if (prop.type !== 'ObjectProperty') continue;
          const key = !prop.computed && prop.key.type === 'Identifier' ? prop.key.name : ctx.stringLiteral(prop.key);
          if (key === 'idleTimeout') idleTimeoutProp = prop;
        }
        const val =
          idleTimeoutProp?.type === 'ObjectProperty' && !idleTimeoutProp.shorthand
            ? ctx.unwrapExpression(idleTimeoutProp.value)
            : undefined;
        if (val?.type === 'NumericLiteral' && val.value === 0) return;
        ctx.report(
          'bun-serve-idle-timeout',
          `${dp}:${path.node.loc?.start.line ?? 0}: Bun.serve 必须显式设置 idleTimeout: 0，避免默认 10s 空闲超时切断 SSE/长连接`,
        );
      },
    });
  }
}

function checkDuplicateErrorMessages(ctx: ContractContext): void {
  if (!ctx.hasRule('error-message-duplicate')) return;
  const errorFiles = [ctx.apiFiles, ctx.workerFiles, ctx.coreFiles, ctx.sharedFiles, ctx.contractFiles]
    .flat()
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
  const coreErrors = join(ctx.root, 'packages/core/src/errors.ts');
  const mcpErrors = join(ctx.root, 'packages/api/src/lib/mcp.ts');
  const constCache = new Map<string, { canonicalKey: string; value: string } | null>();
  const callsByMessage = new Map<string, { constKey?: string; path: string; line: number }[]>();

  const resolveConst = (file: string, name: string) => {
    const key = `${file}:${name}`;
    if (constCache.has(key)) return constCache.get(key) ?? null;
    const entry = resolveExports(ctx.readModule, ctx.resolveModule, file, name)[0];
    const rb = entry?.binding;
    let res: { canonicalKey: string; value: string } | null = null;
    if (
      entry &&
      rb?.constant &&
      rb.kind === 'const' &&
      rb.path.isVariableDeclarator() &&
      rb.path.node.id.type === 'Identifier'
    ) {
      const value = ctx.stringLiteral(rb.path.node.init);
      if (value != null) res = { canonicalKey: `e:${entry.file}:${rb.path.node.id.name}`, value };
    }
    constCache.set(key, res);
    return res;
  };

  const declCache = new Map<string, boolean>();
  const matchesDecl = (target: string | undefined, name: string, expectFile: string, isClass: boolean) => {
    if (!target) return false;
    const key = `${target}\0${name}\0${expectFile}\0${isClass ? 1 : 0}`;
    const cached = declCache.get(key);
    if (cached !== undefined) return cached;
    let ok = false;
    if (ctx.readStripped(expectFile).includes(name)) {
      const entry = resolveExports(ctx.readModule, ctx.resolveModule, target, name)[0];
      ok = Boolean(
        entry &&
        entry.file === expectFile &&
        (isClass
          ? entry.path.isClassDeclaration() && entry.path.node.id?.name === name
          : entry.path.isFunctionDeclaration() && entry.path.node.id?.name === name),
      );
    }
    declCache.set(key, ok);
    return ok;
  };

  let hasRenamedAppError = false;
  const candidateFiles: string[] = [];
  const newOnlyFiles: string[] = [];
  for (const file of errorFiles) {
    const stripped = ctx.readStripped(file);
    if (!hasRenamedAppError && file !== coreErrors && /\bexport\s*\{[^}]*\bAppError\s+as\b/.test(stripped))
      hasRenamedAppError = true;
    const maybeFn =
      /\b(?:fail|notFound)\b/.test(stripped) &&
      (file === coreErrors ||
        stripped.includes('@agentport/core') ||
        (ctx.rel(file).startsWith('packages/core/src/') && stripped.includes('errors')));
    const maybeTool = /\btoolError\b/.test(stripped) && stripped.includes('mcp');
    const hasNew = /\bnew\b/.test(stripped);
    const maybeAppErr = hasNew && /\bAppError\b/.test(stripped);
    const maybeRefine = /\brefine\b/.test(stripped) && /['"`]zod['"`]/.test(stripped);
    if (maybeFn || maybeTool || maybeAppErr || maybeRefine) candidateFiles.push(file);
    else if (hasNew) newOnlyFiles.push(file);
  }
  if (hasRenamedAppError) candidateFiles.push(...newOnlyFiles);

  for (const file of candidateFiles) {
    const displayPath = ctx.rel(file);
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
        while (message.type === 'LogicalExpression' && (message.operator === '??' || message.operator === '||')) {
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
            const res = target ? resolveConst(target, ic.name) : null;
            if (res) ({ value, canonicalKey: constKey } = res);
          } else if (rb?.constant && rb.path.isVariableDeclarator() && rb.path.node.id.type === 'Identifier') {
            value = ctx.stringLiteral(rb.path.node.init);
            if (value != null)
              constKey = rb.scope.path.isProgram()
                ? `e:${file}:${rb.path.node.id.name}`
                : `l:${file}:${rb.path.node.start ?? -1}`;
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
      },
    });
  }

  for (const [value, calls] of callsByMessage) {
    if (new Set(calls.map((c) => c.path)).size < 2) continue;
    const firstKey = calls[0]?.constKey;
    if (firstKey && calls.every((c) => c.constKey === firstKey)) continue;
    const locs = [...new Set(calls.map(({ path, line }) => `${path}:${line}`))].sort();
    ctx.report(
      'error-message-duplicate',
      `错误文案 ${JSON.stringify(value)} 在多个文件重复出现（${locs.join('、')}）；提取到 packages/core/src/errors.ts 或 packages/shared 的命名常量后再引用，API 内部可用 packages/api/src/http/errors.ts`,
    );
  }
}

export const apiRulesModule: RuleModule = {
  rules: API_RULES,
  run(ctx) {
    checkApiStaticRules(ctx);
    checkApiAstRules(ctx);
    checkContractApiPrefix(ctx);
    checkBunServeIdleTimeout(ctx);
    checkDuplicateErrorMessages(ctx);
    checkIdempotencyAndQueueNames(ctx);
  },
};
