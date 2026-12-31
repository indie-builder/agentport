import { existsSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join } from 'node:path';

import * as A from './context.js';
import type { ContractContext, RuleModule } from './context.js';

const allowedWebCore = new Set(
  '@agentport/core/workspace @agentport/core/plugin-display @agentport/core/record'.split(' '),
);
const coreBrowserEntries = 'workspace plugin-display record'.split(' ').map((n) => `packages/core/src/${n}.ts`);
const allowedCoreFs = new Set('safe-fs outputs attachments'.split(' ').map((n) => `packages/core/src/${n}.ts`));
const NODE_BUILTINS = new Set(
  builtinModules.flatMap((m) => (m.startsWith('node:') ? [m, m.slice(5)] : [m, `node:${m}`])),
);
const apiDom = (p: string) => /^packages\/api\/src\/modules\/([^/]+)\//.exec(p)?.[1];
const workerDom = (p: string) => /^packages\/worker\/src\/([^/]+)\//.exec(p)?.[1];
const isRel = (s: string) => /^\.\.?\//.test(s);
const ap = (v: string) => v.split(' ').map((x) => (/^(?:drizzle-orm|hono|bullmq|pg)$/.test(x) ? x : `@agentport/${x}`));

function findCycles(nodes: readonly string[], adj: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  let n = 0;
  const [ix, on, st, sccs] = [new Map<string, number>(), new Set<string>(), [] as string[], [] as string[][]];
  const dfs = (v: string): number => {
    const vi = n++;
    let low = vi;
    ix.set(v, vi);
    st.push(v);
    on.add(v);
    for (const w of [...(adj.get(v) ?? [])].sort())
      low = Math.min(low, !ix.has(w) ? dfs(w) : on.has(w) ? (ix.get(w) ?? low) : low);
    if (low === vi) {
      const c: string[] = [];
      for (let w = st.pop(); w !== undefined; w = st.pop()) {
        on.delete(w);
        c.push(w);
        if (w === v) break;
      }
      if (c.length > 1) sccs.push(c.sort());
    }
    return low;
  };
  for (const v of [...nodes].sort()) if (!ix.has(v)) dfs(v);
  return sccs
    .sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''))
    .map((c) => {
      const [mem, s] = [new Set(c), c[0] ?? ''];
      const par = new Map<string, string | null>([[s, null]]);
      for (const q = [s]; q.length;) {
        const u = q.shift() ?? '';
        for (const v of [...(adj.get(u) ?? [])].filter((x) => mem.has(x)).sort()) {
          if (v === s) {
            const p = [s];
            for (let x: string | null = u; x !== null; x = par.get(x) ?? null) p.unshift(x);
            return p;
          }
          if (!par.has(v)) {
            par.set(v, u);
            q.push(v);
          }
        }
      }
      return [...c, s];
    });
}

