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

把开发完成的路由在多个视口下截图并打开。默认起隔离临时 PG 库、独享 Redis 容器与 API/Web。
Redis 使用已缓存镜像与 loopback 随机端口，API 忽略外部 REDIS_URL；结束仅删除本次容器 ID。

必填:
  --route <path>          要截图的路由，可重复；支持 query，如 /agents?q=x

可选:
  --viewports <WxH,...>   视口列表，默认 1440x900,1200x900
  --out <dir>             输出目录，默认 .visual/<yyyymmdd-hhmmss>
  --seed <mode>           none | minimal | dev-data，默认 minimal
                          minimal：库里没有数据时造 2 个 agent + 1 个频道
                          dev-data：调用 bun run dev:data（重，失败只提示不阻塞）
  --base-url <url>        复用已有栈，不创建或销毁 PG/Redis/应用服务；仍按 --seed 执行，默认 minimal 会在空库写入 agent/频道
  VISUAL_API_PORT/VISUAL_WEB_PORT  隔离模式端口覆盖（环境变量，默认 3000/5173）
  --wait-ms <n>           每页稳定等待毫秒，默认 1200
  --open / --no-open      截图后是否用系统默认程序打开，默认打开
  --full                  截整页长图（按文档实际高度，不被视口截断）
  --keep                  保留环境与服务（调试用），不自动清理
  -h, --help              显示本帮助

示例:
  bun run visual:shots --route /agents --route /channels
  bun scripts/visual-shots.mjs --route /agents?q=x --viewports 1440x900,1200x900 --no-open
`;

function fail(message) {
  console.error(`[visual-shots] ${message}`);
  process.exitCode = 1;
  throw new Error(`[visual-shots] ${message}`);
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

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

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--open') {
      opts.open = true;
      continue;
    }
    if (arg === '--no-open') {
      opts.open = false;
      continue;
    }
    if (arg === '--full' || arg === '--full-page') {
      opts.fullPage = true;
      continue;
    }
    if (arg === '--keep') {
      opts.keep = true;
      continue;
    }
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg : arg.slice(0, eq);
    const value = eq === -1 ? undefined : arg.slice(eq + 1);
    const take = () => {
      if (value !== undefined) return value;
      i += 1;
      if (i >= argv.length) fail(`${key} 缺少取值`);
      return argv[i];
    };
    switch (key) {
      case '--route':
        opts.routes.push(take());
        break;
      case '--viewports':
        opts.viewports = take()
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        break;
      case '--out':
        opts.out = take();
        break;
      case '--seed':
        opts.seed = take();
        break;
      case '--base-url':
        opts.baseUrl = take().replace(/\/$/, '');
        break;
      case '--wait-ms':
        opts.waitMs = Number(take());
        break;
      default:
        fail(`未知参数 ${arg}，用 --help 查看用法`);
    }
  }

  if (opts.help) return opts;
  if (opts.routes.length === 0) fail('至少需要一个 --route <path>');
  for (const route of opts.routes) {
    if (!route.startsWith('/')) fail(`--route 必须以 / 开头：${route}`);
  }
  if (!['none', 'minimal', 'dev-data'].includes(opts.seed)) {
    fail(`--seed 只支持 none | minimal | dev-data：${opts.seed}`);
  }
  if (!Number.isFinite(opts.waitMs) || opts.waitMs < 0) fail('--wait-ms 需要非负数字');
  opts.parsedViewports = opts.viewports.map((item) => {
    const match = /^(\d+)x(\d+)$/.exec(item);
    if (!match) fail(`--viewports 项格式应为 WxH：${item}`);
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (width <= 0 || height <= 0) fail(`--viewports 尺寸必须为正数：${item}`);
    return { width, height };
  });
  if (opts.parsedViewports.length === 0) fail('--viewports 至少需要一个 WxH');
  opts.timestamp = stamp();
  opts.outDir = resolve(process.cwd(), opts.out ?? join('.visual', opts.timestamp));
  return opts;
}

function readDotEnv() {
  const path = resolveEnvFile(ROOT);
  if (!path)
    fail(
      `缺少 .env（已检查 ${ROOT} 与主 checkout 回落）：需要 ADMIN_USER、ADMIN_PASSWORD，隔离模式还需要 DATABASE_URL`,
    );
  const env = {};
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim();
    const eq = line && !line.startsWith('#') ? line.indexOf('=') : -1;
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    env[key] = /^(['"]).*\1$/.test(value) ? value.slice(1, -1) : value;
  }
  for (const key of ['ADMIN_USER', 'ADMIN_PASSWORD']) {
    if (process.env[key]) env[key] = process.env[key];
    if (!env[key]) fail(`.env 缺少 ${key}`);
  }
  return env;
}

function isPortListening(port) {
  const result = spawnSync('lsof', [`-tiTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
  return result.status === 0 && result.stdout.trim().length > 0;
}

