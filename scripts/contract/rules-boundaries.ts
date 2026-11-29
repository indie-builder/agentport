import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type ContractContext, matchesPackage, type RuleModule } from './context.js';
import { findCycles } from './cycles.js';
import { lineAt } from './scanner.js';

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

const allowedWebCore = new Set(
  '@agentport/core/workspace @agentport/core/plugin-display @agentport/core/record'.split(' '),
);
const coreBrowserEntrypoints = [
  'packages/core/src/workspace.ts',
  'packages/core/src/plugin-display.ts',
  'packages/core/src/record.ts',
];
const domainOf = (rel: string, prefix: string): string | undefined =>
  rel.startsWith(prefix) ? rel.slice(prefix.length).split('/')[0] : undefined;

function checkPackageBoundaries(ctx: ContractContext): void {
  const webBan = ['@agentport/db', '@agentport/api', '@agentport/worker', '@agentport/sandbox'];
  const coreBan = [...webBan, '@agentport/contract', '@agentport/web'];
  const specs: [
    string,
    string[],
    string[] | ((s: string) => boolean),
    string,
    string,
    (msg: string) => void,
  ][] = [
    [
      'web-server-import',
      ctx.webFiles,
      (s) =>
        webBan.some((p) => matchesPackage(s, p)) ||
        (matchesPackage(s, '@agentport/core') && !allowedWebCore.has(s)),
      'web',
      '只允许 @agentport/core/workspace、@agentport/core/plugin-display、@agentport/core/record、@agentport/shared 与 @agentport/contract',
      (m) => ctx.report('web-server-import', m),
    ],
    [
      'shared-import',
      ctx.sharedFiles,
      (s) =>
        s.startsWith('node:') ||
        s.startsWith('@agentport/') ||
        matchesPackage(s, 'react') ||
        matchesPackage(s, 'react-dom'),
      'shared',
      'packages/shared 只允许依赖 zod 与包内相对路径',
      (m) => ctx.report('shared-import', m),
    ],
    [
      'contract-import',
      ctx.contractFiles,
      [
        '@agentport/db',
        '@agentport/api',
        '@agentport/worker',
        '@agentport/core',
        '@agentport/web',
        '@agentport/sandbox',
      ],
      'contract',
      'packages/contract 只允许依赖 @agentport/shared、zod 与 @orpc/contract',
      (m) => ctx.report('contract-import', m),
    ],
    [
      'db-import',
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
      'db',
      'db 模块边界只使用 drizzle-orm/bun-sql，不引入路由、队列或 pg',
      (m) => ctx.report('db-import', m),
    ],
    [
      'core-import',
      ctx.coreFiles,
      coreBan,
      'core',
      'packages/core 只允许依赖 @agentport/shared 与包内相对路径',
      (m) => ctx.report('core-import', m),
    ],
    [
      'worker-import',
      ctx.workerFiles,
      ['@agentport/api', '@agentport/contract', '@agentport/web', '@agentport/sandbox'],
      'worker',
      'packages/worker 只允许依赖 @agentport/core、@agentport/db 与 @agentport/shared',
      (m) => ctx.report('worker-import', m),
    ],
    [
      'sandbox-import',
      ctx.sandboxFiles,
      [
        '@agentport/core',
        '@agentport/db',
        '@agentport/api',
        '@agentport/worker',
        '@agentport/contract',
        '@agentport/web',
      ],
      'sandbox',
      'packages/sandbox 只允许依赖 @agentport/shared',
      (m) => ctx.report('sandbox-import', m),
    ],
    [
      'api-import',
      ctx.apiFiles,
      ['@agentport/worker', '@agentport/sandbox', '@agentport/web'],
      'api',
      'packages/api 只允许依赖 @agentport/contract、@agentport/core、@agentport/db 与 @agentport/shared',
      (m) => ctx.report('api-import', m),
    ],
  ];
  ctx.checkImportRules(
    specs.map(([rule, files, check, label, allow, emit]) => ({
      rule,
      files,
      ...(Array.isArray(check) ? { forbidden: check } : { match: (imp) => check(imp.specifier) }),
      emit: (f, i) => emit(`${ctx.rel(f)}:${i.line}: ${label} 禁止引入 ${i.specifier}（${allow}）`),
    })),
  );

  if (!ctx.hasRule('core-browser-node')) return;
  for (const entry of coreBrowserEntrypoints) {
    const fullPath = join(ctx.root, entry);
    if (!existsSync(fullPath)) continue;
    for (const imp of ctx.getModuleImports(fullPath)) {
      if (imp.specifier.startsWith('node:')) {
        ctx.report(
          'core-browser-node',
          `${entry}:${imp.line}: 浏览器可达子路径禁引 Node 内建或 Buffer（${imp.specifier}）`,
        );
      }
    }
    const code = ctx.readStripped(fullPath);
    for (const m of code.matchAll(/\bBuffer\b/g)) {
      if (m.index !== undefined)
        ctx.report(
          'core-browser-node',
          `${entry}:${lineAt(code, m.index)}: 浏览器可达子路径禁引 Node 内建或 Buffer`,
        );
    }
  }
}

function checkDependencyCycles(ctx: ContractContext): void {
  if (!ctx.hasAnyRule(['file-cycle', 'api-module-cycle', 'worker-domain-cycle'])) return;
  const srcFileSet = new Set(ctx.allSrcFiles);
  const fileAdj = new Map<string, Set<string>>(ctx.allSrcFiles.map((file) => [file, new Set()]));
  const apiAdj = new Map<string, Set<string>>();
  const workerAdj = new Map<string, Set<string>>();
  const ensure = (adj: Map<string, Set<string>>, key: string | undefined) => {
    if (key && !adj.has(key)) adj.set(key, new Set());
  };

  for (const file of ctx.allSrcFiles) {
    const rel = ctx.rel(file);
    const apiDom = domainOf(rel, 'packages/api/src/modules/');
    const workerDom = domainOf(rel, 'packages/worker/src/');
    ensure(apiAdj, apiDom);
    ensure(workerAdj, workerDom);
    for (const imp of ctx.getModuleImports(file)) {
      const target = ctx.resolveModule(file, imp.specifier);
      if (!target || target === file || !srcFileSet.has(target)) continue;
      fileAdj.get(file)?.add(target);
      const tRel = ctx.rel(target);
      const tApi = domainOf(tRel, 'packages/api/src/modules/');
      if (apiDom && tApi && apiDom !== tApi) apiAdj.get(apiDom)?.add(tApi);
      const tWorker = domainOf(tRel, 'packages/worker/src/');
      if (workerDom && tWorker && workerDom !== tWorker) workerAdj.get(workerDom)?.add(tWorker);
    }
  }

  for (const c of findCycles(ctx.allSrcFiles, fileAdj)) {
    ctx.report(
      'file-cycle',
      `发现文件级循环依赖：${c.map(ctx.rel).join(' -> ')}（拆分共享类型/纯函数到独立文件或下沉至下层包以消除循环）`,
    );
  }
  for (const c of findCycles([...apiAdj.keys()], apiAdj)) {
    ctx.report(
      'api-module-cycle',
      `发现 API 业务域循环依赖：${c.join(' -> ')}（将跨域共享逻辑下沉到 @agentport/db 或 @agentport/core，打破 modules/<domain> 环）`,
    );
  }
  for (const c of findCycles([...workerAdj.keys()], workerAdj)) {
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
