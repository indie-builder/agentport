import { fail } from '@agentport/core';
import {
  ALERT_DEFAULTS,
  type AlertSettings,
  agentPermissionAllows,
  type CostGroupBy,
  type Department,
  type DepartmentInput,
  type DepartmentMembersInput,
  FAILED_RUN_STATUSES,
  type HandoverTransferResult,
  type PermissionId,
  type ResourceGrantInput,
  type ResourceKind,
  SLO_DEFAULTS,
  type SloSettings,
  utcWindowStart,
} from '@agentport/shared';
import {
  and,
  asc,
  count,
  eq,
  getTableColumns,
  gte,
  inArray,
  lt,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import { newId } from '../../id.js';
import * as s from '../../schema.js';
import { getAgentRelation, getUserAccess, hasBusinessHistory } from '../access.js';
import { getIdentity } from '../accounts.js';
import * as c from '../crud.js';
import { ilikeContains } from '../like.js';
import { keysetPage, keysetQueryPage } from '../pagination.js';

export const resourceTables = {
  knowledge_base: s.knowledgeBases,
  data_domain: s.dataDomains,
  skill: s.skills,
  server: s.servers,
  plugin: s.plugins,
  runtime_environment: s.runtimeEnvironments,
};

export async function listGovernanceResources(
  db: DbHandle,
  kind: ResourceKind,
  input: { q?: string | undefined; cursor?: string | undefined; limit: number },
) {
  const table = resourceTables[kind];
  const page = await keysetPage(db, {
    table,
    cursor: input.cursor,
    limit: input.limit,
    column: table.name,
    direction: 'asc',
    cursorKind: 'text',
    stripCursorValue: true,
    where: [input.q ? ilikeContains(table.name, input.q) : undefined],
    load: ({ where, limit }: { where: SQL | undefined; limit: number }) =>
      db
        .select({
          id: table.id,
          name: table.name,
          ownerBusinessId: table.ownerBusinessId,
          ownerName: s.authUsers.name,
          cursorValue: table.name,
        })
        .from(table)
        .leftJoin(s.authUsers, eq(s.authUsers.businessId, table.ownerBusinessId))
        .where(where)
        .orderBy(asc(table.name), asc(table.id))
        .limit(limit),
  });
  return (
    page && {
      items: page.items.map((row) => ({ resourceKind: kind, ...row })),
      nextCursor: page.nextCursor,
    }
  );
}

export async function listResourceGrants(db: DbHandle, kind: ResourceKind, resourceId: string) {
  const rows = await db
    .select({
      resourceKind: s.resourceGrants.resourceKind,
      resourceId: s.resourceGrants.resourceId,
      businessId: s.resourceGrants.businessId,
      name: s.authUsers.name,
      userId: s.authUsers.id,
      disabled: s.authUsers.disabled,
      canUse: s.resourceGrants.canUse,
      canManage: s.resourceGrants.canManage,
    })
    .from(s.resourceGrants)
    .leftJoin(s.authUsers, eq(s.authUsers.businessId, s.resourceGrants.businessId))
    .where(
      and(eq(s.resourceGrants.resourceKind, kind), eq(s.resourceGrants.resourceId, resourceId)),
    )
    .orderBy(asc(s.resourceGrants.businessId));
  return rows.map(({ userId, disabled, ...row }) => ({
    ...row,
    name: row.name ?? row.businessId,
    accountActive: userId !== null && disabled === false,
  }));
}

export function upsertResourceGrant(db: Database, input: ResourceGrantInput) {
  if (!input.canUse && !input.canManage) fail('INVALID_INPUT', '至少授予使用或管理权限');
  return db.transaction(async (tx) => {
    const table = resourceTables[input.resourceKind];
    if (!(await c.existsWhere(tx, table, eq(table.id, input.resourceId))))
      fail('NOT_FOUND', '资源不存在');
    if (!(await hasBusinessHistory(tx, input.businessId)))
      fail('INVALID_INPUT', '成员必须是已登记的业务身份');
    await tx
      .insert(s.resourceGrants)
      .values({ id: newId('resourceGrant'), ...input })
      .onConflictDoUpdate({
        target: [
          s.resourceGrants.resourceKind,
          s.resourceGrants.resourceId,
          s.resourceGrants.businessId,
        ],
        set: { canUse: input.canUse, canManage: input.canManage, updatedAt: new Date() },
      });
    const member = (await listResourceGrants(tx, input.resourceKind, input.resourceId)).find(
      (r) => r.businessId === input.businessId,
    );
    if (!member) fail('NOT_FOUND', '资源授权不存在');
    return member;
  });
}

export async function deleteResourceGrant(
  db: Database,
  kind: ResourceKind,
  resourceId: string,
  businessId: string,
) {
  const where = and(
    eq(s.resourceGrants.resourceKind, kind),
    eq(s.resourceGrants.resourceId, resourceId),
    eq(s.resourceGrants.businessId, businessId),
  );
  if (!(await c.deleteWhere(db, s.resourceGrants, where))) fail('NOT_FOUND', '资源授权不存在');
}

const departmentMembersFor = (db: DbHandle, departmentIds: string[]) =>
  departmentIds.length === 0
    ? Promise.resolve([])
    : db
        .select({
          departmentId: s.departmentMembers.departmentId,
          businessId: s.departmentMembers.businessId,
          isManager: s.departmentMembers.isManager,
          name: s.authUsers.name,
          userId: s.authUsers.id,
          disabled: s.authUsers.disabled,
        })
        .from(s.departmentMembers)
        .leftJoin(s.authUsers, eq(s.authUsers.businessId, s.departmentMembers.businessId))
        .where(inArray(s.departmentMembers.departmentId, departmentIds))
        .orderBy(asc(s.departmentMembers.businessId));

const toDepartment = (
  row: typeof s.departments.$inferSelect,
  members: Awaited<ReturnType<typeof departmentMembersFor>>,
): Department => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  members: members.map((m) => ({
    businessId: m.businessId,
    name: m.name ?? m.businessId,
    isManager: m.isManager,
    accountActive: m.userId !== null && m.disabled === false,
  })),
});

