import { fail } from '@agentport/core';
import type {
  ContentPolicyAction,
  ContentPolicyCreate,
  ContentPolicyUpdate,
  PolicySourceKind,
} from '@agentport/shared';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import { newId } from '../../id.js';
import { contentPolicies, policyEvents } from '../../schema.js';
import { deleteById, firstOrNull, insertOne } from '../crud.js';
import { keysetQueryPage } from '../pagination.js';
import { definedPatch, eqIf } from '../query-helpers.js';

export type ContentPolicyRow = typeof contentPolicies.$inferSelect;
export type PolicyEventRow = typeof policyEvents.$inferSelect;
export type PolicyEventInput = Omit<typeof policyEvents.$inferInsert, 'id' | 'createdAt'>;

export async function listContentPolicies(db: DbHandle) {
  return db.select().from(contentPolicies).orderBy(contentPolicies.priority, contentPolicies.id);
}

function validatePolicyFields({
  direction,
  action,
  matchType,
  pattern,
}: Pick<ContentPolicyCreate, 'direction' | 'action' | 'matchType' | 'pattern'>) {
  if (direction === 'outbound' && action === 'require_approval') {
    fail('INVALID_INPUT', '出站策略只支持拦截或脱敏', { path: '/body/action' });
  }
  if (matchType !== 'regex') return;
  try {
    new RegExp(pattern);
  } catch {
    fail('INVALID_INPUT', '正则表达式无效', { path: '/body/pattern' });
  }
}

export async function createContentPolicy(
  db: Database,
  input: ContentPolicyCreate,
  createdBy: string,
) {
  validatePolicyFields(input);
  const rows = await db
    .insert(contentPolicies)
    .values({ id: newId('contentPolicy'), ...input, createdBy })
    .returning();
  return insertOne(rows, 'content policy');
}

export async function updateContentPolicy(db: Database, id: string, patch: ContentPolicyUpdate) {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({
        direction: contentPolicies.direction,
        action: contentPolicies.action,
        matchType: contentPolicies.matchType,
        pattern: contentPolicies.pattern,
      })
      .from(contentPolicies)
      .where(eq(contentPolicies.id, id))
      .for('update');
    if (current === undefined) return null;
    validatePolicyFields({
      direction: patch.direction ?? current.direction,
      action: patch.action ?? current.action,
      matchType: patch.matchType ?? current.matchType,
      pattern: patch.pattern ?? current.pattern,
    });
    const rows = await tx
      .update(contentPolicies)
      .set({
        ...definedPatch(patch),
        version: sql`${contentPolicies.version} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(contentPolicies.id, id))
      .returning();
    return firstOrNull(rows);
  });
}

export function deleteContentPolicy(db: Database, id: string) {
  return deleteById(db, contentPolicies, id);
}

export function listEnabledContentPolicies(db: DbHandle, agentId: string | null) {
  return db
    .select()
    .from(contentPolicies)
    .where(
      and(
        eq(contentPolicies.enabled, true),
        agentId === null
          ? isNull(contentPolicies.agentId)
          : or(isNull(contentPolicies.agentId), eq(contentPolicies.agentId, agentId)),
      ),
    )
    .orderBy(desc(contentPolicies.direction), contentPolicies.priority, contentPolicies.id);
}

export async function createPolicyEvent(db: DbHandle, input: PolicyEventInput) {
  const rows = await db
    .insert(policyEvents)
    .values({ id: newId('policyEvent'), ...input })
    .returning();
  return insertOne(rows, 'policy event');
}

export async function linkPolicyEventToRun(db: DbHandle, id: string, runId: string) {
  await db.update(policyEvents).set({ runId }).where(eq(policyEvents.id, id));
}

export function listPolicyEvents(
  db: Database,
  input: {
    limit: number;
    cursor?: string;
    sourceKind?: PolicySourceKind;
    action?: ContentPolicyAction;
  },
) {
  return keysetQueryPage(db, {
    table: policyEvents,
    cursor: input.cursor,
    limit: input.limit,
    where: [
      eqIf(policyEvents.sourceKind, input.sourceKind),
      eqIf(policyEvents.action, input.action),
    ],
  });
}
