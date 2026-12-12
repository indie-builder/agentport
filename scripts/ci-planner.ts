import { availableParallelism } from 'node:os';

import { BACKEND_DIST_PACKAGES } from './check-dist-fresh.js';

const BACKEND = ['shared', 'contract', 'core', 'db', 'sandbox', 'sdk', 'cli', 'worker', 'api'] as const;
const WORKSPACE = [...BACKEND, 'web'] as const;
const DEPS: Record<string, readonly string[]> = {
  shared: [...BACKEND.slice(1), 'web'],
  core: ['db', 'worker', 'api', 'web'],
  contract: ['api', 'web'],
  db: ['worker', 'api'],
  sdk: ['cli'],
};
const WS_SET = new Set<string>(WORKSPACE);
const FLAGS = new Set(['--fast', '--json', '--verbose', '--e2e', '--security', '--no-cache', '--help', '-h']);
const norm = (p: string) => p.replaceAll('\\', '/').replace(/^\.\//, '');

const [JS_TS, TS_JSON, WEB_DEP] = [/\.(?:[cm]?[jt]sx?)$/, /\.(?:[cm]?[jt]sx?|json)$/, /^(?:shared|contract|core)$/];
const ROOT_CFG = /^(?:tsconfig\.base\.json|package\.json|bun\.lock)$/;
const FULL_CFG = /^(?:package\.json|bun\.lock|tsconfig(?:\.base)?\.json|bunfig\.toml)$/;
const S_IGN = String.raw`(?:^|/)(?:\.agents|\.claude|dist)(?:/|$)|^(?:packages/db/migrations|packages/core/src/generated)/|(?:routeTree\.gen|cn-tables)\.ts$`;
const S_GEN = String.raw`^(?:packages/core/src/generated/|scripts/baselines/|packages/web/src/(?:routeTree\.gen|lib/cn-tables)\.ts$)`;
const S_DB = String.raw`^(?:packages/(?:db/(?:src/schema|migrations/|(?:drizzle\.config\.ts|package\.json)$)|shared/src/)|scripts/check-db-migrations\.ts$)`;
const FORMAL =
  /^(?:formal\/|scripts\/verify-formal\.ts$|packages\/(?:worker\/src\/(?:runs\/|scheduling\/|knowledge\/scheduler\.ts$)|api\/src\/modules\/(?:chat|runs)\/|db\/src\/(?:repo\/runs|schema)))/;
const OPENUI =
  /^(?:packages\/(?:web\/src\/openui\/|core\/src\/(?:generated\/|openui)|shared\/src\/openui\/|(?:core|web)\/package\.json$)|scripts\/(?:generate-openui-(?:meta|spec)|check-openui)\.mjs$|package\.json$)/;
const DB_RE = new RegExp(S_DB);

type Matcher = RegExp | ((f: string) => boolean);
const match = (m: Matcher, f: string) => (typeof m === 'function' ? m(f) : m.test(f));
const isPkg = (f: string, pkgRe?: RegExp) => {
  const [, pkg, rest] = /^packages\/([^/]+)\/(.+)$/.exec(f) ?? [];
  const hit = rest === 'package.json' || rest === 'tsconfig.json' || (rest?.startsWith('src/') && TS_JSON.test(rest));
  return Boolean(pkg && (!pkgRe || pkgRe.test(pkg)) && hit);
};
function tc(re: RegExp, pkgRe?: RegExp): Matcher {
  return (f) => ROOT_CFG.test(f) || re.test(f) || isPkg(f, pkgRe);
}
function excl(ex: string, inc: RegExp, add: RegExp): Matcher {
  const exR = new RegExp(ex);
  return (f) => add.test(f) || (!exR.test(f) && inc.test(f));
}

const BE_PKGS = new RegExp(`^(?:${BACKEND.join('|')})$`);
const DIST_PKGS = new RegExp(`^(?:${BACKEND_DIST_PACKAGES.join('|')})$`);
const FMT_A = /^(?:bunfig\.toml|package\.json|bun\.lock|\.gitignore)$/;
const RAT_A = /^scripts\/(?:(?:check-ratchets|check-utils)\.mjs|baselines\/suppressions\.json)$/;
const LIN_A = /^scripts\/(?:(?:check-file-lines|check-utils)\.mjs|baselines\/file-lines\.json)$/;
const OX_A =
  /^(?:\.oxlintrc\.json|package\.json|bun\.lock|\.gitignore|(?:packages\/[^/]+\/)?tsconfig(?:\.[^/]+)?\.json|packages\/[^/]+\/package\.json|packages\/core\/src\/generated\/openui\.spec\.json)$/;
const M = {
  fmt: excl(`${S_IGN}|^(?:docs|scripts/baselines)/`, /\.(?:[cm]?[jt]sx?|jsonc?)$/, FMT_A),
  ox: excl(S_IGN, JS_TS, OX_A),
  focus: /^(?:scripts\/check-focus-contract\.mjs$|packages\/web\/src\/.*\.tsx$)/,
  des: /^(?:(?:packages\/web\/(?:\.oxlintrc|package|components|tsconfig)\.json|bun\.lock)$|packages\/web\/src\/.*\.(?:tsx?|css)$)/,
  con: /^(?:(?:scripts\/check-project-contract\.mjs|Dockerfile|docker-compose\.yml|package\.json|infra\/wren-runtime\/app\.py|skills-lock\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json|\.pre-commit-config\.yaml|\.?lefthook\.ya?ml)$|(?:\.husky|\.lefthook)(?:\/|$)|(?:\.agents|\.claude)\/skills\/|scripts\/contract\/|packages\/[^/]+\/(?:package\.json$|tests?\/|src\/.*\.(?:tsx?|css)$))|\.(?:test|spec)\.[^/]+$/,
  db: new RegExp(String.raw`${S_DB}|^(?:packages/(?:shared|core)/package\.json|bun\.lock)$`),
  openapi:
    /^(?:(?:scripts\/check-openapi-v1\.ts|package\.json|bun\.lock)$|packages\/(?:contract\/(?:package\.json$|src\/)|shared\/(?:package\.json$|src\/)|api\/(?:package\.json$|src\/http\/(?:.*openapi|native-schemas|auth|context|middleware)\.ts$)))/,
  knip: /^(?:(?:knip|package)\.json$|bun\.lock$|packages\/web\/vite\.config\.ts$|packages\/[^/]+\/(?:package|tsconfig)\.json$|tsconfig(?:\.[^/]+)?\.json$|e2e(?:\.[^/]+)?\.config\.ts$|packages\/[^/]+\/(?:src|tests)\/|packages\/db\/scripts\/|scripts\/|tests\/)/,
  rat: excl(`^packages/db/migrations/|${S_GEN}`, /\.(?:tsx?|m?js)$/, RAT_A),
  lin: excl(`^packages/db/migrations/meta/|${S_GEN}`, /\.(?:tsx?|m?js|json)$/, LIN_A),
  doc: /^scripts\/check-docs\.mjs$|\.md$/i,
  dist: tc(/^scripts\/(?:emit-backend-dist|check-dist-fresh)\.ts$/, DIST_PKGS),
  tbe: tc(/^tsconfig\.json$/, BE_PKGS),
  tw: tc(/^packages\/web\/(?:(?:tsconfig|package)\.json$|vite\.config\.ts$|(?:src|tests)\/)/, WEB_DEP),
  ts: tc(/^(?:tsconfig\.scripts\.json$|(?:scripts|tests)\/.*\.(?:[cm]?[jt]sx?|json)$)/),
  te: tc(
    /^(?:tsconfig\.e2e\.json$|e2e(?:\.[^/]+)?\.config\.ts$|scripts\/(?:stack|e2e-infra)\.ts$|tests\/.*\.(?:[cm]?[jt]sx?|json)$)/,
  ),
  tu: tc(/^tsconfig\.unit\.json$|^packages\/(?!web\/)[^/]+\/tests\/.*\.(?:[cm]?[jt]sx?|json)$/, BE_PKGS),
  ut: (f: string) => ROOT_CFG.test(f) || f === 'bunfig.toml' || /^packages\/[^/]+\/tests\//.test(f) || isPkg(f),
  fm: /^(?:scripts\/(?:verify-formal|test-env)\.ts$|formal\/)/,
  web: ((f: string) =>
    (f.startsWith('packages/web/') && !f.startsWith('packages/web/dist/') && !f.endsWith('.tsbuildinfo')) ||
    isPkg(f, WEB_DEP) ||
    /^(?:package\.json|bun\.lock)$/.test(f)) as Matcher,
  oui: /^(?:(?:scripts\/(?:check-openui\.mjs|check-dist-fresh\.ts)|package\.json|bun\.lock)$|packages\/(?:web\/(?:(?:tsconfig|package)\.json$|src\/(?:openui|components|lib)\/)|core\/(?:package\.json$|src\/(?:generated\/|openui))|shared\/(?:package\.json$|src\/)))/,
};

export function parseCiArgs(argv: readonly string[]) {
  const f = new Set<string>();
  let [changed, base]: [boolean, string | undefined] = [false, undefined];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a) continue;
    if (FLAGS.has(a)) f.add(a);
    else if (a === '--changed') {
      changed = true;
      if (argv[i + 1] && !argv[i + 1]?.startsWith('-')) base = argv[++i];
    } else if (a.startsWith('--changed=')) {
      if (!(base = a.slice(10))) throw new Error('Missing base ref after --changed=');
      changed = true;
    } else throw new Error(`Unknown argument: ${a}`);
  }
  const [fast = false, json = false, verbose = false, e2e = false, security = false, noCache = false] =
    '--fast --json --verbose --e2e --security --no-cache'.split(' ').map((k) => f.has(k));
  return { fast, changed, base, json, verbose, e2e, security, noCache, help: f.has('--help') || f.has('-h') };
}

