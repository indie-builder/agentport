import { fail, sha256Hex } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import type * as S from '@agentport/shared';
import { LRUCache } from 'lru-cache';

import { principalOf } from './access.js';
import { bearerToken } from './bearer.js';
import type { RequestContext as Ctx } from './context.js';

const TOKEN_TOUCH_DEBOUNCE_MS = 60_000;
const TOKEN_AUTH_CACHE_TTL_MS = 10_000;
const TOKEN_AUTH_CACHE_MAX = 2048;
const API_TOKEN_INVALID_MESSAGE = 'API token 无效、已撤销或已过期';
type CachedApiToken = { token: AuthenticatedApiToken; effectiveExpiresAtMs: number | null };
type TokenAuthCacheState = { cache: LRUCache<string, CachedApiToken>; generation: number };

const tokenTouchCaches = new WeakMap<Database, LRUCache<string, number>>();
const tokenAuthCaches = new WeakMap<Database, TokenAuthCacheState>();

function touchCacheFor(db: Database): LRUCache<string, number> {
  let cache = tokenTouchCaches.get(db);
  if (!cache) {
    cache = new LRUCache({ max: 10_000, ttl: TOKEN_TOUCH_DEBOUNCE_MS });
    tokenTouchCaches.set(db, cache);
  }
  return cache;
}

function authCacheFor(db: Database): TokenAuthCacheState {
  let state = tokenAuthCaches.get(db);
  if (!state) {
    state = {
      cache: new LRUCache({ max: TOKEN_AUTH_CACHE_MAX, ttl: TOKEN_AUTH_CACHE_TTL_MS }),
      generation: 0,
    };
    tokenAuthCaches.set(db, state);
  }
  return state;
}

export function invalidateApiTokenCache(
  db: Database,
  opts?: { tokenId?: string; ownerBusinessId?: string; all?: boolean },
): void {
  const state = tokenAuthCaches.get(db);
  if (!state) return;
  state.generation += 1;
  if (!opts || opts.all || (opts.tokenId === undefined && opts.ownerBusinessId === undefined)) {
    state.cache.clear();
    return;
  }
  const toDelete: string[] = [];
  for (const [hash, entry] of state.cache.entries()) {
    if (
      (opts.tokenId !== undefined && entry.token.id === opts.tokenId) ||
      (opts.ownerBusinessId !== undefined && entry.token.ownerBusinessId === opts.ownerBusinessId)
    ) {
      toDelete.push(hash);
    }
  }
  for (const hash of toDelete) state.cache.delete(hash);
}

function touchApiTokenDebounced(ctx: Ctx, tokenId: string): void {
  const cache = touchCacheFor(ctx.db);
  if (cache.has(tokenId)) return;
  cache.set(tokenId, Date.now());
  void repo.security.touchApiToken(ctx.db, tokenId).catch((err) => {
    cache.delete(tokenId);
    ctx.log.warn({ err, tokenId }, 'api token last used update failed');
  });
}

type ApiTokenAuthRow = NonNullable<Awaited<ReturnType<typeof repo.security.getApiTokenByHash>>>;
export type AuthenticatedApiToken = Omit<ApiTokenAuthRow, 'tokenHash' | 'previousTokenHash'>;

export function ensureTokenAgentAllowed(tok: Pick<AuthenticatedApiToken, 'allowedAgentIds'>, agentId: string): void {
  if (tok.allowedAgentIds !== null && !tok.allowedAgentIds.includes(agentId))
    fail('FORBIDDEN', 'API token 未授权访问该智能体');
}

export function ensureTokenKnowledgeBaseAllowed(
  tok: Pick<AuthenticatedApiToken, 'allowedKnowledgeBaseIds'>,
  baseId: string,
): void {
  if (tok.allowedKnowledgeBaseIds !== null && !tok.allowedKnowledgeBaseIds.includes(baseId))
    fail('FORBIDDEN', 'API token 未授权访问该知识库');
}

export async function loadPrincipal(ctx: Ctx, uid: string, msg: string) {
  const u = await repo.access.getAuthUserForPrincipal(ctx.db, uid);
  if (!u || u.disabled) fail('UNAUTHORIZED', msg);
  return (ctx.principal = await principalOf(ctx, u));
}

