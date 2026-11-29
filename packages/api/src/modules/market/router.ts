import { marketContract } from '@agentport/contract/market';
import { fail, isAppError, type ParsedSkill, parseSkillMd, readCappedText } from '@agentport/core';
import { repo } from '@agentport/db';
import {
  type MarketInstallInput,
  type MarketSkill,
  type MarketView,
  skillFileInputSchema,
  slugSchema,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import { LRUCache } from 'lru-cache';
import { auditOk, requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { isPgCode } from '../../http/errors.js';
import { toSkillApi } from '../skills/http.js';

const MARKET_MAX_BYTES = 20 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const PATHS: Record<MarketView, string> = { 'all-time': '/', trending: '/trending', hot: '/hot' };
const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};
const leaderboardCache = new LRUCache<MarketView, MarketSkill[]>({
  max: 10,
  ttl: 10 * 60 * 1000,
  ttlResolution: 0,
  perf: { now: () => Date.now() },
});
const searchCache = new LRUCache<string, MarketSkill[]>({
  max: 200,
  ttl: 5 * 60 * 1000,
  ttlResolution: 0,
  perf: { now: () => Date.now() },
});

async function fetchMarketText(
  url: string,
  options: {
    accept: string;
    timeoutMs: number;
    exceededMessage: string;
    onResponse?: (response: Response) => Promise<void> | void;
  },
): Promise<string> {
  const response = await fetch(url, {
    headers: { 'user-agent': 'agentport-market/1.0', accept: options.accept },
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  await options.onResponse?.(response);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`skills.sh responded ${response.status}`);
  }
  return readCappedText(response, MARKET_MAX_BYTES, 'market', {
    onExceeded: () => fail('INVALID_INPUT', options.exceededMessage),
    checkContentLength: false,
  });
}

function parseInstalls(raw: string): number | null {
  const match = /^([\d.,]+)\s*([kmb])?$/i.exec(raw.trim());
  if (!match?.[1]) return null;
  const value = Number(match[1].replace(/,/g, ''));
  if (!Number.isFinite(value)) return null;
  const s = match[2]?.toLowerCase() ?? '';
  return Math.round(value * (s === 'k' ? 1_000 : s === 'm' ? 1_000_000 : s === 'b' ? 1e9 : 1));
}

const decodeEntities = (input: string) =>
  input.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (raw, body: string) => {
    if (body[0] !== '#') return ENTITIES[body.toLowerCase()] ?? raw;
    const code =
      body[1]?.toLowerCase() === 'x'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
      ? String.fromCodePoint(code)
      : raw;
  });

// shortcut: 绑定 skills.sh 榜单 HTML；站点改版会取不到行，届时改用官方 v1（需 Vercel OIDC）。
async function fetchLeaderboard(view: MarketView): Promise<MarketSkill[]> {
  const cached = leaderboardCache.peek(view, { allowStale: true });
  if (cached && leaderboardCache.getRemainingTTL(view) > 0) return cached;
  try {
    const html = await fetchMarketText(`https://www.skills.sh${PATHS[view]}`, {
      accept: 'text/html',
      timeoutMs: TIMEOUT_MS,
      exceededMessage: '技能市场榜单响应超过大小限制',
    });
    const seen = new Set<string>();
    const rows: MarketSkill[] = [];
    let cur: { owner: string; repo: string; skill: string; name: string; installs: string } | null =
      null;
    const settle = () => {
      if (!cur) return;
      const { owner, repo: r, skill } = cur;
      const [name, installs] = [decodeEntities(cur.name).trim(), parseInstalls(cur.installs)];
      cur = null;
      if (!name || installs === null) return;
      const id = `${owner}/${r}/${skill}`;
      if (!seen.has(id) && rows.length < 50) {
        seen.add(id);
        rows.push({ id, source: `${owner}/${r}`, slug: skill, name, installs });
      }
    };
    await new HTMLRewriter()
      .on('a', {
        element(el) {
          const [, owner, r, skill] =
            /^\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(el.getAttribute('href') ?? '') ?? [];
          if (!owner || !r || !skill) return;
          cur = { owner, repo: r, skill, name: '', installs: '' };
          el.onEndTag(settle);
        },
      })
      .on('a h3', {
        element() {
          if (cur) cur.name = '';
        },
        text(chunk) {
          if (cur) cur.name += chunk.text;
        },
      })
      .on('a span.font-mono.text-sm.text-foreground', {
        element() {
          if (cur) cur.installs = '';
        },
        text(chunk) {
          if (cur) cur.installs += chunk.text;
        },
      })
      .transform(new Response(html))
      .text();
    leaderboardCache.set(view, rows);
    return rows;
  } catch (err) {
    if (cached) return cached;
    fail('UPSTREAM_FAILED', '暂时无法获取技能市场榜单，请稍后重试', {
      cause: err,
      retryable: true,
    });
  }
}

