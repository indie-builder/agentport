import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fail,
  killProcessGroup,
  printKeepHint,
  readDotEnv,
  runForeground,
  startIsolatedStack,
  stopStack,
} from './visual/stack.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const API_PORT = Number(process.env.VISUAL_API_PORT) || 3000;
const WEB_PORT = Number(process.env.VISUAL_WEB_PORT) || 5173;
const USAGE =
  '用法: bun scripts/visual-shots.mjs --route <path> [--viewports 1440x900,1200x900] [--out dir] [--seed minimal|none|dev-data] [--base-url url] [--wait-ms 1200] [--no-open] [--full] [--keep]';

function parseArgs(argv) {
  const opts = {
    routes: [],
    viewports: ['1440x900', '1200x900'],
    out: null,
    seed: 'minimal',
    baseUrl: null,
    waitMs: 1200,
    open: true,
    fullPage: false,
    keep: false,
    help: false,
  };
  const flags = {
    '--open': ['open', true],
    '--no-open': ['open', false],
    '--full': ['fullPage', true],
    '--full-page': ['fullPage', true],
    '--keep': ['keep', true],
    '-h': ['help', true],
    '--help': ['help', true],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (flags[arg]) {
      opts[flags[arg][0]] = flags[arg][1];
      continue;
    }
    const eq = arg.indexOf('='),
      key = eq === -1 ? arg : arg.slice(0, eq),
      take = () =>
        eq !== -1 ? arg.slice(eq + 1) : ++i < argv.length ? argv[i] : fail(`${key} 缺少取值`);
    if (key === '--route') opts.routes.push(take());
    else if (key === '--viewports')
      opts.viewports = take()
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
    else if (key === '--out') opts.out = take();
    else if (key === '--seed') opts.seed = take();
    else if (key === '--base-url') opts.baseUrl = take().replace(/\/$/, '');
    else if (key === '--wait-ms') opts.waitMs = Number(take());
    else fail(`未知参数 ${arg}，用 --help 查看用法`);
  }
  if (opts.help) return opts;
  if (!opts.routes.length) fail('至少需要一个 --route <path>');
  for (const r of opts.routes) if (!r.startsWith('/')) fail(`--route 必须以 / 开头：${r}`);
  if (!['none', 'minimal', 'dev-data'].includes(opts.seed))
    fail(`--seed 只支持 none | minimal | dev-data：${opts.seed}`);
  if (!Number.isFinite(opts.waitMs) || opts.waitMs < 0) fail('--wait-ms 需要非负数字');
  opts.parsedViewports = opts.viewports.map((item) => {
    const m = /^(\d+)x(\d+)$/.exec(item);
    if (!m || Number(m[1]) <= 0 || Number(m[2]) <= 0)
      fail(`--viewports 项格式应为正数 WxH：${item}`);
    return { width: Number(m[1]), height: Number(m[2]) };
  });
  if (!opts.parsedViewports.length) fail('--viewports 至少需要一个 WxH');
  const d = new Date(),
    p = (n) => String(n).padStart(2, '0');
  opts.timestamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  opts.outDir = resolve(process.cwd(), opts.out ?? join('.visual', opts.timestamp));
  return opts;
}