export async function listDepartments(
  db: DbHandle,
  input: { cursor?: string | undefined; limit: number },
) {
  const page = await keysetQueryPage(db, {
    table: s.departments,
    cursor: input.cursor,
    limit: input.limit,
    column: s.departments.name,
    direction: 'asc',
    cursorKind: 'text',
    stripCursorValue: true,
    where: [],
    columns: { ...getTableColumns(s.departments), cursorValue: s.departments.name },
  });
  if (!page) return null;
  const membersByDept = c.mapGroupBy(
    await departmentMembersFor(
      db,
      page.items.map((r) => r.id),
    ),
    (m) => m.departmentId,
  );
  return {
    items: page.items.map((r) => toDepartment(r, membersByDept.get(r.id) ?? [])),
    nextCursor: page.nextCursor,
  };
}

async function getDepartmentById(db: DbHandle, id: string) {
  const row = await c.getById(db, s.departments, id);
  return row === null ? null : toDepartment(row, await departmentMembersFor(db, [id]));
}

const cleanDeptName = (raw: string) => {
  const name = raw.trim();
  if (!name || name.length > 128) fail('INVALID_INPUT', '部门名称须为 1 到 128 个字符');
  return name;
};

export async function createDepartment(db: Database, input: DepartmentInput) {
  const name = cleanDeptName(input.name);
  const [row] = await db
    .insert(s.departments)
    .values({ id: newId('department'), name })
    .onConflictDoNothing()
    .returning();
  if (!row) fail('CONFLICT', '部门名称已存在');
  return toDepartment(row, []);
}

export async function updateDepartment(db: Database, id: string, input: DepartmentInput) {
  const name = cleanDeptName(input.name);
  if (
    await c.existsWhere(
      db,
      s.departments,
      and(eq(s.departments.name, name), ne(s.departments.id, id)),
    )
  )
    fail('CONFLICT', '部门名称已存在');
  if (
    !(await c.updateAny(db, s.departments, eq(s.departments.id, id), {
      name,
      updatedAt: new Date(),
    }))
  )
    fail('NOT_FOUND', '部门不存在');
  const department = await getDepartmentById(db, id);
  if (!department) fail('NOT_FOUND', '部门不存在');
  return department;
}

