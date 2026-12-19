import { fail } from '@agentport/core';
import * as SH from '@agentport/shared';
import { and, asc, count, eq, gte, inArray, lt, ne, or, type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { findMissingBusinessIds, getAgentRelation, getIdentity, getUserAccess, hasBusinessHistory } from './access.js';
import * as C from './crud.js';
import { ilikeContains } from './like.js';
import { enqueueWebhookEvent } from './security.js';

const { agentRuns: ar, agentSchedules: asch, agents: ag, authUsers: au } = S;
const { budgetLimits: bl, dataDomainQueryLogs: ddql, departmentMembers: dm, departments: dep } = S;
const { knowledgeBases: kb, knowledgeDocuments: kd, resourceGrants: rg, servers: sv } = S;
const { resourceTables, listAlertRecipientBusinessIds } = C;
export { listAlertRecipientBusinessIds, resourceTables };

const [depC, blC] = [C.entityCrud(dep), C.entityCrud(bl)];
const acctCols = { name: au.name, userId: au.id, disabled: au.disabled };
type AcctFields = { businessId: string; name: string | null; userId: string | null; disabled: boolean | null };
const withAcct = <T extends AcctFields>({ userId, disabled, ...r }: T) => ({
  ...r,
  name: r.name ?? r.businessId,
  accountActive: userId !== null && disabled === false,
});

// ── Resources & Grants ────────────────────────────────────────────────────────

export async function listGovernanceResources(
  db: DbHandle,
  kind: SH.ResourceKind,
  i: { q?: string | undefined; cursor?: string | undefined; limit: number },
): Promise<C.CursorPage<SH.GovernanceResource> | null> {
  const t = resourceTables[kind];
  const cols = { id: t.id, name: t.name, ownerBusinessId: t.ownerBusinessId, ownerName: au.name };
  const page = await C.keysetPage(db, {
    table: t,
    cursor: i.cursor,
    limit: i.limit,
    column: t.name,
    direction: 'asc',
    valueCursor: (r) => r.name,
    cursorKind: 'text',
    where: [i.q ? ilikeContains(t.name, i.q) : undefined],
    load: ({ where, limit }: C.LoadArgs) =>
      db
        .select(cols)
        .from(t)
        .leftJoin(au, eq(au.businessId, t.ownerBusinessId))
        .where(where)
        .orderBy(...C.orderPair(t.name, t.id, 'asc'))
        .limit(limit),
  });
  return page && { items: page.items.map((r) => ({ resourceKind: kind, ...r })), nextCursor: page.nextCursor };
}

const queryGrants = async (db: DbHandle, kind: SH.ResourceKind, resId: string, biz?: string) =>
  (
    await db
      .select({ ...C.pickCols(rg, 'resourceKind', 'resourceId', 'businessId', 'canUse', 'canManage'), ...acctCols })
      .from(rg)
      .leftJoin(au, eq(au.businessId, rg.businessId))
      .where(C.whereAnd(eq(rg.resourceKind, kind), eq(rg.resourceId, resId), C.optEq(rg.businessId, biz)))
      .orderBy(asc(rg.businessId))
  ).map(withAcct);

export const listResourceGrants = (db: DbHandle, kind: SH.ResourceKind, resId: string) => queryGrants(db, kind, resId);
export async function deleteResourceGrant(db: DbHandle, kind: SH.ResourceKind, resId: string, biz: string) {
  if (!(await C.deleteWhere(db, rg, eq(rg.resourceKind, kind), eq(rg.resourceId, resId), eq(rg.businessId, biz))))
    fail('NOT_FOUND', '资源授权不存在');
}

export function upsertResourceGrant(db: DbHandle, i: SH.ResourceGrantInput) {
  if (!i.canUse && !i.canManage) fail('INVALID_INPUT', '至少授予使用或管理权限');
  return db.transaction(async (tx) => {
    const t = resourceTables[i.resourceKind];
    if (!(await C.existsWhere(tx, t, eq(t.id, i.resourceId)))) fail('NOT_FOUND', '资源不存在');
    if (!(await hasBusinessHistory(tx, i.businessId))) fail('INVALID_INPUT', '成员必须是已登记的业务身份');
    const set = { canUse: i.canUse, canManage: i.canManage, updatedAt: new Date() };
    await C.upsertOne(
      tx,
      rg,
      { id: newId('resourceGrant'), ...i },
      [rg.resourceKind, rg.resourceId, rg.businessId],
      set,
    );
    return (
      (await queryGrants(tx, i.resourceKind, i.resourceId, i.businessId))[0] ?? fail('NOT_FOUND', '资源授权不存在')
    );
  });
}

// ── Departments ───────────────────────────────────────────────────────────────

const deptMembersFor = (db: DbHandle, ids: string[]) =>
  ids.length === 0
    ? Promise.resolve([])
    : db
        .select({ departmentId: dm.departmentId, businessId: dm.businessId, isManager: dm.isManager, ...acctCols })
        .from(dm)
        .leftJoin(au, eq(au.businessId, dm.businessId))
        .where(inArray(dm.departmentId, ids))
        .orderBy(asc(dm.businessId));

const toDept = (r: typeof dep.$inferSelect, members: Awaited<ReturnType<typeof deptMembersFor>>): SH.Department => ({
  ...r,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
  members: members.filter((m) => m.departmentId === r.id).map(({ departmentId: _, ...m }) => withAcct(m)),
});

export async function listDepartments(
  db: DbHandle,
  i: { cursor?: string | undefined; limit: number },
): Promise<C.CursorPage<SH.Department> | null> {
  const page = await C.listValueKeyset(db, dep, { column: dep.name, direction: 'asc', cursorKind: 'text', ...i });
  if (!page) return null;
  const members = await deptMembersFor(
    db,
    page.items.map((r) => r.id),
  );
  return { items: page.items.map((r) => toDept(r, members)), nextCursor: page.nextCursor };
}

function normDeptName(raw: string) {
  const name = raw.trim();
  if (!name || name.length > 128) fail('INVALID_INPUT', '部门名称须为 1 到 128 个字符');
  return name;
}

export async function createDepartment(db: DbHandle, i: SH.DepartmentInput) {
  const row = await C.insertIgnore(db, dep, { id: newId('department'), name: normDeptName(i.name) });
  return row ? toDept(row, []) : fail('CONFLICT', '部门名称已存在');
}

export async function updateDepartment(db: DbHandle, id: string, i: SH.DepartmentInput) {
  const name = normDeptName(i.name);
  if (await C.existsWhere(db, dep, eq(dep.name, name), ne(dep.id, id))) fail('CONFLICT', '部门名称已存在');
  const row = (await depC.update(db, id, { name, updatedAt: new Date() })) ?? fail('NOT_FOUND', '部门不存在');
  return toDept(row, await deptMembersFor(db, [id]));
}

export async function deleteDepartment(db: DbHandle, id: string) {
  if (!(await depC.del(db, id))) fail('NOT_FOUND', '部门不存在');
}

export async function setDepartmentMembers(db: DbHandle, id: string, i: SH.DepartmentMembersInput) {
  const members = [...i.members].sort((a, b) =>
    a.businessId < b.businessId ? -1 : a.businessId > b.businessId ? 1 : 0,
  );
  const ids = members.map((m) => m.businessId);
  if (new Set(ids).size !== ids.length) fail('INVALID_INPUT', '部门成员不能重复');
  const row = await C.rethrowUnique(
    () =>
      db.transaction(async (tx) => {
        if (!(await depC.lock(tx, id))) fail('NOT_FOUND', '部门不存在');
        if ((await findMissingBusinessIds(tx, ids)).length) fail('INVALID_INPUT', '成员必须是已登记的业务身份');
        await tx.delete(dm).where(eq(dm.departmentId, id));
        if (ids.length) {
          await tx.delete(dm).where(inArray(dm.businessId, ids));
          await tx.insert(dm).values(members.map((m) => ({ departmentId: id, ...m })));
        }
        return (await depC.update(tx, id, { updatedAt: new Date() })) ?? fail('NOT_FOUND', '部门不存在');
      }),
    (err) => {
      if (C.isPgConstraint(err, ['23505'], 'department_members_business_idx'))
        fail('CONFLICT', '部分成员刚被分配到其他部门，请刷新后重试');
      throw err;
    },
  );
  return toDept(row, await deptMembersFor(db, [id]));
}

export async function addDepartmentMember(db: DbHandle, departmentId: string, businessId: string): Promise<boolean> {
  const inserted = await C.insertIgnore(db, dm, { departmentId, businessId, isManager: false });
  return inserted !== null;
}

export const getDepartmentIdForBusinessId = (db: DbHandle, biz: string) =>
  C.val(db, dm, dm.departmentId, eq(dm.businessId, biz));

// ── Budgets & Quotas ──────────────────────────────────────────────────────────

function monthWin(now = new Date()) {
  const since = SH.utcMonthStart(now);
  return {
    since,
    until: new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth() + 1, 1)),
    key: now.toISOString().slice(0, 7),
  };
}
const scopeTable = (kind: Exclude<SH.BudgetScopeKind, 'user'>) =>
  kind === 'department' ? dep : kind === 'agent' ? ag : resourceTables[kind];