export function parseGitChanges(raw: string, porcelain: boolean) {
  const [changedFiles, deletedOrRenamedFiles]: [string[], string[]] = [[], []];
  const add = (p: string | undefined, del: boolean) => {
    if (!p) return;
    changedFiles.push(norm(p));
    if (del) deletedOrRenamedFiles.push(norm(p));
  };
  for (let toks = raw.split('\0'), i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (!t || (porcelain && t.length < 4)) continue;
    const [c, a] = porcelain ? [t.slice(0, 2), t.slice(3)] : [t[0] ?? '', toks[++i]];
    const rc = /[RC]/.test(c);
    add(porcelain ? a : rc ? toks[++i] : a, c.includes('D') && (!rc || porcelain));
    if (rc) {
      const orig = porcelain ? toks[++i] : a;
      if (c.includes('R')) add(orig, true);
    }
  }
  return { changedFiles, deletedOrRenamedFiles };
}

function computeAffected(changed: readonly string[]) {
  const [seen, q]: [Set<string>, string[]] = [new Set(), []];
  const push = (p: string) => {
    if (!seen.has(p)) {
      seen.add(p);
      q.push(p);
    }
  };
  for (const raw of changed) {
    const [, p, rest] = /^packages\/([^/]+)\/(.+)$/.exec(norm(raw)) ?? [];
    if (p && rest && WS_SET.has(p) && !/\.md$/i.test(rest)) push(p);
  }
  for (const cur of q) for (const d of DEPS[cur] ?? []) push(d);
  return WORKSPACE.filter((p) => seen.has(p));
}

