import { existsSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join } from 'node:path';

import type { NodePath } from '@babel/traverse';

import { type AstNode, isInTypePosition, nameOf, resolvePackageRef } from './ast-utils.js';
import type { ContractContext, RuleModule } from './context.js';

const BOUNDARY_RULES = [
  'web-server-import',
  'shared-import',
  'contract-import',
  'db-import',
  'core-import',
  'worker-import',
  'sandbox-import',
  'sdk-import',
  'cli-import',
  'api-import',
  'core-browser-node',
  'bun-native-apis',
  'core-no-process-env',
  'core-fs-boundary',
  'sandbox-no-bun-serve',
  'sandbox-sdk-only-in-runner',
  'file-cycle',
  'api-module-cycle',
  'worker-domain-cycle',
] as const;

const allowedWebCore = new Set([
  '@agentport/core/workspace',
  '@agentport/core/plugin-display',
  '@agentport/core/record',
]);
const coreBrowserEntries = [
  'packages/core/src/workspace.ts',
  'packages/core/src/plugin-display.ts',
  'packages/core/src/record.ts',
];
const allowedCoreFsFiles = new Set([
  'packages/core/src/safe-fs.ts',
  'packages/core/src/outputs.ts',
  'packages/core/src/attachments.ts',
]);
const bannedChildProcessSpecs = new Set(['node:child_process', 'child_process']);
const bannedHttpSpecs = new Set(['node:http', 'http', 'node:https', 'https']);
const coreFsSpecs = new Set(['node:fs', 'node:fs/promises', 'fs', 'fs/promises']);
const NODE_BUILTINS = new Set(
  builtinModules.flatMap((m) => (m.startsWith('node:') ? [m, m.slice(5)] : [m, `node:${m}`])),
);
const apiDomainOf = (p: string) => /^packages\/api\/src\/modules\/([^/]+)\//.exec(p)?.[1];
const workerDomainOf = (p: string) => /^packages\/worker\/src\/([^/]+)\//.exec(p)?.[1];

function isBunServeCall(ctx: ContractContext, callee: NodePath<AstNode | null>): boolean {
  const calleePath = ctx.unwrapNodePath(callee);
  if (
    (calleePath.isMemberExpression() || calleePath.isOptionalMemberExpression()) &&
    ctx.isMember(calleePath.node, 'serve') &&
    ctx.isUnboundGlobalOrMember(calleePath.get('object'), 'Bun')
  ) {
    return true;
  }
  const ref = resolvePackageRef(calleePath);
  return Boolean(
    ref &&
    ref.source === 'bun' &&
    ((ref.path.length === 1 && ref.path[0] === 'serve') ||
      (ref.path.length === 2 && ref.path[0] === 'default' && ref.path[1] === 'serve')),
  );
}

