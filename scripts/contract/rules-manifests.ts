import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { ContractContext, RuleModule } from './context.js';

const MANIFEST_RULES = [
  'node-version-lock',
  'catalog-shared-deps',
  'dockerfile-workspace-sync',
  'manifest-trusted-deps',
  'compose-loopback-and-auth',
  'ui-sdk-exact-catalog-pin',
  'no-banned-dependencies',
  'no-other-lockfiles-or-hooks',
  'e2e-only-tests',
  'skills-lock-sync',
  'wren-strict-readonly',
] as const;
const allowedTrustedDeps = new Set(['esbuild', 'msgpackr-extract']);
const node24Re = /^(?:[\^~]?24(?:\.(?:\d+(?:\.(?:\d+|x|X|\*))?|x|X|\*))?|>=24(?:\.\d+){0,2}\s+<25(?:\.0){0,2})$/;
const exactSemverRe = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const dockerNodeRe = /^\s*FROM\s+(?:--\S+\s+)*(?:[^\s/]+\/)*node(?::|@|\s|$)/i;
const dockerNode24Re = /^\s*FROM\s+(?:--\S+\s+)*(?:[^\s/]+\/)*node:24(?:\.\d+)*(?:-|\s|@|$)/i;
const lockReason = 'Node.js 与 @types/node 永久锁定 24.x，禁止升级到 26+';
const depFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
const bannedDepFields = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
const bannedExactDeps = new Set([
  'effect',
  '@tanstack/react-table',
  'ioredis',
  'redis',
  '@anthropic-ai/sdk',
  'vitest',
  'playwright',
  '@playwright/test',
  'sonner',
  'framer-motion',
]);
const bannedDepPrefixes = ['@radix-ui/', '@base-ui/', '@dnd-kit/'];
const forbiddenRootArtifacts = [
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'npm-shrinkwrap.json',
  '.husky',
  '.pre-commit-config.yaml',
  '.lefthook',
  '.lefthook.yml',
  '.lefthook.yaml',
  'lefthook.yml',
  'lefthook.yaml',
];
const testSpecFileRe = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/;
const skippedTestWalkDirs = new Set(['node_modules', 'dist', '.git']);

const isBannedDep = (name: string): boolean =>
  bannedExactDeps.has(name) || bannedDepPrefixes.some((p) => name.startsWith(p));

type Manifest = {
  engines?: { node?: unknown };
  workspaces?: { catalog?: Record<string, unknown> };
  overrides?: Record<string, unknown>;
  trustedDependencies?: unknown;
} & Partial<Record<(typeof depFields)[number], Record<string, unknown>>>;

const isValidNode24 = (v: unknown, allowCatalog = false) =>
  typeof v === 'string' && ((allowCatalog && v === 'catalog:') || node24Re.test(v));

function checkDirectTypesNode(ctx: ContractContext, manifestPath: string, manifest: Manifest): void {
  for (const field of depFields) {
    const v = manifest[field]?.['@types/node'];
    if (v !== undefined && !isValidNode24(v, true)) {
      ctx.report(
        'node-version-lock',
        `${ctx.rel(manifestPath)}: ${field}["@types/node"] 为 ${JSON.stringify(v)}（${lockReason}，改为 catalog: 或 24.x 版本）`,
      );
    }
  }
}

function checkBannedManifestDeps(
  ctx: ContractContext,
  manifestRel: string,
  manifest: Manifest,
  includeCatalog: boolean,
): void {
  for (const field of bannedDepFields) {
    for (const dep of Object.keys(manifest[field] ?? {})) {
      if (isBannedDep(dep)) {
        ctx.report(
          'no-banned-dependencies',
          `${manifestRel}: ${field} 包含禁止依赖 "${dep}"（从清单中移除，使用仓库约定技术栈替代）`,
        );
      }
    }
  }
  if (includeCatalog) {
    for (const dep of Object.keys(manifest.workspaces?.catalog ?? {})) {
      if (isBannedDep(dep)) {
        ctx.report(
          'no-banned-dependencies',
          `${manifestRel}: workspaces.catalog 包含禁止依赖 "${dep}"（从 catalog 中移除）`,
        );
      }
    }
  }
}

