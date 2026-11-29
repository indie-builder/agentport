import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ContractContext, RuleModule } from './context.js';

const MANIFEST_RULES = [
  'node-version-lock',
  'catalog-shared-deps',
  'dockerfile-workspace-sync',
] as const;
const node24VersionRe =
  /^(?:[\^~]?24(?:\.(?:\d+(?:\.(?:\d+|x|X|\*))?|x|X|\*))?|>=24(?:\.\d+){0,2}\s+<25(?:\.0){0,2})$/;
const dockerNodeFromRe = /^\s*FROM\s+(?:--\S+\s+)*(?:[^\s/]+\/)*node(?::|@|\s|$)/i;
const dockerNode24FromRe = /^\s*FROM\s+(?:--\S+\s+)*(?:[^\s/]+\/)*node:24(?:\.\d+)*(?:-|\s|@|$)/i;
const nodeLockReason = 'Node.js 与 @types/node 永久锁定 24.x，禁止升级到 26+';
const depFields = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

type ManifestRecord = {
  engines?: { node?: unknown };
  workspaces?: { catalog?: Record<string, unknown> };
  overrides?: Record<string, unknown>;
} & Partial<Record<(typeof depFields)[number], Record<string, unknown>>>;

const isNode24 = (v: unknown, allowCatalog: boolean) =>
  typeof v === 'string' && ((allowCatalog && v === 'catalog:') || node24VersionRe.test(v));

function checkTypesNode(ctx: ContractContext, rel: string, manifest: ManifestRecord) {
  for (const field of depFields) {
    const v = manifest[field]?.['@types/node'];
    if (v !== undefined && !isNode24(v, true)) {
      ctx.report(
        'node-version-lock',
        `${rel}: ${field}["@types/node"] 为 ${JSON.stringify(v)}（${nodeLockReason}，改为 catalog: 或 24.x 版本）`,
      );
    }
  }
}

function checkManifestsAndCatalog(ctx: ContractContext) {
  if (!ctx.hasAnyRule(['node-version-lock', 'catalog-shared-deps'])) return;
  const rootPath = join(ctx.root, 'package.json');
  let rootPkg: ManifestRecord | null = null;
  if (existsSync(rootPath)) {
    rootPkg = JSON.parse(ctx.read(rootPath)) as ManifestRecord;
    const checks: [string, unknown, boolean, boolean, string][] = [
      ['engines.node', rootPkg.engines?.node, true, false, '须锁定为 24.x 如 ">=24.22.2 <25"'],
      [
        'workspaces.catalog["@types/node"]',
        rootPkg.workspaces?.catalog?.['@types/node'],
        false,
        false,
        '须锁定为 24.x',
      ],
      [
        'overrides["@types/node"]',
        rootPkg.overrides?.['@types/node'],
        false,
        true,
        '须锁定为 24.x',
      ],
    ];
    for (const [label, val, req, allowCat, hint] of checks) {
      if ((req || val !== undefined) && !isNode24(val, allowCat)) {
        ctx.report(
          'node-version-lock',
          `package.json: ${label} 为 ${JSON.stringify(val)}（${nodeLockReason}，${hint}）`,
        );
      }
    }
    checkTypesNode(ctx, 'package.json', rootPkg);
  }

  const sharedUses = new Map<
    string,
    { pkgDir: string; pkgPath: string; field: string; version: unknown }[]
  >();
  if (existsSync(ctx.packagesDir)) {
    for (const name of readdirSync(ctx.packagesDir).sort()) {
      const pkgPath = join(ctx.packagesDir, name, 'package.json');
      if (!existsSync(pkgPath)) continue;
      const pkg = JSON.parse(ctx.read(pkgPath)) as ManifestRecord;
      const rel = ctx.rel(pkgPath);
      if (pkg.engines?.node !== undefined && !isNode24(pkg.engines.node, false)) {
        ctx.report(
          'node-version-lock',
          `${rel}: engines.node 为 ${JSON.stringify(pkg.engines.node)}（${nodeLockReason}，须锁定为 24.x）`,
        );
      }
      checkTypesNode(ctx, rel, pkg);
      for (const field of depFields) {
        const deps = pkg[field];
        if (!deps || typeof deps !== 'object') continue;
        for (const [dep, version] of Object.entries(deps)) {
          if (typeof version === 'string' && version.startsWith('workspace:')) continue;
          const list = sharedUses.get(dep) ?? [];
          list.push({ pkgDir: name, pkgPath: rel, field, version });
          sharedUses.set(dep, list);
        }
      }
    }
  }

  const rootCat =
    rootPkg?.workspaces?.catalog && typeof rootPkg.workspaces.catalog === 'object'
      ? rootPkg.workspaces.catalog
      : {};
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
    const catVer = rootCat[dep];
    if (typeof catVer !== 'string' || !catVer.trim()) {
      ctx.report(
        'catalog-shared-deps',
        `package.json: workspaces.catalog 缺少共享依赖 "${dep}"（已在 ${pkgCount} 个子包中使用，须在根 workspaces.catalog 中声明版本）`,
      );
    }
  }
}