type Opts = Partial<
  Record<'args' | 'fix' | 'deps' | 'bin' | 'cwd', string> & {
    fast: 1;
    m: 1;
    env: Record<string, string>;
    act: boolean;
    extra: boolean;
  }
>;
export type PlannedStage = ReturnType<typeof planCi>['stages'][number];

export function planCi(input: {
  options: ReturnType<typeof parseCiArgs>;
  changedFiles: string[];
  deletedOrRenamedFiles?: string[];
}) {
  const { options } = input;
  const changedFiles = [...new Set(input.changedFiles.map(norm))].sort();
  const deleted = [...new Set((input.deletedOrRenamedFiles ?? []).map(norm))].sort();
  const mode = options.changed ? (options.fast ? 'changed:fast' : 'changed') : options.fast ? 'fast' : 'full';
  const noChanges = options.changed && !changedFiles.length;
  const fullRun = !options.changed || changedFiles.some((f) => FULL_CFG.test(f));
  const affectedPackages = noChanges ? [] : fullRun ? [...WORKSPACE] : computeAffected(changedFiles);
  const affSet = new Set<string>(affectedPackages);
  const [anyPkg, webAff, anyBe] = [affectedPackages.length > 0, affSet.has('web'), BACKEND.some((p) => affSet.has(p))];
  const chg = (m: Matcher) => changedFiles.some((f) => match(m, f));
  const del = (re: RegExp) => deleted.some((f) => re.test(f));
  const [openui, db] = [fullRun || chg(OPENUI), fullRun || chg(DB_RE)];
  const tcBe = fullRun || anyPkg || db || ((openui || chg(/^tests\/support\//)) && !options.fast);
  const tcWeb = fullRun || webAff || (openui && !options.fast);
  const testUnit = fullRun || anyPkg || chg(M.ut);
  const emitDist =
    tcBe ||
    db ||
    webAff ||
    openui ||
    testUnit ||
    chg(M.openapi) ||
    chg(/^scripts\/(?:emit-backend-dist|check-dist-fresh)\.ts$/) ||
    options.e2e;
  const cpus = availableParallelism();
  const [beT, chkT, desT] = [Math.max(4, cpus >> 1), Math.max(2, Math.floor(cpus / 3)), Math.max(2, cpus >> 2)];
  const ox = `-c .oxlintrc.json --disable-nested-config --report-unused-disable-directives --type-aware --max-warnings 0 --threads ${beT}`;
  const knip = 'node_modules/knip/bin/knip.js --no-progress --cache --cache-location .cache/knip';
  const [U, D, sc] = [Infinity, 'emit:dist', (n: string) => `scripts/${n}`];
  const chk = (p: string) => `check --threads ${chkT} -p ${p}`;
  const [fixR, beCmd] = [{ fix: 'bun run ratchet:tighten' } as Opts, `check --threads ${beT} -b tsconfig.json`];
  const desO: Opts = { bin: 'packages/web/node_modules/.bin/oxlint', cwd: 'packages/web', extra: webAff };
  const webO: Opts = {
    act: fullRun || webAff,
    args: 'run --filter @agentport/web build',
    bin: 'packages/web/node_modules/.bin/vite',
    cwd: 'packages/web',
    env: { NODE_ENV: 'production' },
    fast: 1,
    deps: D,
  };
  const e2eO: Opts = {
    act: true,
    args: 'run e2e:suite',
    fast: 1,
    deps: 'emit:dist typecheck:backend typecheck:web typecheck:e2e build:web openui:check',
  };

  const s = (stage: string, priority: number, cmd?: string, cacheMatch?: Matcher, o: Opts = {}) => {
    const active = o.act ?? (fullRun || Boolean(o.extra) || (cacheMatch ? chg(cacheMatch) : true));
    const fastBlocked = Boolean(o.fast && options.fast);
    const enabled = !noChanges && active && !fastBlocked;
    const exec = cmd ? { args: cmd.split(' '), bin: o.bin, cwd: o.cwd, env: o.env } : undefined;
    const skipReason = enabled ? undefined : noChanges ? 'no changes' : fastBlocked ? '--fast' : 'unchanged';
    const [args, dependsOn] = [o.args ? o.args.split(' ') : ['run', stage], o.deps ? o.deps.split(' ') : []];
    const [manifest, fixHint] = [Boolean(o.m), o.fix];
    return { stage, args, exec, enabled, priority, manifest, skipReason, fixHint, dependsOn, cacheMatch };
  };

  const stages = [
    s('lint:fmt', 30, 'fmt --no-script --check', M.fmt, { args: 'run fmt:check', fix: 'bun run fmt' }),
    s('lint:oxlint', U, ox, M.ox, { bin: 'node_modules/.bin/oxlint', fix: 'bun run lint:fix' }),
    s('lint:focus', 2, sc('check-focus-contract.mjs'), M.focus, { extra: webAff }),
    s('lint:design', 80, `--max-warnings 0 --threads ${desT} src`, M.des, desO),
    s('lint:contract', 70, sc('check-project-contract.mjs'), M.con, { m: 1, extra: anyPkg }),
    s('lint:db', 60, sc('check-db-migrations.ts'), M.db, { act: db, fix: 'bun run db:generate', deps: D }),
    s('lint:openapi', 55, sc('check-openapi-v1.ts'), M.openapi, { deps: D }),
    s('lint:deadcode', 65, knip, M.knip, { m: 1, extra: del(/^(?:packages|scripts|tests)\//) }),
    s('lint:ratchet', 40, sc('check-ratchets.mjs'), M.rat, fixR),
    s('lint:lines', 20, sc('check-file-lines.mjs'), M.lin, fixR),
    s('lint:docs', 5, sc('check-docs.mjs'), M.doc, { m: 1, extra: del(/^(?:packages|scripts|tests|docs|formal)\//) }),
    s('emit:dist', U, sc('emit-backend-dist.ts'), M.dist, { act: emitDist, args: sc('emit-backend-dist.ts') }),
    s('typecheck:backend', U, beCmd, M.tbe, { act: tcBe, args: 'check -b tsconfig.json' }),
    s('typecheck:web', 61, chk('packages/web'), M.tw, { act: tcWeb }),
    s('typecheck:scripts', 62, chk('tsconfig.scripts.json'), M.ts, { extra: anyPkg }),
    s('typecheck:e2e', 63, chk('tsconfig.e2e.json'), M.te, { extra: anyBe }),
    s('typecheck:unit', 64, chk('tsconfig.unit.json'), M.tu, { extra: anyBe }),
    s('test:unit', 66, 'test packages', M.ut, { act: testUnit, deps: D }),
    s('formal', U, sc('verify-formal.ts'), M.fm, { act: fullRun || chg(FORMAL), args: 'run verify:formal', fast: 1 }),
    s('build:web', 90, 'build', M.web, webO),
    s('openui:check', 75, sc('check-openui.mjs'), M.oui, { act: openui, fast: 1, fix: 'bun run openui:spec', deps: D }),
  ];
  const reg = 'https://registry.npmjs.org';
  const audO: Opts = { act: true, fix: `bun audit --registry ${reg}` };
  if (options.e2e) stages.push(s('e2e', U, undefined, undefined, e2eO));
  if (options.security) stages.push(s('audit:high', 10, `audit --audit-level=high --registry ${reg}`, undefined, audO));
  return { mode, fullRun, changedFiles, affectedPackages, stages };
}