function runPsql(args) {
  let result = spawnSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    result = spawnSync('docker', ['exec', 'agentport-postgres-1', 'psql', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
    });
  }
  return result;
}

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
  if (created.status !== 0 || !state.redisId) {
    fail(
      `创建独享 Redis 失败：${created.stderr?.trim() || created.error?.message || '未返回容器 ID'}`,
    );
  }
  console.log(`[visual-shots] 独享 Redis：${name}，容器 ID ${state.redisId}`);
  const started = spawnSync('docker', ['start', state.redisId], { encoding: 'utf8' });
  if (started.status !== 0) fail(`启动独享 Redis 失败：${started.stderr?.trim()}`);
  const mapped = spawnSync('docker', ['port', state.redisId, '6379/tcp'], { encoding: 'utf8' });
  const match = /^127\.0\.0\.1:(\d+)$/.exec(mapped.stdout?.trim() ?? '');
  if (mapped.status !== 0 || !match) {
    fail(`读取独享 Redis 端口失败：${mapped.stderr?.trim() || mapped.stdout?.trim()}`);
  }
  state.redisUrl = `redis://127.0.0.1:${match[1]}/0`;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const ready = spawnSync('docker', ['exec', state.redisId, 'redis-cli', 'ping'], {
      encoding: 'utf8',
    });
    if (ready.status === 0 && ready.stdout.trim() === 'PONG') {
      console.log(`[visual-shots] 独享 Redis 就绪：${state.redisUrl}`);
      return;
    }
    await sleep(100);
  }
  fail(`独享 Redis 未就绪：${state.redisId}`);
}

function stopRedis(state) {
  if (!state.redisId) return;
  const removed = spawnSync('docker', ['rm', '-f', state.redisId], { encoding: 'utf8' });
  if (removed.status !== 0) {
    console.error(
      `[visual-shots] 独享 Redis 清理失败：${removed.stderr?.trim()}\n手动执行：docker rm -f ${state.redisId}`,
    );
    process.exitCode = 1;
  } else {
    console.log(`[visual-shots] 已删除独享 Redis 容器 ${state.redisId}`);
  }
}

function tailFile(path, lines = 25) {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

function spawnDetached(command, args, cwd, logPath, env) {
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, 'a');
  const child = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd);
  child.unref();
  return child;
}

async function waitForHealthy(services) {
  const deadline = Date.now() + 60_000;
  let webError = '尚未连接';
  let apiError = '尚未连接';
  while (Date.now() < deadline) {
    for (const service of services) {
      if (service.child.exitCode !== null) {
        fail(
          `${service.label} 提前退出（code ${service.child.exitCode}），日志 ${service.log}：\n${tailFile(service.log)}`,
        );
      }
    }
    try {
      const res = await fetch(`http://localhost:${WEB_PORT}/`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.status === 200) webError = null;
      else webError = `HTTP ${res.status}`;
    } catch (cause) {
      webError = cause.message;
    }
    try {
      const res = await fetch(`http://localhost:${API_PORT}/api/auth/me`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.status < 500) apiError = null;
      else apiError = `HTTP ${res.status}`;
    } catch (cause) {
      apiError = cause.message;
    }
    if (webError === null && apiError === null) return;
    await sleep(700);
  }
  fail(
    `等待服务就绪超时（60s）：web=${webError ?? 'ok'} api=${apiError ?? 'ok'}\n` +
      `api 日志 ${services[0].log}:\n${tailFile(services[0].log)}\n` +
      `web 日志 ${services[1].log}:\n${tailFile(services[1].log)}`,
  );
}