export async function deleteDepartment(db: Database, id: string) {
  if (!(await c.deleteById(db, s.departments, id))) fail('NOT_FOUND', '部门不存在');
}

export async function setDepartmentMembers(
  db: Database,
  id: string,
  input: DepartmentMembersInput,
) {
  await db.transaction(async (tx) => {
    if (!(await c.lockById(tx, s.departments, id))) fail('NOT_FOUND', '部门不存在');
    const ids = input.members.map((m) => m.businessId);
    if (new Set(ids).size !== ids.length) fail('INVALID_INPUT', '部门成员不能重复');
    if ((await Promise.all(ids.map((b) => hasBusinessHistory(tx, b)))).some((exists) => !exists)) {
      fail('INVALID_INPUT', '成员必须是已登记的业务身份');
    }
    await tx.delete(s.departmentMembers).where(eq(s.departmentMembers.departmentId, id));
    if (ids.length > 0) {
      await tx.delete(s.departmentMembers).where(inArray(s.departmentMembers.businessId, ids));
      await tx
        .insert(s.departmentMembers)
        .values(input.members.map((m) => ({ departmentId: id, ...m })));
    }
    await tx.update(s.departments).set({ updatedAt: new Date() }).where(eq(s.departments.id, id));
  });
  const department = await getDepartmentById(db, id);
  if (!department) fail('NOT_FOUND', '部门不存在');
  return department;
}

export const getDepartmentIdForBusinessId = (db: DbHandle, businessId: string) =>
  c.pickVal(
    db,
    s.departmentMembers,
    s.departmentMembers.departmentId,
    eq(s.departmentMembers.businessId, businessId),
  );

export async function costSummary(db: DbHandle, input: { days: number; groupBy: CostGroupBy }) {
  const since = utcWindowStart(input.days);
  const key =
    input.groupBy === 'user'
      ? s.agentRuns.initiatedBy
      : input.groupBy === 'department'
        ? s.agentRuns.departmentId
        : s.agentRuns.model;
  const label =
    input.groupBy === 'user'
      ? sql<string>`coalesce(${s.authUsers.name}, ${s.agentRuns.initiatedBy}, '未分配')`
      : input.groupBy === 'department'
        ? sql<string>`coalesce(${s.departments.name}, ${s.agentRuns.departmentId}, '未分配')`
        : sql<string>`coalesce(${s.agentRuns.model}, '未知模型')`;
  const groups = await db
    .select({
      key,
      label,
      runs: count(),
      costUsd: sql<number>`coalesce(sum(${s.agentRuns.costUsd}),0)::float`,
      inputTokens: sql<number>`coalesce(sum(${s.agentRuns.inputTokens}),0)::float`,
      outputTokens: sql<number>`coalesce(sum(${s.agentRuns.outputTokens}),0)::float`,
    })
    .from(s.agentRuns)
    .leftJoin(s.authUsers, eq(s.authUsers.businessId, s.agentRuns.initiatedBy))
    .leftJoin(s.departments, eq(s.departments.id, s.agentRuns.departmentId))
    .where(and(gte(s.agentRuns.startedAt, since), lt(s.agentRuns.startedAt, new Date())))
    .groupBy(key, label)
    .orderBy(sql`coalesce(sum(${s.agentRuns.costUsd}),0) desc`);
  return {
    ...input,
    since: since.toISOString(),
    groups: groups.map((row) => ({ ...row, key: row.key === null ? 'null:' : `value:${row.key}` })),
  };
}

export async function getAlertSettings(db: DbHandle): Promise<AlertSettings> {
  const row = await c.getById(db, s.platformSettings, 'singleton');
  return {
    runFailures: {
      enabled: row?.alertRunFailuresEnabled ?? ALERT_DEFAULTS.runFailures.enabled,
      threshold: row?.alertRunFailuresThreshold ?? ALERT_DEFAULTS.runFailures.threshold,
      windowMinutes: row?.alertRunFailuresWindowMinutes ?? ALERT_DEFAULTS.runFailures.windowMinutes,
    },
    queueFailed: {
      enabled: row?.alertQueueFailedEnabled ?? ALERT_DEFAULTS.queueFailed.enabled,
      threshold: row?.alertQueueFailedThreshold ?? ALERT_DEFAULTS.queueFailed.threshold,
    },
    queueWaiting: {
      enabled: row?.alertQueueWaitingEnabled ?? ALERT_DEFAULTS.queueWaiting.enabled,
      threshold: row?.alertQueueWaitingThreshold ?? ALERT_DEFAULTS.queueWaiting.threshold,
    },
    updatedAt: row?.updatedAt.toISOString() ?? new Date(0).toISOString(),
  };
}

