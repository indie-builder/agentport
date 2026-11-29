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
import { createChannelWakes } from '../channel-wakes.js';
import {
  activeAgentWhere,
  definedPatch,
  existsWhere,
  getOneWhere,
  insertRow,
  pickVal,
} from '../crud.js';
import {
  allows,
  type ChannelMessageRow,
  type ChannelSubject,
  channelMemberRole,
  fb,
  getChannelReadAccess,
  lockChannelRow,
  nf,
  readCondition,
} from './core.js';

export const toChannelMessage = (row: ChannelMessageRow): ChannelMessage => ({
  ...row,
  attachments: row.attachments ?? [],
  createdAt: row.createdAt.toISOString(),
});

export async function listMessages(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  options: { after?: number; before?: number; limit: number },
) {
  const channel = await getChannelReadAccess(db, subject, channelId);
  if (!channel) return nf('channel');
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
  if (items.length === 0 && !(await getChannelReadAccess(db, subject, channelId)))
    return nf('channel');
  return { kind: 'ok' as const, items, ...channel };
}

export const getMessageForMember = (
  db: Database,
  businessId: string,
  channelId: string,
  messageId: string,
) =>
  getOneWhere(
    db,
    channelMessages,
    and(
      eq(channelMessages.id, messageId),
      eq(channelMessages.channelId, channelId),
      readCondition({ businessId }, channelId),
    ),
  );

async function resolveWakeAgents(
  tx: DbHandle,
  channelId: string,
  input: { mentions?: string[]; mentionAll?: boolean },
) {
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
    for (const row of await fetchIds(eq(channelAgentBindings.autoWakeOnAll, true)))
      wake.add(row.agentId);
  }
  return [...wake];
}

const findClientMessage = (tx: DbHandle, channelId: string, clientMessageId: string) =>
  getOneWhere(
    tx,
    channelMessages,
    and(
      eq(channelMessages.channelId, channelId),
      eq(channelMessages.clientMessageId, clientMessageId),
    ),
  );

export const postMessage = (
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
) =>
  db.transaction(async (tx) => {
    const channel = await lockChannelRow(tx, channelId);
    if (!channel) return nf('channel');
    const role = await channelMemberRole(tx, channelId, subject.businessId);
    if (role === null) return nf('channel');
    if (!allows(role, 'post')) return fb('channel_role');
    if (channel.archivedAt !== null) fail('CONFLICT', '频道已关闭，不能发送消息');
    if (input.clientMessageId !== undefined) {
      const replayed = await findClientMessage(tx, channelId, input.clientMessageId);
      if (replayed)
        return {
          kind: 'ok' as const,
          message: replayed,
          duplicate: true,
          wakeAgentIds: [] as string[],
        };
    }
    let wakeAgentIds: string[] = [];
    if ((input.mentions?.length ?? 0) > 0 || input.mentionAll === true) {
      if (role === 'viewer') return fb('channel_role');
      const resolved = await resolveWakeAgents(tx, channelId, input);
      if (resolved === null) return { kind: 'invalid_mentions' as const };
      if (resolved.length > CHANNEL_MAX_WAKE_AGENTS) return { kind: 'too_many_wakes' as const };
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
      return { kind: 'ok' as const, message: inserted, duplicate: false, wakeAgentIds };
    }
    if (input.clientMessageId === undefined)
      throw new Error('channel message insert returned no row');
    const existing = await findClientMessage(tx, channelId, input.clientMessageId);
    if (!existing) throw new Error('channel message conflict without existing row');
    return {
      kind: 'ok' as const,
      message: existing,
      duplicate: true,
      wakeAgentIds: [] as string[],
    };
  });

export const postSystemMessage = (
  db: DbHandle,
  input: {
    channelId: string;
    agentId: string;
    body: string;
    runId?: string;
    allowArchived?: boolean;
  },
) =>
  db.transaction(async (tx) => {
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
    const inserted = await insertRow(
      tx,
      channelMessages,
      {
        id: newId('channelMessage'),
        channelId: input.channelId,
        kind: 'system',
        agentId: input.agentId,
        runId: input.runId ?? null,
        body: input.body,
      },
      'channel system message',
    );
    await tx
      .update(channels)
      .set({ updatedAt: new Date() })
      .where(eq(channels.id, input.channelId));
    return inserted;
  });

export const markRead = (db: Database, subject: ChannelSubject, channelId: string, seq: number) =>
  db.transaction(async (tx) => {
    if (
      !(await existsWhere(tx, channels, eq(channels.id, channelId))) ||
      (await channelMemberRole(tx, channelId, subject.businessId)) === null
    ) {
      return nf('channel');
    }
    const latest = await pickVal(
      tx,
      channelMessages,
      sql<string | number | null>`max(${channelMessages.seq})` as never,
      eq(channelMessages.channelId, channelId),
    );
    const target = Math.min(seq, Number(latest ?? 0));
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
    return updated ? { kind: 'ok' as const, lastReadSeq: updated.lastReadSeq } : nf('channel');
  });