function buildBrowserProgram({
  baseUrl,
  routes,
  viewports,
  waitMs,
  fullPage,
  outDir,
  env,
  seed,
  reuseBaseUrl,
  spaceName,
}) {
  return `
const base = ${JSON.stringify(baseUrl)};
const routes = ${JSON.stringify(routes)};
const viewports = ${JSON.stringify(viewports)};
const waitMs = ${JSON.stringify(waitMs)};
const fullPage = ${JSON.stringify(Boolean(fullPage))};
const outDir = ${JSON.stringify(outDir)};
const adminUser = ${JSON.stringify(env.ADMIN_USER)};
const adminPassword = ${JSON.stringify(env.ADMIN_PASSWORD)};
const seed = ${JSON.stringify(seed)};
const reuseBaseUrl = ${JSON.stringify(Boolean(reuseBaseUrl))};
const warnings = [];
const shots = [];

function routePath(route) {
  return route.split(/[?#]/)[0];
}

function isLoginRoute(route) {
  return route.split('?')[0] === '/login';
}

function slugify(route) {
  const slug = route
    .replace(/^\\//, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return slug || 'root';
}

const task = await taskSpace(${JSON.stringify(spaceName)});
try {
  const page = task.page('p1');

  async function fetchAuthMe() {
    const res = await page.fetch('/api/auth/me', { method: 'GET' });
    if (!res.ok) {
      throw new Error('读取登录状态失败 HTTP ' + res.status + '：' + res.body.slice(0, 200));
    }
    const payload = JSON.parse(res.body);
    return Boolean(payload && payload.authenticated === true);
  }

  async function readDomState() {
    return page.evaluate(() => ({
      path: location.pathname,
      href: location.pathname + location.search,
      h1: document.querySelector('h1')?.textContent?.trim() || '',
      hasLoginForm: Boolean(document.querySelector('input[name=username]')),
      hasPasswordInput: Boolean(document.querySelector('input[name=password]')),
      hasMain: Boolean(document.querySelector('main')),
    }));
  }

  async function readLoginErrorState() {
    return page.evaluate(() => ({
      path: location.pathname,
      error:
        document.querySelector('#login-error')?.textContent?.trim() ||
        document.querySelector('#username-error')?.textContent?.trim() ||
        document.querySelector('#password-error')?.textContent?.trim() ||
        '',
    }));
  }

  async function waitForSpaSettled(contextLabel) {
    try {
      await page.waitForFunction(
        () => {
          const hasLoginForm =
            location.pathname === '/login' &&
            Boolean(
              document.querySelector('input[name=username]') &&
                document.querySelector('input[name=password]'),
            );
          const h1 = document.querySelector('h1')?.textContent?.trim() || '';
          const hasRealContent =
            location.pathname !== '/login' &&
            Boolean(document.querySelector('main')) &&
            Boolean(h1) &&
            h1 !== '正在打开…';
          return hasLoginForm || hasRealContent;
        },
        undefined,
        { timeout: 20_000 },
      );
    } catch (cause) {
      const state = await readDomState();
      throw new Error(contextLabel + ' 等待页面就绪超时：' + JSON.stringify(state) + '：' + cause.message);
    }
  }

  async function captureRouteShot(route, viewport, loginMode) {
    const expectedPath = routePath(route);
    const targetUrl = base + route;
    const currentUrl = await page.url();
    if (currentUrl === targetUrl && route.includes('#')) {
      await page.reload({ waitUntil: 'domcontentloaded' });
    } else {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
    }

    await waitForSpaSettled('route=' + route);
    await page.waitForTimeout(waitMs);
    const state = await readDomState();

    if (loginMode) {
      if (state.path !== '/login' || !state.hasLoginForm || !state.hasPasswordInput || !state.h1) {
        throw new Error(
          '登录页截图前校验失败（route=' + route + '）：' + JSON.stringify(state),
        );
      }
    } else {
      if (state.path === '/login' || state.hasLoginForm) {
        throw new Error(
          '路由被重定向回登录页，拒绝保存截图（route=' +
            route +
            ' -> url=' +
            state.href +
            '）：' +
            JSON.stringify(state),
        );
      }
      if (expectedPath !== '/' && state.path !== expectedPath) {
        throw new Error(
          '路由落地路径与预期不符，拒绝保存截图（route=' +
            route +
            ', expected=' +
            expectedPath +
            ', actual=' +
            state.path +
            '）：' +
            JSON.stringify(state),
        );
      }
      if (!state.h1 || state.h1 === '正在打开…') {
        throw new Error(
          '页面缺少有效 h1 或停留在跳转占位页，拒绝保存截图（route=' +
            route +
            '）：' +
            JSON.stringify(state),
        );
      }
    }

    if (fullPage) {
      const rawH = await page.evaluate(() => {
        const main = document.getElementById('main-content');
        return Math.max(
          document.documentElement.scrollHeight,
          document.body.scrollHeight,
          main ? main.scrollHeight + Math.round(main.getBoundingClientRect().top) : 0,
          window.innerHeight,
        );
      });
      const h = Math.min(Math.max(rawH | 0, viewport.height), 16000);
      await page.cdp('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: h,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await page.waitForTimeout(150);
      const path = outDir + '/' + slugify(route) + '-' + viewport.width + 'x' + h + '-full.png';
      await page.screenshot({ path });
      shots.push({ path, route, url: state.href, h1: state.h1 });
      await page.cdp('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
    } else {
      const path =
        outDir + '/' + slugify(route) + '-' + viewport.width + 'x' + viewport.height + '.png';
      await page.screenshot({ path });
      shots.push({ path, route, url: state.href, h1: state.h1 });
    }
  }

  async function captureRoutesForViewports(group, loginMode) {
    for (const viewport of viewports) {
      await page.cdp('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      for (const route of group) {
        await captureRouteShot(route, viewport, loginMode);
      }
    }
  }

  const loginRoutes = routes.filter(isLoginRoute);
  const authedRoutes = routes.filter((route) => !isLoginRoute(route));

  if (loginRoutes.length > 0) {
    await page.goto(base + '/login', { waitUntil: 'domcontentloaded' });
    await waitForSpaSettled('/login 预检');
    if (await fetchAuthMe()) {
      if (reuseBaseUrl) {
        throw new Error(
          '--base-url 复用模式下检测到已有登录会话，为避免退出正在运行的服务会话，不会自动登出；请改用隔离模式（不传 --base-url）截取 /login。',
        );
      }
      const logoutRes = await page.fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      if (!logoutRes.ok) {
        throw new Error(
          '登出已有会话失败 HTTP ' + logoutRes.status + '：' + logoutRes.body.slice(0, 200),
        );
      }
      if (await fetchAuthMe()) {
        throw new Error('调用 /api/auth/logout 后 /api/auth/me 仍返回 authenticated === true');
      }
      const currentUrl = await page.url();
      if (currentUrl === base + '/login') {
        await page.reload({ waitUntil: 'domcontentloaded' });
      } else {
        await page.goto(base + '/login', { waitUntil: 'domcontentloaded' });
      }
      await waitForSpaSettled('登出后回到 /login');
    }

    await captureRoutesForViewports(loginRoutes, true);
  }

  if (authedRoutes.length > 0) {
    const loginTarget = authedRoutes.find((route) => routePath(route) !== '/') ?? '/agents';
    await page.goto(base + '/login?returnTo=' + encodeURIComponent(loginTarget), {
      waitUntil: 'domcontentloaded',
    });
    await waitForSpaSettled('业务登录入口');
    if (!(await fetchAuthMe())) {
      await page.waitForFunction(
        () =>
          Boolean(
            document.querySelector('input[name=username]') &&
              document.querySelector('input[name=password]') &&
              document.querySelector('form button[type=submit]'),
          ),
        undefined,
        { timeout: 20_000 },
      );
      await page.fill('input[name=username]', adminUser);
      await page.fill('input[name=password]', adminPassword);
      await page.click('form button[type=submit]');
      try {
        await page.waitForFunction(
          () =>
            location.pathname !== '/login' ||
            Boolean(
              document.querySelector('#login-error')?.textContent?.trim() ||
                document.querySelector('#username-error')?.textContent?.trim() ||
                document.querySelector('#password-error')?.textContent?.trim(),
            ),
          undefined,
          { timeout: 20_000 },
        );
      } catch (cause) {
        const state = await readLoginErrorState();
        throw new Error(
          '登录失败（' + state.path + '）：' + (state.error || '等待跳转超时：' + cause.message),
        );
      }
      const loginState = await readLoginErrorState();
      if (loginState.error || loginState.path === '/login') {
        throw new Error('登录失败（' + loginState.path + '）：' + (loginState.error || '仍在登录页'));
      }
      if (!(await fetchAuthMe())) {
        throw new Error('登录后校验 /api/auth/me 失败：authenticated !== true');
      }
    }

    if (seed === 'minimal') {
      const headers = { 'content-type': 'application/json' };
      const list = await page.fetch('/api/agents', { method: 'GET' });
      if (list.status === 401) {
        throw new Error('最小种子失败：GET /api/agents 返回 HTTP 401');
      }
      try {
        if (!list.ok) {
          warnings.push('读取专家列表失败 HTTP ' + list.status + '：' + list.body.slice(0, 200));
        } else {
          const existing = JSON.parse(list.body);
          const agents = Array.isArray(existing.items) ? [...existing.items] : [];
          let cursor = existing.nextCursor ?? null;
          while (cursor !== null) {
            const next = await page.fetch('/api/agents?cursor=' + encodeURIComponent(cursor), {
              method: 'GET',
            });
            if (next.status === 401) {
              throw new Error('最小种子失败：分页读取 /api/agents 返回 HTTP 401');
            }
            if (!next.ok) break;
            const nextPage = JSON.parse(next.body);
            agents.push(...nextPage.items);
            cursor = nextPage.nextCursor ?? null;
          }
          if (agents.filter((agent) => !agent.isDefault).length === 0) {
            const createAgent = (body) =>
              page.fetch('/api/agents', { method: 'POST', headers, body: JSON.stringify(body) });
            const created = [];
            for (const body of [
              { slug: 'visual-frontend', name: '视觉样例·前端', role: '前端工程师' },
              { slug: 'visual-analyst', name: '视觉样例·分析', role: '数据分析师' },
            ]) {
              const res = await createAgent(body);
              if (res.ok) created.push(JSON.parse(res.body));
              else warnings.push('创建 agent 失败 HTTP ' + res.status + '：' + res.body.slice(0, 200));
            }
            const channelRes = await page.fetch('/api/channels', {
              method: 'POST',
              headers,
              body: JSON.stringify({ name: '视觉抽查频道', description: 'visual-check 最小种子' }),
            });
            if (channelRes.ok) {
              const channel = JSON.parse(channelRes.body);
              for (const agent of created) {
                const bindRes = await page.fetch('/api/channels/' + channel.id + '/agents', {
                  method: 'POST',
                  headers,
                  body: JSON.stringify({ agentId: agent.id }),
                });
                if (!bindRes.ok) {
                  warnings.push('绑定频道成员失败 HTTP ' + bindRes.status);
                }
              }
            } else {
              warnings.push('创建频道失败 HTTP ' + channelRes.status + '：' + channelRes.body.slice(0, 200));
            }
          }
        }
      } catch (cause) {
        if (cause instanceof Error && cause.message.includes('HTTP 401')) throw cause;
        warnings.push('最小种子失败：' + cause.message);
      }
    }

    await captureRoutesForViewports(authedRoutes, false);
  }

  console.log('SHOTS_JSON=' + JSON.stringify(shots));
  if (warnings.length > 0) console.log('SEED_WARNINGS=' + JSON.stringify(warnings));
} finally {
  try {
    await task.finish({ keep: [] });
  } catch (cause) {
    console.error('关闭浏览器任务空间失败：' + cause.message);
  }
}
`;
}

