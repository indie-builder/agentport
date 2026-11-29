import type {
  ToolApprovalMethod,
  ToolApprovalPolicyCreate,
  ToolApprovalPolicyUpdate,
} from '@agentport/shared';
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { Database, DbHandle } from '../client.js';
import { toolApprovalPolicies } from '../schema.js';
import { firstOrNull, insertNew, lockById, updateOne } from './crud.js';

export type ToolApprovalPolicyRow = typeof toolApprovalPolicies.$inferSelect;
export interface ToolLookup {
  serverId: string;
  agentId: string | null;
  toolId: string;
  method: ToolApprovalMethod;
  pathTemplate: string;
}

const nullableOrEq = <T>(column: PgColumn, value: T | null) =>
  value === null ? isNull(column) : or(isNull(column), eq(column, value));

const listEnabledPolicies = (
  db: DbHandle,
  input: {
    serverId: string;
    agentId: string | null;
    toolId: string | null;
    method: ToolApprovalMethod | null;
    pathTemplate: string | null;
  },
) =>
  db
    .select()
    .from(toolApprovalPolicies)
    .where(
      and(
        eq(toolApprovalPolicies.enabled, true),
        nullableOrEq(toolApprovalPolicies.serverId, input.serverId),
        nullableOrEq(toolApprovalPolicies.agentId, input.agentId),
        nullableOrEq(toolApprovalPolicies.toolId, input.toolId),
        nullableOrEq(toolApprovalPolicies.httpMethod, input.method),
        nullableOrEq(toolApprovalPolicies.pathTemplate, input.pathTemplate),
      ),
    )
    .orderBy(asc(toolApprovalPolicies.id));

export const listToolApprovalPolicies = (db: Database) =>
  db
    .select()
    .from(toolApprovalPolicies)
    .orderBy(asc(toolApprovalPolicies.createdAt), asc(toolApprovalPolicies.id));

export const listEnabledForTool = (db: DbHandle, input: ToolLookup) =>
  listEnabledPolicies(db, input);

export const listEnabledForServer = (
  db: DbHandle,
  input: { serverId: string; agentId: string | null },
) => listEnabledPolicies(db, { ...input, toolId: null, method: null, pathTemplate: null });

export const create = (db: Database, input: ToolApprovalPolicyCreate, actor: string) =>
  insertNew(db, toolApprovalPolicies, 'toolApprovalPolicy', {
    ...input,
    createdBy: actor,
    updatedBy: actor,
  });

export const update = (
  db: Database,
  id: string,
  patch: ToolApprovalPolicyUpdate,
  actor: string,
  validate?: (current: ToolApprovalPolicyRow) => Promise<void>,
) =>
  db.transaction(async (tx) => {
    const previous = await lockById(tx, toolApprovalPolicies, id);
    if (previous === null) return null;
    await validate?.(previous);
    const updated = await updateOne(tx, toolApprovalPolicies, eq(toolApprovalPolicies.id, id), {
      ...patch,
      updatedBy: actor,
      version: sql`${toolApprovalPolicies.version} + 1`,
      updatedAt: new Date(),
    });
    return updated === null ? null : { previous, updated };
  });

const deleteToolApprovalPolicy = async (db: Database, id: string) =>
  firstOrNull(
    await db.delete(toolApprovalPolicies).where(eq(toolApprovalPolicies.id, id)).returning(),
  );

export { deleteToolApprovalPolicy as delete };