function checkDockerfile(ctx: ContractContext) {
  const checkNode = ctx.hasRule('node-version-lock');
  const checkSync = ctx.hasRule('dockerfile-workspace-sync');
  const dfPath = join(ctx.root, 'Dockerfile');
  if ((!checkNode && !checkSync) || !existsSync(dfPath)) return;

  const lines = ctx.read(dfPath).split('\n');
  let hasPkgCopy = false;
  const copiedPkgs = new Set<string>();
  const refPkgs: { pkg: string; line: number }[] = [];

  lines.forEach((line, i) => {
    const lineNo = i + 1;
    if (checkNode && dockerNodeFromRe.test(line) && !dockerNode24FromRe.test(line)) {
      ctx.report(
        'node-version-lock',
        `Dockerfile:${lineNo}: ${line.trim()}（${nodeLockReason}，须使用 node:24 镜像）`,
      );
    }
    if (!checkSync) return;
    const copyMatch = /^\s*COPY\s+(.+)$/i.exec(line);
    if (!copyMatch?.[1]) return;
    const tokens = copyMatch[1].trim().split(/\s+/);
    const firstPath = tokens.findIndex((t) => !t.startsWith('--'));
    const flags = firstPath === -1 ? tokens : tokens.slice(0, firstPath);
    const pathTokens = firstPath === -1 ? [] : tokens.slice(firstPath);
    if (pathTokens.length < 2) return;
    const sources = pathTokens.slice(0, -1);
    const dest = pathTokens.at(-1);

    if (flags.some((f) => f.toLowerCase().startsWith('--from='))) {
      for (const s of sources) {
        const pkg = /(?:^|\/)packages\/([^/]+)\//.exec(s)?.[1];
        if (pkg) refPkgs.push({ pkg, line: lineNo });
      }
      return;
    }
    for (const s of sources) {
      const pkg = /^packages\/([^/]+)\/package\.json$/.exec(s)?.[1];
      if (pkg) {
        hasPkgCopy = true;
        copiedPkgs.add(pkg);
        refPkgs.push({ pkg, line: lineNo });
      } else if (
        !s.startsWith('packages/') &&
        !s.includes('*') &&
        !s.includes('?') &&
        (dest === '.' || dest === './') &&
        !existsSync(join(ctx.root, s))
      ) {
        ctx.report('dockerfile-workspace-sync', `Dockerfile:${lineNo}: COPY 的根文件 ${s} 不存在`);
      }
    }
  });

  if (!checkSync || (!hasPkgCopy && !refPkgs.length)) return;
  const wsPkgs = new Set(
    existsSync(ctx.packagesDir)
      ? readdirSync(ctx.packagesDir)
          .sort()
          .filter((n) => existsSync(join(ctx.packagesDir, n, 'package.json')))
      : [],
  );
  if (hasPkgCopy) {
    for (const pkg of [...wsPkgs].sort()) {
      if (!copiedPkgs.has(pkg))
        ctx.report(
          'dockerfile-workspace-sync',
          `Dockerfile: 缺少子包 packages/${pkg}/package.json 的 COPY 声明`,
        );
    }
  }
  for (const ref of refPkgs) {
    if (!wsPkgs.has(ref.pkg))
      ctx.report(
        'dockerfile-workspace-sync',
        `Dockerfile:${ref.line}: 引用了不存在的子包 packages/${ref.pkg}`,
      );
  }
}

export const manifestsRulesModule: RuleModule = {
  rules: MANIFEST_RULES,
  run(ctx) {
    checkManifestsAndCatalog(ctx);
    checkDockerfile(ctx);
  },
};
