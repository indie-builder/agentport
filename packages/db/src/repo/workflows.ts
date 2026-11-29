import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import { agentWorkflows } from '../schema.js';
import { deleteWhere, getOneWhere, insertOne, updateWithStaleCheck } from './crud.js';

export type AgentWorkflowRow = typeof agentWorkflows.$inferSelect;

export interface WorkflowWrite {
  slug: string;
  name: string;
  description: string;
  content: string;
}

export async function listWorkflows(db: Database, agentId: string): Promise<AgentWorkflowRow[]> {
  return db
    .select()
    .from(agentWorkflows)
    .where(eq(agentWorkflows.agentId, agentId))
    .orderBy(asc(agentWorkflows.slug));
}

export async function listAgentIdsWithWorkflows(
  db: DbHandle,
  agentIds: string[],
): Promise<Set<string>> {
  if (agentIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ agentId: agentWorkflows.agentId })
    .from(agentWorkflows)
    .where(inArray(agentWorkflows.agentId, agentIds));
  return new Set(rows.map((row) => row.agentId));
}

export function getWorkflow(
  db: DbHandle,
  agentId: string,
  id: string,
): Promise<AgentWorkflowRow | null> {
  return getOneWhere(
    db,
    agentWorkflows,
    and(eq(agentWorkflows.agentId, agentId), eq(agentWorkflows.id, id)),
  );
}

export async function createWorkflow(
  db: DbHandle,
  agentId: string,
  input: WorkflowWrite,
): Promise<AgentWorkflowRow> {
  return insertOne(
    await db
      .insert(agentWorkflows)
      .values({ id: newId('agentWorkflow'), agentId, ...input })
      .returning(),
    'workflow',
  );
}

export function updateWorkflow(
  db: DbHandle,
  agentId: string,
  id: string,
  patch: Partial<WorkflowWrite>,
  expectedUpdatedAt?: Date,
): Promise<AgentWorkflowRow | null> {
  return updateWithStaleCheck(db, agentWorkflows, {
    where: and(eq(agentWorkflows.agentId, agentId), eq(agentWorkflows.id, id)),
    set: patch,
    expectedUpdatedAt,
    staleMessage: '工作流已被修改，请刷新后重试',
  });
}

export function deleteWorkflow(db: DbHandle, agentId: string, id: string): Promise<boolean> {
  return deleteWhere(
    db,
    agentWorkflows,
    and(eq(agentWorkflows.agentId, agentId), eq(agentWorkflows.id, id)),
  );
}
