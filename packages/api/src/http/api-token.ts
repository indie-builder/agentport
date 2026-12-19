import { fail, sha256Hex } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import type * as S from '@agentport/shared';
import { LRUCache } from 'lru-cache';

import { principalOf } from './access.js';
import { bearerToken } from './bearer.js';
import type { RequestContext as Ctx } from './context.js';

const TOKEN_TOUCH_DEBOUNCE_MS = 60_000;
const tokenTouchCaches = new WeakMap<Database, LRUCache<string, number>>();

function touchCacheFor(db: Database): LRUCache<string, number> {
  let cache = tokenTouchCaches.get(db);
  if (!cache) {
    cache = new LRUCache({ max: 10_000, ttl: TOKEN_TOUCH_DEBOUNCE_MS });
    tokenTouchCaches.set(db, cache);
  }
  return cache;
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

export type AuthenticatedApiToken = NonNullable<Awaited<ReturnType<typeof repo.security.getApiTokenByHash>>>;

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
    const r = await repo.security.getApiTokenByHash(ctx.db, sha256Hex(tok));
    if (!r || r.revokedAt !== null || (r.expiresAt !== null && r.expiresAt.getTime() <= Date.now()))
      fail('UNAUTHORIZED', 'API token 无效、已撤销或已过期');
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
