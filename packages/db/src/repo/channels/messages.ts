import { fail } from '@agentport/core';
import {
  CHANNEL_MAX_WAKE_AGENTS,
  type ChannelMessage,
  type MessageAttachment,
} from '@agentport/shared';
import { and, asc, desc, eq, gt, inArray, lt, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import { newId } from '../../id.js';
import {
  agents,
  channelAgentBindings,
  channelMembers,
  channelMessages,
  channels,
} from '../../schema.js';
import { activeAgentWhere } from '../agent-lifecycle.js';
import { createChannelWakes } from '../channel-wakes.js';
import { existsWhere, getOneWhere, insertOne } from '../crud.js';
import { definedPatch } from '../query-helpers.js';
import {
  allows,
  type ChannelMessageRow,
  type ChannelNotFound,
  type ChannelSubject,
  channelMemberRole,
  getChannelReadAccess,
  lockChannelRow,
  readCondition,
} from './access.js';

export function toChannelMessage(row: ChannelMessageRow): ChannelMessage {
  return {
    id: row.id,
    channelId: row.channelId,
    seq: row.seq,
    kind: row.kind,
    authorBusinessId: row.authorBusinessId,
    agentId: row.agentId,
    runId: row.runId,
    body: row.body,
    clientMessageId: row.clientMessageId,
    sourceMessageId: row.sourceMessageId,
    attachments: row.attachments ?? [],
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listMessages(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  options: { after?: number; before?: number; limit: number },
): Promise<
  { kind: 'ok'; items: ChannelMessageRow[]; createdBy: string; maxSeq: number } | ChannelNotFound
> {
  const channel = await getChannelReadAccess(db, subject, channelId);
  if (!channel) return { kind: 'not_found', target: 'channel' };
  const backward = options.before !== undefined;
  const rows = await db
    .select()
    .from(channelMessages)
    .where(
      and(
        eq(channelMessages.channelId, channelId),
        options.before !== undefined
          ? lt(channelMessages.seq, options.before)
          : gt(channelMessages.seq, options.after ?? 0),
        readCondition(subject, channelId),
      ),
    )
    .orderBy(backward ? desc(channelMessages.seq) : asc(channelMessages.seq))
    .limit(options.limit);
  const items = backward ? rows.reverse() : rows;
  if (items.length === 0 && !(await getChannelReadAccess(db, subject, channelId))) {
    return { kind: 'not_found', target: 'channel' };
  }
  return { kind: 'ok', items, ...channel };
}

export function getMessageForMember(
  db: Database,
  businessId: string,
  channelId: string,
  messageId: string,
): Promise<ChannelMessageRow | null> {
  return getOneWhere(
    db,
    channelMessages,
    and(
      eq(channelMessages.id, messageId),
      eq(channelMessages.channelId, channelId),
      readCondition({ businessId }, channelId),
    ),
  );
}

async function resolveWakeAgents(
  tx: DbHandle,
  channelId: string,
  input: { mentions?: string[]; mentionAll?: boolean },
): Promise<string[] | null> {
  const wake = new Set<string>();
  const fetchIds = (cond: SQL) =>
    tx
      .select({ agentId: channelAgentBindings.agentId })
      .from(channelAgentBindings)
      .innerJoin(agents, eq(agents.id, channelAgentBindings.agentId))
      .where(
        and(
          eq(channelAgentBindings.channelId, channelId),
          eq(channelAgentBindings.status, 'active'),
          eq(agents.enabled, true),
          activeAgentWhere,
          cond,
        ),
      );
  const explicit = [...new Set(input.mentions ?? [])];
  if (explicit.length > 0) {
    const rows = await fetchIds(inArray(channelAgentBindings.agentId, explicit));
    if (rows.length !== explicit.length) return null;
    for (const row of rows) wake.add(row.agentId);
  }
  if (input.mentionAll === true) {
    for (const row of await fetchIds(eq(channelAgentBindings.autoWakeOnAll, true))) {
      wake.add(row.agentId);
    }
  }
  return [...wake];
}

function findClientMessage(tx: DbHandle, channelId: string, clientMessageId: string) {
  return getOneWhere(
    tx,
    channelMessages,
    and(
      eq(channelMessages.channelId, channelId),
      eq(channelMessages.clientMessageId, clientMessageId),
    ),
  );
}

export async function postMessage(
  db: DbHandle,
  subject: ChannelSubject,
  channelId: string,
  input: {
    id: string;
    body: string;
    clientMessageId?: string;
    mentions?: string[];
    mentionAll?: boolean;
    attachments?: MessageAttachment[];
  },
): Promise<
  | { kind: 'ok'; message: ChannelMessageRow; duplicate: boolean; wakeAgentIds: string[] }
  | ChannelNotFound
  | { kind: 'forbidden'; reason: 'channel_role' }
  | { kind: 'invalid_mentions' }
  | { kind: 'too_many_wakes' }
> {
  return db.transaction(async (tx) => {
    const channel = await lockChannelRow(tx, channelId);
    if (!channel) return { kind: 'not_found', target: 'channel' };
    const role = await channelMemberRole(tx, channelId, subject.businessId);
    if (role === null) return { kind: 'not_found', target: 'channel' };
    if (!allows(role, 'post')) return { kind: 'forbidden', reason: 'channel_role' };
    if (channel.archivedAt !== null) fail('CONFLICT', '频道已关闭，不能发送消息');
    if (input.clientMessageId !== undefined) {
      const replayed = await findClientMessage(tx, channelId, input.clientMessageId);
      if (replayed) return { kind: 'ok', message: replayed, duplicate: true, wakeAgentIds: [] };
    }
    let wakeAgentIds: string[] = [];
    if ((input.mentions?.length ?? 0) > 0 || input.mentionAll === true) {
      if (role === 'viewer') return { kind: 'forbidden', reason: 'channel_role' };
      const resolved = await resolveWakeAgents(tx, channelId, input);
      if (resolved === null) return { kind: 'invalid_mentions' };
      if (resolved.length > CHANNEL_MAX_WAKE_AGENTS) return { kind: 'too_many_wakes' };
      wakeAgentIds = resolved;
    }
    const [inserted] = await tx
      .insert(channelMessages)
      .values({
        id: input.id,
        channelId,
        kind: 'human',
        authorBusinessId: subject.businessId,
        body: input.body,
        clientMessageId: input.clientMessageId ?? null,
        ...definedPatch({ attachments: input.attachments }),
      })
      .onConflictDoNothing()
      .returning();
    if (inserted) {
      await tx.update(channels).set({ updatedAt: new Date() }).where(eq(channels.id, channelId));
      await createChannelWakes(tx, {
        channelId,
        channelMessageId: inserted.id,
        agentIds: wakeAgentIds,
      });
      return { kind: 'ok', message: inserted, duplicate: false, wakeAgentIds };
    }
    if (input.clientMessageId === undefined) {
      throw new Error('channel message insert returned no row');
    }
    const existing = await findClientMessage(tx, channelId, input.clientMessageId);
    if (!existing) throw new Error('channel message conflict without existing row');
    return { kind: 'ok', message: existing, duplicate: true, wakeAgentIds: [] };
  });
}

export async function postSystemMessage(
  db: DbHandle,
  input: {
    channelId: string;
    agentId: string;
    body: string;
    runId?: string;
    allowArchived?: boolean;
  },
): Promise<ChannelMessageRow | null> {
  return db.transaction(async (tx) => {
    const channel = await lockChannelRow(tx, input.channelId);
    if (!channel) fail('NOT_FOUND', '频道不存在，可能已被删除');
    if (channel.archivedAt !== null && input.allowArchived !== true) return null;
    if (
      input.runId !== undefined &&
      (await existsWhere(
        tx,
        channelMessages,
        and(
          eq(channelMessages.channelId, input.channelId),
          eq(channelMessages.runId, input.runId),
          eq(channelMessages.kind, 'system'),
        ),
      ))
    ) {
      return null;
    }
    const inserted = insertOne(
      await tx
        .insert(channelMessages)
        .values({
          id: newId('channelMessage'),
          channelId: input.channelId,
          kind: 'system',
          agentId: input.agentId,
          runId: input.runId ?? null,
          body: input.body,
        })
        .returning(),
      'channel system message',
    );
    await tx
      .update(channels)
      .set({ updatedAt: new Date() })
      .where(eq(channels.id, input.channelId));
    return inserted;
  });
}

export async function markRead(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  seq: number,
): Promise<{ kind: 'ok'; lastReadSeq: number } | ChannelNotFound> {
  return db.transaction(async (tx) => {
    if (
      !(await existsWhere(tx, channels, eq(channels.id, channelId))) ||
      (await channelMemberRole(tx, channelId, subject.businessId)) === null
    ) {
      return { kind: 'not_found', target: 'channel' };
    }
    const [latest] = await tx
      .select({ max: sql<string | number | null>`max(${channelMessages.seq})` })
      .from(channelMessages)
      .where(eq(channelMessages.channelId, channelId));
    const target = Math.min(seq, Number(latest?.max ?? 0));
    const [updated] = await tx
      .update(channelMembers)
      .set({ lastReadSeq: sql`greatest(${channelMembers.lastReadSeq}, ${target})` })
      .where(
        and(
          eq(channelMembers.channelId, channelId),
          eq(channelMembers.businessId, subject.businessId),
        ),
      )
      .returning({ lastReadSeq: channelMembers.lastReadSeq });
    return updated
      ? { kind: 'ok', lastReadSeq: updated.lastReadSeq }
      : { kind: 'not_found', target: 'channel' };
  });
}
