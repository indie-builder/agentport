import { and, asc, eq } from 'drizzle-orm';
import type { DbHandle } from '../client.js';
import { newId } from '../id.js';
import { agentHookFiles, agents } from '../schema.js';
import { deleteWhere, insertOne } from './crud.js';

export type AgentHookFileRow = typeof agentHookFiles.$inferSelect;

export async function listHookFiles(db: DbHandle, agentId: string): Promise<AgentHookFileRow[]> {
  return db
    .select()
    .from(agentHookFiles)
    .where(eq(agentHookFiles.agentId, agentId))
    .orderBy(asc(agentHookFiles.path), asc(agentHookFiles.id));
}

export async function upsertHookFile(
  db: DbHandle,
  agentId: string,
  input: { path: string; content: string; executable: boolean },
): Promise<AgentHookFileRow> {
  return insertOne(
    await db
      .insert(agentHookFiles)
      .values({ id: newId('agentHookFile'), agentId, ...input })
      .onConflictDoUpdate({
        target: [agentHookFiles.agentId, agentHookFiles.path],
        set: { content: input.content, executable: input.executable, updatedAt: new Date() },
      })
      .returning(),
    'hook file upsert',
  );
}

export function deleteHookFile(db: DbHandle, agentId: string, path: string): Promise<boolean> {
  return deleteWhere(
    db,
    agentHookFiles,
    and(eq(agentHookFiles.agentId, agentId), eq(agentHookFiles.path, path)),
  );
}

export async function updateHooksSettings(
  db: DbHandle,
  agentId: string,
  settings: { enabled: boolean; config: Record<string, unknown> | null },
): Promise<boolean> {
  const rows = await db
    .update(agents)
    .set({
      hooksEnabled: settings.enabled,
      hooksConfig: settings.config,
      updatedAt: new Date(),
    })
    .where(eq(agents.id, agentId))
    .returning({ id: agents.id });
  return rows.length > 0;
}
