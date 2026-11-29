import { AppError, fail } from '@agentport/core';
import type {
  AccessFilter,
  AgentMember,
  ResourceAccessFilter,
  ResourceAccessLevel,
  ResourceKind,
} from '@agentport/shared';
import { type AnyColumn, and, asc, eq, inArray, type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import type { DbHandle } from '../../client.js';
import { agentMembers, agents, authUsers, resourceGrants } from '../../schema.js';
import { isAgentInactive } from '../agent-lifecycle.js';
import { deleteWhere, existsWhere, firstOrNull } from '../crud.js';
import { hasBusinessHistory } from '../identities.js';

export type ResourceGrantFlags = { canUse: boolean; canManage: boolean };

export async function getResourceGrant(
  db: DbHandle,
  kind: ResourceKind,
  resourceId: string,
  businessId: string,
): Promise<ResourceGrantFlags | null> {
  const rows = await db
    .select({ canUse: resourceGrants.canUse, canManage: resourceGrants.canManage })
    .from(resourceGrants)
    .where(
      and(
        eq(resourceGrants.resourceKind, kind),
        eq(resourceGrants.resourceId, resourceId),
        eq(resourceGrants.businessId, businessId),
      ),
    )
    .limit(1);
  return firstOrNull(rows);
}

export async function listResourceGrantIds(
  db: DbHandle,
  kind: ResourceKind,
  businessId: string,
  level: ResourceAccessLevel,
): Promise<string[]> {
  const rows = await db
    .select({ id: resourceGrants.resourceId })
    .from(resourceGrants)
    .where(
      and(
        eq(resourceGrants.resourceKind, kind),
        eq(resourceGrants.businessId, businessId),
        level === 'manage'
          ? eq(resourceGrants.canManage, true)
          : sql`(${resourceGrants.canUse} or ${resourceGrants.canManage})`,
      ),
    );
  return rows.map((row) => row.id);
}

export function resourceScopeWhere(
  access: ResourceAccessFilter,
  idColumn: SQLWrapper,
  ownerColumn: SQLWrapper,
): SQL | undefined {
  if (access.platform) return undefined;
  const visible: SQL[] = [];
  if (access.own) visible.push(sql`${ownerColumn} = ${access.businessId}`);
  if (access.grantedIds.length > 0) visible.push(inArray(idColumn, [...access.grantedIds]));
  return visible.length === 0 ? sql`false` : sql`(${sql.join(visible, sql` or `)})`;
}

export async function getAgentRelation(
  db: DbHandle,
  agentId: string,
  businessId: string,
): Promise<{
  exists: boolean;
  isDefault: boolean;
  ownerBusinessId: string | null;
  canUse: boolean;
  canMaintain: boolean;
  organizationVisible: boolean;
  inactive: boolean;
}> {
  const [agent] = await db
    .select({
      id: agents.id,
      isDefault: agents.isDefault,
      ownerBusinessId: agents.ownerBusinessId,
      visibility: agents.visibility,
      publishedVersion: agents.publishedVersion,
      enabled: agents.enabled,
      archivedAt: agents.archivedAt,
      deletedAt: agents.deletedAt,
    })
    .from(agents)
    .where(eq(agents.id, agentId))
    .limit(1);
  if (!agent) {
    return {
      exists: false,
      isDefault: false,
      ownerBusinessId: null,
      canUse: false,
      canMaintain: false,
      organizationVisible: false,
      inactive: false,
    };
  }
  const inactive = isAgentInactive(agent);
  const organizationVisible =
    agent.visibility === 'organization' &&
    agent.publishedVersion !== null &&
    agent.enabled &&
    !inactive;
  const base = {
    exists: true,
    isDefault: agent.isDefault,
    ownerBusinessId: agent.ownerBusinessId,
    organizationVisible,
    inactive,
  };
  if (agent.ownerBusinessId === businessId) {
    return { ...base, canUse: true, canMaintain: true };
  }
  const [member] = await db
    .select({ canUse: agentMembers.canUse, canMaintain: agentMembers.canMaintain })
    .from(agentMembers)
    .where(and(eq(agentMembers.agentId, agentId), eq(agentMembers.businessId, businessId)))
    .limit(1);
  return { ...base, canUse: member?.canUse ?? false, canMaintain: member?.canMaintain ?? false };
}

const memberColumns = {
  businessId: agentMembers.businessId,
  name: authUsers.name,
  userId: authUsers.id,
  disabled: authUsers.disabled,
  canUse: agentMembers.canUse,
  canMaintain: agentMembers.canMaintain,
};

function queryMembers(db: DbHandle) {
  return db
    .select(memberColumns)
    .from(agentMembers)
    .leftJoin(authUsers, eq(authUsers.businessId, agentMembers.businessId));
}

function toAgentMember(row: {
  businessId: string;
  name: string | null;
  userId: string | null;
  disabled: boolean | null;
  canUse: boolean;
  canMaintain: boolean;
}): AgentMember {
  return {
    businessId: row.businessId,
    name: row.name ?? row.businessId,
    accountActive: row.userId !== null && row.disabled === false,
    canUse: row.canUse,
    canMaintain: row.canMaintain,
  };
}

export async function listAgentMembers(db: DbHandle, agentId: string): Promise<AgentMember[]> {
  const rows = await queryMembers(db)
    .where(eq(agentMembers.agentId, agentId))
    .orderBy(asc(agentMembers.businessId));
  return rows.map(toAgentMember);
}

export async function setAgentMember(
  db: DbHandle,
  agentId: string,
  input: { businessId: string; canUse: boolean; canMaintain: boolean },
): Promise<AgentMember> {
  return db.transaction(async (tx) => {
    if (!input.canUse && !input.canMaintain) fail('INVALID_INPUT', '至少授予使用或维护权限');
    if (!(await existsWhere(tx, agents, eq(agents.id, agentId)))) {
      fail('NOT_FOUND', '专家不存在');
    }
    if (!(await hasBusinessHistory(tx, input.businessId))) {
      fail('INVALID_INPUT', '成员必须是已登记的业务身份');
    }
    await tx
      .insert(agentMembers)
      .values({ agentId, ...input })
      .onConflictDoUpdate({
        target: [agentMembers.agentId, agentMembers.businessId],
        set: { canUse: input.canUse, canMaintain: input.canMaintain },
      });
    const [row] = await queryMembers(tx)
      .where(and(eq(agentMembers.agentId, agentId), eq(agentMembers.businessId, input.businessId)))
      .limit(1);
    if (!row) throw new AppError('NOT_FOUND', '成员不存在');
    return toAgentMember(row);
  });
}

export function deleteAgentMember(
  db: DbHandle,
  agentId: string,
  businessId: string,
): Promise<boolean> {
  return deleteWhere(
    db,
    agentMembers,
    and(eq(agentMembers.agentId, agentId), eq(agentMembers.businessId, businessId)),
  );
}

export async function transferAgent(
  db: DbHandle,
  agentId: string,
  ownerBusinessId: string,
): Promise<boolean> {
  const rows = await db
    .update(agents)
    .set({ ownerBusinessId, updatedAt: new Date() })
    .where(eq(agents.id, agentId))
    .returning({ id: agents.id });
  return rows.length > 0;
}

export function ownerScopeWhere(column: AnyColumn, access: AccessFilter): SQL | undefined {
  if (access.scopes.includes('platform')) return undefined;
  if (access.scopes.includes('own_data')) return eq(column, access.businessId);
  return sql`false`;
}

export function maintainedAgentScopeWhere(
  access: AccessFilter,
  agentIdColumn: SQLWrapper,
): SQL | undefined {
  if (access.scopes.includes('platform')) return undefined;
  const visible: SQL[] = [];
  if (access.scopes.includes('maintained_agents')) {
    visible.push(
      sql`(exists (select 1 from ${agents} a where a.id = ${agentIdColumn} and a.owner_business_id = ${access.businessId})
        or exists (select 1 from ${agentMembers} m where m.agent_id = ${agentIdColumn} and m.business_id = ${access.businessId} and m.can_maintain))`,
    );
  }
  if (access.scopes.includes('owned_agents')) {
    visible.push(
      sql`exists (select 1 from ${agents} a where a.id = ${agentIdColumn} and a.owner_business_id = ${access.businessId})`,
    );
  }
  return visible.length === 0 ? sql`false` : sql`(${sql.join(visible, sql` or `)})`;
}
