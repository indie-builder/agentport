import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';

import * as A from './context.js';
import type { ContractContext, RuleModule } from './context.js';

const allowedTrustedDeps = new Set(['esbuild', 'msgpackr-extract']);
const node24Re = /^(?:[\^~]?24(?:\.(?:\d+(?:\.(?:\d+|x|X|\*))?|x|X|\*))?|>=24(?:\.\d+){0,2}\s+<25(?:\.0){0,2})$/;
const exactSemverRe = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const coupledCatalogFamilies: readonly (readonly [string, readonly string[]])[] = [
  ['@orpc/*', ['@orpc/contract', '@orpc/openapi', '@orpc/server', '@orpc/zod', '@orpc/client', '@orpc/openapi-client']],
  ['@modelcontextprotocol/*', ['@modelcontextprotocol/client', '@modelcontextprotocol/server']],
  ['@openuidev/{lang-core,react-lang}', ['@openuidev/lang-core', '@openuidev/react-lang']],
];
const coupledCatalogDeps = new Set(coupledCatalogFamilies.flatMap(([, members]) => members));
const dockerNodeRe = /^\s*FROM\s+(?:--\S+\s+)*(?:[^\s/]+\/)*node(?::|@|\s|$)/i;
const dockerNode24Re = /^\s*FROM\s+(?:--\S+\s+)*(?:[^\s/]+\/)*node:24(?:\.\d+)*(?:-|\s|@|$)/i;
const depFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
const bannedExact = new Set(
  'effect @tanstack/react-table ioredis redis @anthropic-ai/sdk vitest playwright @playwright/test sonner framer-motion oxlint oxlint-tsgolint'.split(
    ' ',
  ),
);
const forbiddenRoot =
  'package-lock.json pnpm-lock.yaml yarn.lock npm-shrinkwrap.json .husky .pre-commit-config.yaml .lefthook .lefthook.yml .lefthook.yaml lefthook.yml lefthook.yaml'.split(
    ' ',
  );
const isBanned = (n: string) => bannedExact.has(n) || /^@(?:radix-ui|base-ui|dnd-kit)\//.test(n);
const isNode24 = (v: unknown, cat = false) => typeof v === 'string' && ((cat && v === 'catalog:') || node24Re.test(v));
const ls = (d: string, fn: (e: { isDirectory(): boolean; isSymbolicLink(): boolean }) => boolean) =>
  existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (fn(e) ? [e.name] : [])) : [];

type Manifest = {
  engines?: { node?: unknown };
  workspaces?: { catalog?: Record<string, unknown> };
  overrides?: Record<string, unknown>;
  trustedDependencies?: unknown;
} & Partial<Record<(typeof depFields)[number], Record<string, unknown>>>;