async function captureShots({
  baseUrl,
  routes,
  viewports,
  waitMs,
  fullPage,
  outDir,
  env,
  seed,
  reuseBaseUrl,
}) {
  mkdirSync(outDir, { recursive: true });
  const program = buildBrowserProgram({
    baseUrl,
    routes,
    viewports,
    waitMs,
    fullPage,
    outDir,
    env,
    seed,
    reuseBaseUrl,
    spaceName: `visual-${Date.now()}`,
  });
  let run;
  try {
    run = await runForeground('ego-browser', ['nodejs'], { input: program, timeoutMs: 300_000 });
  } catch (cause) {
    fail(`无法运行 ego-browser：${cause.message}`);
  }
  if (run.timedOut) fail('截图超时（300s），已终止 ego-browser。');
  const stdout = run.stdout;
  const stderr = run.stderr;
  // ego-browser 会把脚本输出写到 stderr，两路都解析。
  const output = `${stdout}\n${stderr}`;
  const shotsLine = /^SHOTS_JSON=(.+)$/m.exec(output);
  if (run.status !== 0 || !shotsLine) {
    fail(
      `截图失败（ego-browser exit ${run.status}）。\n--- stdout ---\n${stdout.slice(-4000)}\n--- stderr ---\n${stderr.slice(-4000)}`,
    );
  }
  const warningsLine = /^SEED_WARNINGS=(.+)$/m.exec(output);
  if (warningsLine) {
    for (const warning of JSON.parse(warningsLine[1])) {
      console.error(`[visual-shots] 种子警告：${warning}`);
    }
  }
  const shots = JSON.parse(shotsLine[1]);
  const missing = shots.filter((shot) => !shot?.path || !existsSync(shot.path));
  if (missing.length > 0) {
    fail(`截图文件未生成：${missing.map((shot) => shot?.path ?? '(missing path)').join(', ')}`);
  }
  return shots;
}

