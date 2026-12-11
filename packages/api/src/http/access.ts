import { AppError, isAppError, type NotFoundResource } from '@agentport/core';
import { repo } from '@agentport/db';
import {
  type AccessFilter,
  type AccessResource,
  type AccessScope,
  type AgentAccess,
  agentPermissionAllows,
  agentScopeAllows,
  type PermissionGrant,
  type PermissionId,
  PERMISSIONS,
  type Principal,
  type ResourceAccessFilter,
  type ResourceAccessLevel,
  type ResourceKind,
} from '@agentport/shared';

import { writeCrossUserAudit } from './audit.js';
import type { RequestContext } from './context.js';
import { FORBIDDEN_MESSAGE, NOT_LOGGED_IN_MESSAGE, OBJECT_MISSING_MESSAGE } from './errors.js';

type UserPrincipal = Extract<Principal, { kind: 'user' }>;
type AgentRelation = Awaited<ReturnType<typeof repo.access.getAgentRelation>>;

export async function principalOf(
  ctx: Pick<RequestContext, 'db'>,
  user: { id: string; businessId: string; name: string; username?: string | null | undefined },
): Promise<UserPrincipal> {
  const { roles, grants } = await repo.access.getUserAccess(ctx.db, user.businessId);
  return {
    kind: 'user',
    authUserId: user.id,
    businessId: user.businessId,
    username: user.username ?? '',
    name: user.name,
    roles,
    grants,
  };
}

export function requireUser(ctx: RequestContext): UserPrincipal {
  const p = ctx.principal;
  if (!p) throw new AppError('UNAUTHORIZED', NOT_LOGGED_IN_MESSAGE);
  if (p.kind !== 'user') throw new AppError('FORBIDDEN', 'service principal cannot use user routes');
  return p;
}

export const hasPermission = (ctx: RequestContext, permissionId: PermissionId): boolean =>
  requireUser(ctx).grants.some((g) => g.permissionId === permissionId);

export async function requirePermission(ctx: RequestContext, permissionId: PermissionId) {
  if (!hasPermission(ctx, permissionId)) throw new AppError('FORBIDDEN', FORBIDDEN_MESSAGE);
}

async function relationFor(
  ctx: RequestContext,
  principal: UserPrincipal,
  agentId: string,
  cached: { value?: AgentRelation },
): Promise<AgentRelation> {
  cached.value ??= await repo.access.getAgentRelation(ctx.db, agentId, principal.businessId);
  if (!cached.value.exists) throw new AppError('NOT_FOUND', OBJECT_MISSING_MESSAGE);
  return cached.value;
}

export async function authorize(
  ctx: RequestContext,
  permissionId: PermissionId,
  resource?: AccessResource,
): Promise<void> {
  const user = requireUser(ctx);
  const grants = user.grants.filter((g) => g.permissionId === permissionId);
  const cached: { value?: AgentRelation } = {};
  if (resource?.agentId !== undefined && resource.privateContent !== true) {
    const rel = await relationFor(ctx, user, resource.agentId, cached);
    if (rel.inactive && permissionId === 'agents.use') throw new AppError('NOT_FOUND', OBJECT_MISSING_MESSAGE);
    if (rel.isDefault) {
      if (agentPermissionAllows(grants, permissionId, rel, user.businessId)) return;
      throw new AppError('NOT_FOUND', OBJECT_MISSING_MESSAGE);
    }
  }
  if (grants.length === 0) throw new AppError('FORBIDDEN', FORBIDDEN_MESSAGE);
  if (resource === undefined) {
    if (grants.some((g) => g.scope === 'platform' || g.scope === 'own_data')) return;
    throw new AppError('FORBIDDEN', FORBIDDEN_MESSAGE);
  }
  if (resource.resource !== undefined) {
    const obj = resource.resource;
    const platform = grants.some((g) => g.scope === 'platform');
    let allowed = platform || (obj.ownerBusinessId === user.businessId && grants.some((g) => g.scope === 'own_data'));
    if (!allowed && grants.some((g) => g.scope === 'authorized_resources')) {
      const grant =
        resource.objectId === undefined
          ? null
          : await repo.access.getResourceGrant(ctx.db, obj.kind, resource.objectId, user.businessId);
      allowed = grant !== null && (obj.level === 'manage' ? grant.canManage : grant.canUse || grant.canManage);
    }
    if (!allowed) throw new AppError('NOT_FOUND', OBJECT_MISSING_MESSAGE);
    if (platform && obj.ownerBusinessId !== null && obj.ownerBusinessId !== user.businessId) {
      await writeCrossUserAudit(ctx.db, ctx.log, {
        actor: user.businessId,
        permissionId,
        subjectBusinessId: obj.ownerBusinessId,
        ...(resource.objectId === undefined ? {} : { target: resource.objectId }),
        requestId: ctx.requestId,
      });
    }
    return;
  }

  let matched: PermissionGrant | undefined;
  for (const grant of grants) {
    if (grant.scope === 'platform') {
      if (resource.agentId !== undefined) await relationFor(ctx, user, resource.agentId, cached);
      matched = grant;
      break;
    }
    if (resource.privateContent || grant.scope === 'own_data') {
      if (grant.scope === 'own_data' && resource.createdBy != null && resource.createdBy === user.businessId) {
        matched = grant;
        break;
      }
      continue;
    }
    if (resource.agentId === undefined) continue;
    if (agentScopeAllows(grant.scope, await relationFor(ctx, user, resource.agentId, cached), user.businessId)) {
      matched = grant;
      break;
    }
  }
  if (!matched) throw new AppError('NOT_FOUND', OBJECT_MISSING_MESSAGE);
  if (matched.scope === 'platform') {
    let owner = resource.createdBy ?? null;
    if (resource.privateContent !== true && resource.agentId !== undefined)
      owner = (await relationFor(ctx, user, resource.agentId, cached)).ownerBusinessId ?? owner;
    if (owner !== null && owner !== user.businessId) {
      const target = resource.objectId ?? resource.agentId;
      await writeCrossUserAudit(ctx.db, ctx.log, {
        actor: user.businessId,
        permissionId,
        subjectBusinessId: owner,
        ...(target === undefined ? {} : { target }),
        requestId: ctx.requestId,
      });
    }
  }
}

