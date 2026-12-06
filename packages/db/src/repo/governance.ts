import { fail } from '@agentport/core';
import {
  type AgentDefinition,
  agentPermissionAllows,
  ALERT_DEFAULTS,
  type AlertSettings,
  type BudgetInput,
  type BudgetScopeKind,
  type CostGroupBy,
  type Department,
  type DepartmentInput,
  type DepartmentMembersInput,
  FAILED_RUN_STATUSES,
  type GovernanceResource,
  type HandoverTransferResult,
  type PermissionId,
  type ResourceGrantInput,
  type ResourceKind,
  SLO_DEFAULTS,
  type SloSettings,
  utcMonthStart,
  utcWindowStart,
} from '@agentport/shared';
import { and, asc, count, desc, eq, getTableColumns, gte, inArray, lt, ne, or, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { findMissingBusinessIds, getAgentRelation, getIdentity, getUserAccess, hasBusinessHistory } from './access.js';
import * as C from './crud.js';
import { createNotification, type CursorPage, cursorValueSql, keysetPage, type LoadArgs } from './crud.js';
import { ilikeContains } from './like.js';
import { enqueueWebhookEvent } from './security.js';

const {
  agentRuns: ar,
  agentSchedules: asch,
  agents: ag,
  authUsers: au,
  budgetLimits: bl,
  dataDomainQueryLogs: ddql,
  departmentMembers: dm,
  departments: dep,
  knowledgeBases: kb,
  knowledgeDocuments: kd,
  platformSettings: ps,
  resourceGrants: rg,
  servers: sv,
} = S;

const { resourceTables, listAlertRecipientBusinessIds } = C;
export { listAlertRecipientBusinessIds, resourceTables };

// ── Resources & Grants ────────────────────────────────────────────────────────

export async function listGovernanceResources(
  db: DbHandle,
  kind: ResourceKind,
  i: { q?: string | undefined; cursor?: string | undefined; limit: number },
): Promise<CursorPage<GovernanceResource> | null> {
  const t = resourceTables[kind];
  const page = await keysetPage(db, {
    table: t,
    cursor: i.cursor,
    limit: i.limit,
    column: t.name,
    direction: 'asc',
    valueCursor: (r) => r.name,
    cursorKind: 'text',
    where: [i.q ? ilikeContains(t.name, i.q) : undefined],
    load: ({ where, limit }: LoadArgs) =>
      db
        .select({ id: t.id, name: t.name, ownerBusinessId: t.ownerBusinessId, ownerName: au.name })
        .from(t)
        .leftJoin(au, eq(au.businessId, t.ownerBusinessId))
        .where(where)
        .orderBy(asc(t.name), asc(t.id))
        .limit(limit),
  });
  return (
    page && {
      items: page.items.map((r) => ({ resourceKind: kind, ...r })),
      nextCursor: page.nextCursor,
    }
  );
}

const withAccount = <
  T extends { businessId: string; name: string | null; userId: string | null; disabled: boolean | null },
>({
  userId,
  disabled,
  ...r
}: T) => ({ ...r, name: r.name ?? r.businessId, accountActive: userId !== null && disabled === false });

export async function listResourceGrants(db: DbHandle, kind: ResourceKind, resourceId: string) {
  const rows = await db
    .select({
      ...C.pickCols(rg, 'resourceKind', 'resourceId', 'businessId', 'canUse', 'canManage'),
      name: au.name,
      userId: au.id,
      disabled: au.disabled,
    })
    .from(rg)
    .leftJoin(au, eq(au.businessId, rg.businessId))
    .where(and(eq(rg.resourceKind, kind), eq(rg.resourceId, resourceId)))
    .orderBy(asc(rg.businessId));
  return rows.map(withAccount);
}

export function upsertResourceGrant(db: Database, i: ResourceGrantInput) {
  if (!i.canUse && !i.canManage) fail('INVALID_INPUT', '至少授予使用或管理权限');
  return db.transaction(async (tx) => {
    const t = resourceTables[i.resourceKind];
    if (!(await C.existsWhere(tx, t, eq(t.id, i.resourceId)))) fail('NOT_FOUND', '资源不存在');
    if (!(await hasBusinessHistory(tx, i.businessId))) fail('INVALID_INPUT', '成员必须是已登记的业务身份');
    await C.upsertOne(tx, rg, { id: newId('resourceGrant'), ...i }, [rg.resourceKind, rg.resourceId, rg.businessId], {
      canUse: i.canUse,
      canManage: i.canManage,
      updatedAt: new Date(),
    });
    const m = (await listResourceGrants(tx, i.resourceKind, i.resourceId)).find((r) => r.businessId === i.businessId);
    if (!m) fail('NOT_FOUND', '资源授权不存在');
    return m;
  });
}

export async function deleteResourceGrant(db: Database, kind: ResourceKind, resourceId: string, businessId: string) {
  if (
    !(await C.deleteWhere(
      db,
      rg,
      eq(rg.resourceKind, kind),
      eq(rg.resourceId, resourceId),
      eq(rg.businessId, businessId),
    ))
  )
    fail('NOT_FOUND', '资源授权不存在');
}

// ── Departments ───────────────────────────────────────────────────────────────

function departmentMembersFor(db: DbHandle, ids: string[]) {
  if (ids.length === 0) return Promise.resolve([]);
  return db
    .select({
      departmentId: dm.departmentId,
      businessId: dm.businessId,
      isManager: dm.isManager,
      name: au.name,
      userId: au.id,
      disabled: au.disabled,
    })
    .from(dm)
    .leftJoin(au, eq(au.businessId, dm.businessId))
    .where(inArray(dm.departmentId, ids))
    .orderBy(asc(dm.businessId));
}

const toDepartment = (
  r: typeof dep.$inferSelect,
  members: Awaited<ReturnType<typeof departmentMembersFor>>,
): Department => ({
  ...r,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
  members: members.filter((m) => m.departmentId === r.id).map(({ departmentId: _, ...m }) => withAccount(m)),
});

export async function listDepartments(
  db: DbHandle,
  i: { cursor?: string | undefined; limit: number },
): Promise<CursorPage<Department> | null> {
  const page = await C.listKeyset(db, dep, {
    cursor: i.cursor,
    limit: i.limit,
    column: dep.name,
    direction: 'asc',
    valueCursor: (r) => r.name,
    cursorKind: 'text',
  });
  if (!page) return null;
  const members = await departmentMembersFor(
    db,
    page.items.map((r) => r.id),
  );
  return { items: page.items.map((r) => toDepartment(r, members)), nextCursor: page.nextCursor };
}

async function getDepartmentById(db: DbHandle, id: string) {
  const r = await C.getById(db, dep, id);
  return r && toDepartment(r, await departmentMembersFor(db, [id]));
}

function normalizeDeptName(raw: string) {
  const name = raw.trim();
  if (!name || name.length > 128) fail('INVALID_INPUT', '部门名称须为 1 到 128 个字符');
  return name;
}

export async function createDepartment(db: Database, i: DepartmentInput) {
  const row = await C.insertIgnore(db, dep, {
    id: newId('department'),
    name: normalizeDeptName(i.name),
  });
  if (!row) fail('CONFLICT', '部门名称已存在');
  return toDepartment(row, []);
}

export async function updateDepartment(db: Database, id: string, i: DepartmentInput) {
  const name = normalizeDeptName(i.name);
  if (await C.existsWhere(db, dep, eq(dep.name, name), ne(dep.id, id))) fail('CONFLICT', '部门名称已存在');
  if (!(await C.updateExists(db, dep, { name, updatedAt: new Date() }, eq(dep.id, id))))
    fail('NOT_FOUND', '部门不存在');
  const d = await getDepartmentById(db, id);
  if (!d) fail('NOT_FOUND', '部门不存在');
  return d;
}

export async function deleteDepartment(db: Database, id: string) {
  if (!(await C.deleteById(db, dep, id))) fail('NOT_FOUND', '部门不存在');
}

export async function setDepartmentMembers(db: Database, id: string, i: DepartmentMembersInput) {
  const members = [...i.members].sort((a, b) =>
    a.businessId < b.businessId ? -1 : a.businessId > b.businessId ? 1 : 0,
  );
  const ids = members.map((m) => m.businessId);
  if (new Set(ids).size !== ids.length) fail('INVALID_INPUT', '部门成员不能重复');
  await C.rethrowUnique(
    () =>
      db.transaction(async (tx) => {
        if (!(await C.forUpd(tx, dep, eq(dep.id, id)))) fail('NOT_FOUND', '部门不存在');
        if ((await findMissingBusinessIds(tx, ids)).length > 0) fail('INVALID_INPUT', '成员必须是已登记的业务身份');
        await tx.delete(dm).where(eq(dm.departmentId, id));
        if (ids.length > 0) {
          await tx.delete(dm).where(inArray(dm.businessId, ids));
          await tx.insert(dm).values(members.map((m) => ({ departmentId: id, ...m })));
        }
        await tx.update(dep).set({ updatedAt: new Date() }).where(eq(dep.id, id));
      }),
    (err) => {
      if (C.isPgConstraint(err, ['23505'], 'department_members_business_idx'))
        fail('CONFLICT', '部分成员刚被分配到其他部门，请刷新后重试');
      throw err;
    },
  );
  const d = await getDepartmentById(db, id);
  if (!d) fail('NOT_FOUND', '部门不存在');
  return d;
}

export const getDepartmentIdForBusinessId = async (db: DbHandle, businessId: string) =>
  (await C.getOne(db, dm, eq(dm.businessId, businessId)))?.departmentId ?? null;

// ── Budgets & Quotas ──────────────────────────────────────────────────────────

function monthWindow(now = new Date()) {
  const since = utcMonthStart(now);
  return {
    since,
    until: new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth() + 1, 1)),
    key: now.toISOString().slice(0, 7),
  };
}