const scopeEq = (k: SH.BudgetScopeKind, id: string) => and(eq(bl.scopeKind, k), eq(bl.scopeId, id));

async function budgetScopeNames(db: DbHandle, kind: SH.BudgetScopeKind, ids: string[]) {
  const uniq = [...new Set(ids)];
  if (!uniq.length) return new Map<string, string>();
  const [tbl, idCol, nameCol] =
    kind === 'user' ? [au, au.businessId, au.name] : [scopeTable(kind), scopeTable(kind).id, scopeTable(kind).name];
  const rows = await db.select({ id: idCol, name: nameCol }).from(tbl).where(inArray(idCol, uniq));
  return new Map(rows.map((r) => [r.id, r.name]));
}
const budgetScopeName = async (db: DbHandle, kind: SH.BudgetScopeKind, id: string) =>
  kind === 'user'
    ? ((await getIdentity(db, id))?.name ?? null)
    : ((await budgetScopeNames(db, kind, [id])).get(id) ?? null);

async function usedBudgets(db: DbHandle, kind: SH.BudgetScopeKind, ids: string[]) {
  const uniq = [...new Set(ids)];
  if (!uniq.length) return new Map<string, number>();
  const { since, until } = monthWin();
  const inMonth = (c: AnyPgColumn) => and(gte(c, since), lt(c, until));
  const [tbl, col, agg, extra] =
    kind === 'knowledge_base'
      ? ([kd, kd.baseId, count(), undefined] as const)
      : kind === 'data_domain'
        ? ([ddql, ddql.dataDomainId, count(), inMonth(ddql.createdAt)] as const)
        : ([
            ar,
            kind === 'agent' ? ar.agentId : kind === 'user' ? ar.initiatedBy : ar.departmentId,
            sql<number>`coalesce(sum(${ar.costUsd}),0)::float`,
            inMonth(ar.startedAt),
          ] as const);
  const rows = await db
    .select({ id: col, used: agg })
    .from(tbl)
    .where(and(inArray(col, uniq), extra))
    .groupBy(col);
  return new Map(rows.flatMap((r) => (r.id === null ? [] : [[r.id, Number(r.used)]])));
}

