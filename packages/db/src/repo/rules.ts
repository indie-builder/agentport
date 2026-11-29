import { and, asc, eq } from 'drizzle-orm';
import type { DbHandle } from '../client.js';
import { newId } from '../id.js';
import { agentRules } from '../schema.js';
import { deleteWhere, insertOne } from './crud.js';

export type AgentRuleRow = typeof agentRules.$inferSelect;

export interface RuleWrite {
  slug: string;
  content: string;
  globs: string;
}

export async function listRules(db: DbHandle, agentId: string): Promise<AgentRuleRow[]> {
  return db
    .select()
    .from(agentRules)
    .where(eq(agentRules.agentId, agentId))
    .orderBy(asc(agentRules.slug));
}

export async function upsertRule(
  db: DbHandle,
  agentId: string,
  input: RuleWrite,
): Promise<AgentRuleRow> {
  return insertOne(
    await db
      .insert(agentRules)
      .values({ id: newId('rule'), agentId, ...input })
      .onConflictDoUpdate({
        target: [agentRules.agentId, agentRules.slug],
        set: { content: input.content, globs: input.globs, updatedAt: new Date() },
      })
      .returning(),
    'rule upsert',
  );
}

export function deleteRule(db: DbHandle, agentId: string, slug: string): Promise<boolean> {
  return deleteWhere(
    db,
    agentRules,
    and(eq(agentRules.agentId, agentId), eq(agentRules.slug, slug)),
  );
}