let activeOpts = null;
let activeState = null;
let activeChild = null;
let cleanedUp = false;

function killProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch (cause) {
      if (cause.code !== 'ESRCH') {
        console.error(`[visual-shots] 终止进程组 ${pid} 失败：${cause.message}`);
      }
    }
  }
}

function runForeground(command, args, { cwd, env, input, timeoutMs }) {
  return new Promise((resolvePromise, rejectPromise) => {
    // detached 建独立进程组，中断/超时才能连同孙进程一起终止；stdio 仍走管道。
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    activeChild = child;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killProcessGroup(child.pid, 'SIGKILL');
        }, timeoutMs)
      : null;
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdin.on('error', () => {
      // 子进程提前退出时写入 stdin 会 EPIPE，结果由 close 处理。
    });
    child.stdin.end(input ?? '');
    child.on('error', (cause) => {
      if (timer) clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      rejectPromise(cause);
    });
    child.on('close', (status, signal) => {
      if (timer) clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      resolvePromise({ status, signal, stdout, stderr, timedOut });
    });
  });
}

function stopActiveChild() {
  if (activeChild) killProcessGroup(activeChild.pid, 'SIGTERM');
}

function cleanupAll() {
  if (cleanedUp || !activeOpts || !activeState || activeOpts.keep) return;
  cleanedUp = true;
  stopServices(activeState.services);
  stopRedis(activeState);
  if (activeState.dbName) dropDatabase(activeState);
}