function checkManifests(ctx: ContractContext): void {
  const { report } = ctx;
  const shared = new Map<string, { pkgDir: string; pkgPath: string; field: string; version: unknown }[]>();
  const chkN24 = (rel: string, lbl: string, v: unknown, cat = false) => {
    if (!isNode24(v, cat)) report('node-version-lock', `${rel}: ${lbl}=${JSON.stringify(v)}（须 Node 24.x）`);
  };
  let rootCat: Record<string, unknown> = {};
  for (const name of [null, ...ctx.pkgNames]) {
    const isRoot = name === null;
    const p = isRoot ? join(ctx.root, 'package.json') : join(ctx.root, 'packages', name, 'package.json');
    if (!existsSync(p)) continue;
    const [rel, m] = [isRoot ? 'package.json' : ctx.rel(p), JSON.parse(ctx.read(p)) as Manifest];
    for (const f of depFields.slice(0, 3))
      for (const d of Object.keys(m[f] ?? {}))
        if (isBanned(d)) report('no-banned-dependencies', `${rel}: ${f} 含禁用依赖 "${d}"`);
    if (isRoot || m.engines?.node !== undefined) chkN24(rel, 'engines.node', m.engines?.node);
    for (const f of depFields)
      if (m[f]?.['@types/node'] !== undefined) chkN24(rel, `${f}["@types/node"]`, m[f]?.['@types/node'], true);
    if (isRoot) {
      rootCat = m.workspaces?.catalog ?? {};
      for (const d of Object.keys(rootCat))
        if (isBanned(d)) report('no-banned-dependencies', `${rel}: catalog 含禁用依赖 "${d}"`);
      if (rootCat['@types/node'] !== undefined) chkN24(rel, 'catalog["@types/node"]', rootCat['@types/node']);
      if (m.overrides?.['@types/node'] !== undefined)
        chkN24(rel, 'overrides["@types/node"]', m.overrides['@types/node'], true);
      const [cVer, rVer] = [rootCat['@ui-sdk/core'], rootCat['@ui-sdk/react']];
      for (const n of ['@ui-sdk/core', '@ui-sdk/react'])
        if (typeof rootCat[n] !== 'string' || !exactSemverRe.test(rootCat[n]))
          report('ui-sdk-exact-catalog-pin', `package.json: catalog["${n}"] 须精确 semver`);
      if (typeof cVer === 'string' && typeof rVer === 'string' && cVer !== rVer)
        report('ui-sdk-exact-catalog-pin', 'package.json: @ui-sdk/core 与 @ui-sdk/react 版本须一致');
      for (const [family, members] of coupledCatalogFamilies) {
        const vers = new Set<string>();
        for (const dep of members) {
          const v = rootCat[dep];
          if (typeof v !== 'string' || !exactSemverRe.test(v))
            report('catalog-shared-deps', `package.json: catalog["${dep}"] 须精确 semver（${family} 家族）`);
          else vers.add(v);
        }
        if (vers.size > 1)
          report('catalog-shared-deps', `package.json: ${family} 家族 catalog 版本须一致（${[...vers].join(', ')}）`);
      }
      if (Array.isArray(m.trustedDependencies))
        for (const d of m.trustedDependencies)
          if (typeof d !== 'string' || !allowedTrustedDeps.has(d))
            report('manifest-trusted-deps', `package.json: trustedDependencies 未批准 ${JSON.stringify(d)}`);
      continue;
    }
    for (const field of depFields)
      for (const [dep, ver] of Object.entries(m[field] ?? {})) {
        if (dep.startsWith('@ui-sdk/') && ver !== 'catalog:')
          report('ui-sdk-exact-catalog-pin', `${rel}: ${field}["${dep}"] 须用 "catalog:"`);
        if (coupledCatalogDeps.has(dep) && ver !== 'catalog:')
          report('catalog-shared-deps', `${rel}: ${field}["${dep}"] 须用 "catalog:"`);
        if (typeof ver !== 'string' || !ver.startsWith('workspace:'))
          shared.set(dep, [...(shared.get(dep) ?? []), { pkgDir: name, pkgPath: rel, field, version: ver }]);
      }
  }
  for (const [dep, uses] of [...shared.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (new Set(uses.map((u) => u.pkgDir)).size < 2) continue;
    for (const u of uses)
      if (u.version !== 'catalog:') report('catalog-shared-deps', `${u.pkgPath}: ${u.field}["${dep}"] 须用 "catalog:"`);
    if (typeof rootCat[dep] !== 'string' || !rootCat[dep].trim())
      report('catalog-shared-deps', `package.json: catalog 缺少共享依赖 "${dep}"`);
  }
}

function checkInfraAndRepo(ctx: ContractContext): void {
  const { report } = ctx;
  const pOf = (s: string) => join(ctx.root, s);
  const dfPath = pOf('Dockerfile');
  if (existsSync(dfPath)) {
    let hasPkgCopy = false;
    const [copied, refs] = [new Set<string>(), [] as { pkg: string; line: number }[]];
    for (const [idx, line] of ctx.read(dfPath).split('\n').entries()) {
      const no = idx + 1;
      if (dockerNodeRe.test(line) && !dockerNode24Re.test(line))
        report('node-version-lock', `Dockerfile:${no}: ${line.trim()}（须 node:24）`);
      const toks = (/^\s*COPY\s+(.+)$/i.exec(line)?.[1] ?? '').trim().split(/\s+/);
      const fp = toks.findIndex((t) => t && !t.startsWith('--'));
      if (fp < 0 || toks.length - fp < 2) continue;
      const [sources, dest] = [toks.slice(fp, -1), toks.at(-1)];
      const fromStage = toks.slice(0, fp).some((f) => f.toLowerCase().startsWith('--from='));
      for (const s of sources) {
        const m = (fromStage ? /(?:^|\/)packages\/([^/]+)\// : /^packages\/([^/]+)\/package\.json$/).exec(s);
        if (m?.[1]) {
          refs.push({ pkg: m[1], line: no });
          if (!fromStage) {
            hasPkgCopy = true;
            copied.add(m[1]);
          }
        } else {
          const isRoot = !fromStage && !s.startsWith('packages/') && !/[*?]/.test(s) && (dest === '.' || dest === './');
          if (isRoot && !existsSync(pOf(s)))
            report('dockerfile-workspace-sync', `Dockerfile:${no}: COPY 根文件 ${s} 不存在`);
        }
      }
    }
    if (hasPkgCopy || refs.length) {
      const ws = new Set<string>(ctx.pkgNames.filter((n) => existsSync(pOf(`packages/${n}/package.json`))));
      if (hasPkgCopy)
        for (const p of ws)
          if (!copied.has(p)) report('dockerfile-workspace-sync', `Dockerfile: 缺少 packages/${p}/package.json COPY`);
      for (const r of refs)
        if (!ws.has(r.pkg))
          report('dockerfile-workspace-sync', `Dockerfile:${r.line}: 引用不存在子包 packages/${r.pkg}`);
    }
  }
  if (existsSync(pOf('docker-compose.yml'))) {
    type Svc = { ports?: unknown; command?: unknown };
    const doc = Bun.YAML.parse(ctx.read(pOf('docker-compose.yml'))) as { services?: Record<string, Svc> } | null;
    const isLoop = (e: unknown) =>
      typeof e === 'string'
        ? e.startsWith('127.0.0.1:')
        : typeof e === 'object' && e !== null && 'host_ip' in e && e.host_ip === '127.0.0.1';
    for (const [name, svc] of Object.entries(doc?.services ?? {})) {
      if (!svc || typeof svc !== 'object') continue;
      if (name !== 'api' && Array.isArray(svc.ports))
        for (const e of svc.ports)
          if (!isLoop(e))
            report(
              'compose-loopback-and-auth',
              `docker-compose.yml: ${name} 端口 ${JSON.stringify(e)} 须绑定 127.0.0.1:`,
            );
      const c = svc.command;
      const cmd = Array.isArray(c) ? c.map(String).join(' ') : typeof c === 'string' ? c : '';
      if (name === 'redis' && !cmd.includes('--requirepass'))
        report('compose-loopback-and-auth', 'docker-compose.yml: redis 须含 --requirepass');
    }
  }
  for (const n of forbiddenRoot) if (existsSync(pOf(n))) report('no-other-lockfiles-or-hooks', `根目录禁存在 ${n}`);
  if (ctx.hasRule('bun-unit-test-layout')) {
    const skip = new Set(['node_modules', 'dist', '.git']);
    const testOrSpecRe = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/;
    const unitTestRe = /^packages\/[^/]+\/tests\/(?:.*\/)?[^/]+\.test\.tsx?$/;
    for (const pkg of ctx.pkgNames)
      if (existsSync(pOf(`packages/${pkg}/test`)))
        report('bun-unit-test-layout', `packages/${pkg}/test: 禁建子包 test/ 目录，请使用 tests/`);
    for (const f of ['packages', 'scripts', 'tests'].flatMap((s) => A.walkDir(pOf(s), testOrSpecRe, skip)).sort()) {
      const rel = ctx.rel(f).replaceAll('\\', '/');
      if (/\.spec\.(?:[cm]?[jt]sx?)$/.test(rel) || !unitTestRe.test(rel))
        report(
          'bun-unit-test-layout',
          `${rel}: 仅允许 packages/<pkg>/tests/**/*.test.{ts,tsx}，禁 *.spec.* 与其他目录测试文件`,
        );
    }
  }
  const [lockPath, agentsDir, claudeDir] = [pOf('skills-lock.json'), pOf('.agents/skills'), pOf('.claude/skills')];
  if (!existsSync(lockPath)) report('skills-lock-sync', 'skills-lock.json 不存在');
  else {
    const raw = JSON.parse(ctx.read(lockPath)) as { skills?: Record<string, unknown> };
    const l = new Set<string>(Object.keys(raw.skills ?? {}));
    const a = new Set<string>(ls(agentsDir, (d) => d.isDirectory()));
    const c = new Set<string>(ls(claudeDir, (d) => d.isSymbolicLink()));
    for (const n of [...new Set([...l, ...a, ...c])].sort()) {
      if (l.has(n) && !a.has(n)) report('skills-lock-sync', `skills-lock.json 缺少 .agents/skills/${n}`);
      if (l.has(n) && !c.has(n)) report('skills-lock-sync', `skills-lock.json 缺少 .claude/skills/${n} 软链`);
      if (!l.has(n) && a.has(n)) report('skills-lock-sync', `.agents/skills/${n} 未登记在 skills-lock.json`);
      if (!l.has(n) && c.has(n)) report('skills-lock-sync', `.claude/skills/${n} 未登记在 skills-lock.json`);
      if (l.has(n) && c.has(n)) {
        const [lp, exp] = [join(claudeDir, n), `../../.agents/skills/${n}`];
        if (readlinkSync(lp) !== exp) report('skills-lock-sync', `.claude/skills/${n} 软链须指向 ${exp}`);
        if (!lstatSync(lp).isSymbolicLink() || !existsSync(lp) || !statSync(lp).isDirectory())
          report('skills-lock-sync', `.claude/skills/${n} 软链无效`);
      }
    }
  }
  const appPath = pOf('infra/wren-runtime/app.py');
  if (!existsSync(appPath)) return report('wren-strict-readonly', 'infra/wren-runtime/app.py 不存在');
  const pyRe = /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g;
  const src = ctx.read(appPath).replace(pyRe, (m) => (m[0] === '#' ? '' : m));
  const extract = (re: RegExp) =>
    [...src.matchAll(re)].flatMap((m) => {
      let [d, i, q]: [number, number, string | null] = [1, (m.index ?? 0) + m[0].length, null];
      const st = i;
      for (; i < src.length && d > 0; i += 1) {
        const ch = src[i];
        if (q) [i, q] = ch === '\\' ? [i + 1, q] : ch === q ? [i, null] : [i, q];
        else if (ch === '"' || ch === "'") q = ch;
        else d += ch === '(' ? 1 : ch === ')' ? -1 : 0;
      }
      return d === 0 ? [src.slice(st, i - 1)] : [];
    });
  for (const [openRe, argRe, msg] of [
    [/\bWrenConfig\s*\(/g, /\bstrict_mode\s*=\s*True\b/, 'WrenConfig 须 strict_mode=True'],
    [/\bWrenEngine\s*\(/g, /\bfallback\s*=\s*False\b/, 'WrenEngine 须 fallback=False'],
    [/\bengine\.query\s*\(/g, /\bread_only\s*=\s*True\b/, 'engine.query 须 read_only=True'],
  ] as const) {
    const calls = extract(openRe);
    if (!calls.length || calls.some((a) => !argRe.test(a)))
      report('wren-strict-readonly', `infra/wren-runtime/app.py: ${msg}`);
  }
}

export const manifestsMod: RuleModule = {
  rules:
    'node-version-lock catalog-shared-deps dockerfile-workspace-sync manifest-trusted-deps compose-loopback-and-auth ui-sdk-exact-catalog-pin no-banned-dependencies no-other-lockfiles-or-hooks bun-unit-test-layout skills-lock-sync wren-strict-readonly'.split(
      ' ',
    ),
  run(ctx) {
    checkManifests(ctx);
    checkInfraAndRepo(ctx);
  },
};