const buildBrowserProgram = (cfg) => `
const { base, routes, viewports, waitMs, fullPage, outDir, adminUser, adminPassword, seed, reuseBaseUrl } = ${JSON.stringify(cfg)};
const warnings = [], shots = [], routePath = (r) => r.split(/[?#]/)[0], isLogin = (r) => r.split('?')[0] === '/login';
const slugify = (r) => r.replace(/^\\//, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'root';
const task = await taskSpace(${JSON.stringify(`visual-${Date.now()}`)});
try {
  const page = task.page('p1'), setVp = (w, h) => page.cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  const fetchAuthMe = async () => { const res = await page.fetch('/api/auth/me', { method: 'GET' }); if (!res.ok) throw new Error('读取登录状态失败 HTTP ' + res.status + '：' + res.body.slice(0, 200)); return Boolean(JSON.parse(res.body)?.authenticated === true); };
  const readState = () => page.evaluate(() => ({ path: location.pathname, href: location.pathname + location.search, h1: document.querySelector('h1')?.textContent?.trim() || '', hasLoginForm: Boolean(document.querySelector('input[name=username]')), hasPasswordInput: Boolean(document.querySelector('input[name=password]')), error: ['#login-error', '#username-error', '#password-error'].map((s) => document.querySelector(s)?.textContent?.trim()).find(Boolean) || '' }));
  const waitSettled = async (label) => {
    try { await page.waitForFunction(() => { const login = location.pathname === '/login' && Boolean(document.querySelector('input[name=username]') && document.querySelector('input[name=password]')), h1 = document.querySelector('h1')?.textContent?.trim() || ''; return login || (location.pathname !== '/login' && Boolean(document.querySelector('main')) && Boolean(h1) && h1 !== '正在打开…'); }, undefined, { timeout: 20_000 }); }
    catch (c) { throw new Error(label + ' 等待页面就绪超时：' + JSON.stringify(await readState()) + '：' + c.message); }
  };
  const captureRoute = async (route, vp, loginMode) => {
    const expected = routePath(route), target = base + route;
    if ((await page.url()) === target && route.includes('#')) await page.reload({ waitUntil: 'domcontentloaded' }); else await page.goto(target, { waitUntil: 'domcontentloaded' });
    await waitSettled('route=' + route); await page.waitForTimeout(waitMs);
    const st = await readState();
    if (loginMode) { if (st.path !== '/login' || !st.hasLoginForm || !st.hasPasswordInput || !st.h1) throw new Error('登录页截图前校验失败（route=' + route + '）：' + JSON.stringify(st)); }
    else {
      if (st.path === '/login' || st.hasLoginForm) throw new Error('路由被重定向回登录页，拒绝保存截图（route=' + route + ' -> url=' + st.href + '）：' + JSON.stringify(st));
      if (expected !== '/' && st.path !== expected) throw new Error('路由落地路径与预期不符，拒绝保存截图（route=' + route + ', expected=' + expected + ', actual=' + st.path + '）：' + JSON.stringify(st));
      if (!st.h1 || st.h1 === '正在打开…') throw new Error('页面缺少有效 h1 或停留在跳转占位页，拒绝保存截图（route=' + route + '）：' + JSON.stringify(st));
    }
    let h = vp.height, suffix = '';
    if (fullPage) {
      const rawH = await page.evaluate(() => { const m = document.getElementById('main-content'); return Math.max(document.documentElement.scrollHeight, document.body.scrollHeight, m ? m.scrollHeight + Math.round(m.getBoundingClientRect().top) : 0, window.innerHeight); });
      h = Math.min(Math.max(rawH | 0, vp.height), 16000); suffix = '-full'; await setVp(vp.width, h); await page.waitForTimeout(150);
    }
    const path = outDir + '/' + slugify(route) + '-' + vp.width + 'x' + h + suffix + '.png';
    await page.screenshot({ path }); shots.push({ path, route, url: st.href, h1: st.h1 });
    if (fullPage) await setVp(vp.width, vp.height);
  };
  const captureGroup = async (group, loginMode) => { for (const vp of viewports) { await setVp(vp.width, vp.height); for (const r of group) await captureRoute(r, vp, loginMode); } };
  const loginRoutes = routes.filter(isLogin), authedRoutes = routes.filter((r) => !isLogin(r));
  if (loginRoutes.length) {
    await page.goto(base + '/login', { waitUntil: 'domcontentloaded' }); await waitSettled('/login 预检');
    if (await fetchAuthMe()) {
      if (reuseBaseUrl) throw new Error('--base-url 复用模式下检测到已有登录会话，不会自动登出；请改用隔离模式截取 /login。');
      const out = await page.fetch('/api/auth/logout', { method: 'POST', headers: { 'content-type': 'application/json' } });
      if (!out.ok || await fetchAuthMe()) throw new Error('登出已有会话失败 HTTP ' + out.status);
      if ((await page.url()) === base + '/login') await page.reload({ waitUntil: 'domcontentloaded' }); else await page.goto(base + '/login', { waitUntil: 'domcontentloaded' });
      await waitSettled('登出后回到 /login');
    }
    await captureGroup(loginRoutes, true);
  }
  if (authedRoutes.length) {
    await page.goto(base + '/login?returnTo=' + encodeURIComponent(authedRoutes.find((r) => routePath(r) !== '/') ?? '/agents'), { waitUntil: 'domcontentloaded' }); await waitSettled('业务登录入口');
    if (!(await fetchAuthMe())) {
      await page.waitForFunction(() => Boolean(document.querySelector('input[name=username]') && document.querySelector('input[name=password]') && document.querySelector('form button[type=submit]')), undefined, { timeout: 20_000 });
      await page.fill('input[name=username]', adminUser); await page.fill('input[name=password]', adminPassword); await page.click('form button[type=submit]');
      try { await page.waitForFunction(() => location.pathname !== '/login' || Boolean(document.querySelector('#login-error')?.textContent?.trim() || document.querySelector('#username-error')?.textContent?.trim() || document.querySelector('#password-error')?.textContent?.trim()), undefined, { timeout: 20_000 }); }
      catch (c) { const st = await readState(); throw new Error('登录失败（' + st.path + '）：' + (st.error || '等待跳转超时：' + c.message)); }
      const st = await readState();
      if (st.error || st.path === '/login') throw new Error('登录失败（' + st.path + '）：' + (st.error || '仍在登录页'));
      if (!(await fetchAuthMe())) throw new Error('登录后校验 /api/auth/me 失败：authenticated !== true');
    }
    if (seed === 'minimal') {
      const headers = { 'content-type': 'application/json' };
      try {
        const agents = []; let cursor = null;
        do {
          const res = await page.fetch(cursor ? '/api/agents?cursor=' + encodeURIComponent(cursor) : '/api/agents', { method: 'GET' });
          if (res.status === 401) throw new Error('最小种子失败：读取 /api/agents 返回 HTTP 401');
          if (!res.ok) { warnings.push('读取专家列表失败 HTTP ' + res.status); break; }
          const data = JSON.parse(res.body); agents.push(...(Array.isArray(data.items) ? data.items : [])); cursor = data.nextCursor ?? null;
        } while (cursor !== null);
        if (agents.filter((a) => !a.isDefault).length === 0) {
          const created = [];
          for (const body of [{ slug: 'visual-frontend', name: '视觉样例·前端', role: '前端工程师' }, { slug: 'visual-analyst', name: '视觉样例·分析', role: '数据分析师' }]) {
            const r = await page.fetch('/api/agents', { method: 'POST', headers, body: JSON.stringify(body) });
            if (r.ok) created.push(JSON.parse(r.body)); else warnings.push('创建 agent 失败 HTTP ' + r.status);
          }
          const chRes = await page.fetch('/api/channels', { method: 'POST', headers, body: JSON.stringify({ name: '视觉抽查频道', description: 'visual-check 最小种子' }) });
          if (chRes.ok) {
            const ch = JSON.parse(chRes.body);
            for (const a of created) if (!(await page.fetch('/api/channels/' + ch.id + '/agents', { method: 'POST', headers, body: JSON.stringify({ agentId: a.id }) })).ok) warnings.push('绑定频道成员失败');
          } else warnings.push('创建频道失败 HTTP ' + chRes.status);
        }
      } catch (c) { if (c instanceof Error && c.message.includes('HTTP 401')) throw c; warnings.push('最小种子失败：' + c.message); }
    }
    await captureGroup(authedRoutes, false);
  }
  console.log('SHOTS_JSON=' + JSON.stringify(shots));
  if (warnings.length) console.log('SEED_WARNINGS=' + JSON.stringify(warnings));
} finally { try { await task.finish({ keep: [] }); } catch (c) { console.error('关闭浏览器任务空间失败：' + c.message); } }`;