const scopeTable = (kind: Exclude<BudgetScopeKind, 'user'>) =>
  kind === 'department' ? dep : kind === 'agent' ? ag : resourceTables[kind];

async function budgetScopeNames(db: DbHandle, kind: BudgetScopeKind, ids: string[]) {
  const uniq = [...new Set(ids)];
  if (uniq.length === 0) return new Map<string, string>();
  const rows =
    kind === 'user'
      ? await db.select({ id: au.businessId, name: au.name }).from(au).where(inArray(au.businessId, uniq))
      : await db
          .select({ id: scopeTable(kind).id, name: scopeTable(kind).name })
          .from(scopeTable(kind))
          .where(inArray(scopeTable(kind).id, uniq));
  return new Map(rows.map((r) => [r.id, r.name]));
}

async function budgetScopeName(db: DbHandle, kind: BudgetScopeKind, id: string) {
  if (kind === 'user') return (await getIdentity(db, id))?.name ?? null;
  return (await budgetScopeNames(db, kind, [id])).get(id) ?? null;
}

async function usedBudgets(db: DbHandle, kind: BudgetScopeKind, ids: string[]) {
  const uniq = [...new Set(ids)];
  if (uniq.length === 0) return new Map<string, number>();
  const { since, until } = monthWindow();
  if (kind === 'knowledge_base' || kind === 'data_domain') {
    const [tbl, idCol, extra] =
      kind === 'knowledge_base'
        ? ([kd, kd.baseId, undefined] as const)
        : ([ddql, ddql.dataDomainId, and(gte(ddql.createdAt, since), lt(ddql.createdAt, until))] as const);
    const rows = await db
      .select({ id: idCol, used: count() })
      .from(tbl)
      .where(and(inArray(idCol, uniq), extra))
      .groupBy(idCol);
    return new Map(rows.map((r) => [r.id, Number(r.used)]));
  }
  const col = kind === 'agent' ? ar.agentId : kind === 'user' ? ar.initiatedBy : ar.departmentId;
  const rows = await db
    .select({ id: col, used: sql<number>`coalesce(sum(${ar.costUsd}),0)::float` })
    .from(ar)
    .where(and(inArray(col, uniq), gte(ar.startedAt, since), lt(ar.startedAt, until)))
    .groupBy(col);
  return new Map(rows.flatMap((r) => (r.id === null ? [] : [[r.id, r.used]])));
}