function checkManifestsAndCatalog(ctx: ContractContext): void {
  const checkNode = ctx.hasRule('node-version-lock');
  const checkCatalog = ctx.hasRule('catalog-shared-deps');
  const checkTrusted = ctx.hasRule('manifest-trusted-deps');
  const checkUiSdk = ctx.hasRule('ui-sdk-exact-catalog-pin');
  const checkBanned = ctx.hasRule('no-banned-dependencies');
  if (!checkNode && !checkCatalog && !checkTrusted && !checkUiSdk && !checkBanned) return;
  const rootPath = join(ctx.root, 'package.json');
  const rootPkg = existsSync(rootPath) ? (JSON.parse(ctx.read(rootPath)) as Manifest) : null;
  if (rootPkg) {
    if (checkBanned) checkBannedManifestDeps(ctx, 'package.json', rootPkg, true);
    if (checkUiSdk) {
      const cat = rootPkg.workspaces?.catalog ?? {};
      const coreVer = cat['@ui-sdk/core'];
      const reactVer = cat['@ui-sdk/react'];
      for (const [pkgName, ver] of [
        ['@ui-sdk/core', coreVer],
        ['@ui-sdk/react', reactVer],
      ] as const) {
        if (typeof ver !== 'string' || !exactSemverRe.test(ver)) {
          ctx.report(
            'ui-sdk-exact-catalog-pin',
            `package.json: workspaces.catalog["${pkgName}"] 为 ${JSON.stringify(ver)}（须存在且为精确固定 semver 版本，禁止 ^/~/*/</>/||/空白）`,
          );
        }
      }
      if (typeof coreVer === 'string' && typeof reactVer === 'string' && coreVer !== reactVer) {
        ctx.report(
          'ui-sdk-exact-catalog-pin',
          `package.json: workspaces.catalog["@ui-sdk/core"] (${coreVer}) 与 ["@ui-sdk/react"] (${reactVer}) 版本必须完全一致`,
        );
      }
    }
    if (checkTrusted && Array.isArray(rootPkg.trustedDependencies)) {
      for (const dep of rootPkg.trustedDependencies) {
        if (typeof dep !== 'string' || !allowedTrustedDeps.has(dep)) {
          ctx.report(
            'manifest-trusted-deps',
            `package.json: trustedDependencies 包含未批准包 ${JSON.stringify(dep)}（仅允许 esbuild、msgpackr-extract，新增须经安全复核并更新 scripts/contract/rules-manifests.ts 中的 allowedTrustedDeps 白名单）`,
          );
        }
      }
    }
    if (checkNode) {
      if (!isValidNode24(rootPkg.engines?.node)) {
        ctx.report(
          'node-version-lock',
          `package.json: engines.node 为 ${JSON.stringify(rootPkg.engines?.node)}（${lockReason}，须锁定为 24.x 如 ">=24.22.2 <25"）`,
        );
      }
      const catNode = rootPkg.workspaces?.catalog?.['@types/node'];
      if (catNode !== undefined && !isValidNode24(catNode)) {
        ctx.report(
          'node-version-lock',
          `package.json: workspaces.catalog["@types/node"] 为 ${JSON.stringify(catNode)}（${lockReason}，须锁定为 24.x）`,
        );
      }
      const ovNode = rootPkg.overrides?.['@types/node'];
      if (ovNode !== undefined && !isValidNode24(ovNode, true)) {
        ctx.report(
          'node-version-lock',
          `package.json: overrides["@types/node"] 为 ${JSON.stringify(ovNode)}（${lockReason}，须锁定为 24.x）`,
        );
      }
      checkDirectTypesNode(ctx, rootPath, rootPkg);
    }
  }

  const sharedUses = new Map<string, { pkgDir: string; pkgPath: string; field: string; version: unknown }[]>();
  for (const name of existsSync(ctx.packagesDir) ? readdirSync(ctx.packagesDir).sort() : []) {
    const pkgPath = join(ctx.packagesDir, name, 'package.json');
    if (!existsSync(pkgPath)) continue;
    const relPkgPath = ctx.rel(pkgPath);
    const pkg = JSON.parse(ctx.read(pkgPath)) as Manifest;
    if (checkBanned) checkBannedManifestDeps(ctx, relPkgPath, pkg, false);
    if (checkNode) {
      if (pkg.engines?.node !== undefined && !isValidNode24(pkg.engines.node)) {
        ctx.report(
          'node-version-lock',
          `${relPkgPath}: engines.node 为 ${JSON.stringify(pkg.engines.node)}（${lockReason}，须锁定为 24.x）`,
        );
      }
      checkDirectTypesNode(ctx, pkgPath, pkg);
    }
    for (const field of depFields) {
      for (const [dep, version] of Object.entries(pkg[field] ?? {})) {
        if (checkUiSdk && dep.startsWith('@ui-sdk/') && version !== 'catalog:') {
          ctx.report(
            'ui-sdk-exact-catalog-pin',
            `${relPkgPath}: ${field}["${dep}"] 为 ${JSON.stringify(version)}（子包依赖 @ui-sdk/* 必须统一使用 "catalog:"）`,
          );
        }
        if (checkCatalog) {
          if (typeof version === 'string' && version.startsWith('workspace:')) continue;
          const list = sharedUses.get(dep) ?? [];
          list.push({ pkgDir: name, pkgPath: relPkgPath, field, version });
          sharedUses.set(dep, list);
        }
      }
    }
  }

  if (checkCatalog) {
    const rootCatalog = rootPkg?.workspaces?.catalog ?? {};
    for (const [dep, uses] of [...sharedUses.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const pkgCount = new Set(uses.map((u) => u.pkgDir)).size;
      if (pkgCount < 2) continue;
      for (const u of uses) {
        if (u.version !== 'catalog:') {
          ctx.report(
            'catalog-shared-deps',
            `${u.pkgPath}: ${u.field}["${dep}"] 为 ${JSON.stringify(u.version)}（共享依赖出现在 ${pkgCount} 个子包中，须在根 package.json workspaces.catalog 声明并在各子包统一使用 "catalog:"）`,
          );
        }
      }
      const catVer = rootCatalog[dep];
      if (typeof catVer !== 'string' || !catVer.trim()) {
        ctx.report(
          'catalog-shared-deps',
          `package.json: workspaces.catalog 缺少共享依赖 "${dep}"（已在 ${pkgCount} 个子包中使用，须在根 workspaces.catalog 中声明版本）`,
        );
      }
    }
  }
}

function checkDockerfile(ctx: ContractContext): void {
  const checkNode = ctx.hasRule('node-version-lock');
  const checkSync = ctx.hasRule('dockerfile-workspace-sync');
  const dfPath = join(ctx.root, 'Dockerfile');
  if ((!checkNode && !checkSync) || !existsSync(dfPath)) return;

  let hasPkgCopy = false;
  const copiedManifests = new Set<string>();
  const refs: { pkg: string; line: number }[] = [];

  for (const [idx, line] of ctx.read(dfPath).split('\n').entries()) {
    const lineNo = idx + 1;
    if (checkNode && dockerNodeRe.test(line) && !dockerNode24Re.test(line)) {
      ctx.report('node-version-lock', `Dockerfile:${lineNo}: ${line.trim()}（${lockReason}，须使用 node:24 镜像）`);
    }
    if (!checkSync) continue;
    const cm = /^\s*COPY\s+(.+)$/i.exec(line);
    if (!cm?.[1]) continue;
    const tokens = cm[1].trim().split(/\s+/);
    const firstPath = tokens.findIndex((t) => !t.startsWith('--'));
    if (firstPath < 0 || tokens.length - firstPath < 2) continue;
    const flags = tokens.slice(0, firstPath);
    const sources = tokens.slice(firstPath, -1);
    const dest = tokens.at(-1);
    if (flags.some((f) => f.toLowerCase().startsWith('--from='))) {
      for (const s of sources) {
        const m = /(?:^|\/)packages\/([^/]+)\//.exec(s);
        if (m?.[1]) refs.push({ pkg: m[1], line: lineNo });
      }
      continue;
    }
    for (const s of sources) {
      const m = /^packages\/([^/]+)\/package\.json$/.exec(s);
      if (m?.[1]) {
        hasPkgCopy = true;
        copiedManifests.add(m[1]);
        refs.push({ pkg: m[1], line: lineNo });
      } else if (
        !s.startsWith('packages/') &&
        !/[*?]/.test(s) &&
        (dest === '.' || dest === './') &&
        !existsSync(join(ctx.root, s))
      ) {
        ctx.report('dockerfile-workspace-sync', `Dockerfile:${lineNo}: COPY 的根文件 ${s} 不存在`);
      }
    }
  }

  if (checkSync && (hasPkgCopy || refs.length > 0)) {
    const wsPkgs = new Set(
      (existsSync(ctx.packagesDir) ? readdirSync(ctx.packagesDir).sort() : []).filter((n) =>
        existsSync(join(ctx.packagesDir, n, 'package.json')),
      ),
    );
    if (hasPkgCopy) {
      for (const pkg of wsPkgs) {
        if (!copiedManifests.has(pkg))
          ctx.report('dockerfile-workspace-sync', `Dockerfile: 缺少子包 packages/${pkg}/package.json 的 COPY 声明`);
      }
    }
    for (const ref of refs) {
      if (!wsPkgs.has(ref.pkg))
        ctx.report('dockerfile-workspace-sync', `Dockerfile:${ref.line}: 引用了不存在的子包 packages/${ref.pkg}`);
    }
  }
}

function checkDockerCompose(ctx: ContractContext): void {
  if (!ctx.hasRule('compose-loopback-and-auth')) return;
  const composePath = join(ctx.root, 'docker-compose.yml');
  if (!existsSync(composePath)) return;
  const doc = Bun.YAML.parse(ctx.read(composePath)) as {
    services?: Record<string, { ports?: unknown; command?: unknown }>;
  } | null;
  const services = doc?.services;
  if (!services || typeof services !== 'object') return;
  for (const [name, svc] of Object.entries(services)) {
    if (!svc || typeof svc !== 'object') continue;
    if (name !== 'api' && Array.isArray(svc.ports)) {
      for (const entry of svc.ports) {
        const isLoopback =
          typeof entry === 'string'
            ? entry.startsWith('127.0.0.1:')
            : Boolean(entry && typeof entry === 'object' && (entry as { host_ip?: unknown }).host_ip === '127.0.0.1');
        if (!isLoopback) {
          ctx.report(
            'compose-loopback-and-auth',
            `docker-compose.yml: 服务 ${name} 的端口映射 ${JSON.stringify(entry)} 必须绑定 127.0.0.1: 回环地址`,
          );
        }
      }
    }
    if (name === 'redis') {
      const cmdText = Array.isArray(svc.command)
        ? svc.command.map((p) => String(p)).join(' ')
        : typeof svc.command === 'string'
          ? svc.command
          : '';
      if (!cmdText.includes('--requirepass')) {
        ctx.report(
          'compose-loopback-and-auth',
          'docker-compose.yml: redis 服务 command 必须包含 --requirepass 鉴权参数',
        );
      }
    }
  }
}

function checkRootLockfilesAndHooks(ctx: ContractContext): void {
  if (!ctx.hasRule('no-other-lockfiles-or-hooks')) return;
  for (const name of forbiddenRootArtifacts) {
    if (existsSync(join(ctx.root, name))) {
      ctx.report(
        'no-other-lockfiles-or-hooks',
        `仓库根目录禁止存在 ${name}（删除它，统一使用 bun.lock 与非阻塞检查脚本）`,
      );
    }
  }
}

function walkTestSpecFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skippedTestWalkDirs.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTestSpecFiles(full, out);
    else if (entry.isFile() && testSpecFileRe.test(entry.name)) out.push(full);
  }
}

