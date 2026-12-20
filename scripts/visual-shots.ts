#!/usr/bin/env bun
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { type IsolatedDatabase, type IsolatedRedis, stopRedisContainer } from './e2e-infra.js';
import { httpOk, pollUntil, REPO, startIsolatedInfra } from './stack.js';
import { loadTestEnv } from './test-env.js';

interface Viewport {
  width: number;
  height: number;
}

type ParsedOpts =
  | { help: true }
  | {
      help: false;
      routes: string[];
      parsedViewports: Viewport[];
      outDir: string;
      seed: 'none' | 'minimal';
      baseUrl: string | null;
      waitMs: number;
      open: boolean;
      fullPage: boolean;
      keep: boolean;
    };

interface SpawnedSvc {
  label: string;
  log: string;
  port: number;
  child: Bun.Subprocess<'ignore', number, number>;
}

interface BrowserProgramConfig {
  baseUrl: string;
  routes: string[];
  viewports: Viewport[];
  waitMs: number;
  fullPage: boolean;
  outDir: string;
  adminUser: string;
  adminPassword: string;
  seed: 'none' | 'minimal';
  reuseBaseUrl: boolean;
  spaceName: string;
}

interface Shot {
  path?: string;
  route?: string;
  url?: string;
  h1?: string;
}

const LOG_DIR = join(REPO, '.visual', 'logs');
const API_PORT = Number(process.env.VISUAL_API_PORT) || 3000;
const WEB_PORT = Number(process.env.VISUAL_WEB_PORT) || 5173;
const USAGE = `用法: bun scripts/visual-shots.ts --route <path> [options]
  --route <path> (可重复) | --viewports <WxH,...> (默认 1440x900,1200x900) | --out <dir>
  --seed none|minimal (默认 minimal) | --base-url <url> | --wait-ms <n> (默认 1200)
  --open / --no-open | --full / --full-page | --keep | -h, --help`;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
function fail(msg: string): never {
  console.error(`[visual-shots] ${msg}`);
  process.exitCode = 1;
  throw new Error(`[visual-shots] ${msg}`);
}

function parseOpts(argv: readonly string[]): ParsedOpts {
  const routes: string[] = [];
  let vps = ['1440x900', '1200x900'];
  let out: string | null = null;
  let seed = 'minimal';
  let baseUrl: string | null = null;
  let waitMs = 1200;
  let [open, fullPage, keep, help] = [true, false, false, false];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a === '-h' || a === '--help') help = true;
    else if (a === '--open' || a === '--no-open') open = a === '--open';
    else if (a === '--full' || a === '--full-page') fullPage = true;
    else if (a === '--keep') keep = true;
    else {
      const eq = a.indexOf('=');
      const [k, v] = eq === -1 ? [a, argv[++i]] : [a.slice(0, eq), a.slice(eq + 1)];
      if (v === undefined) fail(`${k} 缺少取值`);
      if (k === '--route') routes.push(v);
      else if (k === '--viewports')
        vps = v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      else if (k === '--out') out = v;
      else if (k === '--seed') seed = v;
      else if (k === '--base-url') baseUrl = v.replace(/\/$/, '');
      else if (k === '--wait-ms') waitMs = Number(v);
      else fail(`未知参数 ${a}，用 --help 查看用法`);
    }
  }
  if (help) return { help: true };
  if (!routes.length) fail('至少需要一个 --route <path>');
  for (const r of routes) if (!r.startsWith('/')) fail(`--route 必须以 / 开头：${r}`);
  if (seed !== 'none' && seed !== 'minimal') fail(`--seed 只支持 none | minimal：${seed}`);
  if (!Number.isFinite(waitMs) || waitMs < 0) fail('--wait-ms 需要非负数字');
  const parsedViewports = vps.map((it) => {
    const m = /^(\d+)x(\d+)$/.exec(it);
    if (!m || Number(m[1]) <= 0 || Number(m[2]) <= 0) fail(`--viewports 项格式应为 WxH：${it}`);
    return { width: Number(m[1]), height: Number(m[2]) };
  });
  if (!parsedViewports.length) fail('--viewports 至少需要一个 WxH');
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const outDir = resolve(process.cwd(), out ?? join('.visual', ts));
  return { routes, parsedViewports, outDir, seed, baseUrl, waitMs, open, fullPage, keep, help: false };
}