const usedBudget = async (db: DbHandle, kind: BudgetScopeKind, id: string) =>
  (await usedBudgets(db, kind, [id])).get(id) ?? 0;

const formatBudget = (r: typeof bl.$inferSelect, scopeName: string, used: number) => ({
  ...r,
  scopeName,
  limitValue: Number(r.limitValue),
  alertRatio: Number(r.alertRatio),
  used,
  updatedAt: r.updatedAt.toISOString(),
});

export async function listBudgetStatuses(db: DbHandle, i: { cursor?: string | undefined; limit: number }) {
  const page = await keysetPage(db, {
    table: bl,
    cursor: i.cursor,
    limit: i.limit,
    column: bl.updatedAt,
    direction: 'desc',
    valueCursor: (r) => r.cursorValue,
    cursorKind: 'timestamp',
    where: [],
    load: ({ where, limit }: LoadArgs) =>
      db
        .select({ ...getTableColumns(bl), cursorValue: cursorValueSql(bl.updatedAt) })
        .from(bl)
        .where(where)
        .orderBy(desc(bl.updatedAt), desc(bl.id))
        .limit(limit),
  });
  if (!page) return null;
  const namesByKind = new Map<BudgetScopeKind, Map<string, string>>();
  const usedByKind = new Map<BudgetScopeKind, Map<string, number>>();
  await Promise.all(
    [...Map.groupBy(page.items, (r) => r.scopeKind)].map(async ([kind, rows]) => {
      const ids = rows.map((r) => r.scopeId);
      const [names, used] = await Promise.all([budgetScopeNames(db, kind, ids), usedBudgets(db, kind, ids)]);
      namesByKind.set(kind, names);
      usedByKind.set(kind, used);
    }),
  );
  return {
    items: page.items.map(({ cursorValue: _, ...r }) =>
      formatBudget(
        r,
        namesByKind.get(r.scopeKind)?.get(r.scopeId) ?? r.scopeId,
        usedByKind.get(r.scopeKind)?.get(r.scopeId) ?? 0,
      ),
    ),
    nextCursor: page.nextCursor,
  };
}

