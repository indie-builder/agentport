#!/usr/bin/env bun
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveEnvFile } from './test-env.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOG_DIR = join(ROOT, '.visual', 'logs');
const API_PORT = Number(process.env.VISUAL_API_PORT) || 3000;
const WEB_PORT = Number(process.env.VISUAL_WEB_PORT) || 5173;
const REDIS_IMAGE =
  'redis:8.10.3-alpine@sha256:21090af93f8324db2f0f0f4f38a7c60369d47d917e000c3423d89d2ae2883537';

const USAGE = `用法: bun scripts/visual-shots.mjs --route <path> [options]

必填:
  --route <path>          要截图的路由，可重复；支持 query，如 /agents?q=x
可选:
  --viewports <WxH,...>   视口列表，默认 1440x900,1200x900
  --out <dir>             输出目录，默认 .visual/<yyyymmdd-hhmmss>
  --seed <mode>           none | minimal | dev-data，默认 minimal
  --base-url <url>        复用已有栈，不创建或销毁 PG/Redis/应用服务
  VISUAL_API_PORT/VISUAL_WEB_PORT  隔离模式端口覆盖（默认 3000/5173）
  --wait-ms <n>           每页稳定等待毫秒，默认 1200
  --open / --no-open      截图后是否打开（默认打开）
  --full                  截整页长图
  --keep                  保留环境与服务，不自动清理
  -h, --help              显示本帮助`;

function fail(msg) {
  console.error(`[visual-shots] ${msg}`);
  process.exitCode = 1;
  throw new Error(`[visual-shots] ${msg}`);
}

const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

function parseArgs(argv) {
  const o = {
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
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--open') o.open = true;
    else if (a === '--no-open') o.open = false;
    else if (a === '--full' || a === '--full-page') o.fullPage = true;
    else if (a === '--keep') o.keep = true;
    else {
      const eq = a.indexOf('=');
      const k = eq === -1 ? a : a.slice(0, eq);
      const val = eq === -1 ? argv[++i] : a.slice(eq + 1);
      if (val === undefined) fail(`${k} 缺少取值`);
      if (k === '--route') o.routes.push(val);
      else if (k === '--viewports')
        o.viewports = val
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      else if (k === '--out') o.out = val;
      else if (k === '--seed') o.seed = val;
      else if (k === '--base-url') o.baseUrl = val.replace(/\/$/, '');
      else if (k === '--wait-ms') o.waitMs = Number(val);
      else fail(`未知参数 ${a}，用 --help 查看用法`);
    }
  }
  if (o.help) return o;
  if (!o.routes.length) fail('至少需要一个 --route <path>');
  for (const r of o.routes) if (!r.startsWith('/')) fail(`--route 必须以 / 开头：${r}`);
  if (!['none', 'minimal', 'dev-data'].includes(o.seed))
    fail(`--seed 只支持 none | minimal | dev-data：${o.seed}`);
  if (!Number.isFinite(o.waitMs) || o.waitMs < 0) fail('--wait-ms 需要非负数字');
  o.parsedViewports = o.viewports.map((item) => {
    const m = /^(\d+)x(\d+)$/.exec(item);
    const width = Number(m?.[1]);
    const height = Number(m?.[2]);
    if (!m || width <= 0 || height <= 0) fail(`--viewports 项格式应为 WxH：${item}`);
    return { width, height };
  });
  if (!o.parsedViewports.length) fail('--viewports 至少需要一个 WxH');
  o.timestamp = stamp();
  o.outDir = resolve(process.cwd(), o.out ?? join('.visual', o.timestamp));
  return o;
}

