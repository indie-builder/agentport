import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { ContractContext, RuleModule } from './context.js';

const BOUNDARY_RULES = [
  'web-server-import',
  'shared-import',
  'contract-import',
  'db-import',
  'core-import',
  'worker-import',
  'sandbox-import',
  'api-import',
  'core-browser-node',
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
const apiDomainOf = (p: string) => /^packages\/api\/src\/modules\/([^/]+)\//.exec(p)?.[1];
const workerDomainOf = (p: string) => /^packages\/worker\/src\/([^/]+)\//.exec(p)?.[1];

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
  if (ctx.hasRule('api-import')) {
    ctx.checkForbiddenImports(ctx.apiFiles, ['@agentport/worker', '@agentport/sandbox', '@agentport/web'], (f, i) =>
      ctx.report(
        'api-import',
        `${ctx.rel(f)}:${i.line}: api 禁止引入 ${i.specifier}（packages/api 只允许依赖 @agentport/contract、@agentport/core、@agentport/db 与 @agentport/shared）`,
      ),
    );
  }
  if (ctx.hasRule('core-browser-node')) {
    for (const entry of coreBrowserEntries) {
      const full = join(ctx.root, entry);
      if (!existsSync(full)) continue;
      for (const i of ctx.getModuleImports(full)) {
        if (i.specifier.startsWith('node:'))
          ctx.report(
            'core-browser-node',
            `${entry}:${i.line}: 浏览器可达子路径禁引 Node 内建或 Buffer（${i.specifier}）`,
          );
      }
      const code = ctx.readStripped(full);
      for (const m of code.matchAll(/\bBuffer\b/g)) {
        if (m.index !== undefined)
          ctx.report(
            'core-browser-node',
            `${entry}:${ctx.lineAt(code, m.index)}: 浏览器可达子路径禁引 Node 内建或 Buffer`,
          );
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