export async function upsertBudget(db: Database, i: BudgetInput) {
  const expected =
    i.scopeKind === 'knowledge_base' ? 'documents' : i.scopeKind === 'data_domain' ? 'queries_month' : 'cost_usd_month';
  if (i.metric !== expected) fail('INVALID_INPUT', '预算范围与指标不匹配');
  const okNum = (v: number, max = Infinity) => Number.isFinite(v) && v >= 0 && v <= max;
  if (!okNum(i.limitValue) || !okNum(i.alertRatio, 1)) fail('INVALID_INPUT', '预算限额或告警比例无效');
  const scopeName = await budgetScopeName(db, i.scopeKind, i.scopeId);
  if (scopeName === null) fail('INVALID_INPUT', '预算范围不存在');
  const values = {
    scopeKind: i.scopeKind,
    scopeId: i.scopeId,
    metric: i.metric,
    limitValue: String(i.limitValue),
    alertRatio: String(i.alertRatio),
    enabled: i.enabled,
  };
  const row = await C.upsertOne(
    db,
    bl,
    { id: newId('budgetLimit'), ...values },
    [bl.scopeKind, bl.scopeId, bl.metric],
    { ...values, updatedAt: new Date() },
  );
  return formatBudget(row, scopeName, await usedBudget(db, row.scopeKind, row.scopeId));
}

export async function deleteBudget(db: Database, id: string) {
  if (!(await C.deleteById(db, bl, id))) fail('NOT_FOUND', '预算不存在');
}

const SCOPE_LABELS: Record<BudgetScopeKind, string> = {
  user: '用户',
  department: '部门',
  agent: '专家',
  knowledge_base: '知识库',
  data_domain: '数据域',
};

