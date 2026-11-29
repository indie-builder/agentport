import { fail } from '@agentport/core';
import {
  type AgentDefinition,
  type BudgetInput,
  type BudgetScopeKind,
  utcMonthStart,
} from '@agentport/shared';
import { and, eq, getTableColumns, gte, lt, or, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import * as s from '../../schema.js';
import { getIdentity } from '../accounts.js';
import { countWhere, deleteById, pickOne, pickVal } from '../crud.js';
import { enqueueWebhookEvent } from '../integrations.js';
import { type CursorPage, cursorValueSql, keysetQueryPage } from '../pagination.js';
import { createNotification } from '../platform-misc.js';
import {
  getDepartmentIdForBusinessId,
  listAlertRecipientBusinessIds,
  resourceTables,
} from './org.js';

const SCOPE_LABELS: Record<BudgetScopeKind, string> = {
  user: '用户',
  department: '部门',
  agent: '专家',
  knowledge_base: '知识库',
  data_domain: '数据域',
};

function monthWindow(now = new Date()) {
  const since = utcMonthStart(now);
  return {
    since,
    until: new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth() + 1, 1)),
    key: now.toISOString().slice(0, 7),
  };
}

async function budgetScopeName(db: DbHandle, kind: BudgetScopeKind, id: string) {
  if (kind === 'user') return (await getIdentity(db, id))?.name ?? null;
  const table =
    kind === 'department' ? s.departments : kind === 'agent' ? s.agents : resourceTables[kind];
  return pickVal(db, table, table.name, eq(table.id, id));
}

async function usedBudget(db: DbHandle, kind: BudgetScopeKind, id: string) {
  if (kind === 'knowledge_base')
    return countWhere(db, s.knowledgeDocuments, eq(s.knowledgeDocuments.baseId, id));
  const { since, until } = monthWindow();
  if (kind === 'data_domain') {
    return countWhere(
      db,
      s.dataDomainQueryLogs,
      and(
        eq(s.dataDomainQueryLogs.dataDomainId, id),
        gte(s.dataDomainQueryLogs.createdAt, since),
        lt(s.dataDomainQueryLogs.createdAt, until),
      ),
    );
  }
  const scope =
    kind === 'agent'
      ? eq(s.agentRuns.agentId, id)
      : kind === 'user'
        ? eq(s.agentRuns.initiatedBy, id)
        : eq(s.agentRuns.departmentId, id);
  const used = await pickVal(
    db,
    s.agentRuns,
    sql<number>`coalesce(sum(${s.agentRuns.costUsd}),0)::float` as never,
    and(scope, gte(s.agentRuns.startedAt, since), lt(s.agentRuns.startedAt, until)),
  );
  return used ?? 0;
}

