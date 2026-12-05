import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { ContractContext, RuleModule } from './context.js';

const MANIFEST_RULES = [
  'node-version-lock',
  'catalog-shared-deps',
  'dockerfile-workspace-sync',
  'manifest-trusted-deps',
  'compose-loopback-and-auth',
] as const;
const allowedTrustedDeps = new Set(['esbuild', 'msgpackr-extract']);
const node24Re = /^(?:[\^~]?24(?:\.(?:\d+(?:\.(?:\d+|x|X|\*))?|x|X|\*))?|>=24(?:\.\d+){0,2}\s+<25(?:\.0){0,2})$/;
const dockerNodeRe = /^\s*FROM\s+(?:--\S+\s+)*(?:[^\s/]+\/)*node(?::|@|\s|$)/i;
const dockerNode24Re = /^\s*FROM\s+(?:--\S+\s+)*(?:[^\s/]+\/)*node:24(?:\.\d+)*(?:-|\s|@|$)/i;
const lockReason = 'Node.js 与 @types/node 永久锁定 24.x，禁止升级到 26+';
const depFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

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

function checkManifestsAndCatalog(ctx: ContractContext): void {
  const checkNode = ctx.hasRule('node-version-lock');
  const checkCatalog = ctx.hasRule('catalog-shared-deps');
  const checkTrusted = ctx.hasRule('manifest-trusted-deps');
  if (!checkNode && !checkCatalog && !checkTrusted) return;
  const rootPath = join(ctx.root, 'package.json');
  const rootPkg = existsSync(rootPath) ? (JSON.parse(ctx.read(rootPath)) as Manifest) : null;
  if (rootPkg) {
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

  const sharedUses = new Map<string, { pkgDir: string; pkgPath: string; field: string; version: unknown }[]>();
  for (const name of existsSync(ctx.packagesDir) ? readdirSync(ctx.packagesDir).sort() : []) {
    const pkgPath = join(ctx.packagesDir, name, 'package.json');
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(ctx.read(pkgPath)) as Manifest;
    if (pkg.engines?.node !== undefined && !isValidNode24(pkg.engines.node)) {
      ctx.report(
        'node-version-lock',
        `${ctx.rel(pkgPath)}: engines.node 为 ${JSON.stringify(pkg.engines.node)}（${lockReason}，须锁定为 24.x）`,
      );
    }
    checkDirectTypesNode(ctx, pkgPath, pkg);
    for (const field of depFields) {
      for (const [dep, version] of Object.entries(pkg[field] ?? {})) {
        if (typeof version === 'string' && version.startsWith('workspace:')) continue;
        const list = sharedUses.get(dep) ?? [];
        list.push({ pkgDir: name, pkgPath: ctx.rel(pkgPath), field, version });
        sharedUses.set(dep, list);
      }
    }
  }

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

export const manifestsRulesModule: RuleModule = {
  rules: MANIFEST_RULES,
  run(ctx) {
    checkManifestsAndCatalog(ctx);
    checkDockerfile(ctx);
    checkDockerCompose(ctx);
  },
};