function checkPackageBoundaries(ctx: ContractContext): void {
  const { flag, report } = ctx;
  const m = A.matchesPackage;
  const f = (n: string, ts = false) => ctx.pkgFiles(ts ? `${n}/src|\\.ts$` : `${n}/src`);
  const [srv, cBan] = [ap('db api worker sandbox'), ap('db api worker core web sandbox drizzle-orm bullmq hono')];
  const isNodeSpec = (s: string) => s.startsWith('node:') || NODE_BUILTINS.has(s);
  const webBan = (s: string) => srv.some((p) => m(s, p)) || (m(s, '@agentport/core') && !allowedWebCore.has(s));
  const sharedBan = (s: string) =>
    s.startsWith('node:') || m(s, 'react') || m(s, 'react-dom') || s.startsWith('@agentport/');
  const contractBan = (s: string) => s.startsWith('node:') || cBan.some((p) => m(s, p));
  const sdkBan = (s: string) => !(isRel(s) || m(s, '@agentport/shared')) || isNodeSpec(s);
  const cliBan = (s: string) =>
    !(isRel(s) || m(s, '@agentport/sdk') || m(s, '@agentport/shared') || s === 'bun' || s.startsWith('node:'));
  const [val, hashOpt] = [{ valueOnly: true }, { named: 'createHash' }];
  const fsOpt = { valueOnly: true, skip: (dp: string) => allowedCoreFs.has(dp) };
  const sdkOpt = { valueOnly: true, skip: (dp: string) => dp === 'packages/sandbox/src/runner.ts' };
  const sdkPkg = ['@anthropic-ai/claude-agent-sdk'];
  const dbBan = ap('api worker contract web sandbox hono bullmq pg');
  const coreBan = ap('db api worker sandbox contract web drizzle-orm bullmq hono');
  const all = ctx.allSrcFiles;
  const nativeApiFiles = [
    ...all,
    ...ctx.pkgNames.flatMap((n) => ctx.pkgFiles(`${n}/tests`)),
    ...A.walkDir(join(ctx.root, 'tests'), /\.(ts|tsx)$/),
  ];
  ctx.importRules([
    ['web-server-import', f('web'), webBan, 'web 仅允许 browser-safe core/shared/contract'],
    ['shared-import', f('shared', true), sharedBan, 'shared 仅允许 zod 与相对路径'],
    ['contract-import', f('contract', true), contractBan, 'contract 仅允许 shared/zod/@orpc/contract/@orpc/openapi'],
    ['db-import', f('db', true), dbBan, 'db 仅用 drizzle-orm/bun-sql'],
    ['core-import', f('core', true), coreBan, 'core 仅允许 shared'],
    ['worker-import', f('worker'), ap('api contract web sandbox'), 'worker 仅允许 core/db/shared'],
    ['sandbox-import', f('sandbox'), cBan, 'sandbox 仅允许 shared'],
    ['sdk-import', f('sdk', true), sdkBan, 'sdk 仅允许 shared 与相对路径'],
    ['cli-import', f('cli', true), cliBan, 'cli 仅允许 sdk/shared/Bun/Node'],
    ['api-import', f('api'), ap('worker sandbox web'), 'api 仅允许 contract/core/db/shared'],
    ['core-fs-boundary', f('core', true), ['node:fs', 'fs'], 'fs 仅限 safe-fs/outputs/attachments', fsOpt],
    ['sandbox-sdk-only-in-runner', f('sandbox'), sdkPkg, 'SDK 值导入仅限 runner.ts', sdkOpt],
    ['bun-native-apis', nativeApiFiles, ['node:child_process', 'child_process'], '改用 Bun.spawn', val],
    ['bun-native-apis', nativeApiFiles, ['node:http', 'http', 'node:https', 'https'], '改用 Bun.serve/fetch', val],
    [
      'bun-native-apis',
      nativeApiFiles,
      ['node:crypto', 'crypto'],
      '禁导入 createHash（改用 Bun.CryptoHasher）',
      hashOpt,
    ],
  ]);
  ctx.checkEnv('core-no-process-env', f('core', true), 'packages/core/src/net-guard.ts', 'core 仅限 net-guard.ts');

  if (ctx.hasRule('core-browser-node')) {
    const q = coreBrowserEntries.map((e) => join(ctx.root, e)).filter((p) => existsSync(p));
    const vis = new Set<string>();
    while (q.length) {
      const file = q.shift();
      if (!file || vis.has(file)) continue;
      vis.add(file);
      const dp = ctx.rel(file);
      for (const i of ctx.getModuleImports(file)) {
        if (i.isTypeOnly) continue;
        if (isNodeSpec(i.specifier))
          report('core-browser-node', `${dp}:${i.line}: 浏览器子路径禁引 Node 内建 ${i.specifier}`);
        const t = isRel(i.specifier) ? ctx.resolveModule(file, i.specifier) : undefined;
        if (t && !vis.has(t)) q.push(t);
      }
      if (ctx.readStripped(file).includes('Buffer'))
        A.walkModule(ctx.parseOxc(file).program, (n, { sc, inType, isRef }) => {
          const hit =
            (n.type === 'Identifier' && n.name === 'Buffer' && isRef && !A.lookup(sc, 'Buffer')) ||
            (n.type === 'MemberExpression' && A.isMember(n, 'Buffer') && A.isUnbound(n, sc, 'Buffer'));
          if (!inType && hit) flag('core-browser-node', file, n.start, '浏览器子路径禁引 Buffer');
        });
    }
  }
  if (ctx.hasRule('sandbox-no-bun-serve')) {
    const pre = (_: string, s: string) => (/\bBun\b/.test(s) || /['"`]bun['"`]/.test(s)) && /\bserve\b/.test(s);
    ctx.walkMods(f('sandbox'), pre, (_, file, n, { sc }) => {
      if (n.type === 'CallExpression' && A.isBunServeCall(n.callee, sc))
        flag('sandbox-no-bun-serve', file, n.start, 'sandbox 禁调 Bun.serve()');
    });
  }
}

function checkDependencyCycles(ctx: ContractContext): void {
  if (!['file-cycle', 'api-module-cycle', 'worker-domain-cycle'].some(ctx.hasRule)) return;
  const { report } = ctx;
  const srcSet = new Set(ctx.allSrcFiles);
  const fileAdj = new Map<string, Set<string>>(ctx.allSrcFiles.map((f) => [f, new Set()]));
  const [apiAdj, workerAdj] = [new Map<string, Set<string>>(), new Map<string, Set<string>>()];
  const add = (map: Map<string, Set<string>>, k: string, v?: string) => {
    const s = map.get(k) ?? new Set<string>();
    if (v && v !== k) s.add(v);
    map.set(k, s);
  };
  for (const file of ctx.allSrcFiles) {
    const [ad, wd] = [apiDom(ctx.rel(file)), workerDom(ctx.rel(file))];
    if (ad) add(apiAdj, ad);
    if (wd) add(workerAdj, wd);
    for (const i of ctx.getModuleImports(file)) {
      const t = ctx.resolveModule(file, i.specifier);
      if (!t || t === file || !srcSet.has(t)) continue;
      fileAdj.get(file)?.add(t);
      const [tad, twd] = [apiDom(ctx.rel(t)), workerDom(ctx.rel(t))];
      if (ad && tad) add(apiAdj, ad, tad);
      if (wd && twd) add(workerAdj, wd, twd);
    }
  }
  for (const c of findCycles(ctx.allSrcFiles, fileAdj))
    report('file-cycle', `文件循环依赖：${c.map(ctx.rel).join(' -> ')}`);
  for (const c of findCycles([...apiAdj.keys()], apiAdj))
    report('api-module-cycle', `API 域循环依赖：${c.join(' -> ')}`);
  for (const c of findCycles([...workerAdj.keys()], workerAdj))
    report('worker-domain-cycle', `Worker 子域循环依赖：${c.join(' -> ')}`);
}

export const boundariesMod: RuleModule = {
  rules:
    'web-server-import shared-import contract-import db-import core-import worker-import sandbox-import sdk-import cli-import api-import core-browser-node bun-native-apis core-no-process-env core-fs-boundary sandbox-no-bun-serve sandbox-sdk-only-in-runner file-cycle api-module-cycle worker-domain-cycle'.split(
      ' ',
    ),
  run(ctx) {
    checkPackageBoundaries(ctx);
    checkDependencyCycles(ctx);
  },
};