async function budgetStatus(db: DbHandle, row: typeof s.budgetLimits.$inferSelect) {
  const [scopeName, used] = await Promise.all([
    budgetScopeName(db, row.scopeKind, row.scopeId),
    usedBudget(db, row.scopeKind, row.scopeId),
  ]);
  return {
    ...row,
    scopeName: scopeName ?? row.scopeId,
    limitValue: Number(row.limitValue),
    alertRatio: Number(row.alertRatio),
    used,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listBudgetStatuses(
  db: DbHandle,
  input: { cursor?: string | undefined; limit: number },
): Promise<CursorPage<Awaited<ReturnType<typeof budgetStatus>>> | null> {
  const page = await keysetQueryPage(db, {
    table: s.budgetLimits,
    cursor: input.cursor,
    limit: input.limit,
    column: s.budgetLimits.updatedAt,
    direction: 'desc',
    cursorKind: 'timestamp',
    stripCursorValue: true,
    where: [],
    columns: {
      ...getTableColumns(s.budgetLimits),
      cursorValue: cursorValueSql(s.budgetLimits.updatedAt),
    },
  });
  return (
    page && {
      items: await Promise.all(page.items.map((row) => budgetStatus(db, row))),
      nextCursor: page.nextCursor,
    }
  );
}

export async function upsertBudget(db: Database, input: BudgetInput) {
  const expected =
    input.scopeKind === 'knowledge_base'
      ? 'documents'
      : input.scopeKind === 'data_domain'
        ? 'queries_month'
        : 'cost_usd_month';
  if (input.metric !== expected) fail('INVALID_INPUT', '预算范围与指标不匹配');
  if (
    !Number.isFinite(input.limitValue) ||
    input.limitValue < 0 ||
    !Number.isFinite(input.alertRatio) ||
    input.alertRatio < 0 ||
    input.alertRatio > 1
  ) {
    fail('INVALID_INPUT', '预算限额或告警比例无效');
  }
  const scopeName = await budgetScopeName(db, input.scopeKind, input.scopeId);
  if (scopeName === null) fail('INVALID_INPUT', '预算范围不存在');
  const values = {
    scopeKind: input.scopeKind,
    scopeId: input.scopeId,
    metric: input.metric,
    limitValue: String(input.limitValue),
    alertRatio: String(input.alertRatio),
    enabled: input.enabled,
  };
  const [row] = await db
    .insert(s.budgetLimits)
    .values({ id: newId('budgetLimit'), ...values })
    .onConflictDoUpdate({
      target: [s.budgetLimits.scopeKind, s.budgetLimits.scopeId, s.budgetLimits.metric],
      set: { ...values, updatedAt: new Date() },
    })
    .returning();
  if (!row) fail('INTERNAL_ERROR', '预算保存失败');
  return {
    ...row,
    scopeName,
    limitValue: Number(row.limitValue),
    alertRatio: Number(row.alertRatio),
    used: await usedBudget(db, row.scopeKind, row.scopeId),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function deleteBudget(db: Database, id: string) {
  if (!(await deleteById(db, s.budgetLimits, id))) fail('NOT_FOUND', '预算不存在');
}

export async function assertRunBudget(
  tx: Transaction,
  input: { agentId: string; initiatedBy: string | null; definition?: AgentDefinition | null },
) {
  const departmentId =
    input.initiatedBy === null ? null : await getDepartmentIdForBusinessId(tx, input.initiatedBy);
  const scopes = [
    and(eq(s.budgetLimits.scopeKind, 'agent'), eq(s.budgetLimits.scopeId, input.agentId)),
    ...(input.initiatedBy === null
      ? []
      : [and(eq(s.budgetLimits.scopeKind, 'user'), eq(s.budgetLimits.scopeId, input.initiatedBy))]),
    ...(departmentId === null
      ? []
      : [
          and(eq(s.budgetLimits.scopeKind, 'department'), eq(s.budgetLimits.scopeId, departmentId)),
        ]),
  ];
  const rows = await tx
    .select()
    .from(s.budgetLimits)
    .where(and(or(...scopes), eq(s.budgetLimits.metric, 'cost_usd_month')))
    .orderBy(s.budgetLimits.id)
    .for('update');
  await Promise.all(
    rows
      .filter((row) => row.enabled)
      .map(async (row) => {
        const used = await usedBudget(tx, row.scopeKind, row.scopeId);
        const limit = Number(row.limitValue);
        if (used >= limit)
          fail(
            'BUDGET_EXCEEDED',
            `${SCOPE_LABELS[row.scopeKind]}本月预算已用尽（已用 $${used.toFixed(2)} / 上限 $${limit.toFixed(2)}）`,
          );
      }),
  );
  if (!rows.some((row) => row.scopeKind === 'agent')) {
    const rawLimit = await pickVal(
      tx,
      s.agents,
      s.agents.monthlyBudgetUsd,
      eq(s.agents.id, input.agentId),
    );
    const limit = input.definition
      ? input.definition.agent.monthlyBudgetUsd
      : rawLimit == null
        ? null
        : Number(rawLimit);
    if (limit !== null) {
      const used = await usedBudget(tx, 'agent', input.agentId);
      if (used >= limit)
        fail(
          'BUDGET_EXCEEDED',
          `专家本月预算已用尽（已用 $${used.toFixed(2)} / 上限 $${limit.toFixed(2)}）`,
        );
    }
  }
}

async function assertQuota(
  db: DbHandle,
  kind: 'knowledge_base' | 'data_domain',
  id: string,
  additional = 1,
) {
  const metric = kind === 'knowledge_base' ? 'documents' : 'queries_month';
  const rawLimit = await pickVal(
    db,
    s.budgetLimits,
    s.budgetLimits.limitValue,
    and(
      eq(s.budgetLimits.scopeKind, kind),
      eq(s.budgetLimits.scopeId, id),
      eq(s.budgetLimits.metric, metric),
      eq(s.budgetLimits.enabled, true),
    ),
  );
  if (rawLimit !== null) {
    const used = await usedBudget(db, kind, id);
    const limit = Number(rawLimit);
    if (used + additional > limit) {
      fail(
        'BUDGET_EXCEEDED',
        kind === 'knowledge_base'
          ? `知识库文档配额已用尽（已用 ${used} / 上限 ${limit}）`
          : `数据域本月查询配额已用尽（已用 ${used} / 上限 ${limit}）`,
      );
    }
  }
}

export const assertKnowledgeDocumentQuota = (db: DbHandle, baseId: string, additionalDocs = 1) =>
  assertQuota(db, 'knowledge_base', baseId, additionalDocs);
export const assertDataDomainQueryQuota = (db: DbHandle, dataDomainId: string) =>
  assertQuota(db, 'data_domain', dataDomainId);

async function notifyBudget(db: Database, kind: BudgetScopeKind, id: string) {
  const row = await pickOne(
    db,
    s.budgetLimits,
    {
      metric: s.budgetLimits.metric,
      limitValue: s.budgetLimits.limitValue,
      alertRatio: s.budgetLimits.alertRatio,
    },
    and(
      eq(s.budgetLimits.scopeKind, kind),
      eq(s.budgetLimits.scopeId, id),
      eq(s.budgetLimits.enabled, true),
    ),
  );
  if (!row) return;
  const used = await usedBudget(db, kind, id);
  const limit = Number(row.limitValue);
  if (used < limit * Number(row.alertRatio)) return;
  const tier = used >= limit ? 'exceeded' : 'alert';
  const label = SCOPE_LABELS[kind];
  const name = (await budgetScopeName(db, kind, id)) ?? id;
  const [admins, managers, owners] = await Promise.all([
    listAlertRecipientBusinessIds(db),
    kind === 'department'
      ? db
          .select({ businessId: s.departmentMembers.businessId })
          .from(s.departmentMembers)
          .innerJoin(s.authUsers, eq(s.authUsers.businessId, s.departmentMembers.businessId))
          .where(
            and(
              eq(s.departmentMembers.departmentId, id),
              eq(s.departmentMembers.isManager, true),
              eq(s.authUsers.disabled, false),
            ),
          )
      : Promise.resolve([]),
    kind === 'knowledge_base' || kind === 'data_domain'
      ? db
          .select({ businessId: s.authUsers.businessId })
          .from(resourceTables[kind])
          .innerJoin(s.authUsers, eq(s.authUsers.businessId, resourceTables[kind].ownerBusinessId))
          .where(and(eq(resourceTables[kind].id, id), eq(s.authUsers.disabled, false)))
      : Promise.resolve([]),
  ]);
  const recipients = new Set([
    ...admins,
    ...managers.map((m) => m.businessId),
    ...owners.map((o) => o.businessId),
    ...(kind === 'user' ? [id] : []),
  ]);
  const sourceId = `budget:${kind}:${id}:${row.metric}:${monthWindow().key}:${tier}`;
  await Promise.all(
    [...recipients].map((businessId) =>
      db.transaction(async (tx) => {
        await createNotification(tx, {
          businessId,
          kind: 'budget_alert',
          title: `${label}${tier === 'exceeded' ? '预算或配额已用尽' : '预算或配额即将用尽'}`,
          body: `「${name}」已使用 ${used}，限额 ${limit}`,
          link: '/governance?tab=budgets',
          sourceId,
        });
        await enqueueWebhookEvent(tx, {
          eventType: 'budget.alert',
          sourceId,
          ownerBusinessId: businessId,
          payload: JSON.stringify({
            kind,
            scopeId: id,
            name,
            used,
            limit,
            metric: row.metric,
            tier,
          }),
        });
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
  input: { initiatedBy: string | null; departmentId: string | null },
) => {
  await Promise.all([
    ...(input.initiatedBy === null ? [] : [notifyBudget(db, 'user', input.initiatedBy)]),
    ...(input.departmentId === null ? [] : [notifyBudget(db, 'department', input.departmentId)]),
  ]);
};
