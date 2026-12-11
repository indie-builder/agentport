import { fail, sha256Hex } from '@agentport/core';
import { repo } from '@agentport/db';
import type * as S from '@agentport/shared';

import { principalOf } from './access.js';
import { bearerToken } from './bearer.js';
import type { RequestContext as Ctx } from './context.js';

export type AuthenticatedApiToken = NonNullable<Awaited<ReturnType<typeof repo.security.getApiTokenByHash>>>;

const TOKEN_AGENT_FORBIDDEN_MESSAGE = 'API token 未授权访问该智能体';

export function ensureTokenAgentAllowed(tok: Pick<AuthenticatedApiToken, 'allowedAgentIds'>, agentId: string): void {
  if (tok.allowedAgentIds !== null && !tok.allowedAgentIds.includes(agentId)) {
    fail('FORBIDDEN', TOKEN_AGENT_FORBIDDEN_MESSAGE);
  }
}

export async function loadPrincipal(ctx: Ctx, uid: string, msg: string) {
  const u = await repo.access.getAuthUserForPrincipal(ctx.db, uid);
  if (!u || u.disabled) fail('UNAUTHORIZED', msg);
  const p = await principalOf(ctx, u);
  ctx.principal = p;
  return p;
}

export async function authApiToken(
  ctx: Ctx,
  scope: S.IntegrationScope | readonly S.IntegrationScope[],
  opts?: { agentId?: string; skipRateLimit?: boolean; rateLimitBucket?: string },
): Promise<AuthenticatedApiToken> {
  try {
    const tok = bearerToken(ctx.request.headers.get('authorization') ?? undefined);
    if (tok === undefined) fail('UNAUTHORIZED', '缺少 API token');
    const r = await repo.security.getApiTokenByHash(ctx.db, sha256Hex(tok));
    if (!r || r.revokedAt !== null || (r.expiresAt !== null && r.expiresAt.getTime() <= Date.now())) {
      fail('UNAUTHORIZED', 'API token 无效、已撤销或已过期');
    }
    await loadPrincipal(ctx, r.ownerBusinessId, 'API token 所属账户不可用');
    ctx.apiTokenId = r.id;
    const accepted = Array.isArray(scope) ? scope : [scope];
    if (!accepted.some((s) => r.scopes.includes(s))) {
      fail('FORBIDDEN', `API token 缺少 ${accepted.join(' 或 ')} 权限`);
    }
    if (opts?.agentId !== undefined) ensureTokenAgentAllowed(r, opts.agentId);
    if (!opts?.skipRateLimit) {
      const primary = accepted[0] ?? 'runs.read';
      await ctx.limitGlobal();
      await ctx.limit(primary === 'runs.create' ? 60 : 120, opts?.rateLimitBucket ?? `v1.${primary}`);
    }
    const onE = (err: unknown) => ctx.log.warn({ err, tokenId: r.id }, 'api token last used update failed');
    void repo.security.touchApiToken(ctx.db, r.id).catch(onE);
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
  const active = await repo.chat.countActiveRunsByOwner(ctx.db, tok.ownerBusinessId);
  if (active >= tok.maxConcurrentRuns) {
    ctx.responseHeaders.set('retry-after', '5');
    fail('RATE_LIMITED', repo.chat.TOKEN_CONCURRENCY_LIMIT_MESSAGE, { retryable: true });
  }
}
