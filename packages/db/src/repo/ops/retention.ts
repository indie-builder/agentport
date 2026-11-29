import { RETENTION_DEFAULTS, type RetentionUpdate } from '@agentport/shared';
import { eq } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import { platformSettings } from '../../schema.js';
import { firstOrNull, insertOne } from '../crud.js';

const SINGLETON_ID = 'singleton';

export interface RetentionSettingsRow {
  runDays: number;
  messageDays: number;
  agentVersions: number;
  updatedAt: Date;
  updatedBy: string | null;
}

const retentionColumns = {
  runDays: platformSettings.retentionRunDays,
  messageDays: platformSettings.retentionMessageDays,
  agentVersions: platformSettings.retentionAgentVersions,
  updatedAt: platformSettings.updatedAt,
  updatedBy: platformSettings.updatedBy,
};

export async function getRetentionSettings(db: DbHandle): Promise<RetentionSettingsRow | null> {
  const rows = await db
    .select(retentionColumns)
    .from(platformSettings)
    .where(eq(platformSettings.id, SINGLETON_ID))
    .limit(1);
  return firstOrNull(rows);
}

export async function upsertRetentionSettings(
  db: Database,
  patch: RetentionUpdate,
  updatedBy: string,
): Promise<RetentionSettingsRow> {
  const existing = await getRetentionSettings(db);
  const next = {
    retentionRunDays: patch.runDays ?? existing?.runDays ?? RETENTION_DEFAULTS.runDays,
    retentionMessageDays:
      patch.messageDays ?? existing?.messageDays ?? RETENTION_DEFAULTS.messageDays,
    retentionAgentVersions:
      patch.agentVersions ?? existing?.agentVersions ?? RETENTION_DEFAULTS.agentVersions,
  };
  const rows = await db
    .insert(platformSettings)
    .values({ id: SINGLETON_ID, ...next, updatedBy })
    .onConflictDoUpdate({
      target: platformSettings.id,
      set: { ...next, updatedAt: new Date(), updatedBy },
    })
    .returning(retentionColumns);
  return insertOne(rows, 'retention settings');
}

export async function ensureRetentionDefaults(
  db: Database,
  defaults: { runDays: number; messageDays: number; agentVersions: number },
): Promise<void> {
  await db
    .insert(platformSettings)
    .values({
      id: SINGLETON_ID,
      retentionRunDays: defaults.runDays,
      retentionMessageDays: defaults.messageDays,
      retentionAgentVersions: defaults.agentVersions,
    })
    .onConflictDoNothing();
}