function readDotEnv() {
  const path = resolveEnvFile(ROOT);
  if (!path) fail(`缺少 .env（已检查 ${ROOT} 与主 checkout 回落）`);
  const env = {};
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim();
    const eq = line && !line.startsWith('#') ? line.indexOf('=') : -1;
    if (eq === -1) continue;
    const v = line.slice(eq + 1).trim();
    env[line.slice(0, eq).trim()] = /^(['"]).*\1$/.test(v) ? v.slice(1, -1) : v;
  }
  for (const k of ['ADMIN_USER', 'ADMIN_PASSWORD']) {
    if (process.env[k]) env[k] = process.env[k];
    if (!env[k]) fail(`.env 缺少 ${k}`);
  }
  return env;
}

const isPortListening = (port) => {
  const r = spawnSync('lsof', [`-tiTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim().length > 0;
};

function runPsql(args) {
  let r = spawnSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (r.status !== 0)
    r = spawnSync('docker', ['exec', 'agentport-postgres-1', 'psql', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
    });
  return r;
}

const tailFile = (p, n = 25) => {
  try {
    return readFileSync(p, 'utf8').trim().split('\n').slice(-n).join('\n');
  } catch {
    return '';
  }
};

async function startRedis(state) {
  const name = `pace_visual_redis_${randomBytes(8).toString('hex')}`;
  const created = spawnSync(
    'docker',
    [
      'create',
      '--name',
      name,
      '--label',
      'agentport.test.ephemeral=1',
      '--pull=never',
      '-p',
      '127.0.0.1::6379',
      REDIS_IMAGE,
      'redis-server',
      '--save',
      '',
      '--appendonly',
      'no',
    ],
    { encoding: 'utf8' },
  );
  const id = created.stdout?.trim();
  if (/^[a-f0-9]{64}$/.test(id ?? '')) state.redisId = id;
  if (created.status !== 0 || !state.redisId)
    fail(
      `创建独享 Redis 失败：${created.stderr?.trim() || created.error?.message || '未返回容器 ID'}`,
    );
  if (spawnSync('docker', ['start', state.redisId], { encoding: 'utf8' }).status !== 0)
    fail(`启动独享 Redis 失败`);
  const mapped = spawnSync('docker', ['port', state.redisId, '6379/tcp'], { encoding: 'utf8' });
  const m = /^127\.0\.0\.1:(\d+)$/.exec(mapped.stdout?.trim() ?? '');
  if (mapped.status !== 0 || !m)
    fail(`读取独享 Redis 端口失败：${mapped.stderr?.trim() || mapped.stdout?.trim()}`);
  state.redisUrl = `redis://127.0.0.1:${m[1]}/0`;
  for (const end = Date.now() + 10_000; Date.now() < end; ) {
    const r = spawnSync('docker', ['exec', state.redisId, 'redis-cli', 'ping'], {
      encoding: 'utf8',
    });
    if (r.status === 0 && r.stdout.trim() === 'PONG') {
      console.log(`[visual-shots] 独享 Redis 就绪：${state.redisUrl}`);
      return;
    }
    await Bun.sleep(100);
  }
  fail(`独享 Redis 未就绪：${state.redisId}`);
}

function spawnDetached(cmd, args, cwd, logPath, env) {
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, 'a');
  const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  child.unref();
  return child;
}

async function waitForHealthy(services) {
  let webErr = '尚未连接';
  let apiErr = '尚未连接';
  for (const end = Date.now() + 60_000; Date.now() < end; ) {
    for (const s of services) {
      if (s.child.exitCode !== null)
        fail(
          `${s.label} 提前退出（code ${s.child.exitCode}），日志 ${s.log}：\n${tailFile(s.log)}`,
        );
    }
    try {
      const r = await fetch(`http://localhost:${WEB_PORT}/`, { signal: AbortSignal.timeout(2000) });
      webErr = r.status === 200 ? null : `HTTP ${r.status}`;
    } catch (e) {
      webErr = e.message;
    }
    try {
      const r = await fetch(`http://localhost:${API_PORT}/api/auth/me`, {
        signal: AbortSignal.timeout(2000),
      });
      apiErr = r.status < 500 ? null : `HTTP ${r.status}`;
    } catch (e) {
      apiErr = e.message;
    }
    if (webErr === null && apiErr === null) return;
    await Bun.sleep(700);
  }
  fail(
    `等待服务就绪超时（60s）：web=${webErr ?? 'ok'} api=${apiErr ?? 'ok'}\napi:\n${tailFile(services[0].log)}\nweb:\n${tailFile(services[1].log)}`,
  );
}

function buildBrowserProgram(cfg) {
  return `
const cfg = ${JSON.stringify(cfg)};
const warnings = [], shots = [];
const routePath = (r) => r.split(/[?#]/)[0];
const isLogin = (r) => r.split('?')[0] === '/login';
const slugify = (r) => r.replace(/^\\//, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'root';
const task = await taskSpace(cfg.spaceName);
try {
  const page = task.page('p1');
  const authMe = async () => {
    const r = await page.fetch('/api/auth/me', { method: 'GET' });
    if (!r.ok) throw new Error('读取登录状态失败 HTTP ' + r.status + '：' + r.body.slice(0, 200));
    return Boolean(JSON.parse(r.body)?.authenticated === true);
  };
  const domState = () => page.evaluate(() => ({
    path: location.pathname, href: location.pathname + location.search,
    h1: document.querySelector('h1')?.textContent?.trim() || '',
    hasLoginForm: Boolean(document.querySelector('input[name=username]')),
    hasPasswordInput: Boolean(document.querySelector('input[name=password]')),
    error: ['#login-error', '#username-error', '#password-error'].map((s) => document.querySelector(s)?.textContent?.trim()).find(Boolean) || '',
  }));
  const waitSettled = async (label) => {
    try {
      await page.waitForFunction(() => {
        const login = location.pathname === '/login' && Boolean(document.querySelector('input[name=username]') && document.querySelector('input[name=password]'));
        const h1 = document.querySelector('h1')?.textContent?.trim() || '';
        return login || (location.pathname !== '/login' && Boolean(document.querySelector('main')) && Boolean(h1) && h1 !== '正在打开…');
      }, undefined, { timeout: 20_000 });
    } catch (e) { throw new Error(label + ' 等待页面就绪超时：' + JSON.stringify(await domState()) + '：' + e.message); }
  };
  const setVp = (w, h) => page.cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  const captureGroup = async (group, loginMode) => {
    for (const vp of cfg.viewports) {
      await setVp(vp.width, vp.height);
      for (const route of group) {
        const url = cfg.baseUrl + route;
        if ((await page.url()) === url && route.includes('#')) await page.reload({ waitUntil: 'domcontentloaded' });
        else await page.goto(url, { waitUntil: 'domcontentloaded' });
        await waitSettled('route=' + route);
        await page.waitForTimeout(cfg.waitMs);
        const st = await domState();
        if (loginMode) {
          if (st.path !== '/login' || !st.hasLoginForm || !st.hasPasswordInput || !st.h1) throw new Error('登录页校验失败：' + JSON.stringify(st));
        } else {
          const exp = routePath(route);
          if (st.path === '/login' || st.hasLoginForm) throw new Error('路由重定向回登录页：' + route + ' -> ' + st.href);
          if (exp !== '/' && st.path !== exp) throw new Error('路由路径不符：expected=' + exp + ' actual=' + st.path);
          if (!st.h1 || st.h1 === '正在打开…') throw new Error('页面缺少有效 h1：' + JSON.stringify(st));
        }
        let h = vp.height, suffix = '.png';
        if (cfg.fullPage) {
          const rawH = await page.evaluate(() => {
            const m = document.getElementById('main-content');
            return Math.max(document.documentElement.scrollHeight, document.body.scrollHeight, m ? m.scrollHeight + Math.round(m.getBoundingClientRect().top) : 0, window.innerHeight);
          });
          h = Math.min(Math.max(rawH | 0, vp.height), 16000);
          suffix = '-full.png';
          await setVp(vp.width, h);
          await page.waitForTimeout(150);
        }
        const path = cfg.outDir + '/' + slugify(route) + '-' + vp.width + 'x' + h + suffix;
        await page.screenshot({ path });
        shots.push({ path, route, url: st.href, h1: st.h1 });
        if (cfg.fullPage) await setVp(vp.width, vp.height);
      }
    }
  };

  const loginRoutes = cfg.routes.filter(isLogin);
  const authedRoutes = cfg.routes.filter((r) => !isLogin(r));
  if (loginRoutes.length) {
    await page.goto(cfg.baseUrl + '/login', { waitUntil: 'domcontentloaded' });
    await waitSettled('/login 预检');
    if (await authMe()) {
      if (cfg.reuseBaseUrl) throw new Error('--base-url 复用模式下检测到已有登录会话，请改用隔离模式截取 /login。');
      const lo = await page.fetch('/api/auth/logout', { method: 'POST', headers: { 'content-type': 'application/json' } });
      if (!lo.ok || (await authMe())) throw new Error('登出已有会话失败');
      await ((await page.url()) === cfg.baseUrl + '/login' ? page.reload({ waitUntil: 'domcontentloaded' }) : page.goto(cfg.baseUrl + '/login', { waitUntil: 'domcontentloaded' }));
      await waitSettled('登出后回到 /login');
    }
    await captureGroup(loginRoutes, true);
  }
  if (authedRoutes.length) {
    const target = authedRoutes.find((r) => routePath(r) !== '/') ?? '/agents';
    await page.goto(cfg.baseUrl + '/login?returnTo=' + encodeURIComponent(target), { waitUntil: 'domcontentloaded' });
    await waitSettled('业务登录入口');
    if (!(await authMe())) {
      await page.waitForFunction(() => Boolean(document.querySelector('input[name=username]') && document.querySelector('input[name=password]') && document.querySelector('form button[type=submit]')), undefined, { timeout: 20_000 });
      await page.fill('input[name=username]', cfg.adminUser);
      await page.fill('input[name=password]', cfg.adminPassword);
      await page.click('form button[type=submit]');
      await page.waitForFunction(() => location.pathname !== '/login' || Boolean(document.querySelector('#login-error')?.textContent?.trim() || document.querySelector('#username-error')?.textContent?.trim() || document.querySelector('#password-error')?.textContent?.trim()), undefined, { timeout: 20_000 }).catch(async (e) => {
        const st = await domState(); throw new Error('登录失败（' + st.path + '）：' + (st.error || e.message));
      });
      const st = await domState();
      if (st.error || st.path === '/login' || !(await authMe())) throw new Error('登录失败（' + st.path + '）：' + (st.error || '未通过 /api/auth/me'));
    }
    if (cfg.seed === 'minimal') {
      const headers = { 'content-type': 'application/json' };
      const agents = [];
      let cursor = null;
      try {
        do {
          const r = await page.fetch(cursor ? '/api/agents?cursor=' + encodeURIComponent(cursor) : '/api/agents', { method: 'GET' });
          if (r.status === 401) throw new Error('最小种子失败：GET /api/agents 返回 HTTP 401');
          if (!r.ok) { warnings.push('读取专家列表失败 HTTP ' + r.status); break; }
          const p = JSON.parse(r.body);
          if (Array.isArray(p.items)) agents.push(...p.items);
          cursor = p.nextCursor ?? null;
        } while (cursor !== null);
        if (!agents.some((a) => !a.isDefault)) {
          const created = [];
          for (const body of [{ slug: 'visual-frontend', name: '视觉样例·前端', role: '前端工程师' }, { slug: 'visual-analyst', name: '视觉样例·分析', role: '数据分析师' }]) {
            const r = await page.fetch('/api/agents', { method: 'POST', headers, body: JSON.stringify(body) });
            if (r.ok) created.push(JSON.parse(r.body)); else warnings.push('创建 agent 失败 HTTP ' + r.status);
          }
          const chRes = await page.fetch('/api/channels', { method: 'POST', headers, body: JSON.stringify({ name: '视觉抽查频道', description: 'visual-check 最小种子' }) });
          if (chRes.ok) {
            const ch = JSON.parse(chRes.body);
            for (const ag of created) {
              const b = await page.fetch('/api/channels/' + ch.id + '/agents', { method: 'POST', headers, body: JSON.stringify({ agentId: ag.id }) });
              if (!b.ok) warnings.push('绑定频道成员失败 HTTP ' + b.status);
            }
          } else warnings.push('创建频道失败 HTTP ' + chRes.status);
        }
      } catch (e) { if (e instanceof Error && e.message.includes('HTTP 401')) throw e; warnings.push('最小种子失败：' + e.message); }
    }
    await captureGroup(authedRoutes, false);
  }
  console.log('SHOTS_JSON=' + JSON.stringify(shots));
  if (warnings.length) console.log('SEED_WARNINGS=' + JSON.stringify(warnings));
} finally {
  try { await task.finish({ keep: [] }); } catch (e) { console.error('关闭浏览器任务空间失败：' + e.message); }
}`;
}

let activeOpts = null;
let activeState = null;
let activeChild = null;
let cleanedUp = false;

function killGroup(pid, sig) {
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch (e) {
      if (e.code !== 'ESRCH') console.error(`[visual-shots] 终止进程组 ${pid} 失败：${e.message}`);
    }
  }
}

function runForeground(cmd, args, { cwd, env, input, timeoutMs }) {
  return new Promise((res, rej) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    activeChild = child;
    let stdout = '',
      stderr = '',
      timedOut = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killGroup(child.pid, 'SIGKILL');
        }, timeoutMs)
      : null;
    child.stdout.on('data', (c) => {
      stdout += c;
    });
    child.stderr.on('data', (c) => {
      stderr += c;
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      rej(e);
    });
    child.on('close', (status, signal) => {
      if (timer) clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      res({ status, signal, stdout, stderr, timedOut });
    });
  });
}

