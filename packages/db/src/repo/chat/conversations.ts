import { AppError, fail, ORIGINAL_RUN_UNAVAILABLE_MESSAGE } from '@agentport/core';
import {
  ACTIVE_RUN_STATUSES,
  type AccessFilter,
  type ExecutionSubject,
  messageAttachments,
} from '@agentport/shared';
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import { agentRuns, agents, conversations, externalRequestKeys, messages } from '../../schema.js';
import { ownerScopeWhere } from '../access.js';
import {
  deleteWhere,
  eqIf,
  existsWhere,
  getOneWhere,
  insertRow,
  lockWhere,
  pickVal,
  updateOne,
} from '../crud.js';
import { lockAgentBindings } from '../locks.js';
import { cursorValueSql, keysetPage } from '../pagination.js';

export type Conversation = typeof conversations.$inferSelect;
export type ExternalRequest = Pick<
  typeof externalRequestKeys.$inferInsert,
  'sourceKind' | 'sourceId' | 'idempotencyKey' | 'requestHash'
>;
export interface ConversationDeletionInput {
  id: string;
  access: AccessFilter;
}
export interface ConversationDeletionSnapshot {
  id: string;
  agentId: string;
  agentSlug: string;
  createdBy: string | null;
  targets: Array<{ conversationId: string; sandboxIds: string[] }>;
}

const SEARCH_EXCERPT_CHARS = 240;

export const conversationSubject = (subject: ExecutionSubject) =>
  subject.kind === 'user'
    ? { createdBy: subject.businessId, serviceId: null }
    : { createdBy: null, serviceId: subject.serviceId };

export const conversationAccessWhere = (access: AccessFilter) =>
  ownerScopeWhere(conversations.createdBy, access);

export async function findConversationAttachment(
  db: Database,
  conversationId: string,
  attachmentId: string,
) {
  const [row] = await db
    .select({ content: messages.content })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        sql`${messages.content}->'attachments' @> ${JSON.stringify([{ id: attachmentId }])}::jsonb`,
      ),
    )
    .limit(1);
  return messageAttachments(row?.content).find((a) => a.id === attachmentId) ?? null;
}

export async function attachmentIdsForMessages(db: Database, messageIds: string[]) {
  if (messageIds.length === 0) return [];
  const rows = await db
    .select({ content: messages.content })
    .from(messages)
    .where(inArray(messages.id, messageIds));
  return [...new Set(rows.flatMap((row) => messageAttachments(row.content).map(({ id }) => id)))];
}

export async function findExternalRequestRun(db: DbHandle, request: ExternalRequest) {
  const [existing] = await db
    .select({
      requestHash: externalRequestKeys.requestHash,
      runId: externalRequestKeys.runId,
      run: agentRuns,
    })
    .from(externalRequestKeys)
    .leftJoin(agentRuns, eq(agentRuns.id, externalRequestKeys.runId))
    .where(
      and(
        eq(externalRequestKeys.sourceKind, request.sourceKind),
        eq(externalRequestKeys.sourceId, request.sourceId),
        eq(externalRequestKeys.idempotencyKey, request.idempotencyKey),
      ),
    )
    .limit(1);
  if (existing === undefined) return null;
  if (existing.requestHash !== request.requestHash) fail('CONFLICT', '同一幂等键已用于不同的请求');
  if (existing.runId === null) fail('CONFLICT', '同一幂等键的请求仍在处理中，请稍后重试');
  if (existing.run === null) fail('CONFLICT', ORIGINAL_RUN_UNAVAILABLE_MESSAGE);
  return existing.run;
}

