import { AppError } from '@agentport/core';
import {
  ACTIVE_RUN_STATUSES,
  SUB_AGENT_DUPLICATE_MESSAGE,
  SUB_AGENT_MISSING_MESSAGE,
  SUB_AGENT_SELF_MESSAGE,
} from '@agentport/shared';
import { and, asc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { agentPlugins, agentRuns, agents, agentVersions } from '../../schema.js';
import { firstOrNull, mapGroupBy } from '../crud.js';
import { lockAgentBindings } from '../locks.js';
import { listAgentIdsWithWorkflows } from '../workflows.js';
import { type AgentRow, getAgent } from './queries.js';

export async function lockSubAgentBindings(
  tx: Transaction,
  selfId: string | null,
  subAgentIds: string[],
): Promise<void> {
  await lockAgentBindings(tx);
  if (new Set(subAgentIds).size !== subAgentIds.length) {
    throw new AppError('INVALID_INPUT', SUB_AGENT_DUPLICATE_MESSAGE);
  }
  if (selfId !== null && subAgentIds.includes(selfId)) {
    throw new AppError('INVALID_INPUT', SUB_AGENT_SELF_MESSAGE);
  }
  if (selfId !== null && subAgentIds.length > 0 && (await getAgent(tx, selfId))?.parentId != null) {
    throw new AppError('INVALID_INPUT', 'a sub-agent cannot have its own sub-agents');
  }
  if (subAgentIds.length === 0) return;
  const rows = await tx
    .select({ id: agents.id, name: agents.name, parentId: agents.parentId })
    .from(agents)
    .where(inArray(agents.id, subAgentIds));
  if (rows.length !== subAgentIds.length) {
    throw new AppError('INVALID_INPUT', SUB_AGENT_MISSING_MESSAGE);
  }
  const byId = new Map(rows.map((row) => [row.id, row.name]));
  for (const row of rows) {
    if (row.parentId !== null && row.parentId !== selfId) {
      throw new AppError(
        'INVALID_INPUT',
        `「${row.name}」已经是其他智能体的子智能体；只支持一层委派`,
      );
    }
  }
  const nested = firstOrNull(
    await tx
      .select({ parentId: agents.parentId })
      .from(agents)
      .where(inArray(agents.parentId, subAgentIds))
      .limit(1),
  );
  if (nested) {
    throw new AppError(
      'INVALID_INPUT',
      `「${(nested.parentId ? byId.get(nested.parentId) : undefined) ?? nested.parentId}」自己还有子智能体；只支持一层委派，请先解除它的子智能体`,
    );
  }
  const bound = firstOrNull(
    await tx
      .select({ agentId: agentPlugins.agentId })
      .from(agentPlugins)
      .where(inArray(agentPlugins.agentId, subAgentIds))
      .limit(1),
  );
  if (bound) {
    throw new AppError(
      'INVALID_INPUT',
      `「${byId.get(bound.agentId) ?? bound.agentId}」绑定了插件；插件只在会话级加载，请先解除它的插件绑定`,
    );
  }
  const workflowAgentIds = await listAgentIdsWithWorkflows(tx, subAgentIds);
  if (workflowAgentIds.size > 0) {
    const agentId = subAgentIds.find((id) => workflowAgentIds.has(id));
    throw new AppError(
      'INVALID_INPUT',
      `「${(agentId ? byId.get(agentId) : undefined) ?? agentId}」已有工作流；工作流是 project 级能力，请先删除它的工作流再设为子智能体`,
    );
  }
}

export async function hasActiveRunUsingAgents(db: DbHandle, agentIds: string[]): Promise<boolean> {
  if (agentIds.length === 0) return false;
  const liveIds = (
    await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(inArray(agents.id, agentIds), eq(agents.enabled, true)))
  ).map(({ id }) => id);
  const active = firstOrNull(
    await db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .leftJoin(
        agentVersions,
        and(
          eq(agentVersions.agentId, agentRuns.agentId),
          eq(agentVersions.version, agentRuns.agentVersion),
        ),
      )
      .where(
        and(
          inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
          ne(agentRuns.trigger, 'review'),
          or(
            inArray(agentRuns.agentId, agentIds),
            ...liveIds.map(
              (id) => sql`coalesce(${agentRuns.definitionSnapshot}, ${agentVersions.definition})
                ->'resources'->'subAgents' @> jsonb_build_array(jsonb_build_object('id', ${id}::text))`,
            ),
          ),
        ),
      )
      .limit(1),
  );
  return active !== null;
}

export async function assertAgentsIdle(db: DbHandle, agentIds: string[]): Promise<void> {
  if (await hasActiveRunUsingAgents(db, agentIds)) {
    throw new AppError('CONFLICT', '智能体或其委派关系中仍有运行未结束，请等待完成或取消后再修改');
  }
}

export async function listSubAgents(db: Database, agentId: string): Promise<AgentRow[]> {
  return db.select().from(agents).where(eq(agents.parentId, agentId)).orderBy(asc(agents.id));
}

export async function getAgentSubAgentIds(db: DbHandle, agentId: string): Promise<string[]> {
  const rows = await db
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.parentId, agentId))
    .orderBy(asc(agents.id));
  return rows.map((row) => row.id);
}

export async function listAgentSubAgentIds(
  db: Database,
  agentIds: string[],
): Promise<Map<string, string[]>> {
  if (agentIds.length === 0) return new Map();
  const rows = await db
    .select({ id: agents.id, parentId: agents.parentId })
    .from(agents)
    .where(inArray(agents.parentId, agentIds))
    .orderBy(asc(agents.id));
  const out = new Map<string, string[]>();
  for (const [parentId, items] of mapGroupBy(rows, (row) => row.parentId)) {
    if (parentId !== null)
      out.set(
        parentId,
        items.map((row) => row.id),
      );
  }
  return out;
}