export async function authApiToken(
  ctx: Ctx,
  scope: S.IntegrationScope | readonly S.IntegrationScope[],
  opts?: { agentId?: string; baseId?: string; skipRateLimit?: boolean; rateLimitBucket?: string },
): Promise<AuthenticatedApiToken> {
  try {
    const tok = bearerToken(ctx.request.headers.get('authorization') ?? undefined);
    if (tok === undefined) fail('UNAUTHORIZED', '缺少 API token');
    const hash = sha256Hex(tok);
    const state = authCacheFor(ctx.db);
    const hit = state.cache.get(hash);
    let r: AuthenticatedApiToken;
    if (hit !== undefined) {
      if (hit.effectiveExpiresAtMs !== null && hit.effectiveExpiresAtMs <= Date.now()) {
        state.cache.delete(hash);
        fail('UNAUTHORIZED', API_TOKEN_INVALID_MESSAGE);
      }
      r = hit.token;
    } else {
      const gen = state.generation;
      const fetched = await repo.security.getApiTokenByHash(ctx.db, hash);
      const now = Date.now();
      if (!fetched || fetched.revokedAt !== null || (fetched.expiresAt !== null && fetched.expiresAt.getTime() <= now))
        fail('UNAUTHORIZED', API_TOKEN_INVALID_MESSAGE);
      const isPrev =
        fetched.previousTokenHash !== null && hash === fetched.previousTokenHash && hash !== fetched.tokenHash;
      let effectiveExpiresAtMs = fetched.expiresAt?.getTime() ?? null;
      if (isPrev) {
        const prevExpiresAtMs = fetched.previousTokenExpiresAt?.getTime() ?? null;
        if (prevExpiresAtMs === null || prevExpiresAtMs <= now) fail('UNAUTHORIZED', API_TOKEN_INVALID_MESSAGE);
        effectiveExpiresAtMs =
          effectiveExpiresAtMs === null ? prevExpiresAtMs : Math.min(effectiveExpiresAtMs, prevExpiresAtMs);
      }
      const { tokenHash: _th, previousTokenHash: _pth, ...token } = fetched;
      if (state.generation === gen) state.cache.set(hash, { token, effectiveExpiresAtMs });
      r = token;
    }
    await loadPrincipal(ctx, r.ownerBusinessId, 'API token 所属账户不可用');
    ctx.apiTokenId = r.id;
    const accepted = Array.isArray(scope) ? scope : [scope];
    if (!accepted.some((s) => r.scopes.includes(s))) fail('FORBIDDEN', `API token 缺少 ${accepted.join(' 或 ')} 权限`);
    if (opts?.agentId !== undefined) ensureTokenAgentAllowed(r, opts.agentId);
    if (opts?.baseId !== undefined) ensureTokenKnowledgeBaseAllowed(r, opts.baseId);
    if (!opts?.skipRateLimit) {
      const primary = accepted[0] ?? 'runs.read';
      const writeScope = primary === 'runs.create' || primary === 'knowledge.write';
      await ctx.limitGlobal({
        max: writeScope ? 60 : 120,
        bucket: opts?.rateLimitBucket ?? `v1.${primary}`,
      });
    }
    touchApiTokenDebounced(ctx, r.id);
    return r;
  } catch (err) {
    await ctx.limitGlobal();
    throw err;
  }
}

export async function checkTokenConcurrency(
  ctx: Ctx,
  tok: Pick<AuthenticatedApiToken, 'ownerBusinessId' | 'maxConcurrentRuns'>,
): Promise<void> {
  if (tok.maxConcurrentRuns === null) return;
  if ((await repo.chat.countActiveRunsByOwner(ctx.db, tok.ownerBusinessId)) >= tok.maxConcurrentRuns) {
    ctx.responseHeaders.set('retry-after', '5');
    fail('RATE_LIMITED', repo.chat.TOKEN_CONCURRENCY_LIMIT_MESSAGE, { retryable: true });
  }
}