const usedBudget = async (db: DbHandle, kind: SH.BudgetScopeKind, id: string) =>
  (await usedBudgets(db, kind, [id])).get(id) ?? 0;
const formatBudget = (r: typeof bl.$inferSelect, scopeName: string, used: number) => ({
  ...r,
  scopeName,
  limitValue: Number(r.limitValue),
  alertRatio: Number(r.alertRatio),
  used,
  updatedAt: r.updatedAt.toISOString(),
});

export async function listBudgetStatuses(
  db: DbHandle,
  i: {
    cursor?: string | undefined;
    limit: number;
    scopeKind?: SH.BudgetScopeKind | undefined;
    scopeId?: string | undefined;
  },
) {
  const page = await C.listValueKeyset(db, bl, {
    column: bl.updatedAt,
    cursor: i.cursor,
    limit: i.limit,
    where: [C.optEq(bl.scopeKind, i.scopeKind), C.optEq(bl.scopeId, i.scopeId)],
  });
  if (!page) return null;
  const [namesByKind, usedByKind] = [
    new Map<SH.BudgetScopeKind, Map<string, string>>(),
    new Map<SH.BudgetScopeKind, Map<string, number>>(),
  ];
  await Promise.all(
    [...Map.groupBy(page.items, (r) => r.scopeKind)].map(async ([kind, rows]) => {
      const ids = rows.map((r) => r.scopeId);
      const [names, used] = await Promise.all([budgetScopeNames(db, kind, ids), usedBudgets(db, kind, ids)]);
      namesByKind.set(kind, names);
      usedByKind.set(kind, used);
    }),
  );
  return {
    items: page.items.map((r) =>
      formatBudget(
        r,
        namesByKind.get(r.scopeKind)?.get(r.scopeId) ?? r.scopeId,
        usedByKind.get(r.scopeKind)?.get(r.scopeId) ?? 0,
      ),
    ),
    nextCursor: page.nextCursor,
  };
}