let activeOpts = null,
  activeState = null,
  activeChild = null,
  cleanedUp = false;
const cleanupAll = () => {
  if (!cleanedUp && activeOpts && activeState && !activeOpts.keep) {
    cleanedUp = true;
    stopStack(ROOT, activeState);
  }
};
for (const [sig, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
])
  process.on(sig, () => {
    if (activeChild) killProcessGroup(activeChild.pid, 'SIGTERM');
    cleanupAll();
    if (activeOpts?.keep) printKeepHint(activeState);
    process.exit(code);
  });
process.on('exit', cleanupAll);

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) return console.log(USAGE);
  const env = readDotEnv(ROOT),
    state = { services: [], dbName: null, dbUser: null, redisId: null, redisUrl: null };
  activeOpts = opts;
  activeState = state;
  const onChild = (c) => (activeChild = c);
  try {
    if (!opts.baseUrl)
      await startIsolatedStack({
        root: ROOT,
        logDir: join(ROOT, '.visual', 'logs'),
        apiPort: API_PORT,
        webPort: WEB_PORT,
        timestamp: opts.timestamp,
        env,
        state,
      });
    const base = opts.baseUrl ?? `http://localhost:${WEB_PORT}`;
    if (opts.seed === 'dev-data') {
      const dbEnv = state.dbName
        ? {
            DATABASE_URL: Object.assign(new URL(env.DATABASE_URL), {
              pathname: `/${state.dbName}`,
            }).toString(),
          }
        : {};
      const r = await runForeground('bun', ['run', 'dev:data'], {
        cwd: ROOT,
        env: {
          ...process.env,
          E2E_APP_URL: base,
          E2E_ADMIN_USER: env.ADMIN_USER,
          E2E_ADMIN_PASSWORD: env.ADMIN_PASSWORD,
          ...dbEnv,
          ...(state.redisUrl ? { REDIS_URL: state.redisUrl } : {}),
        },
        timeoutMs: 600_000,
        onChild,
      }).catch((c) => ({ status: -1, stdout: '', stderr: c.message }));
      if (r.status !== 0)
        console.error(
          `[visual-shots] dev:data 失败，继续截图（数据可能不完整）：\n${(r.stdout || '').slice(-1500)}\n${(r.stderr || '').slice(-1500)}`,
        );
    }
    mkdirSync(opts.outDir, { recursive: true });
    const program = buildBrowserProgram({
      base,
      routes: opts.routes,
      viewports: opts.parsedViewports,
      waitMs: opts.waitMs,
      fullPage: opts.fullPage,
      outDir: opts.outDir,
      adminUser: env.ADMIN_USER,
      adminPassword: env.ADMIN_PASSWORD,
      seed: opts.seed,
      reuseBaseUrl: Boolean(opts.baseUrl),
    });
    const run = await runForeground('ego-browser', ['nodejs'], {
      input: program,
      timeoutMs: 300_000,
      onChild,
    }).catch((c) => fail(`无法运行 ego-browser：${c.message}`));
    if (run.timedOut) fail('截图超时（300s），已终止 ego-browser。');
    const out = `${run.stdout}\n${run.stderr}`,
      shotsLine = /^SHOTS_JSON=(.+)$/m.exec(out),
      warningsLine = /^SEED_WARNINGS=(.+)$/m.exec(out);
    if (run.status !== 0 || !shotsLine)
      fail(
        `截图失败（ego-browser exit ${run.status}）。\n--- stdout ---\n${run.stdout.slice(-4000)}\n--- stderr ---\n${run.stderr.slice(-4000)}`,
      );
    if (warningsLine)
      for (const w of JSON.parse(warningsLine[1])) console.error(`[visual-shots] 种子警告：${w}`);
    const shots = JSON.parse(shotsLine[1]),
      missing = shots.filter((s) => !s?.path || !existsSync(s.path));
    if (missing.length)
      fail(`截图文件未生成：${missing.map((s) => s?.path ?? '(missing path)').join(', ')}`);
    console.log(`[visual-shots] ${shots.length} 张截图：${opts.outDir}`);
    for (const s of shots)
      console.log(`  ${s.path}  [route=${s.route} -> url=${s.url}, h1=${JSON.stringify(s.h1)}]`);
    if (opts.open) {
      if (process.platform === 'darwin') {
        const opened = spawnSync(
          'open',
          shots.map((s) => s.path),
          { encoding: 'utf8' },
        );
        if (opened.status !== 0)
          console.error(`[visual-shots] 打开截图失败：${opened.stderr?.trim()}`);
      } else console.log('[visual-shots] 非 macOS，未自动打开；请手动查看上面的路径。');
    }
  } finally {
    if (opts.keep) printKeepHint(state);
    else cleanupAll();
  }
}

main().then(
  () => process.exit(0),
  (c) => {
    if (c instanceof Error && !String(c.message).startsWith('[visual-shots]'))
      console.error(`[visual-shots] ${c.message}`);
    process.exit(1);
  },
);