const upsertSingletonSettings = (
  db: Database,
  values: Partial<Omit<typeof s.platformSettings.$inferInsert, 'id' | 'updatedAt' | 'updatedBy'>>,
  updatedBy?: string,
) => {
  const set = { ...values, updatedAt: new Date(), ...c.definedPatch({ updatedBy }) };
  return db
    .insert(s.platformSettings)
    .values({ id: 'singleton', ...set })
    .onConflictDoUpdate({ target: s.platformSettings.id, set });
};

export async function updateAlertSettings(db: Database, input: AlertSettings, updatedBy?: string) {
  await upsertSingletonSettings(
    db,
    {
      alertRunFailuresEnabled: input.runFailures.enabled,
      alertRunFailuresThreshold: input.runFailures.threshold,
      alertRunFailuresWindowMinutes: input.runFailures.windowMinutes,
      alertQueueFailedEnabled: input.queueFailed.enabled,
      alertQueueFailedThreshold: input.queueFailed.threshold,
      alertQueueWaitingEnabled: input.queueWaiting.enabled,
      alertQueueWaitingThreshold: input.queueWaiting.threshold,
    },
    updatedBy,
  );
  return getAlertSettings(db);
}

export async function getSloSettings(db: DbHandle): Promise<SloSettings> {
  const row = await c.getById(db, s.platformSettings, 'singleton');
  return {
    enabled: row?.sloEnabled ?? SLO_DEFAULTS.enabled,
    windowMinutes: row?.sloWindowMinutes ?? SLO_DEFAULTS.windowMinutes,
    runSuccessTarget:
      row?.sloRunSuccessTarget === undefined
        ? SLO_DEFAULTS.runSuccessTarget
        : Number(row.sloRunSuccessTarget),
    runP95LatencyMs: row?.sloRunP95LatencyMs ?? SLO_DEFAULTS.runP95LatencyMs,
    queueOldestWaitMs: row?.sloQueueOldestWaitMs ?? SLO_DEFAULTS.queueOldestWaitMs,
    providerErrorRateTarget:
      row?.sloProviderErrorRateTarget === undefined
        ? SLO_DEFAULTS.providerErrorRateTarget
        : Number(row.sloProviderErrorRateTarget),
  };
}

export async function updateSloSettings(db: Database, input: SloSettings, updatedBy?: string) {
  await upsertSingletonSettings(
    db,
    {
      sloEnabled: input.enabled,
      sloWindowMinutes: input.windowMinutes,
      sloRunSuccessTarget: String(input.runSuccessTarget),
      sloRunP95LatencyMs: input.runP95LatencyMs,
      sloQueueOldestWaitMs: input.queueOldestWaitMs,
      sloProviderErrorRateTarget: String(input.providerErrorRateTarget),
    },
    updatedBy,
  );
  return getSloSettings(db);
}

export async function listAlertRecipientBusinessIds(db: DbHandle) {
  return (
    await db
      .selectDistinct({ businessId: s.authUsers.businessId })
      .from(s.authUsers)
      .innerJoin(s.userRoles, eq(s.userRoles.businessId, s.authUsers.businessId))
      .innerJoin(s.roles, eq(s.roles.id, s.userRoles.roleId))
      .where(and(eq(s.roles.systemKey, 'admin'), eq(s.authUsers.disabled, false)))
  ).map((row) => row.businessId);
}

export const countRecentFailedRuns = (db: DbHandle, since: Date) =>
  c.countWhere(
    db,
    s.agentRuns,
    and(inArray(s.agentRuns.status, [...FAILED_RUN_STATUSES]), gte(s.agentRuns.endedAt, since)),
  );