export async function upsertBudget(db: DbHandle, i: SH.BudgetInput) {
  const expected =
    i.scopeKind === 'knowledge_base' ? 'documents' : i.scopeKind === 'data_domain' ? 'queries_month' : 'cost_usd_month';
  if (i.metric !== expected) fail('INVALID_INPUT', '预算范围与指标不匹配');
  const okNum = (v: number, max = Infinity) => Number.isFinite(v) && v >= 0 && v <= max;
  if (!okNum(i.limitValue) || !okNum(i.alertRatio, 1)) fail('INVALID_INPUT', '预算限额或告警比例无效');
  const scopeName = (await budgetScopeName(db, i.scopeKind, i.scopeId)) ?? fail('INVALID_INPUT', '预算范围不存在');
  const vals = {
    ...C.pickCols(i, 'scopeKind', 'scopeId', 'metric', 'enabled'),
    limitValue: String(i.limitValue),
    alertRatio: String(i.alertRatio),
  };
  const row = await C.upsertOne(db, bl, { id: newId('budgetLimit'), ...vals }, [bl.scopeKind, bl.scopeId, bl.metric], {
    ...vals,
    updatedAt: new Date(),
  });
  return formatBudget(row, scopeName, await usedBudget(db, row.scopeKind, row.scopeId));
}

export async function deleteBudget(db: DbHandle, id: string) {
  if (!(await blC.del(db, id))) fail('NOT_FOUND', '预算不存在');
}

const SCOPE_LABELS: Record<SH.BudgetScopeKind, string> = {
  user: '用户',
  department: '部门',
  agent: '专家',
  knowledge_base: '知识库',
  data_domain: '数据域',
};
const checkUsdBudget = async (tx: Transaction, kind: SH.BudgetScopeKind, id: string, limit: number) => {
  const used = await usedBudget(tx, kind, id);
  if (used >= limit)
    fail(
      'BUDGET_EXCEEDED',
      `${SCOPE_LABELS[kind]}本月预算已用尽（已用 $${used.toFixed(2)} / 上限 $${limit.toFixed(2)}）`,
    );
};

export async function getAgentBudgetStatus(db: DbHandle, agentId: string): Promise<SH.AgentBudgetStatus> {
  const { since } = monthWin();
  const [row, spentUsd] = await Promise.all([
    C.getOne(db, bl, scopeEq('agent', agentId), eq(bl.metric, 'cost_usd_month'), eq(bl.enabled, true)),
    usedBudget(db, 'agent', agentId),
  ]);
  if (!row) {
    return {
      budgetLimitId: null,
      limitUsd: null,
      alertRatio: null,
      periodStart: since.toISOString(),
      spentUsd,
      ratio: null,
      state: 'unlimited',
    };
  }
  const [limitUsd, alertRatio] = [Number(row.limitValue), Number(row.alertRatio)];
  const state =
    spentUsd >= limitUsd
      ? ('exceeded' as const)
      : spentUsd >= limitUsd * alertRatio
        ? ('alert' as const)
        : ('ok' as const);
  return {
    budgetLimitId: row.id,
    limitUsd,
    alertRatio,
    periodStart: since.toISOString(),
    spentUsd,
    ratio: limitUsd > 0 ? spentUsd / limitUsd : null,
    state,
  };
}