export async function assertRunBudget(
  tx: Transaction,
  i: { agentId: string; initiatedBy: string | null; definition?: AgentDefinition | null },
) {
  const deptId = i.initiatedBy === null ? null : await getDepartmentIdForBusinessId(tx, i.initiatedBy);
  const scopes = [
    and(eq(bl.scopeKind, 'agent'), eq(bl.scopeId, i.agentId)),
    ...(i.initiatedBy !== null ? [and(eq(bl.scopeKind, 'user'), eq(bl.scopeId, i.initiatedBy))] : []),
    ...(deptId !== null ? [and(eq(bl.scopeKind, 'department'), eq(bl.scopeId, deptId))] : []),
  ];
  const rows = await tx
    .select()
    .from(bl)
    .where(and(or(...scopes), eq(bl.metric, 'cost_usd_month')))
    .orderBy(bl.id)
    .for('update');
  await Promise.all(
    rows
      .filter((r) => r.enabled)
      .map(async (r) => {
        const used = await usedBudget(tx, r.scopeKind, r.scopeId);
        const limit = Number(r.limitValue);
        if (used >= limit)
          fail(
            'BUDGET_EXCEEDED',
            `${SCOPE_LABELS[r.scopeKind]}本月预算已用尽（已用 $${used.toFixed(2)} / 上限 $${limit.toFixed(2)}）`,
          );
      }),
  );
  if (!rows.some((r) => r.scopeKind === 'agent')) {
    const [agent] = await tx.select({ limit: ag.monthlyBudgetUsd }).from(ag).where(eq(ag.id, i.agentId)).limit(1);
    const limit = i.definition
      ? i.definition.agent.monthlyBudgetUsd
      : agent?.limit == null
        ? null
        : Number(agent.limit);
    if (limit !== null) {
      const used = await usedBudget(tx, 'agent', i.agentId);
      if (used >= limit)
        fail('BUDGET_EXCEEDED', `专家本月预算已用尽（已用 $${used.toFixed(2)} / 上限 $${limit.toFixed(2)}）`);
    }
  }
}

async function assertQuota(db: DbHandle, kind: 'knowledge_base' | 'data_domain', id: string, add = 1) {
  const row = await C.getOne(
    db,
    bl,
    eq(bl.scopeKind, kind),
    eq(bl.scopeId, id),
    eq(bl.metric, kind === 'knowledge_base' ? 'documents' : 'queries_month'),
    eq(bl.enabled, true),
  );
  if (!row) return;
  const used = await usedBudget(db, kind, id);
  const limit = Number(row.limitValue);
  if (used + add > limit)
    fail(
      'BUDGET_EXCEEDED',
      kind === 'knowledge_base'
        ? `知识库文档配额已用尽（已用 ${used} / 上限 ${limit}）`
        : `数据域本月查询配额已用尽（已用 ${used} / 上限 ${limit}）`,
    );
}

export const assertKnowledgeDocumentQuota = (db: DbHandle, baseId: string, add = 1) =>
  assertQuota(db, 'knowledge_base', baseId, add);
export const assertDataDomainQueryQuota = (db: DbHandle, dataDomainId: string) =>
  assertQuota(db, 'data_domain', dataDomainId);

async function notifyBudget(db: Database, kind: BudgetScopeKind, id: string) {
  const row = await C.getOne(db, bl, eq(bl.scopeKind, kind), eq(bl.scopeId, id), eq(bl.enabled, true));
  if (!row) return;
  const used = await usedBudget(db, kind, id);
  const limit = Number(row.limitValue);
  if (used < limit * Number(row.alertRatio)) return;
  const tier = used >= limit ? 'exceeded' : 'alert';
  const name = (await budgetScopeName(db, kind, id)) ?? id;
  const extraQ =
    kind === 'department'
      ? db
          .select({ businessId: dm.businessId })
          .from(dm)
          .innerJoin(au, eq(au.businessId, dm.businessId))
          .where(and(eq(dm.departmentId, id), eq(dm.isManager, true), eq(au.disabled, false)))
      : kind === 'knowledge_base' || kind === 'data_domain'
        ? db
            .select({ businessId: au.businessId })
            .from(resourceTables[kind])
            .innerJoin(au, eq(au.businessId, resourceTables[kind].ownerBusinessId))
            .where(and(eq(resourceTables[kind].id, id), eq(au.disabled, false)))
        : Promise.resolve([]);
  const [admins, extra] = await Promise.all([listAlertRecipientBusinessIds(db), extraQ]);
  const recipients = new Set([...admins, ...extra.map((e) => e.businessId), ...(kind === 'user' ? [id] : [])]);
  const sourceId = `budget:${kind}:${id}:${row.metric}:${monthWindow().key}:${tier}`;
  const payload = JSON.stringify({ kind, scopeId: id, name, used, limit, metric: row.metric, tier });
  const title = `${SCOPE_LABELS[kind]}${tier === 'exceeded' ? '预算或配额已用尽' : '预算或配额即将用尽'}`;
  await Promise.all(
    [...recipients].map((businessId) =>
      db.transaction(async (tx) => {
        await createNotification(tx, {
          businessId,
          kind: 'budget_alert',
          title,
          body: `「${name}」已使用 ${used}，限额 ${limit}`,
          link: '/governance?tab=budgets',
          sourceId,
        });
        await enqueueWebhookEvent(tx, { eventType: 'budget.alert', sourceId, ownerBusinessId: businessId, payload });
      }),
    ),
  );
}