function printKeepHint(state) {
  if (!state.dbName && !state.redisId) return;
  console.log('\n[visual-shots] --keep 已保留环境：');
  for (const service of state.services) {
    console.log(`  ${service.label}: pid ${service.child.pid}, 日志 ${service.log}`);
    console.log(`  手动停止 ${service.label}：kill -- -${service.child.pid}`);
  }
  if (state.redisId) {
    console.log(`  独享 Redis：${state.redisUrl ?? '尚未就绪'}，容器 ID ${state.redisId}`);
    console.log(`  手动删除 Redis：docker rm -f ${state.redisId}`);
  }
  if (state.dbName) {
    console.log(`  临时库：${state.dbName}`);
    console.log(
      `  docker compose exec -T postgres psql -U ${state.dbUser} -d postgres -c 'DROP DATABASE IF EXISTS "${state.dbName}"'`,
    );
  }
}

process.on('SIGINT', () => {
  stopActiveChild();
  cleanupAll();
  if (activeOpts?.keep) printKeepHint(activeState);
  process.exit(130);
});
process.on('SIGTERM', () => {
  stopActiveChild();
  cleanupAll();
  if (activeOpts?.keep) printKeepHint(activeState);
  process.exit(143);
});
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
    await run(opts, env, state);
  } finally {
    if (opts.keep) printKeepHint(state);
    else cleanupAll();
  }
}