const isListening = (p: number) => {
  const r = Bun.spawnSync(['lsof', `-tiTCP:${p}`, '-sTCP:LISTEN']);
  return r.exitCode === 0 && r.stdout.toString('utf8').trim().length > 0;
};
const tail = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').slice(-25).join('\n') : '');
function spawnSvc(
  label: string,
  port: number,
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): SpawnedSvc {
  const log = join(LOG_DIR, `${label}.log`);
  mkdirSync(dirname(log), { recursive: true });
  const fd = openSync(log, 'a');
  try {
    const child = Bun.spawn([cmd, ...args], { cwd, env, detached: true, stdin: 'ignore', stdout: fd, stderr: fd });
    child.unref();
    return { label, log, port, child };
  } finally {
    closeSync(fd);
  }
}
function killGroup(pid: number, sig: NodeJS.Signals) {
  for (const t of [-pid, pid]) {
    try {
      return process.kill(t, sig);
    } catch (e) {
      const code = e && typeof e === 'object' && 'code' in e ? e.code : undefined;
      if (t === pid && code !== 'ESRCH') console.error(`[visual-shots] 终止进程组 ${pid} 失败：${errMsg(e)}`);
    }
  }
}

const buildBrowserProgram = (
  cfg: BrowserProgramConfig,
) => `const cfg=${JSON.stringify(cfg)},warnings=[],shots=[],H={'content-type':'application/json'};
const routePath=r=>r.split(/[?#]/)[0],isLogin=r=>r.split('?')[0]==='/login',slugify=r=>r.replace(/^\\//,'').replace(/[^a-zA-Z0-9]+/g,'-').replace(/^-+|-+$/g,'').toLowerCase()||'root';
const task=await taskSpace(cfg.spaceName);
try{
  const page=task.page('p1'),setVp=(w,h)=>page.cdp('Emulation.setDeviceMetricsOverride',{width:w,height:h,deviceScaleFactor:1,mobile:false});
  const authMe=async()=>{const r=await page.fetch('/api/auth/me',{method:'GET'});if(!r.ok)throw new Error('读取登录状态失败 HTTP '+r.status+'：'+r.body.slice(0,200));return JSON.parse(r.body)?.authenticated===true;};
  const domState=()=>page.evaluate(()=>({path:location.pathname,href:location.pathname+location.search,h1:document.querySelector('h1')?.textContent?.trim()||'',hasLoginForm:Boolean(document.querySelector('input[name=username]')),hasPasswordInput:Boolean(document.querySelector('input[name=password]')),error:['#login-error','#username-error','#password-error'].map(s=>document.querySelector(s)?.textContent?.trim()).find(Boolean)||''}));
  const waitSettled=async l=>{try{await page.waitForFunction(()=>{const li=location.pathname==='/login'&&Boolean(document.querySelector('input[name=username]')&&document.querySelector('input[name=password]'));const h1=document.querySelector('h1')?.textContent?.trim()||'';return li||(location.pathname!=='/login'&&Boolean(document.querySelector('main'))&&Boolean(h1)&&h1!=='正在打开…');},undefined,{timeout:20_000});}catch(e){throw new Error(l+' 等待页面就绪超时：'+JSON.stringify(await domState())+'：'+e.message);}};
  const captureGroup=async(group,loginMode)=>{for(const vp of cfg.viewports){await setVp(vp.width,vp.height);for(const route of group){const url=cfg.baseUrl+route;if((await page.url())===url&&route.includes('#'))await page.reload({waitUntil:'domcontentloaded'});else await page.goto(url,{waitUntil:'domcontentloaded'});await waitSettled('route='+route);await page.waitForTimeout(cfg.waitMs);const st=await domState();if(loginMode){if(st.path!=='/login'||!st.hasLoginForm||!st.hasPasswordInput||!st.h1)throw new Error('登录页校验失败：'+JSON.stringify(st));}else{const exp=routePath(route);if(st.path==='/login'||st.hasLoginForm)throw new Error('路由重定向回登录页：'+route+' -> '+st.href);if(exp!=='/'&&st.path!==exp)throw new Error('路由路径不符：expected='+exp+' actual='+st.path);if(!st.h1||st.h1==='正在打开…')throw new Error('页面缺少有效 h1：'+JSON.stringify(st));}let h=vp.height,suffix='.png';if(cfg.fullPage){const rawH=await page.evaluate(()=>{const m=document.getElementById('main-content');return Math.max(document.documentElement.scrollHeight,document.body.scrollHeight,m?m.scrollHeight+Math.round(m.getBoundingClientRect().top):0,window.innerHeight);});h=Math.min(Math.max(rawH|0,vp.height),16000);suffix='-full.png';await setVp(vp.width,h);await page.waitForTimeout(150);}const path=cfg.outDir+'/'+slugify(route)+'-'+vp.width+'x'+h+suffix;await page.evaluate(()=>{for(const el of document.querySelectorAll('style[wxt-shadow-root-document-styles]'))if(el.sheet)el.sheet.disabled=true;});await page.screenshot({path});shots.push({path,route,url:st.href,h1:st.h1});if(cfg.fullPage)await setVp(vp.width,vp.height);}}};
  const loginRoutes=cfg.routes.filter(isLogin),authedRoutes=cfg.routes.filter(r=>!isLogin(r));
  if(loginRoutes.length){await page.goto(cfg.baseUrl+'/login',{waitUntil:'domcontentloaded'});await waitSettled('/login 预检');if(await authMe()){if(cfg.reuseBaseUrl)throw new Error('--base-url 复用模式下检测到已有登录会话，请改用隔离模式截取 /login。');const lo=await page.fetch('/api/auth/logout',{method:'POST',headers:H});if(!lo.ok||(await authMe()))throw new Error('登出已有会话失败');await((await page.url())===cfg.baseUrl+'/login'?page.reload({waitUntil:'domcontentloaded'}):page.goto(cfg.baseUrl+'/login',{waitUntil:'domcontentloaded'}));await waitSettled('登出后回到 /login');}await captureGroup(loginRoutes,true);}
  if(authedRoutes.length){
    const target=authedRoutes.find(r=>routePath(r)!=='/')??'/agents';
    await page.goto(cfg.baseUrl+'/login?returnTo='+encodeURIComponent(target),{waitUntil:'domcontentloaded'});await waitSettled('业务登录入口');
    if(!(await authMe())){await page.waitForFunction(()=>Boolean(document.querySelector('input[name=username]')&&document.querySelector('input[name=password]')&&document.querySelector('form button[type=submit]')),undefined,{timeout:20_000});await page.fill('input[name=username]',cfg.adminUser);await page.fill('input[name=password]',cfg.adminPassword);await page.click('form button[type=submit]');await page.waitForFunction(()=>location.pathname!=='/login'||Boolean(document.querySelector('#login-error')?.textContent?.trim()||document.querySelector('#username-error')?.textContent?.trim()||document.querySelector('#password-error')?.textContent?.trim()),undefined,{timeout:20_000}).catch(async e=>{const st=await domState();throw new Error('登录失败（'+st.path+'）：'+(st.error||e.message));});const st=await domState();if(st.error||st.path==='/login'||!(await authMe()))throw new Error('登录失败（'+st.path+'）：'+(st.error||'未通过 /api/auth/me'));}
    if(cfg.seed==='minimal'){const agents=[];let cursor=null;try{do{const r=await page.fetch(cursor?'/api/agents?cursor='+encodeURIComponent(cursor):'/api/agents',{method:'GET'});if(r.status===401)throw new Error('最小种子失败：GET /api/agents 返回 HTTP 401');if(!r.ok){warnings.push('读取专家列表失败 HTTP '+r.status);break;}const p=JSON.parse(r.body);if(Array.isArray(p.items))agents.push(...p.items);cursor=p.nextCursor??null;}while(cursor!==null);if(!agents.some(a=>!a.isDefault)){const created=[];for(const body of[{slug:'visual-frontend',name:'视觉样例·前端',role:'前端工程师'},{slug:'visual-analyst',name:'视觉样例·分析',role:'数据分析师'}]){const r=await page.fetch('/api/agents',{method:'POST',headers:H,body:JSON.stringify(body)});if(r.ok)created.push(JSON.parse(r.body));else warnings.push('创建 agent 失败 HTTP '+r.status);}const chRes=await page.fetch('/api/channels',{method:'POST',headers:H,body:JSON.stringify({name:'视觉抽查频道',description:'visual-check 最小种子'})});if(chRes.ok){const ch=JSON.parse(chRes.body);for(const ag of created){const b=await page.fetch('/api/channels/'+ch.id+'/agents',{method:'POST',headers:H,body:JSON.stringify({agentId:ag.id})});if(!b.ok)warnings.push('绑定频道成员失败 HTTP '+b.status);}}else warnings.push('创建频道失败 HTTP '+chRes.status);}}catch(e){if(e instanceof Error&&e.message.includes('HTTP 401'))throw e;warnings.push('最小种子失败：'+e.message);}}
    await captureGroup(authedRoutes,false);
  }
  console.log('SHOTS_JSON='+JSON.stringify(shots));if(warnings.length)console.log('SEED_WARNINGS='+JSON.stringify(warnings));
}finally{try{await task.finish({keep:[]});}catch(e){console.error('关闭浏览器任务空间失败：'+e.message);}}`;