export async function handoverChecklist(db: DbHandle, businessId: string) {
  const identity = await getIdentity(db, businessId);
  if (!identity) fail('NOT_FOUND', '业务身份不存在');
  const [account, agentRows, resourceRows, schedules, membership] = await Promise.all([
    c.pickOne(
      db,
      s.authUsers,
      { disabled: s.authUsers.disabled },
      eq(s.authUsers.businessId, businessId),
    ),
    db
      .select({ id: s.agents.id, name: s.agents.name })
      .from(s.agents)
      .where(eq(s.agents.ownerBusinessId, businessId))
      .orderBy(asc(s.agents.name)),
    Promise.all(
      Object.values(resourceTables).map((t) =>
        db
          .select({ id: t.id, name: t.name })
          .from(t)
          .where(eq(t.ownerBusinessId, businessId))
          .orderBy(asc(t.name)),
      ),
    ),
    db
      .select({
        id: s.agentSchedules.id,
        name: s.agentSchedules.name,
        agentName: s.agents.name,
        agentId: s.agentSchedules.agentId,
      })
      .from(s.agentSchedules)
      .innerJoin(s.agents, eq(s.agents.id, s.agentSchedules.agentId))
      .where(
        or(
          eq(s.agentSchedules.createdBy, businessId),
          eq(s.agentSchedules.executeAsBusinessId, businessId),
        ),
      )
      .orderBy(asc(s.agentSchedules.name)),
    db
      .select({
        id: s.departments.id,
        name: s.departments.name,
        isManager: s.departmentMembers.isManager,
      })
      .from(s.departmentMembers)
      .innerJoin(s.departments, eq(s.departments.id, s.departmentMembers.departmentId))
      .where(eq(s.departmentMembers.businessId, businessId)),
  ]);
  const items = {
    agents: agentRows,
    knowledgeBases: resourceRows[0] ?? [],
    dataDomains: resourceRows[1] ?? [],
    skills: resourceRows[2] ?? [],
    servers: resourceRows[3] ?? [],
    plugins: resourceRows[4] ?? [],
    runtimeEnvironments: resourceRows[5] ?? [],
    schedules,
  };
  return {
    businessId,
    name: identity.name,
    status: account
      ? account.disabled
        ? ('disabled' as const)
        : ('active' as const)
      : ('deleted' as const),
    counts: {
      agents: items.agents.length,
      knowledgeBases: items.knowledgeBases.length,
      dataDomains: items.dataDomains.length,
      skills: items.skills.length,
      servers: items.servers.length,
      plugins: items.plugins.length,
      runtimeEnvironments: items.runtimeEnvironments.length,
      schedules: items.schedules.length,
    },
    items,
    departments: membership,
  };
}

