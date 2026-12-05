import { resolveOpenUiResponseDetailed } from '@agentport/core';
import { type Database, type DbHandle, newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, desc, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';

export const MESSAGES_NOT_SAVED_ERROR = '消息未保存，产出未发布';
export const MESSAGES_NOT_SAVED_MARKER = `；${MESSAGES_NOT_SAVED_ERROR}：`;

export interface PersistedMessage {
  id: string;
  blockIndex: number;
  streamBlockId?: string;
  parentToolUseId?: string;
  uiFormat: 'markdown' | 'openui';
  uiProgram: string | null;
}

export type PersistedChannelMessage = typeof schema.channelMessages.$inferSelect;
type MessageRow = {
  role: S.ChatMessageRole;
  content: unknown;
  sdkMessageUuid?: string;
  streamBlockId?: string;
};

const {
  agents: AG,
  conversations: CV,
  channels: CH,
  channelMessages: CM,
  agentRuns: AR,
  messages: MSG,
} = schema;

function parseToolInput(raw: string | undefined): unknown {
  if (raw === undefined) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
}

function buildMessageRows(events: S.ChatEvent[]): MessageRow[] {
  const rows: MessageRow[] = [];
  const [names, inputs, parents, uuids] = [
    new Map<string, string>(),
    new Map<string, string>(),
    new Map<string, string>(),
    new Map<string, string>(),
  ];
  const questions = new Map<string, S.PublicRunQuestion>();
  const answered = new Set<string>();
  for (const e of events)
    if (e.type === 'question_updated') questions.set(e.question.toolUseId, e.question);

  for (const e of events) {
    if (e.type === 'assistant_text' && e.text.trim().length > 0) {
      const streamBlockId = S.streamBlockIdOf(e);
      rows.push({
        role: 'assistant',
        content: {
          type: 'text',
          text: S.redactSecrets(e.text),
          ...(e.blockIndex === undefined ? {} : { blockIndex: e.blockIndex }),
          ...(e.parentToolUseId === undefined ? {} : { parentToolUseId: e.parentToolUseId }),
          ...(e.truncated === true ? { truncated: true } : {}),
        },
        ...(e.sdkUuid === undefined ? {} : { sdkMessageUuid: e.sdkUuid }),
        ...(streamBlockId === undefined ? {} : { streamBlockId }),
      });
    } else if (e.type === 'tool_start') {
      names.set(e.toolUseId, e.name);
      if (e.sdkUuid !== undefined) uuids.set(e.toolUseId, e.sdkUuid);
      if (e.parentToolUseId !== undefined) parents.set(e.toolUseId, e.parentToolUseId);
    } else if (e.type === 'tool_input') {
      inputs.set(e.toolUseId, S.redactJson(e.json));
    } else if (e.type === 'tool_result') {
      answered.add(e.toolUseId);
      const question = questions.get(e.toolUseId);
      const parentToolUseId = e.parentToolUseId ?? parents.get(e.toolUseId);
      const sdkMessageUuid = e.sdkUuid ?? uuids.get(e.toolUseId);
      const extra = {
        ...(parentToolUseId === undefined ? {} : { parentToolUseId }),
        ...(question === undefined ? {} : { question }),
      };
      const sdk = sdkMessageUuid === undefined ? {} : { sdkMessageUuid };
      rows.push(
        {
          role: 'tool',
          content: {
            type: 'tool_use',
            id: e.toolUseId,
            name: names.get(e.toolUseId) ?? null,
            input: parseToolInput(inputs.get(e.toolUseId)),
            ...extra,
          },
          ...sdk,
        },
        {
          role: 'tool',
          content: {
            type: 'tool_result',
            toolUseId: e.toolUseId,
            name: names.get(e.toolUseId) ?? null,
            content: S.redactSecrets(e.content),
            ...(e.todos === undefined
              ? {}
              : {
                  todos: e.todos.map((t) => ({
                    content: S.redactSecrets(t.content),
                    activeForm: S.redactSecrets(t.activeForm),
                    status: t.status,
                  })),
                }),
            ...extra,
          },
          ...sdk,
        },
      );
    }
  }

  for (const id of new Set([...names.keys(), ...questions.keys()])) {
    if (answered.has(id)) continue;
    const [question, parentToolUseId, sdkMessageUuid] = [
      questions.get(id),
      parents.get(id),
      uuids.get(id),
    ];
    rows.push({
      role: 'tool',
      content: {
        type: 'tool_use',
        id,
        name: names.get(id) ?? (question ? 'AskUserQuestion' : null),
        input: parseToolInput(inputs.get(id)),
        ...(parentToolUseId === undefined ? {} : { parentToolUseId }),
        ...(question === undefined ? {} : { question }),
      },
      ...(sdkMessageUuid === undefined ? {} : { sdkMessageUuid }),
    });
  }
  return rows;
}

function canonicalPrograms(rows: MessageRow[], baseline: string, uiFormat: 'markdown' | 'openui') {
  const programs = new Map<number, string | null>();
  const diagnostics: ReturnType<typeof resolveOpenUiResponseDetailed>['diagnostics'] = [];
  let prev = baseline;
  for (const [index, row] of rows.entries()) {
    if (row.role !== 'assistant') continue;
    const c = row.content as { text?: unknown; parentToolUseId?: unknown; truncated?: unknown };
    if (
      uiFormat !== 'openui' ||
      c.parentToolUseId !== undefined ||
      c.truncated === true ||
      typeof c.text !== 'string' ||
      !S.hasOpenUiSegment(c.text)
    ) {
      programs.set(index, null);
      continue;
    }
    const r = resolveOpenUiResponseDetailed(prev, c.text);
    if (r.diagnostics.length) diagnostics.push(...r.diagnostics);
    if (!r.usable || !r.text.trim()) {
      programs.set(index, null);
      continue;
    }
    programs.set(index, r.text);
    prev = r.text;
  }
  return { programs, diagnostics };
}

const deleteRunOutputs = (tx: DbHandle, runId: string) =>
  tx.delete(MSG).where(and(eq(MSG.runId, runId), ne(MSG.role, 'user')));

export async function persistRunMessages(
  db: Database,
  input: {
    agentId: string;
    conversationId: string;
    runId: string;
    events: S.ChatEvent[];
    sdkSessionId?: string;
    modelExecuted?: boolean;
    uuidMap?: Array<{ from: string; to: string }>;
    uiFormat?: 'markdown' | 'openui';
    projectChannelReply?: boolean;
    replacesRunId?: string;
    logger?: { warn: (obj: Record<string, unknown>, msg: string) => void };
  },
): Promise<{
  written: boolean;
  messages: PersistedMessage[];
  channelMessage?: PersistedChannelMessage;
}> {
  const rows = buildMessageRows(input.events);
  const uiFormat = input.uiFormat ?? 'markdown';
  let openuiDiagnostics: ReturnType<typeof resolveOpenUiResponseDetailed>['diagnostics'] = [];

  const result = await db.transaction(async (tx) => {
    const [agent] = await tx
      .select({ id: AG.id })
      .from(AG)
      .where(eq(AG.id, input.agentId))
      .limit(1)
      .for('key share');
    if (!agent) return { written: false, messages: [] };

    const convWhere = and(eq(CV.id, input.conversationId), eq(CV.agentId, input.agentId));
    const [lane] = await tx.select({ channelId: CV.channelId }).from(CV).where(convWhere).limit(1);
    if (!lane) return { written: false, messages: [] };

    if (lane.channelId !== null) {
      const [ch] = await tx
        .select({ id: CH.id })
        .from(CH)
        .where(eq(CH.id, lane.channelId))
        .limit(1)
        .for('update');
      if (!ch) return { written: false, messages: [] };
    }
    const [conv] = await tx
      .select({ id: CV.id, channelId: CV.channelId })
      .from(CV)
      .where(convWhere)
      .limit(1)
      .for('update');
    if (!conv || conv.channelId !== lane.channelId) return { written: false, messages: [] };

    const [run] = await tx
      .select({ id: AR.id, channelTriggerMessageId: AR.channelTriggerMessageId })
      .from(AR)
      .where(
        and(
          eq(AR.id, input.runId),
          eq(AR.conversationId, input.conversationId),
          eq(AR.agentId, input.agentId),
          eq(AR.status, 'running'),
          lane.channelId === null ? isNull(AR.channelId) : eq(AR.channelId, lane.channelId),
        ),
      )
      .limit(1)
      .for('update');
    if (!run) return { written: false, messages: [] };

    const excluded = input.replacesRunId ? [input.runId, input.replacesRunId] : [input.runId];
    const [prevRow] = await tx
      .select({ uiProgram: MSG.uiProgram })
      .from(MSG)
      .where(
        and(
          eq(MSG.conversationId, input.conversationId),
          eq(MSG.role, 'assistant'),
          isNotNull(MSG.uiProgram),
          ...excluded.map((id) => sql`${MSG.runId} is distinct from ${id}`),
          sql`${MSG.content}->>'parentToolUseId' is null`,
        ),
      )
      .orderBy(desc(MSG.createdAt), desc(MSG.id))
      .limit(1);

    await deleteRunOutputs(tx, input.runId);
    if (input.replacesRunId !== undefined) {
      await deleteRunOutputs(tx, input.replacesRunId);
      await tx
        .update(MSG)
        .set({ runId: input.runId })
        .where(and(eq(MSG.runId, input.replacesRunId), eq(MSG.role, 'user')));
    }

    const { programs, diagnostics } = canonicalPrograms(rows, prevRow?.uiProgram ?? '', uiFormat);
    openuiDiagnostics = diagnostics;
    const withIds = rows.map((row, index) => ({
      row,
      index,
      id: newId('message'),
      blockIndex:
        typeof row.content === 'object' && row.content !== null
          ? Number((row.content as Record<string, unknown>).blockIndex ?? 0)
          : 0,
    }));
    await repo.chat.insertMessages(
      tx,
      withIds.map(({ row, index, id }) => ({
        id,
        conversationId: input.conversationId,
        role: row.role,
        content: row.content,
        runId: input.runId,
        ...(row.role === 'assistant' ? { uiFormat, uiProgram: programs.get(index) ?? null } : {}),
        ...(row.sdkMessageUuid === undefined ? {} : { sdkMessageUuid: row.sdkMessageUuid }),
      })),
    );

    let channelMessage: PersistedChannelMessage | undefined;
    if (lane.channelId !== null && (input.projectChannelReply ?? true)) {
      const blocks = withIds.filter(({ row }) => {
        if (row.role !== 'assistant') return false;
        const c = row.content as { text?: unknown; parentToolUseId?: unknown };
        return c.parentToolUseId === undefined && typeof c.text === 'string';
      });
      if (blocks.length) {
        const body = blocks.map(({ row }) => (row.content as { text: string }).text).join('\n\n');
        const sourceMessageId = blocks.at(-1)?.id ?? '';
        const [existing] = await tx
          .select({ id: CM.id })
          .from(CM)
          .where(
            and(eq(CM.channelId, lane.channelId), eq(CM.runId, input.runId), eq(CM.kind, 'agent')),
          )
          .orderBy(desc(CM.createdAt), desc(CM.id))
          .limit(1);
        [channelMessage] = existing
          ? await tx
              .update(CM)
              .set({ agentId: input.agentId, body, sourceMessageId })
              .where(eq(CM.id, existing.id))
              .returning()
          : await tx
              .insert(CM)
              .values({
                id: newId('channelMessage'),
                channelId: lane.channelId,
                kind: 'agent',
                agentId: input.agentId,
                runId: input.runId,
                body,
                sourceMessageId,
              })
              .returning();
        if (channelMessage)
          await tx.update(CH).set({ updatedAt: new Date() }).where(eq(CH.id, lane.channelId));
      }
    }

    if (input.sdkSessionId !== undefined) {
      await repo.chat.saveSdkState(tx, {
        conversationId: input.conversationId,
        sdkSessionId: input.sdkSessionId,
        ...(input.uuidMap === undefined ? {} : { uuidMap: input.uuidMap }),
      });
    }
    if (
      lane.channelId !== null &&
      run.channelTriggerMessageId !== null &&
      (input.modelExecuted === true ||
        input.events.some((e) => e.type === 'tool_start' || e.type === 'tool_result'))
    ) {
      await repo.chat.consumeChannelContext(tx, {
        channelId: lane.channelId,
        agentId: input.agentId,
        conversationId: input.conversationId,
        channelMessageId: run.channelTriggerMessageId,
      });
    }
    if (input.replacesRunId !== undefined)
      await tx.delete(AR).where(eq(AR.id, input.replacesRunId));

    return {
      written: true,
      messages: withIds
        .filter(({ row }) => row.role === 'assistant')
        .map(({ row, index, id, blockIndex }) => {
          const parent = (row.content as { parentToolUseId?: unknown }).parentToolUseId;
          return {
            id,
            blockIndex,
            ...(row.streamBlockId === undefined ? {} : { streamBlockId: row.streamBlockId }),
            ...(typeof parent === 'string' ? { parentToolUseId: parent } : {}),
            uiFormat,
            uiProgram: programs.get(index) ?? null,
          };
        }),
      ...(channelMessage === undefined ? {} : { channelMessage }),
    };
  });

  if (result.written && openuiDiagnostics.length) {
    input.logger?.warn(
      { conversationId: input.conversationId, runId: input.runId, diagnostics: openuiDiagnostics },
      'openui response resolution diagnostics',
    );
  }
  return result;
}