const st: {
  opts: Extract<ParsedOpts, { help: false }> | null;
  svcs: SpawnedSvc[];
  db: IsolatedDatabase | null;
  redis: IsolatedRedis | null;
  child: Bun.Subprocess | null;
  done: boolean;
} = { opts: null, svcs: [], db: null, redis: null, child: null, done: false };
async function cleanupAll() {
  if (st.done || !st.opts || st.opts.keep) return;
  st.done = true;
  for (const s of st.svcs) killGroup(s.child.pid, 'SIGTERM');
  for (const end = Date.now() + 2000; Date.now() < end && st.svcs.some((s) => isListening(s.port));) Bun.sleepSync(200);
  for (const s of st.svcs) if (isListening(s.port)) killGroup(s.child.pid, 'SIGKILL');
  const err = (l: string) => (e: unknown) => {
    process.exitCode = 1;
    console.error(`[visual-shots] ${l}清理失败：${errMsg(e)}`);
  };
  await Promise.all([stopRedisContainer(st.redis).catch(err('Redis')), st.db?.close().catch(err('临时库'))]);
}
for (const [sig, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const)
  process.on(sig, () => {
    if (st.child) killGroup(st.child.pid, 'SIGTERM');
    void cleanupAll().finally(() => process.exit(code));
  });

async function main() {
  const o = parseOpts(process.argv.slice(2));
  if (o.help) return console.log(USAGE);
  if (!loadTestEnv(REPO)) fail(`缺少 .env（已检查 ${REPO} 与主 checkout 回落）`);
  const [adminUser, adminPassword] = [process.env.ADMIN_USER, process.env.ADMIN_PASSWORD];
  if (!adminUser || !adminPassword) fail('.env 缺少 ADMIN_USER 或 ADMIN_PASSWORD');
  st.opts = o;
  try {
    if (!o.baseUrl) {
      if (API_PORT === WEB_PORT) fail(`VISUAL_API_PORT 与 VISUAL_WEB_PORT 不能相同（${API_PORT}）`);
      for (const p of [API_PORT, WEB_PORT]) if (isListening(p)) fail(`端口 ${p} 已被占用，请换端口或用 --base-url`);
      if (!process.env.DATABASE_URL) fail('.env 缺少 DATABASE_URL');
      const infra = await startIsolatedInfra('pace_visual', process.env.DATABASE_URL, 0);
      [st.db, st.redis] = [infra.db, infra.redis];
      const a1 = { DATABASE_URL: infra.db.url, REDIS_URL: infra.redis.url, PORT: String(API_PORT) };
      const a2 = { SELF_URL: `http://127.0.0.1:${API_PORT}`, CORS_ORIGINS: `http://localhost:${WEB_PORT}` };
      const aEnv = { ...process.env, ...a1, ...a2 };
      const wEnv = { ...process.env, VITE_API_TARGET: `http://localhost:${API_PORT}` };
      const wArgs = ['--bun', 'vite', '--port', String(WEB_PORT), '--host', '127.0.0.1'];
      st.svcs = [
        spawnSvc('api', API_PORT, 'bun', ['run', '--filter', '@agentport/api', 'dev'], REPO, aEnv),
        spawnSvc('web', WEB_PORT, 'bun', wArgs, join(REPO, 'packages/web'), wEnv),
      ];
      const checkReady = async () => {
        for (const s of st.svcs)
          if (s.child.exitCode !== null || s.child.signalCode !== null)
            fail(`${s.label} 提前退出（${s.child.exitCode ?? s.child.signalCode}），日志 ${s.log}：\n${tail(s.log)}`);
        return (
          (await httpOk(`http://localhost:${WEB_PORT}/`)) &&
          httpOk(`http://localhost:${API_PORT}/api/auth/me`, (c) => c < 500)
        );
      };
      await pollUntil('api & web', 60_000, checkReady).catch((e) =>
        fail(`${errMsg(e)}\napi:\n${tail(st.svcs[0]?.log ?? '')}\nweb:\n${tail(st.svcs[1]?.log ?? '')}`),
      );
    }
    const baseUrl = o.baseUrl ?? `http://localhost:${WEB_PORT}`;
    mkdirSync(o.outDir, { recursive: true });
    const c1 = { baseUrl, routes: o.routes, viewports: o.parsedViewports, waitMs: o.waitMs, fullPage: o.fullPage };
    const c2 = { outDir: o.outDir, adminUser, adminPassword, seed: o.seed, reuseBaseUrl: Boolean(o.baseUrl) };
    const stdin = new TextEncoder().encode(buildBrowserProgram({ ...c1, ...c2, spaceName: `visual-${Date.now()}` }));
    const child = Bun.spawn(['ego-browser', 'nodejs'], { detached: true, stdin, stdout: 'pipe', stderr: 'pipe' });
    st.child = child;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid, 'SIGKILL');
    }, 300_000);
    const res = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    clearTimeout(timer);
    if (st.child === child) st.child = null;
    const [status, stdout, stderr] = res;
    if (timedOut) fail('截图超时（300s），已终止 ego-browser。');
    const out = `${stdout}\n${stderr}`;
    const shotsMatch = /^SHOTS_JSON=(.+)$/m.exec(out);
    if (status !== 0 || !shotsMatch?.[1])
      fail(`截图失败（exit ${status}）：\n${stdout.slice(-4000)}\n${stderr.slice(-4000)}`);
    const warnMatch = /^SEED_WARNINGS=(.+)$/m.exec(out);
    if (warnMatch?.[1])
      for (const w of JSON.parse(warnMatch[1]) as string[]) console.error(`[visual-shots] 种子警告：${w}`);
    const shots = JSON.parse(shotsMatch[1]) as Shot[];
    const missing = shots.filter((s) => !s.path || !existsSync(s.path));
    if (missing.length) fail(`截图文件未生成：${missing.map((s) => s.path ?? '(missing)').join(', ')}`);
    const paths = shots.map((s) => s.path).filter((p): p is string => Boolean(p));
    console.log(`[visual-shots] ${shots.length} 张截图：${o.outDir}`);
    for (const s of shots) console.log(`  ${s.path}  [route=${s.route} -> url=${s.url}, h1=${JSON.stringify(s.h1)}]`);
    if (o.open && process.platform === 'darwin') Bun.spawnSync(['open', ...paths]);
  } finally {
    if (o.keep) console.log(`[visual-shots] --keep 已保留：db=${st.db?.name ?? '-'} redis=${st.redis?.name ?? '-'}`);
    else await cleanupAll();
  }
}

main().catch((e: unknown) => {
  if (!(e instanceof Error && e.message.startsWith('[visual-shots]'))) console.error(`[visual-shots] ${errMsg(e)}`);
  process.exitCode = 1;
});