const AGENT_SCOPES = new Set<AccessScope>(['authorized_agents', 'maintained_agents', 'owned_agents']);

export async function agentAccess(ctx: RequestContext, agentId: string): Promise<AgentAccess> {
  const user = requireUser(ctx);
  const rel = await relationFor(ctx, user, agentId, {});
  if (rel.isDefault) return { agentId, permissionIds: ['agents.read', 'agents.use'] };
  const byPerm = new Map<PermissionId, AccessScope[]>();
  for (const g of user.grants) {
    const arr = byPerm.get(g.permissionId) ?? [];
    arr.push(g.scope);
    byPerm.set(g.permissionId, arr);
  }
  const permissionIds: PermissionId[] = [];
  for (const def of PERMISSIONS) {
    const scopes = byPerm.get(def.id);
    if (!scopes || (rel.inactive && def.id === 'agents.use')) continue;
    if (def.scopes.some((s) => AGENT_SCOPES.has(s)) && scopes.some((s) => agentScopeAllows(s, rel, user.businessId)))
      permissionIds.push(def.id);
  }
  return { agentId, permissionIds };
}

function grantedScopes(ctx: RequestContext, permissionId: PermissionId): AccessScope[] {
  const scopes = new Set<AccessScope>();
  for (const g of requireUser(ctx).grants) if (g.permissionId === permissionId) scopes.add(g.scope);
  if (scopes.size === 0) throw new AppError('FORBIDDEN', FORBIDDEN_MESSAGE);
  return [...scopes];
}

export const accessFilter = (ctx: RequestContext, permissionId: PermissionId): AccessFilter => ({
  businessId: requireUser(ctx).businessId,
  scopes: grantedScopes(ctx, permissionId),
});

export async function authorizeObject(
  ctx: RequestContext,
  permissionId: PermissionId,
  resource: AccessResource,
  notFoundMessage: string,
  notFoundResource?: NotFoundResource,
): Promise<void> {
  try {
    await authorize(ctx, permissionId, resource);
  } catch (error) {
    if (isAppError(error) && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND')) {
      throw new AppError(
        'NOT_FOUND',
        notFoundMessage,
        notFoundResource === undefined ? {} : { resource: notFoundResource },
      );
    }
    throw error;
  }
}

export async function authorizeResourceAccess(
  ctx: RequestContext,
  permissionId: PermissionId,
  resource: {
    kind: ResourceKind;
    resourceId: string;
    ownerBusinessId: string | null;
    level: ResourceAccessLevel;
  },
  notFoundMessage: string,
  notFoundResource?: NotFoundResource,
): Promise<void> {
  await requirePermission(ctx, permissionId);
  await authorizeObject(
    ctx,
    permissionId,
    {
      objectId: resource.resourceId,
      resource: {
        kind: resource.kind,
        ownerBusinessId: resource.ownerBusinessId,
        level: resource.level,
      },
    },
    notFoundMessage,
    notFoundResource,
  );
}

export async function requireResource<T extends { id: string; ownerBusinessId: string | null }>(
  ctx: RequestContext,
  row: T | null | undefined,
  permissionId: PermissionId,
  kind: ResourceKind,
  level: ResourceAccessLevel,
  notFoundMessage: string,
  notFoundResource?: NotFoundResource,
): Promise<T> {
  if (!row) {
    throw new AppError(
      'NOT_FOUND',
      notFoundMessage,
      notFoundResource === undefined ? {} : { resource: notFoundResource },
    );
  }
  await authorizeResourceAccess(
    ctx,
    permissionId,
    { kind, resourceId: row.id, ownerBusinessId: row.ownerBusinessId, level },
    notFoundMessage,
    notFoundResource,
  );
  return row;
}

export async function resourceAccessFilter(
  ctx: RequestContext,
  permissionId: PermissionId,
  kind: ResourceKind,
  level: ResourceAccessLevel,
): Promise<ResourceAccessFilter> {
  const scopes = grantedScopes(ctx, permissionId);
  const businessId = requireUser(ctx).businessId;
  const platform = scopes.includes('platform');
  return {
    businessId,
    platform,
    own: scopes.includes('own_data'),
    grantedIds:
      !platform && scopes.includes('authorized_resources')
        ? await repo.access.listResourceGrantIds(ctx.db, kind, businessId, level)
        : [],
  };
}