export async function assertRunBudget(
  tx: Transaction,
  i: { agentId: string; initiatedBy: string | null },
): Promise<string | null> {
  const deptId = i.initiatedBy === null ? null : await getDepartmentIdForBusinessId(tx, i.initiatedBy);
  const scopes = [
    scopeEq('agent', i.agentId),
    i.initiatedBy !== null ? scopeEq('user', i.initiatedBy) : undefined,
    deptId !== null ? scopeEq('department', deptId) : undefined,
  ].filter((c): c is SQL => c !== undefined);
  const rows = await tx
    .select()
    .from(bl)
    .where(and(or(...scopes), eq(bl.metric, 'cost_usd_month')))
    .orderBy(bl.id)
    .for('update');
  await Promise.all(
    rows.filter((r) => r.enabled).map((r) => checkUsdBudget(tx, r.scopeKind, r.scopeId, Number(r.limitValue))),
  );
  return deptId;
}

async function assertQuota(db: DbHandle, kind: 'knowledge_base' | 'data_domain', id: string, add = 1) {
  const metric = kind === 'knowledge_base' ? 'documents' : 'queries_month';
  const row = await C.getOne(db, bl, scopeEq(kind, id), eq(bl.metric, metric), eq(bl.enabled, true));
  if (!row) return;
  const [used, limit] = [await usedBudget(db, kind, id), Number(row.limitValue)];
  if (used + add > limit)
    fail(
      'BUDGET_EXCEEDED',
      `${kind === 'knowledge_base' ? '知识库文档' : '数据域本月查询'}配额已用尽（已用 ${used} / 上限 ${limit}）`,
    );
}
export const assertKnowledgeDocumentQuota = (db: DbHandle, baseId: string, add = 1) =>
  assertQuota(db, 'knowledge_base', baseId, add);
export const assertDataDomainQueryQuota = (db: DbHandle, ddId: string) => assertQuota(db, 'data_domain', ddId);

async function notifyBudget(db: Database, kind: SH.BudgetScopeKind, id: string) {
  const row = await C.getOne(db, bl, scopeEq(kind, id), eq(bl.enabled, true));
  if (!row) return;
  const [used, limit] = [await usedBudget(db, kind, id), Number(row.limitValue)];
  if (used < limit * Number(row.alertRatio)) return;
  const [tier, name] = [used >= limit ? 'exceeded' : 'alert', (await budgetScopeName(db, kind, id)) ?? id];
  const rt = kind === 'knowledge_base' || kind === 'data_domain' ? resourceTables[kind] : null;
  const extraQ =
    kind === 'department'
      ? db
          .select({ id: dm.businessId })
          .from(dm)
          .innerJoin(au, eq(au.businessId, dm.businessId))
          .where(and(eq(dm.departmentId, id), eq(dm.isManager, true), eq(au.disabled, false)))
      : rt
        ? db
            .select({ id: au.businessId })
            .from(rt)
            .innerJoin(au, eq(au.businessId, rt.ownerBusinessId))
            .where(and(eq(rt.id, id), eq(au.disabled, false)))
        : Promise.resolve([]);
  const [admins, extra] = await Promise.all([listAlertRecipientBusinessIds(db), extraQ]);
  const recipients = new Set([...admins, ...extra.map((e) => e.id), ...(kind === 'user' ? [id] : [])]);
  const [sourceId, eventId] = [`budget:${kind}:${id}:${row.metric}:${monthWin().key}:${tier}`, newId('webhookEvent')];
  const data = { kind, scopeId: id, name, used, limit, metric: row.metric, tier };
  const payload = JSON.stringify(SH.buildWebhookEventEnvelope({ id: eventId, type: 'budget.alert', data }));
  const title = `${SCOPE_LABELS[kind]}${tier === 'exceeded' ? '预算或配额已用尽' : '预算或配额即将用尽'}`;
  const notif = {
    kind: 'budget_alert' as const,
    title,
    body: `「${name}」已使用 ${used}，限额 ${limit}`,
    link: '/governance?tab=budgets',
    sourceId,
  };
  const wh = { eventId, eventType: 'budget.alert' as const, sourceId, payload };
  await Promise.all(
    [...recipients].map((businessId) =>
      db.transaction(async (tx) => {
        await C.createNotification(tx, { businessId, ...notif });
        await enqueueWebhookEvent(tx, { ownerBusinessId: businessId, ...wh });
      }),
    ),
  );
}