function checkE2eOnlyTests(ctx: ContractContext): void {
  if (!ctx.hasRule('e2e-only-tests')) return;
  for (const pkg of existsSync(ctx.packagesDir) ? readdirSync(ctx.packagesDir).sort() : []) {
    const pkgTestDir = join(ctx.packagesDir, pkg, 'test');
    if (existsSync(pkgTestDir)) {
      ctx.report(
        'e2e-only-tests',
        `packages/${pkg}/test: 禁止在子包下建 test/ 目录（删除该目录，端到端测试统一放在 tests/**/*.e2e.ts）`,
      );
    }
  }
  const badFiles: string[] = [];
  for (const rootSub of ['packages', 'scripts', 'tests']) {
    walkTestSpecFiles(join(ctx.root, rootSub), badFiles);
  }
  for (const file of badFiles.sort()) {
    ctx.report(
      'e2e-only-tests',
      `${ctx.rel(file)}: 禁止 *.test.* / *.spec.* 单元测试文件（移除或迁移为 tests/**/*.e2e.ts）`,
    );
  }
}

function checkSkillsLockSync(ctx: ContractContext): void {
  if (!ctx.hasRule('skills-lock-sync')) return;
  const lockPath = join(ctx.root, 'skills-lock.json');
  const agentsDir = join(ctx.root, '.agents/skills');
  const claudeDir = join(ctx.root, '.claude/skills');
  if (!existsSync(lockPath)) {
    ctx.report('skills-lock-sync', 'skills-lock.json 不存在（须与 .agents/skills/ 和 .claude/skills/ 保持同步）');
    return;
  }
  const lockDoc = JSON.parse(ctx.read(lockPath)) as { skills?: Record<string, unknown> };
  const lockSet = new Set(Object.keys(lockDoc.skills ?? {}));
  const agentSet = new Set(
    existsSync(agentsDir)
      ? readdirSync(agentsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
      : [],
  );
  const claudeLinks = existsSync(claudeDir)
    ? readdirSync(claudeDir, { withFileTypes: true })
        .filter((d) => d.isSymbolicLink())
        .map((d) => d.name)
    : [];
  const claudeSet = new Set(claudeLinks);

  for (const name of [...lockSet].sort()) {
    if (!agentSet.has(name))
      ctx.report(
        'skills-lock-sync',
        `skills-lock.json 中的技能 "${name}" 缺少 .agents/skills/${name} 目录（补齐安装或从 skills-lock.json 移除）`,
      );
    if (!claudeSet.has(name))
      ctx.report(
        'skills-lock-sync',
        `skills-lock.json 中的技能 "${name}" 缺少 .claude/skills/${name} 软链（创建软链指向 ../../.agents/skills/${name}）`,
      );
  }
  for (const name of [...agentSet].sort()) {
    if (!lockSet.has(name))
      ctx.report(
        'skills-lock-sync',
        `.agents/skills/${name} 未登记在 skills-lock.json 中（通过 npx skills 管理或在 skills-lock.json 同步登记/删除）`,
      );
  }
  for (const name of [...claudeSet].sort()) {
    if (!lockSet.has(name)) {
      ctx.report(
        'skills-lock-sync',
        `.claude/skills/${name} 软链未登记在 skills-lock.json 中（移除冗余软链或在 skills-lock.json 同步）`,
      );
      continue;
    }
    const linkPath = join(claudeDir, name);
    const expected = `../../.agents/skills/${name}`;
    const actual = readlinkSync(linkPath);
    if (actual !== expected) {
      ctx.report(
        'skills-lock-sync',
        `.claude/skills/${name} 软链目标为 ${JSON.stringify(actual)}（须改为 ${JSON.stringify(expected)}）`,
      );
    }
    const resolved = lstatSync(linkPath).isSymbolicLink() && existsSync(linkPath) && statSync(linkPath).isDirectory();
    if (!resolved) {
      ctx.report(
        'skills-lock-sync',
        `.claude/skills/${name} 软链未指向有效目录（修复软链指向 ../../.agents/skills/${name}）`,
      );
    }
  }
}

function extractCallArgs(src: string, openPattern: RegExp): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(openPattern)) {
    const start = (m.index ?? 0) + m[0].length;
    let depth = 1;
    let quote: string | null = null;
    let i = start;
    for (; i < src.length && depth > 0; i += 1) {
      const ch = src[i];
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
      }
    }
    if (depth === 0) out.push(src.slice(start, i - 1));
  }
  return out;
}