async function run(opts, env, state) {
  if (!opts.baseUrl) {
    if (API_PORT === WEB_PORT) {
      fail(`VISUAL_API_PORT 与 VISUAL_WEB_PORT 不能相同（都是 ${API_PORT}）。`);
    }
    for (const port of [API_PORT, WEB_PORT]) {
      if (isPortListening(port)) {
        fail(
          `端口 ${port} 已被占用；先停掉现有栈，或用 VISUAL_API_PORT/VISUAL_WEB_PORT 换端口，或改用 --base-url <url> 复用已有栈。` +
            '（不会杀别人的进程）',
        );
      }
    }

    if (!env.DATABASE_URL) fail('.env 缺少 DATABASE_URL');
    const baseDbUrl = new URL(env.DATABASE_URL);
    state.dbUser = decodeURIComponent(baseDbUrl.username);
    await startRedis(state);
    const dbName = `pace_visual_${opts.timestamp.replace(/-/g, '')}_${randomBytes(3).toString('hex')}`;
    if (!/^[a-z0-9_]+$/.test(dbName)) fail(`生成的库名不合法：${dbName}`);

    const create = runPsql([
      '-U',
      state.dbUser,
      '-d',
      'postgres',
      '-c',
      `CREATE DATABASE "${dbName}"`,
    ]);
    if (create.status !== 0) {
      fail(
        `创建临时库失败：${dbName}\n${create.stderr?.trim() || create.stdout?.trim()}` +
          '\n确认 PostgreSQL 在运行：bun run infra:up 或 docker compose ps',
      );
    }
    state.dbName = dbName;

    const tempUrl = new URL(baseDbUrl);
    tempUrl.pathname = `/${state.dbName}`;
    const migrate = spawnSync('bun', ['run', '--filter', '@agentport/db', 'migrate'], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: tempUrl.toString() },
      encoding: 'utf8',
    });
    if (migrate.status !== 0) {
      fail(
        `迁移临时库失败：\n${(migrate.stdout || '').slice(-3000)}\n${(migrate.stderr || '').slice(-3000)}` +
          '\n首次运行先构建依赖：bun run --filter @agentport/shared --filter @agentport/db --filter @agentport/core build',
      );
    }

    mkdirSync(LOG_DIR, { recursive: true });
    const apiLog = join(LOG_DIR, 'api.log');
    const webLog = join(LOG_DIR, 'web.log');
    const apiChild = spawnDetached(
      'bun',
      ['run', '--filter', '@agentport/api', 'dev'],
      ROOT,
      apiLog,
      {
        ...process.env,
        DATABASE_URL: tempUrl.toString(),
        REDIS_URL: state.redisUrl,
        PORT: String(API_PORT),
        SELF_URL: `http://127.0.0.1:${API_PORT}`,
        CORS_ORIGINS: `http://localhost:${WEB_PORT}`,
      },
    );
    const webChild = spawnDetached(
      'bun',
      ['run', 'vite', '--port', String(WEB_PORT), '--host', '127.0.0.1'],
      join(ROOT, 'packages/web'),
      webLog,
      { ...process.env, VITE_API_TARGET: `http://localhost:${API_PORT}` },
    );
    state.services = [
      { label: 'api', child: apiChild, log: apiLog, port: API_PORT },
      { label: 'web', child: webChild, log: webLog, port: WEB_PORT },
    ];
    await waitForHealthy(state.services);
  }

  const baseUrl = opts.baseUrl ?? `http://localhost:${WEB_PORT}`;

  if (opts.seed === 'dev-data') {
    const devDataEnv = {
      ...process.env,
      E2E_APP_URL: baseUrl,
      E2E_ADMIN_USER: env.ADMIN_USER,
      E2E_ADMIN_PASSWORD: env.ADMIN_PASSWORD,
    };
    if (state.dbName) {
      const url = new URL(env.DATABASE_URL);
      url.pathname = `/${state.dbName}`;
      devDataEnv.DATABASE_URL = url.toString();
    }
    if (state.redisUrl) devDataEnv.REDIS_URL = state.redisUrl;
    let devData;
    try {
      devData = await runForeground('bun', ['run', 'dev:data'], {
        cwd: ROOT,
        env: devDataEnv,
        timeoutMs: 600_000,
      });
    } catch (cause) {
      devData = { status: -1, stdout: '', stderr: cause.message };
    }
    if (devData.status !== 0) {
      console.error(
        '[visual-shots] dev:data 失败，继续截图（数据可能不完整）：\n' +
          `${(devData.stdout || '').slice(-1500)}\n${(devData.stderr || '').slice(-1500)}`,
      );
    }
  }

  const shots = await captureShots({
    baseUrl,
    routes: opts.routes,
    viewports: opts.parsedViewports,
    waitMs: opts.waitMs,
    fullPage: opts.fullPage,
    outDir: opts.outDir,
    env,
    seed: opts.seed,
    reuseBaseUrl: Boolean(opts.baseUrl),
  });

  console.log(`[visual-shots] ${shots.length} 张截图：${opts.outDir}`);
  for (const shot of shots) {
    console.log(
      `  ${shot.path}  [route=${shot.route} -> url=${shot.url}, h1=${JSON.stringify(shot.h1)}]`,
    );
  }

  if (opts.open) {
    if (process.platform === 'darwin') {
      const opened = spawnSync(
        'open',
        shots.map((shot) => shot.path),
        { encoding: 'utf8' },
      );
      if (opened.status !== 0)
        console.error(`[visual-shots] 打开截图失败：${opened.stderr?.trim()}`);
    } else {
      console.log('[visual-shots] 非 macOS，未自动打开；请手动查看上面的路径。');
    }
  }
}