function checkPackageBoundaries(ctx: ContractContext): void {
  if (ctx.hasRule('web-server-import')) {
    for (const f of ctx.webFiles) {
      for (const i of ctx.getModuleImports(f)) {
        if (
          ['@agentport/db', '@agentport/api', '@agentport/worker', '@agentport/sandbox'].some((p) =>
            ctx.matchesPackage(i.specifier, p),
          ) ||
          (ctx.matchesPackage(i.specifier, '@agentport/core') && !allowedWebCore.has(i.specifier))
        ) {
          ctx.report(
            'web-server-import',
            `${ctx.rel(f)}:${i.line}: web 禁止引入 ${i.specifier}（只允许 @agentport/core/workspace、@agentport/core/plugin-display、@agentport/core/record、@agentport/shared 与 @agentport/contract）`,
          );
        }
      }
    }
  }
  if (ctx.hasRule('shared-import')) {
    for (const f of ctx.sharedFiles) {
      for (const i of ctx.getModuleImports(f)) {
        if (
          i.specifier.startsWith('node:') ||
          ctx.matchesPackage(i.specifier, 'react') ||
          ctx.matchesPackage(i.specifier, 'react-dom') ||
          i.specifier.startsWith('@agentport/')
        ) {
          ctx.report(
            'shared-import',
            `${ctx.rel(f)}:${i.line}: shared 禁止引入 ${i.specifier}（packages/shared 只允许依赖 zod 与包内相对路径）`,
          );
        }
      }
    }
  }
  if (ctx.hasRule('contract-import')) {
    for (const f of ctx.contractFiles) {
      for (const i of ctx.getModuleImports(f)) {
        if (
          i.specifier.startsWith('node:') ||
          [
            '@agentport/db',
            '@agentport/api',
            '@agentport/worker',
            '@agentport/core',
            '@agentport/web',
            '@agentport/sandbox',
            'drizzle-orm',
            'bullmq',
            'hono',
          ].some((p) => ctx.matchesPackage(i.specifier, p))
        ) {
          ctx.report(
            'contract-import',
            `${ctx.rel(f)}:${i.line}: contract 禁止引入 ${i.specifier}（packages/contract 只允许依赖 @agentport/shared、zod 与 @orpc/contract）`,
          );
        }
      }
    }
  }
  if (ctx.hasRule('db-import')) {
    ctx.checkForbiddenImports(
      ctx.dbFiles,
      [
        '@agentport/api',
        '@agentport/worker',
        '@agentport/contract',
        '@agentport/web',
        '@agentport/sandbox',
        'hono',
        'bullmq',
        'pg',
      ],
      (f, i) =>
        ctx.report(
          'db-import',
          `${ctx.rel(f)}:${i.line}: db 禁止引入 ${i.specifier}（db 模块边界只使用 drizzle-orm/bun-sql，不引入路由、队列或 pg）`,
        ),
    );
  }
  if (ctx.hasRule('core-import')) {
    ctx.checkForbiddenImports(
      ctx.coreFiles,
      [
        '@agentport/db',
        '@agentport/api',
        '@agentport/worker',
        '@agentport/sandbox',
        '@agentport/contract',
        '@agentport/web',
        'drizzle-orm',
        'bullmq',
        'hono',
      ],
      (f, i) =>
        ctx.report(
          'core-import',
          `${ctx.rel(f)}:${i.line}: core 禁止引入 ${i.specifier}（packages/core 只允许依赖 @agentport/shared 与包内相对路径）`,
        ),
    );
  }
  if (ctx.hasRule('worker-import')) {
    ctx.checkForbiddenImports(
      ctx.workerFiles,
      ['@agentport/api', '@agentport/contract', '@agentport/web', '@agentport/sandbox'],
      (f, i) =>
        ctx.report(
          'worker-import',
          `${ctx.rel(f)}:${i.line}: worker 禁止引入 ${i.specifier}（packages/worker 只允许依赖 @agentport/core、@agentport/db 与 @agentport/shared）`,
        ),
    );
  }
  if (ctx.hasRule('sandbox-import')) {
    ctx.checkForbiddenImports(
      ctx.sandboxFiles,
      [
        '@agentport/core',
        '@agentport/db',
        '@agentport/api',
        '@agentport/worker',
        '@agentport/contract',
        '@agentport/web',
        'drizzle-orm',
        'bullmq',
        'hono',
      ],
      (f, i) =>
        ctx.report(
          'sandbox-import',
          `${ctx.rel(f)}:${i.line}: sandbox 禁止引入 ${i.specifier}（packages/sandbox 只允许依赖 @agentport/shared）`,
        ),
    );
  }
  if (ctx.hasRule('sdk-import')) {
    for (const f of ctx.sdkFiles) {
      for (const i of ctx.getModuleImports(f)) {
        const allowed =
          i.specifier.startsWith('./') ||
          i.specifier.startsWith('../') ||
          ctx.matchesPackage(i.specifier, '@agentport/shared');
        if (!allowed || i.specifier.startsWith('node:') || NODE_BUILTINS.has(i.specifier)) {
          ctx.report(
            'sdk-import',
            `${ctx.rel(f)}:${i.line}: sdk 禁止引入 ${i.specifier}（packages/sdk 只允许依赖 @agentport/shared 与包内相对路径，禁止 node:* / 服务端包）`,
          );
        }
      }
    }
  }
  if (ctx.hasRule('cli-import')) {
    for (const f of ctx.cliFiles) {
      for (const i of ctx.getModuleImports(f)) {
        const allowed =
          i.specifier.startsWith('./') ||
          i.specifier.startsWith('../') ||
          ctx.matchesPackage(i.specifier, '@agentport/sdk') ||
          ctx.matchesPackage(i.specifier, '@agentport/shared') ||
          i.specifier === 'bun' ||
          i.specifier.startsWith('node:');
        if (!allowed) {
          ctx.report(
            'cli-import',
            `${ctx.rel(f)}:${i.line}: cli 禁止引入 ${i.specifier}（packages/cli 只允许依赖 @agentport/sdk、@agentport/shared 与 Bun/Node 标准库，禁止服务端/web 包）`,
          );
        }
      }
    }
  }
  if (ctx.hasRule('api-import')) {
    ctx.checkForbiddenImports(ctx.apiFiles, ['@agentport/worker', '@agentport/sandbox', '@agentport/web'], (f, i) =>
      ctx.report(
        'api-import',
        `${ctx.rel(f)}:${i.line}: api 禁止引入 ${i.specifier}（packages/api 只允许依赖 @agentport/contract、@agentport/core、@agentport/db 与 @agentport/shared）`,
      ),
    );
  }
  if (ctx.hasRule('core-browser-node')) {
    const queue: string[] = [];
    const visited = new Set<string>();
    for (const entry of coreBrowserEntries) {
      const full = join(ctx.root, entry);
      if (existsSync(full)) queue.push(full);
    }
    while (queue.length > 0) {
      const file = queue.shift();
      if (!file || visited.has(file)) continue;
      visited.add(file);
      const dp = ctx.rel(file);
      for (const i of ctx.getModuleImports(file)) {
        if (i.isTypeOnly) continue;
        if (i.specifier.startsWith('node:') || NODE_BUILTINS.has(i.specifier)) {
          ctx.report(
            'core-browser-node',
            `${dp}:${i.line}: 浏览器可达子路径禁引 Node 内建模块 ${i.specifier}（改用 Web 标准 API 或将依赖移出浏览器可达子路径）`,
          );
        }
        if (i.specifier.startsWith('./') || i.specifier.startsWith('../')) {
          const target = ctx.resolveModule(file, i.specifier);
          if (target && !visited.has(target)) queue.push(target);
        }
      }
      if (ctx.readStripped(file).includes('Buffer')) {
        ctx.readModule(file).program.traverse({
          Identifier(path) {
            if (
              path.node.name === 'Buffer' &&
              path.isReferencedIdentifier() &&
              !path.scope.getBinding('Buffer') &&
              !isInTypePosition(path)
            ) {
              ctx.report(
                'core-browser-node',
                `${dp}:${path.node.loc?.start.line ?? 0}: 浏览器可达子路径禁引 Node 内建或 Buffer（使用 TextEncoder / Uint8Array 替代）`,
              );
            }
          },
          'MemberExpression|OptionalMemberExpression'(path) {
            if (
              ctx.isMember(path.node, 'Buffer') &&
              !isInTypePosition(path) &&
              ctx.isUnboundGlobalOrMember(path, 'Buffer')
            ) {
              ctx.report(
                'core-browser-node',
                `${dp}:${path.node.loc?.start.line ?? 0}: 浏览器可达子路径禁引 Node 内建或 Buffer（使用 TextEncoder / Uint8Array 替代）`,
              );
            }
          },
        });
      }
    }
  }
  if (ctx.hasRule('bun-native-apis')) {
    for (const f of ctx.allSrcFiles) {
      const dp = ctx.rel(f);
      let hasCryptoImport = false;
      for (const i of ctx.getModuleImports(f)) {
        if (i.isTypeOnly) continue;
        if (bannedChildProcessSpecs.has(i.specifier)) {
          ctx.report('bun-native-apis', `${dp}:${i.line}: 禁止导入 ${i.specifier}（改用 Bun.spawn / Bun.spawnSync）`);
        } else if (bannedHttpSpecs.has(i.specifier)) {
          ctx.report('bun-native-apis', `${dp}:${i.line}: 禁止导入 ${i.specifier}（改用 Bun.serve / fetch）`);
        } else if (i.specifier === 'node:crypto' || i.specifier === 'crypto') {
          hasCryptoImport = true;
        }
      }
      if (hasCryptoImport) {
        ctx.traverseAst(f, {
          ImportDeclaration({ node }) {
            if (node.importKind === 'type') return;
            if (node.source.value !== 'node:crypto' && node.source.value !== 'crypto') return;
            for (const s of node.specifiers) {
              if (s.type === 'ImportSpecifier' && s.importKind !== 'type' && nameOf(s.imported) === 'createHash') {
                ctx.report(
                  'bun-native-apis',
                  `${dp}:${s.loc?.start.line ?? node.loc?.start.line ?? 0}: 禁止从 ${node.source.value} 导入 createHash（改用 Bun.CryptoHasher）`,
                );
              }
            }
          },
        });
      }
    }
  }
  if (ctx.hasRule('core-no-process-env')) {
    ctx.checkEnvAccess(ctx.coreFiles, 'packages/core/src/net-guard.ts', (dp, line, src) =>
      ctx.report(
        'core-no-process-env',
        `${dp}:${line}: core 禁止在 net-guard.ts 之外直接访问 ${src}.env（通过函数参数显式传入配置）`,
      ),
    );
  }
  if (ctx.hasRule('core-fs-boundary')) {
    for (const f of ctx.coreFiles) {
      const dp = ctx.rel(f);
      if (allowedCoreFsFiles.has(dp)) continue;
      for (const i of ctx.getModuleImports(f)) {
        if (!i.isTypeOnly && coreFsSpecs.has(i.specifier)) {
          ctx.report(
            'core-fs-boundary',
            `${dp}:${i.line}: core 禁止在 safe-fs.ts / outputs.ts / attachments.ts 之外导入 ${i.specifier}（将文件系统操作收口至 safe-fs.ts / outputs.ts / attachments.ts）`,
          );
        }
      }
    }
  }
  if (ctx.hasRule('sandbox-no-bun-serve')) {
    for (const f of ctx.sandboxFiles) {
      const dp = ctx.rel(f);
      const stripped = ctx.readStripped(f);
      if ((!/\bBun\b/.test(stripped) && !/['"`]bun['"`]/.test(stripped)) || !/\bserve\b/.test(stripped)) continue;
      ctx.readModule(f).program.traverse({
        'CallExpression|OptionalCallExpression'(path) {
          if (!isBunServeCall(ctx, path.get('callee'))) return;
          ctx.report(
            'sandbox-no-bun-serve',
            `${dp}:${path.node.loc?.start.line ?? 0}: sandbox 禁止调用 Bun.serve()（沙盒容器通过 stdout NDJSON / stdin 协议通信，不开启 HTTP 服务）`,
          );
        },
      });
    }
  }
  if (ctx.hasRule('sandbox-sdk-only-in-runner')) {
    for (const f of ctx.sandboxFiles) {
      const dp = ctx.rel(f);
      if (dp === 'packages/sandbox/src/runner.ts') continue;
      for (const i of ctx.getModuleImports(f)) {
        if (!i.isTypeOnly && ctx.matchesPackage(i.specifier, '@anthropic-ai/claude-agent-sdk')) {
          ctx.report(
            'sandbox-sdk-only-in-runner',
            `${dp}:${i.line}: sandbox 禁止在 runner.ts 之外值导入 ${i.specifier}（运行时依赖收口至 packages/sandbox/src/runner.ts，仅需类型时改用 import type）`,
          );
        }
      }
    }
  }
}

function checkDependencyCycles(ctx: ContractContext): void {
  if (!ctx.hasAnyRule(['file-cycle', 'api-module-cycle', 'worker-domain-cycle'])) return;
  const srcSet = new Set(ctx.allSrcFiles);
  const fileAdj = new Map<string, Set<string>>(ctx.allSrcFiles.map((f) => [f, new Set()]));
  const apiAdj = new Map<string, Set<string>>();
  const workerAdj = new Map<string, Set<string>>();

  for (const file of ctx.allSrcFiles) {
    const dp = ctx.rel(file);
    const ad = apiDomainOf(dp);
    if (ad && !apiAdj.has(ad)) apiAdj.set(ad, new Set());
    const wd = workerDomainOf(dp);
    if (wd && !workerAdj.has(wd)) workerAdj.set(wd, new Set());
    for (const imp of ctx.getModuleImports(file)) {
      const target = ctx.resolveModule(file, imp.specifier);
      if (!target || target === file || !srcSet.has(target)) continue;
      fileAdj.get(file)?.add(target);
      const tp = ctx.rel(target);
      const tad = apiDomainOf(tp);
      if (ad && tad && ad !== tad) apiAdj.get(ad)?.add(tad);
      const twd = workerDomainOf(tp);
      if (wd && twd && wd !== twd) workerAdj.get(wd)?.add(twd);
    }
  }
  for (const c of ctx.findCycles(ctx.allSrcFiles, fileAdj)) {
    ctx.report(
      'file-cycle',
      `发现文件级循环依赖：${c.map(ctx.rel).join(' -> ')}（拆分共享类型/纯函数到独立文件或下沉至下层包以消除循环）`,
    );
  }
  for (const c of ctx.findCycles([...apiAdj.keys()], apiAdj)) {
    ctx.report(
      'api-module-cycle',
      `发现 API 业务域循环依赖：${c.join(' -> ')}（将跨域共享逻辑下沉到 @agentport/db 或 @agentport/core，打破 modules/<domain> 环）`,
    );
  }
  for (const c of ctx.findCycles([...workerAdj.keys()], workerAdj)) {
    ctx.report(
      'worker-domain-cycle',
      `发现 Worker 子域循环依赖：${c.join(' -> ')}（将跨子域共享逻辑下沉到 @agentport/core、@agentport/db 或公共模块，打破子域环）`,
    );
  }
}

export const boundariesRulesModule: RuleModule = {
  rules: BOUNDARY_RULES,
  run(ctx) {
    checkPackageBoundaries(ctx);
    checkDependencyCycles(ctx);
  },
};
