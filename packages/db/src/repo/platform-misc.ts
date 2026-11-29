import type { NotificationKind, ResourceAccessFilter } from '@agentport/shared';
import { and, asc, desc, eq, gte, isNull, type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import {
  knowledgeBases,
  notifications,
  plugins,
  servers,
  skills,
  userPreferences,
} from '../schema.js';
import { resourceScopeWhere } from './access.js';
import { countWhere, firstOrNull, getOneWhere, updateAny, updateOne, when } from './crud.js';
import { keysetQueryPage } from './pagination.js';

export async function createNotification(
  db: DbHandle,
  input: {
    businessId: string;
    kind: NotificationKind;
    title: string;
    body: string;
    link: string;
    sourceId: string;
  },
) {
  await db
    .insert(notifications)
    .values({ id: newId('notification'), ...input })
    .onConflictDoNothing();
}

export async function markBySource(db: DbHandle, kind: NotificationKind, sourceId: string) {
  const rows = await db
    .update(notifications)
    .set({ readAt: sql`now()` })
    .where(
      and(
        eq(notifications.kind, kind),
        eq(notifications.sourceId, sourceId),
        isNull(notifications.readAt),
      ),
    )
    .returning({ id: notifications.id });
  return rows.length;
}

export const notificationsRepo = {
  createNotification,
  createScheduleFailedNotification: (
    db: DbHandle,
    input: { businessId: string; scheduleId: string; runId: string; title: string; body: string },
  ) =>
    createNotification(db, {
      businessId: input.businessId,
      kind: 'schedule_failed',
      title: input.title,
      body: input.body,
      link: '/schedules',
      sourceId: `schedule-failed:${input.scheduleId}:${input.runId}`,
    }),
  listNotifications: (
    db: Database,
    input: { businessId: string; unreadOnly: boolean; cursor?: string; limit: number },
  ) =>
    keysetQueryPage(db, {
      table: notifications,
      cursor: input.cursor,
      limit: input.limit,
      where: [
        eq(notifications.businessId, input.businessId),
        when(input.unreadOnly, () => isNull(notifications.readAt)),
      ],
    }),
  async countNotificationsByKindSince(db: DbHandle, kind: NotificationKind, since: Date) {
    const [row] = await db
      .select({ total: sql<number>`count(distinct ${notifications.sourceId})::int` })
      .from(notifications)
      .where(and(eq(notifications.kind, kind), gte(notifications.createdAt, since)));
    return row?.total ?? 0;
  },
  unreadCount: (db: Database, businessId: string) =>
    countWhere(
      db,
      notifications,
      and(eq(notifications.businessId, businessId), isNull(notifications.readAt)),
    ),
  markRead: (db: Database, businessId: string, id: string) =>
    updateAny(
      db,
      notifications,
      and(eq(notifications.id, id), eq(notifications.businessId, businessId)),
      { readAt: sql`coalesce(${notifications.readAt}, now())` },
    ),
  markBySource,
  async markAllRead(db: Database, businessId: string) {
    const rows = await db
      .update(notifications)
      .set({ readAt: sql`now()` })
      .where(and(eq(notifications.businessId, businessId), isNull(notifications.readAt)))
      .returning({ id: notifications.id });
    return rows.length;
  },
};

export const userPreferencesRepo = {
  get: (db: Database, businessId: string) =>
    getOneWhere(db, userPreferences, eq(userPreferences.businessId, businessId)),
  async upsertWithRevision(
    db: DbHandle,
    businessId: string,
    content: string,
    expectedRevision: number,
  ) {
    const updated = await updateOne(
      db,
      userPreferences,
      and(
        eq(userPreferences.businessId, businessId),
        eq(userPreferences.revision, expectedRevision),
      ),
      { content, revision: sql<number>`${userPreferences.revision} + 1`, updatedAt: new Date() },
    );
    if (updated || expectedRevision !== 0) return updated;
    return firstOrNull(
      await db
        .insert(userPreferences)
        .values({ businessId, content, revision: 1, updatedAt: new Date() })
        .onConflictDoNothing()
        .returning(),
    );
  },
};

const containsAny = (columns: SQLWrapper[], needle: string) =>
  sql`(${sql.join(
    columns.map((c) => sql`strpos(lower(${c}), lower(${needle})) > 0`),
    sql` or `,
  )})`;

function searchTable(
  db: Database,
  access: ResourceAccessFilter,
  q: string,
  limit: number,
  table: typeof knowledgeBases | typeof servers | typeof skills | typeof plugins,
  columns: SQLWrapper[],
  extra?: SQL,
) {
  return db
    .select({
      id: table.id,
      name: table.name,
      description: table.description,
      updatedAt: table.updatedAt,
    })
    .from(table)
    .where(
      and(
        resourceScopeWhere(access, table.id, table.ownerBusinessId),
        extra,
        containsAny(columns, q),
      ),
    )
    .orderBy(desc(table.updatedAt), asc(table.id))
    .limit(limit);
}

export const searchRepo = {
  searchKnowledgeBases: (db: Database, access: ResourceAccessFilter, q: string, limit: number) =>
    searchTable(db, access, q, limit, knowledgeBases, [
      knowledgeBases.name,
      knowledgeBases.description,
    ]),
  searchServers: (db: Database, access: ResourceAccessFilter, q: string, limit: number) =>
    searchTable(db, access, q, limit, servers, [servers.name, servers.description]),
  searchSkills: (db: Database, access: ResourceAccessFilter, q: string, limit: number) =>
    searchTable(
      db,
      access,
      q,
      limit,
      skills,
      [skills.name, skills.slug, skills.description],
      eq(skills.status, 'published'),
    ),
  searchPlugins: (db: Database, access: ResourceAccessFilter, q: string, limit: number) =>
    searchTable(db, access, q, limit, plugins, [plugins.name, plugins.slug, plugins.description]),
};