export async function resolveExternalRequestTx(
  tx: Transaction,
  externalRequest: ExternalRequest | undefined,
) {
  if (externalRequest === undefined) return { replayed: null, externalRequestId: undefined };
  const [inserted] = await tx
    .insert(externalRequestKeys)
    .values({ id: newId('externalRequest'), ...externalRequest })
    .onConflictDoNothing()
    .returning({ id: externalRequestKeys.id });
  if (inserted !== undefined) return { replayed: null, externalRequestId: inserted.id };
  const existingRun = await findExternalRequestRun(tx, externalRequest);
  if (existingRun === null) fail('CONFLICT', '同一幂等键已用于不同的请求');
  return {
    replayed: {
      run: existingRun,
      conversationId: existingRun.conversationId,
      userMessageUuid: '',
      replayed: true as const,
    },
    externalRequestId: undefined,
  };
}

export const agentExists = (db: Database, agentId: string) =>
  existsWhere(db, agents, eq(agents.id, agentId));

export const agentEnabled = async (db: Database, agentId: string) =>
  (await pickVal(db, agents, agents.enabled, eq(agents.id, agentId))) ?? false;

export const createConversation = (
  db: DbHandle,
  input: {
    id: string;
    agentId: string;
    title: string;
    subject: ExecutionSubject;
    channelId?: string;
    providerDestination?: string | null;
  },
) =>
  insertRow(
    db,
    conversations,
    {
      id: input.id,
      agentId: input.agentId,
      title: input.title,
      channelId: input.channelId ?? null,
      providerDestination: input.providerDestination ?? null,
      ...conversationSubject(input.subject),
    },
    'conversation',
  );

export const renameConversation = (
  db: Database,
  input: { id: string; title: string; access: AccessFilter },
) =>
  updateOne(
    db,
    conversations,
    and(eq(conversations.id, input.id), conversationAccessWhere(input.access)),
    { title: input.title },
  );

export async function markConversationDataDomainRestricted(db: DbHandle, conversationId: string) {
  await db
    .update(conversations)
    .set({ dataDomainRestricted: true })
    .where(eq(conversations.id, conversationId));
}

export const isConversationDataDomainRestricted = async (db: DbHandle, conversationId: string) =>
  (await pickVal(
    db,
    conversations,
    conversations.dataDomainRestricted,
    eq(conversations.id, conversationId),
  )) ?? false;

export const getConversation = (db: DbHandle, conversationId: string) =>
  getOneWhere(
    db,
    conversations,
    and(eq(conversations.id, conversationId), isNull(conversations.channelId)),
  );

export const prepareConversationDeletion = (db: Database, input: ConversationDeletionInput) =>
  db.transaction((tx) => readConversationDeletionSnapshot(tx, input));

export const deleteConversation = (
  db: Database,
  input: ConversationDeletionInput & { expected: ConversationDeletionSnapshot },
) =>
  db.transaction(async (tx) => {
    const actual = await readConversationDeletionSnapshot(tx, input);
    if (actual === null) return false;
    if (!sameConversationSnapshot(input.expected, actual)) {
      throw new AppError('CONFLICT', '会话在删除期间发生变化，请重试', { retryable: true });
    }
    return deleteWhere(
      tx,
      conversations,
      and(eq(conversations.id, input.id), conversationAccessWhere(input.access)),
    );
  });

async function readConversationDeletionSnapshot(
  tx: Transaction,
  input: ConversationDeletionInput,
): Promise<ConversationDeletionSnapshot | null> {
  await lockAgentBindings(tx);
  const scope = and(eq(conversations.id, input.id), conversationAccessWhere(input.access));
  const agentId = await pickVal(tx, conversations, conversations.agentId, scope);
  if (!agentId) return null;
  await tx
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.id, agentId))
    .limit(1)
    .for('key share');
  const locked = await lockWhere(tx, conversations, scope);
  if (!locked) return null;
  if (
    await existsWhere(
      tx,
      agentRuns,
      and(
        eq(agentRuns.conversationId, input.id),
        inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
      ),
    )
  ) {
    fail('CONFLICT', '该会话仍有运行未结束，请等待完成或取消后再删除');
  }
  const slug = await pickVal(tx, agents, agents.slug, eq(agents.id, locked.agentId));
  if (!slug) return null;
  const runRows = await tx
    .select({ sandboxId: agentRuns.sandboxId })
    .from(agentRuns)
    .where(and(eq(agentRuns.conversationId, input.id), isNotNull(agentRuns.sandboxId)));
  const sandboxIds = [
    ...new Set(runRows.flatMap((run) => (run.sandboxId === null ? [] : [run.sandboxId]))),
  ].sort();
  return {
    id: locked.id,
    agentId: locked.agentId,
    agentSlug: slug,
    createdBy: locked.createdBy,
    targets: [{ conversationId: input.id, sandboxIds }],
  };
}