// shortcut: CLI 在用的公开搜索接口；官方 /api/v1 需 Vercel OIDC，上游收紧时再切。
async function searchMarket(q: string): Promise<MarketSkill[]> {
  const cached = searchCache.peek(q, { allowStale: true });
  if (cached !== undefined && searchCache.getRemainingTTL(q) > 0) {
    searchCache.get(q, { noDeleteOnStaleGet: true });
    return cached;
  }
  try {
    const text = await fetchMarketText(
      `https://skills.sh/api/search?q=${encodeURIComponent(q)}&limit=50`,
      {
        accept: 'application/json',
        timeoutMs: TIMEOUT_MS,
        exceededMessage: '技能市场搜索响应超过大小限制',
      },
    );
    const body = JSON.parse(text) as { skills?: unknown };
    if (!Array.isArray(body.skills)) throw new Error('unexpected search response');
    const data = body.skills.flatMap((row): MarketSkill[] => {
      const v = row as Record<string, unknown>;
      const installs = Number(v.installs);
      return typeof v.id === 'string' &&
        typeof v.source === 'string' &&
        typeof v.skillId === 'string' &&
        typeof v.name === 'string' &&
        Number.isFinite(installs) &&
        installs >= 0
        ? [
            {
              id: v.id,
              source: v.source,
              slug: v.skillId,
              name: v.name,
              installs: Math.trunc(installs),
            },
          ]
        : [];
    });
    searchCache.set(q, data);
    return data;
  } catch (err) {
    if (cached) return cached;
    fail('UPSTREAM_FAILED', '暂时无法搜索技能市场，请稍后重试', { cause: err, retryable: true });
  }
}

async function installFromMarket(input: MarketInstallInput): Promise<{
  skill: ParsedSkill;
  files: Array<{ path: string; content: string }>;
  warnings: string[];
}> {
  const [owner, repoName, slug] = input.id.split('/');
  if (!owner || !repoName || !slug) fail('INVALID_INPUT', '市场技能 id 不合法');
  const url = `https://skills.sh/api/download/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/${encodeURIComponent(slug)}`;
  let text: string;
  try {
    text = await fetchMarketText(url, {
      accept: 'application/json',
      timeoutMs: 30_000,
      exceededMessage: '技能快照超过大小限制，无法安装',
      onResponse: async (response) => {
        if (response.status === 404) {
          await response.body?.cancel();
          fail('NOT_FOUND', '该技能在 skills.sh 上没有可用快照，暂不支持安装');
        }
        if (!response.ok) {
          await response.body?.cancel();
          fail('UPSTREAM_FAILED', `技能快照下载失败（${response.status}），请稍后重试`, {
            retryable: true,
          });
        }
      },
    });
  } catch (err) {
    if (isAppError(err)) throw err;
    fail('UPSTREAM_FAILED', '暂时无法下载市场技能，请稍后重试', { cause: err, retryable: true });
  }
  let body: { files?: unknown };
  try {
    body = JSON.parse(text) as { files?: unknown };
  } catch (err) {
    fail('UPSTREAM_FAILED', '技能快照格式不正确，请稍后重试', { cause: err, retryable: true });
  }
  if (!Array.isArray(body.files)) fail('UPSTREAM_FAILED', '技能快照格式不正确，请稍后重试');
  if (!slugSchema.safeParse(slug).success) fail('INVALID_INPUT', `市场技能目录名不合法：${slug}`);

  let skillMd: string | null = null;
  const files: Array<{ path: string; content: string }> = [];
  const warnings: string[] = [];
  let chars = 0;
  for (const raw of body.files) {
    const entry = raw as { path?: unknown; contents?: unknown } | null;
    if (typeof entry?.path !== 'string' || typeof entry.contents !== 'string')
      warnings.push('跳过快照中格式不正确的条目');
    else if (entry.contents.length > 200_000)
      warnings.push(`跳过超过 200000 字符的文件 ${entry.path}`);
    else if (entry.contents.includes('\0')) warnings.push(`跳过非文本文件 ${entry.path}`);
    else if (entry.path === 'SKILL.md') skillMd = entry.contents;
    else if (!skillFileInputSchema.safeParse({ path: entry.path, content: entry.contents }).success)
      warnings.push(`跳过路径不合法的文件 ${entry.path}`);
    else {
      files.push({ path: entry.path, content: entry.contents });
      chars += entry.contents.length;
      if (files.length > 500 || chars > 10 * 1024 * 1024)
        fail('INVALID_INPUT', '技能资源文件过多或过大，无法安装');
    }
  }
  if (skillMd === null) fail('INVALID_INPUT', '市场技能缺少 SKILL.md，无法安装');
  return { skill: parseSkillMd(skillMd, { slug }).skill, files, warnings };
}

const os = implement(marketContract).$context<RequestContext>();
export const marketRouter = os.router({
  list: os.list.handler(async ({ input }) => {
    const { view, q } = input.query;
    return q === undefined
      ? fetchLeaderboard(view ?? 'all-time')
      : q.length < 2
        ? []
        : searchMarket(q);
  }),
  install: os.install.handler(async ({ context, input: { body } }) => {
    if (await repo.skills.getSkillBySourceId(context.db, body.id))
      return fail('CONFLICT', '该技能已安装');
    const installed = await installFromMarket(body);
    try {
      const row = await repo.skills.createSkillWithFiles(
        context.db,
        { ...installed.skill, sourceId: body.id, ownerBusinessId: requireUser(context).businessId },
        installed.files,
      );
      await auditOk(context, 'skill.installed', row.id, { sourceId: body.id });
      return { skill: toSkillApi(row), warnings: installed.warnings };
    } catch (err) {
      if (isPgCode(err, '23505')) {
        if (await repo.skills.getSkillBySourceId(context.db, body.id))
          return fail('CONFLICT', '该技能已安装');
        return fail('CONFLICT', '已有同名技能占用该 slug，请先删除后再安装');
      }
      throw err;
    }
  }),
});