function cleanupAll() {
  if (cleanedUp || !activeOpts || !activeState || activeOpts.keep) return;
  cleanedUp = true;
  for (const s of activeState.services) if (s.child) killGroup(s.child.pid, 'SIGTERM');
  for (
    const end = Date.now() + 2000;
    Date.now() < end && activeState.services.some((s) => isPortListening(s.port));
  ) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  for (const s of activeState.services)
    if (s.child && isPortListening(s.port)) killGroup(s.child.pid, 'SIGKILL');
  if (activeState.redisId) {
    const r = spawnSync('docker', ['rm', '-f', activeState.redisId], { encoding: 'utf8' });
    if (r.status !== 0) {
      console.error(`[visual-shots] Redis 清理失败：docker rm -f ${activeState.redisId}`);
      process.exitCode = 1;
    }
  }
  if (activeState.dbName) {
    const r = runPsql([
      '-U',
      activeState.dbUser,
      '-d',
      'postgres',
      '-c',
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${activeState.dbName}' AND pid <> pg_backend_pid()`,
      '-c',
      `DROP DATABASE IF EXISTS "${activeState.dbName}"`,
    ]);
    if (r.status !== 0) {
      console.error(`[visual-shots] 临时库清理失败：${activeState.dbName}`);
      process.exitCode = 1;
    }
  }
}