export const notifyKnowledgeDocumentQuota = (db: Database, baseId: string) =>
  notifyBudget(db, 'knowledge_base', baseId);
export const notifyDataDomainQueryQuota = (db: Database, ddId: string) => notifyBudget(db, 'data_domain', ddId);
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

const HANDOVER_RES = [
  { key: 'knowledgeBases', kind: 'knowledge_base', perm: 'knowledge.update' },
  { key: 'dataDomains', kind: 'data_domain', perm: 'data_domains.update' },
  { key: 'skills', kind: 'skill', perm: 'skills.update' },
  { key: 'servers', kind: 'server', perm: 'servers.update' },
  { key: 'plugins', kind: 'plugin', perm: 'plugins.update' },
  { key: 'runtimeEnvironments', kind: 'runtime_environment', perm: 'runtime_environments.update' },
] as const satisfies readonly { key: string; kind: SH.ResourceKind; perm: SH.PermissionId }[];

const ownedItems = (db: DbHandle, t: typeof ag | (typeof resourceTables)[SH.ResourceKind], biz: string) =>
  db.select({ id: t.id, name: t.name }).from(t).where(eq(t.ownerBusinessId, biz)).orderBy(asc(t.name));

export async function handoverChecklist(db: DbHandle, businessId: string) {
  const identity = (await getIdentity(db, businessId)) ?? fail('NOT_FOUND', '业务身份不存在');
  const [account, agents, resEntries, schedules, departments] = await Promise.all([
    C.getOne(db, au, eq(au.businessId, businessId)),
    ownedItems(db, ag, businessId),
    Promise.all(
      HANDOVER_RES.map(async ({ key, kind }) => [key, await ownedItems(db, resourceTables[kind], businessId)] as const),
    ),
    db
      .select({ id: asch.id, name: asch.name, agentName: ag.name, agentId: asch.agentId })
      .from(asch)
      .innerJoin(ag, eq(ag.id, asch.agentId))
      .where(eq(asch.executeAsBusinessId, businessId))
      .orderBy(asc(asch.name)),
    db
      .select({ id: dep.id, name: dep.name, isManager: dm.isManager })
      .from(dm)
      .innerJoin(dep, eq(dep.id, dm.departmentId))
      .where(eq(dm.businessId, businessId)),
  ]);
  type ResKey = (typeof HANDOVER_RES)[number]['key'];
  const items = {
    agents,
    ...(Object.fromEntries(resEntries) as Record<ResKey, { id: string; name: string }[]>),
    schedules,
  };
  const counts = Object.fromEntries(Object.entries(items).map(([k, v]) => [k, v.length])) as Record<
    keyof typeof items,
    number
  >;
  const status = account ? (account.disabled ? ('disabled' as const) : ('active' as const)) : ('deleted' as const);
  return { businessId, name: identity.name, status, counts, items, departments };
}

