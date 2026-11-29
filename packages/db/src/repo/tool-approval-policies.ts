import type {
  ToolApprovalMethod,
  ToolApprovalPolicyCreate,
  ToolApprovalPolicyUpdate,
} from '@agentport/shared';
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import { toolApprovalPolicies } from '../schema.js';
import { firstOrNull, insertOne } from './crud.js';

export type ToolApprovalPolicyRow = typeof toolApprovalPolicies.$inferSelect;

export interface ToolLookup {
  serverId: string;
  agentId: string | null;
  toolId: string;
  method: ToolApprovalMethod;
  pathTemplate: string;
}

function nullableOrEq<T>(column: PgColumn, value: T | null) {
  return value === null ? isNull(column) : or(isNull(column), eq(column, value));
}

function listEnabledPolicies(
  db: DbHandle,
  input: {
    serverId: string;
    agentId: string | null;
    toolId: string | null;
    method: ToolApprovalMethod | null;
    pathTemplate: string | null;
  },
) {
  return db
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
}

export async function listToolApprovalPolicies(db: Database) {
  return db
    .select()
    .from(toolApprovalPolicies)
    .orderBy(asc(toolApprovalPolicies.createdAt), asc(toolApprovalPolicies.id));
}

export function listEnabledForTool(db: DbHandle, input: ToolLookup) {
  return listEnabledPolicies(db, input);
}

export function listEnabledForServer(
  db: DbHandle,
  input: { serverId: string; agentId: string | null },
) {
  return listEnabledPolicies(db, {
    ...input,
    toolId: null,
    method: null,
    pathTemplate: null,
  });
}

export async function create(db: Database, input: ToolApprovalPolicyCreate, actor: string) {
  return insertOne(
    await db
      .insert(toolApprovalPolicies)
      .values({
        id: newId('toolApprovalPolicy'),
        ...input,
        createdBy: actor,
        updatedBy: actor,
      })
      .returning(),
    'tool approval policy',
  );
}

export async function update(
  db: Database,
  id: string,
  patch: ToolApprovalPolicyUpdate,
  actor: string,
  validate?: (current: ToolApprovalPolicyRow) => Promise<void>,
) {
  return db.transaction(async (tx) => {
    const previous = firstOrNull(
      await tx
        .select()
        .from(toolApprovalPolicies)
        .where(eq(toolApprovalPolicies.id, id))
        .for('update'),
    );
    if (previous === null) return null;
    await validate?.(previous);
    const updated = firstOrNull(
      await tx
        .update(toolApprovalPolicies)
        .set({
          ...patch,
          updatedBy: actor,
          version: sql`${toolApprovalPolicies.version} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(toolApprovalPolicies.id, id))
        .returning(),
    );
    return updated === null ? null : { previous, updated };
  });
}

async function deleteToolApprovalPolicy(db: Database, id: string) {
  return firstOrNull(
    await db.delete(toolApprovalPolicies).where(eq(toolApprovalPolicies.id, id)).returning(),
  );
}

export { deleteToolApprovalPolicy as delete };