export const notifyKnowledgeDocumentQuota = (db: Database, baseId: string) =>
  notifyBudget(db, 'knowledge_base', baseId);
export const notifyDataDomainQueryQuota = (db: Database, dataDomainId: string) =>
  notifyBudget(db, 'data_domain', dataDomainId);
export const notifyRunBudgets = async (
  db: Database,
  i: { initiatedBy: string | null; departmentId: string | null },
) => {
  await Promise.all([
    ...(i.initiatedBy !== null ? [notifyBudget(db, 'user', i.initiatedBy)] : []),
    ...(i.departmentId !== null ? [notifyBudget(db, 'department', i.departmentId)] : []),
  ]);
};

// ── Handover ──────────────────────────────────────────────────────────────────

export async function handoverChecklist(db: DbHandle, businessId: string) {
  const identity = await getIdentity(db, businessId);
  if (!identity) fail('NOT_FOUND', '业务身份不存在');
  const [account, agentRows, resourceRows, schedules, departments] = await Promise.all([
    C.getOne(db, au, eq(au.businessId, businessId)),
    db.select({ id: ag.id, name: ag.name }).from(ag).where(eq(ag.ownerBusinessId, businessId)).orderBy(asc(ag.name)),
    Promise.all(
      Object.values(resourceTables).map((t) =>
        db.select({ id: t.id, name: t.name }).from(t).where(eq(t.ownerBusinessId, businessId)).orderBy(asc(t.name)),
      ),
    ),
    db
      .select({ id: asch.id, name: asch.name, agentName: ag.name, agentId: asch.agentId })
      .from(asch)
      .innerJoin(ag, eq(ag.id, asch.agentId))
      .where(or(eq(asch.createdBy, businessId), eq(asch.executeAsBusinessId, businessId)))
      .orderBy(asc(asch.name)),
    db
      .select({ id: dep.id, name: dep.name, isManager: dm.isManager })
      .from(dm)
      .innerJoin(dep, eq(dep.id, dm.departmentId))
      .where(eq(dm.businessId, businessId)),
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
  const counts = Object.fromEntries(Object.entries(items).map(([k, v]) => [k, v.length])) as Record<
    keyof typeof items,
    number
  >;
  return {
    businessId,
    name: identity.name,
    status: account ? (account.disabled ? ('disabled' as const) : ('active' as const)) : ('deleted' as const),
    counts,
    items,
    departments,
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
      .select({ id: au.id })
      .from(au)
      .where(and(eq(au.businessId, toBusinessId), eq(au.disabled, false)))
      .for('share');
    if (!target) fail('INVALID_INPUT', '接收人必须是启用账户');
    const cl = await handoverChecklist(tx, fromBusinessId);
    const baseIds = cl.items.knowledgeBases.map((r) => r.id);
    const domainIds = cl.items.dataDomains.map((r) => r.id);
    const compConds = [
      ...(baseIds.length
        ? [inArray(sv.id, tx.select({ id: kb.serverId }).from(kb).where(inArray(kb.id, baseIds)))]
        : []),
      ...(domainIds.length
        ? [and(eq(sv.kind, 'data_domain'), inArray(sql<string>`${sv.config}->>'dataDomainId'`, domainIds))]
        : []),
    ];
    const compRows = compConds.length
      ? await tx
          .select({ id: sv.id })
          .from(sv)
          .where(or(...compConds))
      : [];
    const serverIds = [...new Set([...cl.items.servers.map((r) => r.id), ...compRows.map((r) => r.id)])];
    const { grants } = await getUserAccess(tx, toBusinessId);
    const req: [number, PermissionId][] = [
      [cl.counts.agents, 'agents.create'],
      [cl.counts.knowledgeBases, 'knowledge.update'],
      [cl.counts.dataDomains, 'data_domains.update'],
      [cl.counts.skills, 'skills.update'],
      [serverIds.length, 'servers.update'],
      [cl.counts.plugins, 'plugins.update'],
      [cl.counts.runtimeEnvironments, 'runtime_environments.update'],
    ];
    if (
      req.some(
        ([n, pid]) =>
          n > 0 && !grants.some((g) => g.permissionId === pid && (g.scope === 'own_data' || g.scope === 'platform')),
      )
    )
      fail('INVALID_INPUT', '接收人缺少待转资源的本人或平台管理权限');
    const movedAgents = new Set(cl.items.agents.map((r) => r.id));
    const schedOk = await Promise.all(
      cl.items.schedules.map(async (s) => {
        const rel = await getAgentRelation(tx, s.agentId, toBusinessId);
        const eff = movedAgents.has(s.agentId)
          ? { ...rel, ownerBusinessId: toBusinessId, canUse: true, canMaintain: true }
          : rel;
        return (
          agentPermissionAllows(grants, 'agents.use', eff, toBusinessId) &&
          agentPermissionAllows(grants, 'schedules.manage', eff, toBusinessId)
        );
      }),
    );
    if (schedOk.some((ok) => !ok)) fail('INVALID_INPUT', '接收人缺少执行待转定时任务所需的专家权限');
    const owner = { ownerBusinessId: toBusinessId, updatedAt: new Date() };
    const byKind = {
      knowledge_base: baseIds,
      data_domain: domainIds,
      skill: cl.items.skills.map((r) => r.id),
      server: serverIds,
      plugin: cl.items.plugins.map((r) => r.id),
      runtime_environment: cl.items.runtimeEnvironments.map((r) => r.id),
    };
    const [agentCnt, resCnts, schedCnt] = await Promise.all([
      cl.items.agents.length
        ? C.updateCount(tx, ag, owner, eq(ag.ownerBusinessId, fromBusinessId), inArray(ag.id, [...movedAgents]))
        : Promise.resolve(0),
      Promise.all(
        (Object.entries(resourceTables) as [ResourceKind, (typeof resourceTables)[ResourceKind]][]).map(
          async ([kind, t]) => ({
            resourceKind: kind,
            count: byKind[kind].length
              ? await C.updateCount(
                  tx,
                  t,
                  owner,
                  inArray(t.id, byKind[kind]),
                  kind === 'server' ? undefined : eq(t.ownerBusinessId, fromBusinessId),
                )
              : 0,
          }),
        ),
      ),
      C.updateCount(
        tx,
        asch,
        { executeAsBusinessId: toBusinessId, updatedAt: new Date() },
        eq(asch.executeAsBusinessId, fromBusinessId),
      ),
    ]);
    const transferred: HandoverTransferResult['transferred'] = [
      { resourceKind: 'agent', count: agentCnt },
      ...resCnts,
      { resourceKind: 'schedule', count: schedCnt },
    ];
    return { transferred, total: transferred.reduce((s, r) => s + r.count, 0) };
  });
}

// ── Reporting & Platform alert/SLO settings ───────────────────────────────────

export async function costSummary(db: DbHandle, i: { days: number; groupBy: CostGroupBy }) {
  const since = utcWindowStart(i.days);
  const key = i.groupBy === 'user' ? ar.initiatedBy : i.groupBy === 'department' ? ar.departmentId : ar.model;
  const label =
    i.groupBy === 'user'
      ? sql<string>`coalesce(${au.name}, ${ar.initiatedBy}, '未分配')`
      : i.groupBy === 'department'
        ? sql<string>`coalesce(${dep.name}, ${ar.departmentId}, '未分配')`
        : sql<string>`coalesce(${ar.model}, '未知模型')`;
  const groups = await db
    .select({
      key,
      label,
      runs: count(),
      costUsd: sql<number>`coalesce(sum(${ar.costUsd}),0)::float`,
      inputTokens: sql<number>`coalesce(sum(${ar.inputTokens}),0)::float`,
      outputTokens: sql<number>`coalesce(sum(${ar.outputTokens}),0)::float`,
    })
    .from(ar)
    .leftJoin(au, eq(au.businessId, ar.initiatedBy))
    .leftJoin(dep, eq(dep.id, ar.departmentId))
    .where(and(gte(ar.startedAt, since), lt(ar.startedAt, new Date())))
    .groupBy(key, label)
    .orderBy(sql`coalesce(sum(${ar.costUsd}),0) desc`);
  return {
    ...i,
    since: since.toISOString(),
    groups: groups.map((r) => ({ ...r, key: r.key === null ? 'null:' : `value:${r.key}` })),
  };
}

export async function getAlertSettings(db: DbHandle): Promise<AlertSettings> {
  const [r, d] = [await C.getById(db, ps, 'singleton'), ALERT_DEFAULTS];
  return {
    runFailures: {
      enabled: r?.alertRunFailuresEnabled ?? d.runFailures.enabled,
      threshold: r?.alertRunFailuresThreshold ?? d.runFailures.threshold,
      windowMinutes: r?.alertRunFailuresWindowMinutes ?? d.runFailures.windowMinutes,
    },
    queueFailed: {
      enabled: r?.alertQueueFailedEnabled ?? d.queueFailed.enabled,
      threshold: r?.alertQueueFailedThreshold ?? d.queueFailed.threshold,
    },
    queueWaiting: {
      enabled: r?.alertQueueWaitingEnabled ?? d.queueWaiting.enabled,
      threshold: r?.alertQueueWaitingThreshold ?? d.queueWaiting.threshold,
    },
    updatedAt: r?.updatedAt.toISOString() ?? new Date(0).toISOString(),
  };
}

async function upsertPlatformSingleton(db: Database, values: Partial<typeof ps.$inferInsert>, updatedBy?: string) {
  const row = { ...values, updatedAt: new Date(), ...(updatedBy !== undefined ? { updatedBy } : {}) };
  await C.upsertOne(db, ps, { id: 'singleton', ...row }, ps.id, row);
}

export async function updateAlertSettings(db: Database, i: AlertSettings, updatedBy?: string) {
  await upsertPlatformSingleton(
    db,
    {
      alertRunFailuresEnabled: i.runFailures.enabled,
      alertRunFailuresThreshold: i.runFailures.threshold,
      alertRunFailuresWindowMinutes: i.runFailures.windowMinutes,
      alertQueueFailedEnabled: i.queueFailed.enabled,
      alertQueueFailedThreshold: i.queueFailed.threshold,
      alertQueueWaitingEnabled: i.queueWaiting.enabled,
      alertQueueWaitingThreshold: i.queueWaiting.threshold,
    },
    updatedBy,
  );
  return getAlertSettings(db);
}

export async function getSloSettings(db: DbHandle): Promise<SloSettings> {
  const [r, s] = [await C.getById(db, ps, 'singleton'), SLO_DEFAULTS];
  return {
    enabled: r?.sloEnabled ?? s.enabled,
    windowMinutes: r?.sloWindowMinutes ?? s.windowMinutes,
    runSuccessTarget: r?.sloRunSuccessTarget === undefined ? s.runSuccessTarget : Number(r.sloRunSuccessTarget),
    runP95LatencyMs: r?.sloRunP95LatencyMs ?? s.runP95LatencyMs,
    queueOldestWaitMs: r?.sloQueueOldestWaitMs ?? s.queueOldestWaitMs,
    providerErrorRateTarget:
      r?.sloProviderErrorRateTarget === undefined ? s.providerErrorRateTarget : Number(r.sloProviderErrorRateTarget),
  };
}

export async function updateSloSettings(db: Database, i: SloSettings, updatedBy?: string): Promise<SloSettings> {
  await upsertPlatformSingleton(
    db,
    {
      sloEnabled: i.enabled,
      sloWindowMinutes: i.windowMinutes,
      sloRunSuccessTarget: String(i.runSuccessTarget),
      sloRunP95LatencyMs: i.runP95LatencyMs,
      sloQueueOldestWaitMs: i.queueOldestWaitMs,
      sloProviderErrorRateTarget: String(i.providerErrorRateTarget),
    },
    updatedBy,
  );
  return getSloSettings(db);
}

export const countRecentFailedRuns = (db: DbHandle, since: Date) =>
  C.countWhere(db, ar, inArray(ar.status, [...FAILED_RUN_STATUSES]), gte(ar.endedAt, since));