function sameConversationSnapshot(
  a: ConversationDeletionSnapshot,
  b: ConversationDeletionSnapshot,
) {
  return (
    a.id === b.id &&
    a.agentId === b.agentId &&
    a.agentSlug === b.agentSlug &&
    a.createdBy === b.createdBy &&
    a.targets.length === b.targets.length &&
    a.targets.every(
      (t, i) =>
        t.conversationId === b.targets[i]?.conversationId &&
        t.sandboxIds.length === b.targets[i]?.sandboxIds.length &&
        t.sandboxIds.every((id, j) => id === b.targets[i]?.sandboxIds[j]),
    )
  );
}

export function listOwnConversationsWithAgent(db: Database, businessId: string, limit: number) {
  return db
    .select({
      id: conversations.id,
      title: conversations.title,
      agentId: conversations.agentId,
      agentName: agents.name,
      agentSlug: agents.slug,
      updatedAt: conversations.lastMessageAt,
    })
    .from(conversations)
    .innerJoin(agents, eq(agents.id, conversations.agentId))
    .where(and(eq(conversations.createdBy, businessId), isNull(conversations.channelId)))
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
    .limit(limit);
}

export async function listConversations(
  db: Database,
  options: { agentId?: string; limit?: number; cursor?: string; access: AccessFilter },
) {
  const result = await keysetPage(db, {
    table: conversations,
    cursor: options.cursor,
    limit: options.limit ?? 50,
    column: conversations.lastMessageAt,
    cursorKind: 'timestamp',
    stripCursorValue: true,
    where: [
      eqIf(conversations.agentId, options.agentId),
      conversationAccessWhere(options.access),
      isNull(conversations.channelId),
    ],
    load: ({ where, limit }) => {
      const page = db
        .select({
          id: conversations.id,
          agentId: conversations.agentId,
          agentName: agents.name,
          title: conversations.title,
          createdAt: conversations.createdAt,
          cursorValue: cursorValueSql(conversations.lastMessageAt).as('cursorValue'),
        })
        .from(conversations)
        .innerJoin(agents, eq(agents.id, conversations.agentId))
        .where(where)
        .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
        .limit(limit)
        .as('page');
      const last = db
        .select({
          role: messages.role,
          text: sql<string | null>`left(${messages.content}->>'text', 280)`.as('text'),
          createdAt: messages.createdAt,
        })
        .from(messages)
        .where(eq(messages.conversationId, page.id))
        .orderBy(desc(messages.createdAt), desc(messages.id))
        .limit(1)
        .as('last_message');
      return db
        .select({
          id: page.id,
          agentId: page.agentId,
          agentName: page.agentName,
          title: page.title,
          createdAt: page.createdAt,
          cursorValue: page.cursorValue,
          lastRole: last.role,
          lastText: last.text,
          lastCreatedAt: last.createdAt,
        })
        .from(page)
        .leftJoinLateral(last, sql`true`);
    },
  });
  if (result === null) return null;
  return {
    items: result.items.map(({ lastRole, lastText, lastCreatedAt, ...row }) => ({
      ...row,
      updatedAt: lastCreatedAt ?? row.createdAt,
      lastMessage:
        lastCreatedAt === null || lastRole === null
          ? null
          : { role: lastRole, text: lastText ?? '', createdAt: lastCreatedAt },
    })),
    nextCursor: result.nextCursor,
  };
}