function stripPythonComments(src: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[++i];
      } else if (quote.length === 3 ? src.startsWith(quote, i) : ch === quote) {
        if (quote.length === 3) {
          out += src.slice(i + 1, i + 3);
          i += 2;
        }
        quote = null;
      }
      continue;
    }
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i += 1;
      if (i < src.length) out += '\n';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = src.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      out += quote;
      i += quote.length - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function checkWrenStrictReadonly(ctx: ContractContext): void {
  if (!ctx.hasRule('wren-strict-readonly')) return;
  const appPath = join(ctx.root, 'infra/wren-runtime/app.py');
  if (!existsSync(appPath)) {
    ctx.report('wren-strict-readonly', 'infra/wren-runtime/app.py 不存在（须保留 Wren 只读严格模式运行时）');
    return;
  }
  const src = stripPythonComments(ctx.read(appPath));
  const configs = extractCallArgs(src, /\bWrenConfig\s*\(/g);
  if (!configs.length || configs.some((args) => !/\bstrict_mode\s*=\s*True\b/.test(args))) {
    ctx.report(
      'wren-strict-readonly',
      'infra/wren-runtime/app.py: WrenConfig(...) 必须显式传入 strict_mode=True（必须在 WrenEngine 配置中启用 strict_mode=True）',
    );
  }
  const engines = extractCallArgs(src, /\bWrenEngine\s*\(/g);
  if (!engines.length || engines.some((args) => !/\bfallback\s*=\s*False\b/.test(args))) {
    ctx.report('wren-strict-readonly', 'infra/wren-runtime/app.py: WrenEngine(...) 必须显式传入 fallback=False');
  }
  const queries = extractCallArgs(src, /\bengine\.query\s*\(/g);
  if (!queries.length || queries.some((args) => !/\bread_only\s*=\s*True\b/.test(args))) {
    ctx.report('wren-strict-readonly', 'infra/wren-runtime/app.py: engine.query(...) 必须显式传入 read_only=True');
  }
}

export const manifestsRulesModule: RuleModule = {
  rules: MANIFEST_RULES,
  run(ctx) {
    checkManifestsAndCatalog(ctx);
    checkDockerfile(ctx);
    checkDockerCompose(ctx);
    checkRootLockfilesAndHooks(ctx);
    checkE2eOnlyTests(ctx);
    checkSkillsLockSync(ctx);
    checkWrenStrictReadonly(ctx);
  },
};
