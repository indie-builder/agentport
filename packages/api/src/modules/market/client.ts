import { fail, isAppError, type ParsedSkill, parseSkillMd, readCappedText } from '@agentport/core';
import {
  type MarketInstallInput,
  type MarketSkill,
  type MarketView,
  skillFileInputSchema,
  slugSchema,
} from '@agentport/shared';
import { LRUCache } from 'lru-cache';

const [UA, CAP, BAD_SNAPSHOT] = ['agentport-market/1.0', 20 * 1024 * 1024, '技能快照格式不正确，请稍后重试'];
const PATHS: Record<MarketView, string> = { 'all-time': '/', trending: '/trending', hot: '/hot' };
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
const lru = <K extends string>(max: number, ttl: number) =>
  new LRUCache<K, MarketSkill[]>({ max, ttl, ttlResolution: 0, perf: { now: () => Date.now() } });
const [lbCache, searchCache] = [lru<MarketView>(10, 600_000), lru<string>(200, 300_000)];
const readText = (res: Response, msg: string) =>
  readCappedText(res, CAP, 'market', { onExceeded: () => fail('INVALID_INPUT', msg), checkContentLength: false });
const decode = (s: string) =>
  s.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (raw, b: string) => {
    if (b[0] !== '#') return ENT[b.toLowerCase()] ?? raw;
    const hex = b[1]?.toLowerCase() === 'x';
    const n = Number.parseInt(b.slice(hex ? 2 : 1), hex ? 16 : 10);
    return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : raw;
  });

function parseInstalls(raw: string): number | null {
  const m = /^([\d.,]+)\s*([kmb])?$/i.exec(raw.trim());
  const v = m?.[1] ? Number(m[1].replace(/,/g, '')) : Number.NaN;
  if (!Number.isFinite(v)) return null;
  const k = m?.[2]?.toLowerCase() ?? '';
  return Math.round(v * (k === 'k' ? 1e3 : k === 'm' ? 1e6 : k === 'b' ? 1e9 : 1));
}