export function transferAll(
  db: Database,
  fromBusinessId: string,
  toBusinessId: string,
): Promise<HandoverTransferResult> {
  if (fromBusinessId === toBusinessId) fail('INVALID_INPUT', '接收人不能与原负责人相同');
  return db.transaction(async (tx) => {
    if (!(await getIdentity(tx, fromBusinessId))) fail('NOT_FOUND', '原业务身份不存在');
    const [target] = await tx
      .select({ id: s.authUsers.id })
      .from(s.authUsers)
      .where(and(eq(s.authUsers.businessId, toBusinessId), eq(s.authUsers.disabled, false)))
      .for('share');
    if (!target) fail('INVALID_INPUT', '接收人必须是启用账户');
    const checklist = await handoverChecklist(tx, fromBusinessId);
    const domainIds = checklist.items.dataDomains.map((r) => r.id);
    const baseIds = checklist.items.knowledgeBases.map((r) => r.id);
    const companionConditions = [
      ...(baseIds.length === 0
        ? []
        : [
            inArray(
              s.servers.id,
              tx
                .select({ id: s.knowledgeBases.serverId })
                .from(s.knowledgeBases)
                .where(inArray(s.knowledgeBases.id, baseIds)),
            ),
          ]),
      ...(domainIds.length === 0
        ? []
        : [
            and(
              eq(s.servers.kind, 'data_domain'),
              inArray(sql<string>`${s.servers.config}->>'dataDomainId'`, domainIds),
            ),
          ]),
    ];
    const companionRows =
      companionConditions.length === 0
        ? []
        : await tx
            .select({ id: s.servers.id })
            .from(s.servers)
            .where(or(...companionConditions));
    const serverIds = [
      ...new Set([...checklist.items.servers.map((r) => r.id), ...companionRows.map((r) => r.id)]),
    ];
    const { grants } = await getUserAccess(tx, toBusinessId);
    const required: Array<[number, PermissionId]> = [
      [checklist.counts.agents, 'agents.create'],
      [checklist.counts.knowledgeBases, 'knowledge.update'],
      [checklist.counts.dataDomains, 'data_domains.update'],
      [checklist.counts.skills, 'skills.update'],
      [serverIds.length, 'servers.update'],
      [checklist.counts.plugins, 'plugins.update'],
      [checklist.counts.runtimeEnvironments, 'runtime_environments.update'],
    ];
    if (
      required.some(
        ([countVal, permissionId]) =>
          countVal > 0 &&
          !grants.some(
            (g) =>
              g.permissionId === permissionId && (g.scope === 'own_data' || g.scope === 'platform'),
          ),
      )
    ) {
      fail('INVALID_INPUT', '接收人缺少待转资源的本人或平台管理权限');
    }
    const transferredAgentIds = new Set(checklist.items.agents.map((r) => r.id));
    const scheduleAllowed = await Promise.all(
      checklist.items.schedules.map(async (schedule) => {
        const relation = await getAgentRelation(tx, schedule.agentId, toBusinessId);
        const eff = transferredAgentIds.has(schedule.agentId)
          ? { ...relation, ownerBusinessId: toBusinessId, canUse: true, canMaintain: true }
          : relation;
        return (
          agentPermissionAllows(grants, 'agents.use', eff, toBusinessId) &&
          agentPermissionAllows(grants, 'schedules.manage', eff, toBusinessId)
        );
      }),
    );
    if (scheduleAllowed.some((allowed) => !allowed))
      fail('INVALID_INPUT', '接收人缺少执行待转定时任务所需的专家权限');
    const owner = { ownerBusinessId: toBusinessId, updatedAt: new Date() };
    const resourceIdsByKind: Record<ResourceKind, string[]> = {
      knowledge_base: baseIds,
      data_domain: domainIds,
      skill: checklist.items.skills.map((r) => r.id),
      server: serverIds,
      plugin: checklist.items.plugins.map((r) => r.id),
      runtime_environment: checklist.items.runtimeEnvironments.map((r) => r.id),
    };
    const [agentRows, resources, transferredSchedules] = await Promise.all([
      tx
        .update(s.agents)
        .set(owner)
        .where(
          and(
            eq(s.agents.ownerBusinessId, fromBusinessId),
            checklist.items.agents.length === 0
              ? sql`false`
              : inArray(s.agents.id, [...transferredAgentIds]),
          ),
        )
        .returning({ id: s.agents.id }),
      Promise.all(
        Object.entries(resourceTables).map(async ([resourceKind, table]) => {
          const kind = resourceKind as ResourceKind;
          const ids = resourceIdsByKind[kind];
          const rows = await tx
            .update(table)
            .set(owner)
            .where(
              and(
                ids.length === 0 ? sql`false` : inArray(table.id, ids),
                kind === 'server' ? undefined : eq(table.ownerBusinessId, fromBusinessId),
              ),
            )
            .returning({ id: table.id });
          return { resourceKind: kind, count: rows.length };
        }),
      ),
      tx
        .update(s.agentSchedules)
        .set({ executeAsBusinessId: toBusinessId, updatedAt: new Date() })
        .where(eq(s.agentSchedules.executeAsBusinessId, fromBusinessId))
        .returning({ id: s.agentSchedules.id }),
    ]);
    const transferred: HandoverTransferResult['transferred'] = [
      { resourceKind: 'agent', count: agentRows.length },
      ...resources,
      { resourceKind: 'schedule', count: transferredSchedules.length },
    ];
    return { transferred, total: transferred.reduce((total, row) => total + row.count, 0) };
  });
}