function stopServices(services) {
  for (const service of services) {
    if (service.child) killProcessGroup(service.child.pid, 'SIGTERM');
  }
  const waitUntil = Date.now() + 2000;
  while (Date.now() < waitUntil && services.some((service) => isPortListening(service.port))) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  for (const service of services) {
    if (service.child && isPortListening(service.port)) {
      killProcessGroup(service.child.pid, 'SIGKILL');
    }
  }
  for (const service of services) {
    if (isPortListening(service.port)) {
      console.warn(
        `[visual-shots] 端口 ${service.port} 仍被占用，但不是本工具启动的进程，未终止；请手动检查。`,
      );
    }
  }
}

function dropDatabase(state) {
  const result = runPsql([
    '-U',
    state.dbUser,
    '-d',
    'postgres',
    '-c',
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${state.dbName}' AND pid <> pg_backend_pid()`,
    '-c',
    `DROP DATABASE IF EXISTS "${state.dbName}"`,
  ]);
  if (result.status !== 0) {
    console.error(
      `[visual-shots] 临时库清理失败：${state.dbName}\n${result.stderr?.trim() || result.stdout?.trim()}` +
        `\n手动执行：docker compose exec -T postgres psql -U ${state.dbUser} -d postgres -c 'DROP DATABASE IF EXISTS "${state.dbName}"'`,
    );
    process.exitCode = 1;
  } else {
    console.log(`[visual-shots] 已删除临时库 ${state.dbName}`);
  }
}

main().catch((cause) => {
  if (cause instanceof Error && !String(cause.message).startsWith('[visual-shots]')) {
    console.error(`[visual-shots] ${cause.message}`);
  }
  process.exitCode = 1;
});