export function transferAll(db: DbHandle, fromBiz: string, toBiz: string): Promise<SH.HandoverTransferResult> {
  if (fromBiz === toBiz) fail('INVALID_INPUT', '接收人不能与原负责人相同');
  return db.transaction(async (tx) => {
    if (!(await getIdentity(tx, fromBiz))) fail('NOT_FOUND', '原业务身份不存在');
    if (!(await C.forShare(tx, au, eq(au.businessId, toBiz), eq(au.disabled, false))))
      fail('INVALID_INPUT', '接收人必须是启用账户');
    const cl = await handoverChecklist(tx, fromBiz);
    const idsOf = (xs: { id: string }[]) => xs.map((r) => r.id);
    const [baseIds, domainIds] = [idsOf(cl.items.knowledgeBases), idsOf(cl.items.dataDomains)];
    const compConds = [
      baseIds.length
        ? inArray(sv.id, tx.select({ id: kb.serverId }).from(kb).where(inArray(kb.id, baseIds)))
        : undefined,
      domainIds.length
        ? and(eq(sv.kind, 'data_domain'), inArray(sql<string>`${sv.config}->>'dataDomainId'`, domainIds))
        : undefined,
    ].filter((c): c is SQL => c !== undefined);
    const compIds = compConds.length ? await C.pluck(tx, sv, sv.id, { where: [or(...compConds)] }) : [];
    const byKind = Object.fromEntries(
      HANDOVER_RES.map(({ key, kind }) => [
        kind,
        kind === 'server' ? [...new Set([...idsOf(cl.items.servers), ...compIds])] : idsOf(cl.items[key]),
      ]),
    ) as Record<SH.ResourceKind, string[]>;
    const { grants } = await getUserAccess(tx, toBiz);
    const canOwn = (pid: SH.PermissionId) =>
      grants.some((g) => g.permissionId === pid && (g.scope === 'own_data' || g.scope === 'platform'));
    const req: [number, SH.PermissionId][] = [
      [cl.counts.agents, 'agents.create'],
      ...HANDOVER_RES.map(({ kind, perm }): [number, SH.PermissionId] => [byKind[kind].length, perm]),
    ];
    if (req.some(([n, pid]) => n > 0 && !canOwn(pid))) fail('INVALID_INPUT', '接收人缺少待转资源的本人或平台管理权限');
    const movedAgents = new Set(idsOf(cl.items.agents));
    const schedOk = await Promise.all(
      cl.items.schedules.map(async (s) => {
        const rel = await getAgentRelation(tx, s.agentId, toBiz);
        const eff = movedAgents.has(s.agentId)
          ? { ...rel, ownerBusinessId: toBiz, canUse: true, canMaintain: true }
          : rel;
        return (
          SH.agentPermissionAllows(grants, 'agents.use', eff, toBiz) &&
          SH.agentPermissionAllows(grants, 'schedules.manage', eff, toBiz)
        );
      }),
    );
    if (schedOk.some((ok) => !ok)) fail('INVALID_INPUT', '接收人缺少执行待转定时任务所需的专家权限');
    const owner = { ownerBusinessId: toBiz, updatedAt: new Date() };
    const [agentCnt, resCnts, schedCnt] = await Promise.all([
      movedAgents.size
        ? C.updateCount(tx, ag, owner, eq(ag.ownerBusinessId, fromBiz), inArray(ag.id, [...movedAgents]))
        : Promise.resolve(0),
      Promise.all(
        HANDOVER_RES.map(async ({ kind }) => {
          const [t, ids] = [resourceTables[kind], byKind[kind]];
          const scope = kind === 'server' ? undefined : eq(t.ownerBusinessId, fromBiz);
          return {
            resourceKind: kind,
            count: ids.length ? await C.updateCount(tx, t, owner, inArray(t.id, ids), scope) : 0,
          };
        }),
      ),
      C.updateCount(
        tx,
        asch,
        { executeAsBusinessId: toBiz, updatedAt: new Date() },
        eq(asch.executeAsBusinessId, fromBiz),
      ),
    ]);
    const transferred: SH.HandoverTransferResult['transferred'] = [
      { resourceKind: 'agent', count: agentCnt },
      ...resCnts,
      { resourceKind: 'schedule', count: schedCnt },
    ];
    return { transferred, total: transferred.reduce((s, r) => s + r.count, 0) };
  });
}

export * from './governance-settings.js';