for (const [sig, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
]) {
  process.on(sig, () => {
    if (activeChild) killGroup(activeChild.pid, 'SIGTERM');
    cleanupAll();
    process.exit(code);
  });
}
process.on('exit', () => cleanupAll());

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const env = readDotEnv();
  const state = { services: [], dbName: null, dbUser: null, redisId: null, redisUrl: null };
  activeOpts = opts;
  activeState = state;
  try {
    if (!opts.baseUrl) {
      if (API_PORT === WEB_PORT)
        fail(`VISUAL_API_PORT 与 VISUAL_WEB_PORT 不能相同（都是 ${API_PORT}）`);
      for (const p of [API_PORT, WEB_PORT])
        if (isPortListening(p)) fail(`端口 ${p} 已被占用，请换端口或用 --base-url`);
      if (!env.DATABASE_URL) fail('.env 缺少 DATABASE_URL');
      const baseDbUrl = new URL(env.DATABASE_URL);
      state.dbUser = decodeURIComponent(baseDbUrl.username);
      await startRedis(state);
      const dbName = `pace_visual_${opts.timestamp.replace(/-/g, '')}_${randomBytes(3).toString('hex')}`;
      const cr = runPsql([
        '-U',
        state.dbUser,
        '-d',
        'postgres',
        '-c',
        `CREATE DATABASE "${dbName}"`,
      ]);
      if (cr.status !== 0)
        fail(`创建临时库失败：${dbName}\n${cr.stderr?.trim() || cr.stdout?.trim()}`);
      state.dbName = dbName;
      const tempUrl = new URL(baseDbUrl);
      tempUrl.pathname = `/${dbName}`;
      const mig = spawnSync('bun', ['run', '--filter', '@agentport/db', 'migrate'], {
        cwd: ROOT,
        env: { ...process.env, DATABASE_URL: tempUrl.toString() },
        encoding: 'utf8',
      });
      if (mig.status !== 0)
        fail(`迁移临时库失败：\n${(mig.stderr || mig.stdout || '').slice(-3000)}`);
      mkdirSync(LOG_DIR, { recursive: true });
      const apiLog = join(LOG_DIR, 'api.log');
      const webLog = join(LOG_DIR, 'web.log');
      state.services = [
        {
          label: 'api',
          log: apiLog,
          port: API_PORT,
          child: spawnDetached('bun', ['run', '--filter', '@agentport/api', 'dev'], ROOT, apiLog, {
            ...process.env,
            DATABASE_URL: tempUrl.toString(),
            REDIS_URL: state.redisUrl,
            PORT: String(API_PORT),
            SELF_URL: `http://127.0.0.1:${API_PORT}`,
            CORS_ORIGINS: `http://localhost:${WEB_PORT}`,
          }),
        },
        {
          label: 'web',
          log: webLog,
          port: WEB_PORT,
          child: spawnDetached(
            'bun',
            ['run', 'vite', '--port', String(WEB_PORT), '--host', '127.0.0.1'],
            join(ROOT, 'packages/web'),
            webLog,
            { ...process.env, VITE_API_TARGET: `http://localhost:${API_PORT}` },
          ),
        },
      ];
      await waitForHealthy(state.services);
    }
    const baseUrl = opts.baseUrl ?? `http://localhost:${WEB_PORT}`;
    if (opts.seed === 'dev-data') {
      const ddEnv = {
        ...process.env,
        E2E_APP_URL: baseUrl,
        E2E_ADMIN_USER: env.ADMIN_USER,
        E2E_ADMIN_PASSWORD: env.ADMIN_PASSWORD,
        ...(state.redisUrl ? { REDIS_URL: state.redisUrl } : {}),
      };
      if (state.dbName) {
        const u = new URL(env.DATABASE_URL);
        u.pathname = `/${state.dbName}`;
        ddEnv.DATABASE_URL = u.toString();
      }
      const dd = await runForeground('bun', ['run', 'dev:data'], {
        cwd: ROOT,
        env: ddEnv,
        timeoutMs: 600_000,
      }).catch((e) => ({ status: -1, stdout: '', stderr: e.message }));
      if (dd.status !== 0)
        console.error(
          `[visual-shots] dev:data 失败，继续截图：\n${(dd.stderr || dd.stdout || '').slice(-1500)}`,
        );
    }
    mkdirSync(opts.outDir, { recursive: true });
    const program = buildBrowserProgram({
      baseUrl,
      routes: opts.routes,
      viewports: opts.parsedViewports,
      waitMs: opts.waitMs,
      fullPage: opts.fullPage,
      outDir: opts.outDir,
      adminUser: env.ADMIN_USER,
      adminPassword: env.ADMIN_PASSWORD,
      seed: opts.seed,
      reuseBaseUrl: Boolean(opts.baseUrl),
      spaceName: `visual-${Date.now()}`,
    });
    const runRes = await runForeground('ego-browser', ['nodejs'], {
      input: program,
      timeoutMs: 300_000,
    }).catch((e) => fail(`无法运行 ego-browser：${e.message}`));
    if (runRes.timedOut) fail('截图超时（300s），已终止 ego-browser。');
    const out = `${runRes.stdout}\n${runRes.stderr}`;
    const shotsMatch = /^SHOTS_JSON=(.+)$/m.exec(out);
    if (runRes.status !== 0 || !shotsMatch)
      fail(
        `截图失败（exit ${runRes.status}）：\n${runRes.stdout.slice(-4000)}\n${runRes.stderr.slice(-4000)}`,
      );
    const warnMatch = /^SEED_WARNINGS=(.+)$/m.exec(out);
    if (warnMatch)
      for (const w of JSON.parse(warnMatch[1])) console.error(`[visual-shots] 种子警告：${w}`);
    const shots = JSON.parse(shotsMatch[1]);
    const missing = shots.filter((s) => !s?.path || !existsSync(s.path));
    if (missing.length)
      fail(`截图文件未生成：${missing.map((s) => s?.path ?? '(missing)').join(', ')}`);
    console.log(`[visual-shots] ${shots.length} 张截图：${opts.outDir}`);
    for (const s of shots)
      console.log(`  ${s.path}  [route=${s.route} -> url=${s.url}, h1=${JSON.stringify(s.h1)}]`);
    if (opts.open && process.platform === 'darwin')
      spawnSync(
        'open',
        shots.map((s) => s.path),
        { encoding: 'utf8' },
      );
  } finally {
    if (opts.keep)
      console.log(
        `[visual-shots] --keep 已保留：db=${state.dbName ?? '-'} redis=${state.redisId ?? '-'}`,
      );
    else cleanupAll();
  }
}

main().catch((e) => {
  if (!(e instanceof Error && String(e.message).startsWith('[visual-shots]')))
    console.error(`[visual-shots] ${e.message}`);
  process.exitCode = 1;
});