async function cachedFetch<K extends string>(
  cache: LRUCache<K, MarketSkill[]>,
  key: K,
  url: string,
  accept: string,
  exceeded: string,
  failed: string,
  parse: (text: string) => MarketSkill[] | Promise<MarketSkill[]>,
): Promise<MarketSkill[]> {
  const hit = cache.peek(key, { allowStale: true });
  if (hit !== undefined && cache.getRemainingTTL(key) > 0) {
    cache.get(key, { noDeleteOnStaleGet: true });
    return hit;
  }
  try {
    const res = await fetch(url, { headers: { 'user-agent': UA, accept }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      await res.body?.cancel();
      fail('UPSTREAM_FAILED', failed, { retryable: true });
    }
    const data = await parse(await readText(res, exceeded));
    cache.set(key, data);
    return data;
  } catch (err) {
    if (hit) return hit;
    if (isAppError(err)) throw err;
    fail('UPSTREAM_FAILED', failed, { cause: err, retryable: true });
  }
}

// shortcut: 绑定 skills.sh 榜单 HTML；站点改版会取不到行，届时改用官方 v1（需 Vercel OIDC）。
async function parseLeaderboard(html: string): Promise<MarketSkill[]> {
  const [seen, rows] = [new Set<string>(), [] as MarketSkill[]];
  let cur: { owner: string; repo: string; skill: string; name: string; installs: string } | null = null;
  const settle = () => {
    if (!cur) return;
    const [{ owner, repo, skill }, name, installs] = [cur, decode(cur.name).trim(), parseInstalls(cur.installs)];
    cur = null;
    const id = `${owner}/${repo}/${skill}`;
    if (!name || installs === null || seen.has(id) || rows.length >= 50) return;
    seen.add(id);
    rows.push({ id, source: `${owner}/${repo}`, slug: skill, name, installs });
  };
  await new HTMLRewriter()
    .on('a', {
      element(el) {
        const [, owner, repo, skill] = /^\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(el.getAttribute('href') ?? '') ?? [];
        if (!owner || !repo || !skill) return;
        cur = { owner, repo, skill, name: '', installs: '' };
        el.onEndTag(settle);
      },
    })
    .on('a h3', {
      element: () => {
        if (cur) cur.name = '';
      },
      text: (c) => {
        if (cur) cur.name += c.text;
      },
    })
    .on('a span.font-mono.text-sm.text-foreground', {
      element: () => {
        if (cur) cur.installs = '';
      },
      text: (c) => {
        if (cur) cur.installs += c.text;
      },
    })
    .transform(new Response(html))
    .text();
  return rows;
}

export const fetchLeaderboard = (v: MarketView) =>
  cachedFetch(
    lbCache,
    v,
    `https://www.skills.sh${PATHS[v]}`,
    'text/html',
    '技能市场榜单响应超过大小限制',
    '暂时无法获取技能市场榜单，请稍后重试',
    parseLeaderboard,
  );

// shortcut: CLI 在用的公开搜索接口；官方 /api/v1 需 Vercel OIDC，上游收紧时再切。
export const searchMarket = (q: string) =>
  cachedFetch(
    searchCache,
    q,
    `https://skills.sh/api/search?q=${encodeURIComponent(q)}&limit=50`,
    'application/json',
    '技能市场搜索响应超过大小限制',
    '暂时无法搜索技能市场，请稍后重试',
    (text) => {
      const body = JSON.parse(text) as { skills?: unknown };
      if (!Array.isArray(body.skills)) fail('UPSTREAM_FAILED', '暂时无法搜索技能市场，请稍后重试', { retryable: true });
      return body.skills.flatMap((row): MarketSkill[] => {
        const v = row as Record<string, unknown>;
        const n = Number(v.installs);
        const ok =
          typeof v.id === 'string' &&
          typeof v.source === 'string' &&
          typeof v.skillId === 'string' &&
          typeof v.name === 'string' &&
          Number.isFinite(n) &&
          n >= 0;
        return ok
          ? [
              {
                id: v.id as string,
                source: v.source as string,
                slug: v.skillId as string,
                name: v.name as string,
                installs: Math.trunc(n),
              },
            ]
          : [];
      });
    },
  );

export async function installFromMarket(input: MarketInstallInput): Promise<{
  skill: ParsedSkill;
  files: Array<{ path: string; content: string }>;
  warnings: string[];
}> {
  const [owner, repo, slug] = input.id.split('/');
  if (!owner || !repo || !slug) fail('INVALID_INPUT', '市场技能 id 不合法');
  const url = `https://skills.sh/api/download/${[owner, repo, slug].map(encodeURIComponent).join('/')}`;
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': UA },
    signal: AbortSignal.timeout(30_000),
  }).catch((err) => fail('UPSTREAM_FAILED', '暂时无法下载市场技能，请稍后重试', { cause: err, retryable: true }));
  if (res.status === 404) fail('NOT_FOUND', '该技能在 skills.sh 上没有可用快照，暂不支持安装');
  if (!res.ok) fail('UPSTREAM_FAILED', `技能快照下载失败（${res.status}），请稍后重试`, { retryable: true });
  let body: { files?: unknown };
  try {
    body = JSON.parse(await readText(res, '技能快照超过大小限制，无法安装')) as { files?: unknown };
  } catch (err) {
    if (isAppError(err)) throw err;
    fail('UPSTREAM_FAILED', BAD_SNAPSHOT, { cause: err, retryable: true });
  }
  if (!Array.isArray(body.files)) fail('UPSTREAM_FAILED', BAD_SNAPSHOT);
  if (!slugSchema.safeParse(slug).success) fail('INVALID_INPUT', `市场技能目录名不合法：${slug}`);

  let [skillMd, chars] = [null as string | null, 0];
  const [files, warnings] = [[] as Array<{ path: string; content: string }>, [] as string[]];
  for (const raw of body.files) {
    const e = raw as { path?: unknown; contents?: unknown } | null;
    if (typeof e?.path !== 'string' || typeof e.contents !== 'string') warnings.push('跳过快照中格式不正确的条目');
    else if (e.contents.length > 200_000) warnings.push(`跳过超过 200000 字符的文件 ${e.path}`);
    else if (e.contents.includes('\0')) warnings.push(`跳过非文本文件 ${e.path}`);
    else if (e.path === 'SKILL.md') skillMd = e.contents;
    else if (!skillFileInputSchema.safeParse({ path: e.path, content: e.contents }).success)
      warnings.push(`跳过路径不合法的文件 ${e.path}`);
    else {
      files.push({ path: e.path, content: e.contents });
      chars += e.contents.length;
      if (files.length > 500 || chars > 10 * 1024 * 1024) fail('INVALID_INPUT', '技能资源文件过多或过大，无法安装');
    }
  }
  if (skillMd === null) fail('INVALID_INPUT', '市场技能缺少 SKILL.md，无法安装');
  return { skill: parseSkillMd(skillMd, { slug }).skill, files, warnings };
}
