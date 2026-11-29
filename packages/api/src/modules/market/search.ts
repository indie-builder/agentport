import { fail } from '@agentport/core';
import type { MarketSkill } from '@agentport/shared';
import { LRUCache } from 'lru-cache';
import { fetchMarketText } from './fetch.js';

// shortcut: CLI 在用的公开搜索接口；官方 /api/v1 需 Vercel OIDC，上游收紧时再切。
const SEARCH_URL = 'https://skills.sh/api/search';
const TIMEOUT_MS = 10_000;

const cache = new LRUCache<string, MarketSkill[]>({
  max: 200,
  ttl: 5 * 60 * 1000,
  ttlResolution: 0,
  perf: { now: () => Date.now() },
});

function toSkill(row: unknown): MarketSkill | null {
  const value = row as {
    id?: unknown;
    source?: unknown;
    skillId?: unknown;
    name?: unknown;
    installs?: unknown;
  };
  if (typeof value.id !== 'string' || typeof value.source !== 'string') return null;
  if (typeof value.skillId !== 'string' || typeof value.name !== 'string') return null;
  const installs = Number(value.installs);
  if (!Number.isFinite(installs) || installs < 0) return null;
  return {
    id: value.id,
    source: value.source,
    slug: value.skillId,
    name: value.name,
    installs: Math.trunc(installs),
  };
}

export async function searchMarket(q: string): Promise<MarketSkill[]> {
  const cached = cache.peek(q, { allowStale: true });
  if (cached !== undefined && cache.getRemainingTTL(q) > 0) {
    cache.get(q, { noDeleteOnStaleGet: true });
    return cached;
  }

  try {
    const text = await fetchMarketText(`${SEARCH_URL}?q=${encodeURIComponent(q)}&limit=50`, {
      accept: 'application/json',
      timeoutMs: TIMEOUT_MS,
      exceededMessage: '技能市场搜索响应超过大小限制',
    });
    const body = JSON.parse(text) as { skills?: unknown };
    if (!Array.isArray(body.skills)) throw new Error('unexpected search response');
    const data = body.skills.map(toSkill).filter((skill): skill is MarketSkill => skill !== null);
    cache.set(q, data);
    return data;
  } catch (err) {
    if (cached) return cached;
    fail('UPSTREAM_FAILED', '暂时无法搜索技能市场，请稍后重试', { cause: err, retryable: true });
  }
}
