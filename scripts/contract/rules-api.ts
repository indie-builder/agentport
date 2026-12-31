import { dirname, join } from 'node:path';

import * as A from './context.js';
import type { AstNode, Binding, ContractContext, PackageRef, RuleModule, Scope } from './context.js';

const routerRe = /^packages\/api\/src\/modules\/[^/]+\/router\.ts$/;
const apiInfraRe = /^packages\/api\/src\/(http|lib|queue)\//;
const apiRouterRe = /^packages\/api\/src\/modules\/[^/]+\/router(?:\.(?:ts|js|tsx|jsx))?$/;
const dbNonTables = new Set(
  'createDb newId idSuffix idPrefixes repo schema isCanonicalTimestamp isPgCode default'.split(' '),
);
const sqlId = '(?:[a-z_][\\w$]*|"[^"]+"|__expr__)';
const sqlUpdateRe = new RegExp(
  `(?<![.\\w$])update\\s+(?:only\\s+)?${sqlId}(?:\\s*\\.\\s*${sqlId})?(?:\\s+(?:as\\s+)?${sqlId})?\\s+set\\b`,
  'i',
);
const apiPrefixRe = /^\/api(?:\/|$)/;
const routeSpecRe = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)(?::\d{3})?\s+(\S+)$/;

const resolveApi = (ctx: ContractContext, dp: string, s: string) => {
  if (!s.startsWith('.') && !s.startsWith('@agentport/api')) return null;
  const f = join(ctx.root, dp);
  const r = ctx.resolveModule(f, s);
  if (r) return ctx.rel(r);
  if (/^\.\.?\//.test(s)) return ctx.rel(join(dirname(f), s));
  const ws = /^@agentport\/api(?:\/(.+))?$/.exec(s);
  return ws ? `packages/api/src/${ws[1] ?? 'index'}` : null;
};
function isZodExpr(n: AstNode | null | undefined, sc: Scope, seen = new Set<Binding>()): boolean {
  const u = A.unwrap(n);
  if (u?.type === 'CallExpression') return isZodExpr(u.callee, sc, seen);
  if (u?.type === 'MemberExpression') return isZodExpr(u.object, sc, seen);
  const b = u?.type === 'Identifier' ? A.lookup(sc, u.name) : undefined;
  if (b?.k === 'named' && b.src === 'zod' && b.imp === 'z') return true;
  if (!b || b.mut || b.d.type !== 'VariableDeclarator' || b.d.id.type !== 'Identifier' || seen.has(b)) return false;
  seen.add(b);
  return isZodExpr(b.d.init, b.sc, seen);
}
const bannedErr = (r: PackageRef | null) => {
  const k = r?.path.join('.') ?? '';
  if (r?.source.startsWith('@orpc/') && /^(?:default\.)?ORPCError$/.test(k)) return 'ORPCError';
  return r && A.matchesPackage(r.source, 'zod') && /^(?:(?:default\.)?z\.|default\.)?ZodError$/.test(k)
    ? 'ZodError'
    : null;
};
const isDbTable = (r: PackageRef | null) => {
  if (!r) return false;
  const [p0, len] = [r.path[0] ?? '', r.path.length];
  if (r.source === '@agentport/db') return (len === 2 && p0 === 'schema') || (len === 1 && !dbNonTables.has(p0));
  return A.matchesPackage(r.source, '@agentport/db/schema') && len === 1 && p0 !== 'default';
};
const isDrizzleSql = (r: PackageRef | null) =>
  Boolean(r && A.matchesPackage(r.source, 'drizzle-orm') && /^(?:default\.)?sql$/.test(r.path.join('.')));
const findSqlDml = (raw: string) => {
  const s = raw.replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*(?:'|$)/g, ' ');
  if (/(?<![.\w$])insert\s+into\b/i.test(s)) return 'INSERT INTO';
  if (/(?<![.\w$])delete\s+from\b/i.test(s)) return 'DELETE FROM';
  return sqlUpdateRe.test(s) ? 'UPDATE ... SET' : null;
};

function checkApiRules(ctx: ContractContext): void {
  const { flag } = ctx;
  const m = A.matchesPackage;
  const [apiFiles, contractFiles] = [ctx.pkgFiles('api/src'), ctx.pkgFiles('contract/src|\\.ts$')];
  const apiWorker = [...apiFiles, ...ctx.pkgFiles('worker/src')];
  const isInfra = (s: string, _: unknown, dp: string) =>
    apiInfraRe.test(dp) && /^packages\/api\/src\/modules(?:\/|$)/.test(resolveApi(ctx, dp, s) ?? '');
  const isCross = (s: string, _: unknown, dp: string) =>
    dp !== 'packages/api/src/routes/index.ts' && apiRouterRe.test(resolveApi(ctx, dp, s) ?? '');
  const rOpt = { stripped: true, filter: (dp: string) => routerRe.test(dp) };
  const bOpt = { skip: (dp: string) => dp === 'packages/api/src/http/body-limit.ts' };
  const safeMsg = (r: RegExpExecArray) => `router 禁重复 safeParse input.${r[1] ?? ''}`;
  const pinoS = (s: string, i: A.ModuleImport) => m(s, 'pino') && !i.isDynamic && !i.isTypeOnly;
  ctx.regexRules([['router-safe-parse', apiFiles, /\binput\.(params|query|body)\.safeParse\b/g, safeMsg, rOpt]]);
  ctx.importRules([
    ['api-no-raw-hono-bodylimit', apiFiles, ['hono/body-limit'], '改用 http/body-limit.ts', bOpt],
    ['pino-dynamic', apiWorker, (s, i) => m(s, 'pino') && i.isDynamic, '禁动态引入 pino（用 @agentport/core/logger）'],
    ['pino-static', apiWorker, pinoS, '禁直接引入 pino 值（用 @agentport/core/logger）'],
    ['api-http-no-module-import', apiFiles, isInfra, '基础设施层禁引业务模块'],
    ['api-no-cross-router-import', apiFiles, isCross, '禁在 routes/index.ts 外导入 router'],
    ['api-no-sdk-or-worker-queue', apiFiles, ['@anthropic-ai/claude-agent-sdk'], 'API 层禁引 Agent SDK'],
    ['api-no-sdk-or-worker-queue', apiFiles, ['bullmq'], 'API 禁从 bullmq 导入 Worker', { named: 'Worker' }],
  ]);
  ctx.checkEnv('api-no-process-env', apiFiles, 'packages/api/src/config.ts', 'api 仅限 config.ts');
  const [hasThrow, hasDml] = [ctx.hasRule('api-no-orpc-zod-throw'), ctx.hasRule('api-no-raw-dml')];
  if (hasThrow || hasDml) {
    const pre = (dp: string, s: string) =>
      (hasThrow &&
        dp.startsWith('packages/api/src/modules/') &&
        /\bnew\b/.test(s) &&
        /(?:ORPCError|ZodError)/.test(s)) ||
      (hasDml &&
        ((s.includes('@agentport/db') && /(?:\.\s*|\[\s*['"`])(?:insert|update|delete)\b/.test(s)) ||
          (s.includes('drizzle-orm') && /\bsql\b/.test(s) && /\b(?:insert|update|delete)\b/i.test(s))));
    ctx.walkMods(apiFiles, pre, (dp, f, n, { sc }) => {
      if (hasThrow && dp.startsWith('packages/api/src/modules/') && n.type === 'NewExpression') {
        const k = bannedErr(A.resolveRef(n.callee, sc));
        if (k) flag('api-no-orpc-zod-throw', f, n.start, `业务模块禁直接抛 new ${k}()`);
      } else if (hasDml && n.type === 'CallExpression') {
        const c = A.unwrap(n.callee);
        if (c?.type !== 'MemberExpression') return;
        if (A.isMember(c, 'raw') && isDrizzleSql(A.resolveRef(c.object, sc))) {
          const raw = A.strLit(n.arguments[0]);
          const stmt = raw !== undefined ? findSqlDml(raw) : null;
          if (stmt) flag('api-no-raw-dml', f, n.start, `API sql.raw() 禁执行 ${stmt}`);
          return;
        }
        const dm = ['insert', 'update', 'delete'].find((k) => A.isMember(c, k));
        if (!dm || !n.arguments.length) return;
        const obj = A.resolveRef(c.object, sc);
        if (!(obj?.source === '@agentport/db' && obj.path[0] === 'repo') && isDbTable(A.resolveRef(n.arguments[0], sc)))
          flag('api-no-raw-dml', f, n.start, `API 禁直接调 Drizzle DML .${dm}()`);
      } else if (hasDml && n.type === 'TaggedTemplateExpression' && isDrizzleSql(A.resolveRef(n.tag, sc))) {
        const stmt = findSqlDml(n.quasi.quasis.map((q) => q.value.cooked ?? q.value.raw).join(' __expr__ '));
        if (stmt) flag('api-no-raw-dml', f, n.start, `API sql 模板禁执行 ${stmt}`);
      }
    });
  }
  if (ctx.hasRule('contract-no-api-prefix'))
    for (const f of contractFiles) {
      if (!ctx.readStripped(f).includes('/api')) continue;
      ctx.visit(f, {
        CallExpression(n) {
          const c = A.unwrap(n.callee);
          const isOpenapi = (x: AstNode | null | undefined) =>
            (x?.type === 'Identifier' && x.name === 'openapi') ||
            (x?.type === 'MemberExpression' && A.isMember(x, 'openapi'));
          if (isOpenapi(c)) {
            const a0 = A.unwrap(n.arguments[0]);
            if (a0?.type === 'ObjectExpression')
              for (const p of a0.properties) {
                if (p.type !== 'Property') continue;
                const k = A.propKey(p);
                const v = k === 'path' || k === 'prefix' ? A.strLit(p.value) : undefined;
                if (v && apiPrefixRe.test(v))
                  flag('contract-no-api-prefix', f, p.start, `契约 ${k} 禁 /api 开头（${JSON.stringify(v)}）`);
              }
            return;
          }
          if (
            c?.type === 'MemberExpression' &&
            (A.isMember(c, 'path') || A.isMember(c, 'prefix')) &&
            isOpenapi(A.unwrap(c.object))
          ) {
            const v = A.strLit(n.arguments[0]);
            if (v && apiPrefixRe.test(v))
              flag(
                'contract-no-api-prefix',
                f,
                n.start,
                `契约 ${A.memberName(c)} 禁 /api 开头（${JSON.stringify(v)}）`,
              );
            return;
          }
          const a0 = A.strLit(n.arguments[0]);
          const cn = c?.type === 'Identifier' ? c.name : (A.memberName(c) ?? '');
          const rp = a0 && (/^scopeA?$/.test(cn) ? a0 : routeSpecRe.exec(a0)?.[1]);
          if (rp && apiPrefixRe.test(rp))
            flag('contract-no-api-prefix', f, n.start, `契约路由禁 /api 开头（${JSON.stringify(a0)}）`);
        },
      });
    }
  const [chkIdle, chkQueue] = [ctx.hasRule('bun-serve-idle-timeout'), ctx.hasRule('queue-name-from-shared')];
  if (chkIdle || chkQueue) {
    const pre = (_: string, s: string) =>
      (chkIdle && /\bBun\b/.test(s) && /\bserve\b/.test(s)) ||
      (chkQueue && /\bnew\b/.test(s) && /\b(?:Queue|Worker|QueueEvents)\b/.test(s));
    ctx.walkMods(apiWorker, pre, (_, f, n, { sc }) => {
      if (chkIdle && n.type === 'CallExpression') {
        const [c, a0] = [A.unwrap(n.callee), A.unwrap(n.arguments[0])];
        const ok = c?.type === 'MemberExpression' && A.isMember(c, 'serve') && A.isUnbound(c.object, sc, 'Bun');
        if (!ok || a0?.type !== 'ObjectExpression') return;
        const idle = [...a0.properties].reverse().find((p) => p.type === 'Property' && A.propKey(p) === 'idleTimeout');
        const v = idle?.type === 'Property' && !idle.shorthand ? A.unwrap(idle.value) : null;
        if (!(v?.type === 'Literal' && v.value === 0))
          flag('bun-serve-idle-timeout', f, n.start, 'Bun.serve 须显式设 idleTimeout: 0');
      } else if (chkQueue && n.type === 'NewExpression') {
        const r = A.resolveRef(n.callee, sc);
        const cls = r && m(r.source, 'bullmq') ? r.path.at(-1) : undefined;
        const lit = cls && /^(?:Queue|Worker|QueueEvents)$/.test(cls) ? A.strLit(n.arguments[0]) : undefined;
        if (lit !== undefined)
          flag('queue-name-from-shared', f, n.start, `new ${cls}(${JSON.stringify(lit)}) 禁硬编码队列名`);
      }
    });
  }
  if (ctx.hasRule('api-no-x-idempotency-key')) {
    const files = [...apiFiles, ...contractFiles, ...ctx.pkgFiles('shared/src|\\.ts$'), ...ctx.pkgFiles('web/src')];
    const pre = (_: string, s: string) => /x-idempotency-key/i.test(s);
    ctx.walkMods(files, pre, (_, f, n, { inType }) => {
      if (!inType && A.strText(n)?.toLowerCase().includes('x-idempotency-key'))
        flag('api-no-x-idempotency-key', f, n.start, '禁使用 "x-idempotency-key"');
    });
  }
}

function checkDuplicateErrorMessages(ctx: ContractContext): void {
  if (!ctx.hasRule('error-message-duplicate')) return;
  const files = 'api worker core shared contract'
    .split(' ')
    .flatMap((p) => ctx.pkgFiles(`${p}/src|\\.ts$`))
    .filter((f) => !f.endsWith('.test.ts'));
  const coreErr = join(ctx.root, 'packages/core/src/errors.ts');
  const mcpErr = join(ctx.root, 'packages/api/src/lib/mcp.ts');
  const callsByMsg = new Map<string, { constKey: string | undefined; path: string; line: number }[]>();
  const matchDecl = (target: string | undefined, name: string, expect: string, cls: boolean) => {
    const e = target && ctx.readStripped(expect).includes(name) ? ctx.resolveExport(target, name) : null;
    const t = cls ? 'ClassDeclaration' : 'FunctionDeclaration';
    return e?.file === expect && e.b.d.type === t && e.b.d.id?.name === name;
  };
  const isErrTarget = (n: AstNode, c: AstNode, sc: Scope, file: string, dp: string) => {
    if (n.type === 'CallExpression' && c.type === 'MemberExpression')
      return A.isMember(c, 'refine') && isZodExpr(c.object, sc);
    if (c.type !== 'Identifier') return false;
    const b = A.lookup(sc, c.name);
    const imp = b?.k === 'named' && b.src ? { src: b.src, name: b.imp } : undefined;
    const res = (s: string) => ctx.resolveModule(file, s);
    if (n.type === 'NewExpression')
      return !imp
        ? file === coreErr && !b?.sc.p && b?.d.type === 'ClassDeclaration' && c.name === 'AppError'
        : (imp.src === '@agentport/core' && imp.name === 'AppError') ||
            matchDecl(res(imp.src), imp.name, coreErr, true);
    const okFn = (imp?.name ?? c.name) === 'fail' || (imp?.name ?? c.name) === 'notFound';
    if (!imp) return okFn && file === coreErr && !b?.sc.p && b?.d.type === 'FunctionDeclaration';
    if (imp.name === 'toolError') return res(imp.src) === mcpErr && matchDecl(mcpErr, 'toolError', mcpErr, false);
    return okFn && (imp.src === '@agentport/core' || (dp.startsWith('packages/core/src/') && res(imp.src) === coreErr));
  };
  const pre = (_: string, s: string) => /\b(?:fail|notFound|toolError|AppError|refine|new)\b/.test(s);
  ctx.walkMods(files, pre, (dp, file, n, { sc }) => {
    if (n.type !== 'CallExpression' && n.type !== 'NewExpression') return;
    let msg = A.unwrap(n.arguments[1]);
    const c = A.unwrap(n.callee);
    if (!msg || !c || !isErrTarget(n, c, sc, file, dp)) return;
    while (msg.type === 'LogicalExpression' && (msg.operator === '??' || msg.operator === '||')) {
      msg = A.unwrap(msg.right);
      if (!msg) return;
    }
    let value = msg.type === 'Identifier' ? undefined : A.strLit(msg);
    let constKey: string | undefined;
    if (msg.type === 'Identifier') {
      const rb = A.lookup(sc, msg.name);
      const isImp = Boolean(rb?.k === 'named' && rb.src);
      const e = isImp && rb ? ctx.resolveExport(ctx.resolveModule(file, rb.src), rb.imp) : rb ? { file, b: rb } : null;
      const [eb, d] = [e?.b, e?.b.d];
      const ok = e && eb && !eb.mut && (rb === eb || eb.k === 'const');
      if (ok && d?.type === 'VariableDeclarator' && d.id.type === 'Identifier') {
        value = A.strLit(d.init);
        if (value != null) constKey = !eb.sc.p ? `e:${e.file}:${d.id.name}` : `l:${e.file}:${d.start}`;
      }
    }
    if (value == null) return;
    const hit = { constKey, path: dp, line: ctx.lineOf(file, n.start) };
    callsByMsg.set(value, [...(callsByMsg.get(value) ?? []), hit]);
  });
  for (const [val, calls] of callsByMsg) {
    if (new Set(calls.map((c) => c.path)).size < 2) continue;
    const fk = calls[0]?.constKey;
    if (fk && calls.every((c) => c.constKey === fk)) continue;
    const locs = [...new Set(calls.map((c) => `${c.path}:${c.line}`))].sort().join('、');
    ctx.report('error-message-duplicate', `错误文案 ${JSON.stringify(val)} 多文件重复（${locs}）`);
  }
}

export const apiMod: RuleModule = {
  rules:
    'router-safe-parse pino-static pino-dynamic api-http-no-module-import api-no-cross-router-import api-no-raw-hono-bodylimit api-no-process-env api-no-orpc-zod-throw api-no-raw-dml error-message-duplicate contract-no-api-prefix bun-serve-idle-timeout api-no-sdk-or-worker-queue api-no-x-idempotency-key queue-name-from-shared'.split(
      ' ',
    ),
  run(ctx) {
    checkApiRules(ctx);
    checkDuplicateErrorMessages(ctx);
  },
};