function messageTextSql(): SQL<string | null> {
  return sql<string | null>`case
    when jsonb_typeof(${messages.content}) = 'object' and ${messages.content}->>'type' = 'text' then ${messages.content}->>'text'
    when jsonb_typeof(${messages.content}) = 'array' then (select string_agg(elem->>'text', E'\\n') from jsonb_array_elements(${messages.content}) as elem where elem->>'type' = 'text')
  end`;
}

const normalizeWhitespaceSql = (value: SQLWrapper) =>
  sql<string>`regexp_replace(replace(${value}, chr(160), ' '), '\\s+', ' ', 'g')`;

interface ConversationSearchOptions {
  q: string;
  agentId?: string | undefined;
  limit: number;
  before?: string | undefined;
  access: AccessFilter;
}

export async function searchConversations(db: Database, options: ConversationSearchOptions) {
  const needle =
    options.q === ''
      ? null
      : sql<string>`lower(${normalizeWhitespaceSql(sql`${options.q}::text`)})`;
  const idMatch = sql`strpos(lower(${normalizeWhitespaceSql(conversations.id)}), ${needle}) > 0`;
  const titleMatch = sql`strpos(lower(${normalizeWhitespaceSql(conversations.title)}), ${needle}) > 0`;
  const normalizedMsgText = normalizeWhitespaceSql(messageTextSql());
  const matchFilter =
    needle === null
      ? undefined
      : sql`(${idMatch} or ${titleMatch} or exists (select 1 from ${messages} where ${messages.conversationId} = ${conversations.id} and ${messages.role} in ('user', 'assistant') and strpos(lower(${normalizedMsgText}), ${needle}) > 0))`;
  const result = await keysetPage(db, {
    table: conversations,
    cursor: options.before,
    limit: options.limit,
    column: conversations.lastMessageAt,
    cursorKind: 'timestamp',
    stripCursorValue: true,
    where: [
      eqIf(conversations.agentId, options.agentId),
      conversationAccessWhere(options.access),
      isNull(conversations.channelId),
      matchFilter,
    ],
    load: ({ where, limit }) =>
      db
        .select({
          id: conversations.id,
          agentId: conversations.agentId,
          agentName: agents.name,
          title: conversations.title,
          updatedAt: conversations.lastMessageAt,
          cursorValue: cursorValueSql(conversations.lastMessageAt),
          matchKind: sql<
            'id' | 'title' | 'message' | null
          >`case when ${idMatch} then 'id' when ${titleMatch} then 'title' when ${needle}::text is not null then 'message' end`,
        })
        .from(conversations)
        .innerJoin(agents, eq(agents.id, conversations.agentId))
        .where(where)
        .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
        .limit(limit),
  });
  if (result === null) return null;
  const page = result.items;
  const excerptById = new Map<string, string | null>();
  if (needle !== null && page.length > 0) {
    const rows = await db.execute<{ conversationId: string; excerpt: string | null }>(sql`
      select distinct on (${messages.conversationId}) ${messages.conversationId} as "conversationId",
        substr(normalized.body, greatest(1, strpos(lower(normalized.body), ${needle}) - ((${SEARCH_EXCERPT_CHARS} - char_length(${needle})) / 2)::int), ${SEARCH_EXCERPT_CHARS}) as excerpt
      from ${messages} cross join lateral (select ${normalizedMsgText} as body) normalized
      where ${messages.conversationId} in (${sql.join(
        page.map((r) => sql`${r.id}`),
        sql`, `,
      )})
        and ${messages.role} in ('user', 'assistant') and strpos(lower(normalized.body), ${needle}) > 0
      order by ${messages.conversationId}, ${messages.createdAt} desc, ${messages.id} desc
    `);
    for (const row of rows) excerptById.set(row.conversationId, row.excerpt);
  }
  return {
    items: page.map(({ matchKind, ...row }) => ({
      ...row,
      match:
        needle === null
          ? null
          : matchKind === 'id' || matchKind === 'title'
            ? { kind: matchKind, excerpt: null }
            : { kind: 'message' as const, excerpt: excerptById.get(row.id) ?? null },
    })),
    nextBefore: result.nextCursor,
  };
}
