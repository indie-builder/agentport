import {
  ACCESS_SCOPES,
  type AccessScope,
  type PermissionGrant,
  type PermissionId,
  permissionById,
  READ_DEPENDENCIES,
  type ResourceKind,
  type RoleSummary,
  type ServiceId,
} from './catalog.js';

export function isValidBusinessId(value: string): boolean {
  const chars = [...value];
  return (
    chars.length >= 1 &&
    chars.length <= 160 &&
    !/\p{White_Space}/u.test(value) &&
    !/\p{Cc}/u.test(value)
  );
}

export type AccessFilter = { businessId: string; scopes: AccessScope[] };

export type ExecutionSubject =
  | { kind: 'user'; businessId: string }
  | { kind: 'service'; serviceId: ServiceId };

export type Principal =
  | {
      kind: 'user';
      authUserId: string;
      businessId: string;
      username: string;
      name: string;
      roles: RoleSummary[];
      grants: PermissionGrant[];
    }
  | { kind: 'service'; serviceId: ServiceId };

export type ResourceAccessLevel = 'read' | 'manage';
export type ResourceAccessFilter = {
  businessId: string;
  platform: boolean;
  own: boolean;
  grantedIds: readonly string[];
};

export type AccessResource = {
  objectId?: string;
  agentId?: string;
  createdBy?: string | null;
  privateContent?: boolean;
  resource?: {
    kind: ResourceKind;
    ownerBusinessId: string | null;
    level: ResourceAccessLevel;
  };
};

export type AgentAccess = { agentId: string; permissionIds: PermissionId[] };

const EXPORT_DEPENDENCIES: PermissionId[] = [
  'agents.config.read',
  'agents.rules.read',
  'agents.styles.read',
  'agents.workflows.read',
  'agents.memory.read',
];

export function grantDependencies(permissionId: PermissionId): readonly PermissionId[] {
  if (permissionId === 'agents.files.read' || permissionId === 'agents.export') {
    return EXPORT_DEPENDENCIES;
  }
  const read = READ_DEPENDENCIES[permissionId];
  return read ? [read] : [];
}

const SCOPE_COVERAGE: Record<AccessScope, readonly AccessScope[]> = {
  own_data: ['own_data'],
  authorized_resources: ['authorized_resources'],
  authorized_agents: ['authorized_agents', 'owned_agents'],
  maintained_agents: ['maintained_agents', 'owned_agents'],
  owned_agents: ['owned_agents'],
  platform: ACCESS_SCOPES.map((scope) => scope.id),
};

export function scopeCovers(candidate: AccessScope, required: AccessScope): boolean {
  return SCOPE_COVERAGE[candidate]?.includes(required) ?? false;
}

export type AgentRelation = {
  exists: boolean;
  isDefault: boolean;
  ownerBusinessId: string | null;
  canUse: boolean;
  canMaintain: boolean;
  organizationVisible?: boolean;
  inactive?: boolean;
};

export function agentPermissionAllows(
  grants: readonly PermissionGrant[],
  permissionId: PermissionGrant['permissionId'],
  relation: AgentRelation,
  businessId: string,
): boolean {
  if (!relation.exists) return false;
  if (relation.inactive && permissionId === 'agents.use') return false;
  if (relation.isDefault) {
    return permissionId === 'agents.read' || permissionId === 'agents.use';
  }
  return grants.some(
    (grant) =>
      grant.permissionId === permissionId && agentScopeAllows(grant.scope, relation, businessId),
  );
}

export function agentScopeAllows(
  scope: AccessScope,
  relation: AgentRelation,
  businessId: string,
): boolean {
  if (!relation.exists) return false;
  const owner = relation.ownerBusinessId === businessId;
  switch (scope) {
    case 'platform':
      return true;
    case 'authorized_agents':
      return (
        !relation.inactive && (owner || relation.canUse || relation.organizationVisible === true)
      );
    case 'maintained_agents':
      return owner || relation.canMaintain;
    case 'owned_agents':
      return owner;
    case 'authorized_resources':
    case 'own_data':
      return false;
  }
}

export function validateGrants(grants: readonly PermissionGrant[]): string | null {
  const seen = new Set<string>();
  const scopesByPermission = new Map<PermissionId, Set<AccessScope>>();
  for (const grant of grants) {
    const definition = permissionById.get(grant.permissionId);
    if (!definition) return `未知权限 ${grant.permissionId}`;
    if (!definition.scopes.includes(grant.scope)) {
      return `${grant.permissionId} 不支持范围 ${grant.scope}`;
    }
    const key = `${grant.permissionId}\u0000${grant.scope}`;
    if (seen.has(key)) return `${grant.permissionId} 的范围 ${grant.scope} 重复`;
    seen.add(key);
    const scopes = scopesByPermission.get(grant.permissionId);
    if (scopes) scopes.add(grant.scope);
    else scopesByPermission.set(grant.permissionId, new Set([grant.scope]));
  }
  for (const grant of grants) {
    for (const dependency of grantDependencies(grant.permissionId)) {
      const scopes = scopesByPermission.get(dependency);
      if (!scopes) return `${grant.permissionId} 需要同时授权 ${dependency}`;
      if (![...scopes].some((scope) => scopeCovers(scope, grant.scope))) {
        return `${grant.permissionId} 的范围 ${grant.scope} 需要 ${dependency} 覆盖同一范围`;
      }
    }
  }
  return null;
}
