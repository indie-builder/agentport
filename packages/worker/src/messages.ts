import { resolveOpenUiResponseDetailed } from '@agentport/core';
import {
  agentRuns as AR,
  agents as AG,
  channelMessages as CM,
  channels as CH,
  conversations as CV,
  type Database,
  messages as MSG,
  newId,
  repo,
} from '@agentport/db';
import * as S from '@agentport/shared';
import { and, desc, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';

import { defined } from './runner-client.js';

export const MESSAGES_NOT_SAVED_ERROR = '消息未保存，产出未发布';
export const MESSAGES_NOT_SAVED_MARKER = `；${MESSAGES_NOT_SAVED_ERROR}：`;

type AssistantContent = {
  type: 'text';
  text: string;
  blockIndex?: number;
  parentToolUseId?: string;
  truncated?: boolean;
};
type MessageRow =
  | { role: 'assistant'; content: AssistantContent; sdkMessageUuid?: string; streamBlockId?: string }
  | { role: 'tool'; content: Record<string, unknown>; sdkMessageUuid?: string };
type ToolMeta = { name?: string; input?: string; parent?: string; uuid?: string };
type SavedMsg = {
  id: string;
  blockIndex: number;
  streamBlockId?: string;
  parentToolUseId?: string;
  uiFormat: 'markdown' | 'openui';
  uiProgram: string | null;
};

const parseToolInput = (raw?: string): unknown => {
  if (raw === undefined) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
};

export function buildMessageRows(
  events: Iterable<S.ChatEvent>,
  alreadyRedacted = false,
): { rows: MessageRow[]; hasToolActivity: boolean } {
  const rows: MessageRow[] = [];
  const [tools, questions, answered, emittedToolRows] = [
    new Map<string, ToolMeta>(),
    new Map<string, S.PublicRunQuestion>(),
    new Set<string>(),
    new Map<string, [Record<string, unknown>, Record<string, unknown>]>(),
  ];
  let hasToolActivity = false;
  const redact = (t: string) => (alreadyRedacted ? t : S.redactSecrets(t));
  const redactJ = (j: string) => (alreadyRedacted ? j : S.redactJson(j));
  const metaOf = (id: string) => {
    let m = tools.get(id);
    if (!m) tools.set(id, (m = {}));
    return m;
  };
  const toolRow = (content: Record<string, unknown>, u?: string): MessageRow => ({
    role: 'tool',
    content,
    ...defined({ sdkMessageUuid: u }),
  });
  const toolUse = (
    id: string,
    name: string | null,
    input: string | undefined,
    extra: Record<string, unknown>,
    u?: string,
  ) => toolRow({ type: 'tool_use', id, name, input: parseToolInput(input), ...extra }, u);
  for (const e of events) {
    if (e.type === 'question_updated') {
      questions.set(e.question.toolUseId, e.question);
    } else if (e.type === 'assistant_text' && e.text.trim().length > 0) {
      const opt = defined({
        blockIndex: e.blockIndex,
        parentToolUseId: e.parentToolUseId,
        truncated: e.truncated || undefined,
      });
      const content = { type: 'text' as const, text: redact(e.text), ...opt };
      rows.push({
        role: 'assistant',
        content,
        ...defined({ sdkMessageUuid: e.sdkUuid, streamBlockId: S.streamBlockIdOf(e) }),
      });
    } else if (e.type === 'tool_start') {
      hasToolActivity = true;
      const m = metaOf(e.toolUseId);
      m.name = e.name;
      if (e.sdkUuid !== undefined) m.uuid = e.sdkUuid;
      if (e.parentToolUseId !== undefined) m.parent = e.parentToolUseId;
    } else if (e.type === 'tool_input') {
      metaOf(e.toolUseId).input = redactJ(e.json);
    } else if (e.type === 'tool_result') {
      hasToolActivity = true;
      const id = e.toolUseId;
      answered.add(id);
      const m = tools.get(id);
      tools.delete(id);
      const [name, p, u] = [m?.name ?? null, e.parentToolUseId ?? m?.parent, e.sdkUuid ?? m?.uuid];
      const todos = e.todos?.map((t) => ({
        content: redact(t.content),
        activeForm: redact(t.activeForm),
        status: t.status,
      }));
      const extra = defined({ parentToolUseId: p });
      const resBody: Record<string, unknown> = {
        type: 'tool_result',
        toolUseId: id,
        name,
        content: redact(e.content),
        ...defined({ todos }),
        ...extra,
      };
      const useRow = toolUse(id, name, m?.input, extra, u);
      const resRow = toolRow(resBody, u);
      emittedToolRows.set(id, [useRow.content as Record<string, unknown>, resRow.content as Record<string, unknown>]);
      rows.push(useRow, resRow);
    }
  }
  for (const [id, q] of questions) {
    const pair = emittedToolRows.get(id);
    if (pair) {
      pair[0].question = q;
      pair[1].question = q;
    }
  }
  for (const id of new Set([...tools.keys(), ...questions.keys()])) {
    const [m, q] = [tools.get(id), questions.get(id)];
    if (answered.has(id) || (m?.name === undefined && !q)) continue;
    rows.push(
      toolUse(
        id,
        m?.name ?? (q ? 'AskUserQuestion' : null),
        m?.input,
        defined({ parentToolUseId: m?.parent, question: q }),
        m?.uuid,
      ),
    );
  }
  return { rows, hasToolActivity };
}

export async function persistRunMessages(
  db: Database,
  input: {
    agentId: string;
    conversationId: string;
    runId: string;
    events: Iterable<S.ChatEvent>;
    sdkSessionId?: string;
    modelExecuted?: boolean;
    uuidMap?: Array<{ from: string; to: string }>;
    uiFormat?: 'markdown' | 'openui';
    projectChannelReply?: boolean;
    replacesRunId?: string;
    alreadyRedacted?: boolean;
    logger?: { warn: (obj: Record<string, unknown>, msg: string) => void };
  },
) {
  const { agentId, conversationId, runId, events, replacesRunId, uiFormat = 'markdown' } = input;
  const { sdkSessionId, uuidMap, modelExecuted, projectChannelReply = true, alreadyRedacted = false } = input;
  const { rows, hasToolActivity } = buildMessageRows(events, alreadyRedacted);
  const excl = (replacesRunId ? [runId, replacesRunId] : [runId]).map((id) => sql`${MSG.runId} is distinct from ${id}`);
  const prevUiW = and(
    eq(MSG.conversationId, conversationId),
    eq(MSG.role, 'assistant'),
    isNotNull(MSG.uiProgram),
    ...excl,
    sql`${MSG.content}->>'parentToolUseId' is null`,
  );
  const isOpenUiCand = (row: MessageRow) =>
    uiFormat === 'openui' &&
    row.role === 'assistant' &&
    row.content.parentToolUseId === undefined &&
    !row.content.truncated &&
    S.hasOpenUiSegment(row.content.text);
  const resolveRows = (initialPrev: string) => {
    let prev = initialPrev;
    const diags: ReturnType<typeof resolveOpenUiResponseDetailed>['diagnostics'] = [];
    const entries = rows.map((row) => {
      let uiProgram: string | null = null;
      if (row.role === 'assistant' && isOpenUiCand(row)) {
        const r = resolveOpenUiResponseDetailed(prev, row.content.text);
        if (r.diagnostics.length) diags.push(...r.diagnostics);
        if (r.usable && r.text.trim()) uiProgram = prev = r.text;
      }
      return { id: newId('message'), row, uiProgram };
    });
    return { entries, diags };
  };
  const hasOpenUiCands = uiFormat === 'openui' && rows.some(isOpenUiCand);
  let preResolved: {
    basePrev: string;
    entries: ReturnType<typeof resolveRows>['entries'];
    diags: ReturnType<typeof resolveRows>['diags'];
  } | null = null;
  if (hasOpenUiCands) {
    const [r] = await db
      .select({ p: MSG.uiProgram })
      .from(MSG)
      .where(prevUiW)
      .orderBy(desc(MSG.createdAt), desc(MSG.id))
      .limit(1);
    const basePrev = r?.p ?? '';
    preResolved = { basePrev, ...resolveRows(basePrev) };
  }
  let openuiDiags: ReturnType<typeof resolveOpenUiResponseDetailed>['diagnostics'] = [];
  const result = await db.transaction(async (tx) => {
    const reject = {
      written: false,
      messages: [] as SavedMsg[],
      channelMessage: undefined as typeof CM.$inferSelect | undefined,
    };
    const delOut = (id: string) => tx.delete(MSG).where(and(eq(MSG.runId, id), ne(MSG.role, 'user')));
    const has = async (q: Promise<unknown[]>) => (await q).length > 0;
    if (!(await has(tx.select({ id: AG.id }).from(AG).where(eq(AG.id, agentId)).limit(1).for('key share'))))
      return reject;
    const convW = and(eq(CV.id, conversationId), eq(CV.agentId, agentId));
    const [lane] = await tx.select({ chId: CV.channelId }).from(CV).where(convW).limit(1);
    if (!lane) return reject;
    const chId = lane.chId;
    if (chId !== null && !(await has(tx.select({ id: CH.id }).from(CH).where(eq(CH.id, chId)).limit(1).for('update'))))
      return reject;
    const [conv] = await tx.select({ id: CV.id, chId: CV.channelId }).from(CV).where(convW).limit(1).for('update');
    if (!conv || conv.chId !== chId) return reject;
    const chCond = chId === null ? isNull(AR.channelId) : eq(AR.channelId, chId);
    const runCond = [
      eq(AR.id, runId),
      eq(AR.conversationId, conversationId),
      eq(AR.agentId, agentId),
      eq(AR.status, 'running'),
      chCond,
    ];
    const [run] = await tx
      .select({ id: AR.id, tId: AR.channelTriggerMessageId })
      .from(AR)
      .where(and(...runCond))
      .limit(1)
      .for('update');
    if (!run) return reject;

    let entries: ReturnType<typeof resolveRows>['entries'];
    if (hasOpenUiCands) {
      const [r] = await tx
        .select({ p: MSG.uiProgram })
        .from(MSG)
        .where(prevUiW)
        .orderBy(desc(MSG.createdAt), desc(MSG.id))
        .limit(1);
      const curPrev = r?.p ?? '';
      const resolved = preResolved && preResolved.basePrev === curPrev ? preResolved : resolveRows(curPrev);
      entries = resolved.entries;
      openuiDiags = resolved.diags;
    } else {
      entries = rows.map((row) => ({ id: newId('message'), row, uiProgram: null }));
    }
    await delOut(runId);
    if (replacesRunId !== undefined) {
      await delOut(replacesRunId);
      await tx
        .update(MSG)
        .set({ runId })
        .where(and(eq(MSG.runId, replacesRunId), eq(MSG.role, 'user')));
    }
    const toRow = ({ id, row: { role, content, sdkMessageUuid }, uiProgram }: (typeof entries)[number]) => ({
      id,
      conversationId,
      role,
      content,
      runId,
      ...(role === 'assistant' ? { uiFormat, uiProgram } : {}),
      ...defined({ sdkMessageUuid }),
    });
    await repo.chat.insertMessages(tx, entries.map(toRow));

    let channelMessage: typeof CM.$inferSelect | undefined;
    if (chId !== null && projectChannelReply) {
      const blocks = entries.flatMap(({ id, row }) =>
        row.role === 'assistant' && row.content.parentToolUseId === undefined ? [{ id, text: row.content.text }] : [],
      );
      if (blocks.length) {
        const [body, sourceMessageId] = [blocks.map((b) => b.text).join('\n\n'), blocks.at(-1)?.id ?? ''];
        const cmQ = tx
          .select({ id: CM.id })
          .from(CM)
          .where(and(eq(CM.channelId, chId), eq(CM.runId, runId), eq(CM.kind, 'agent')));
        const [ex] = await cmQ.orderBy(desc(CM.createdAt), desc(CM.id)).limit(1);
        const cmId = newId('channelMessage');
        const vals = { id: cmId, channelId: chId, kind: 'agent' as const, agentId, runId, body, sourceMessageId };
        [channelMessage] = ex
          ? await tx.update(CM).set({ agentId, body, sourceMessageId }).where(eq(CM.id, ex.id)).returning()
          : await tx.insert(CM).values(vals).returning();
        if (channelMessage) await tx.update(CH).set({ updatedAt: new Date() }).where(eq(CH.id, chId));
      }
    }
    if (sdkSessionId !== undefined)
      await repo.chat.saveSdkState(tx, { conversationId, sdkSessionId, ...defined({ uuidMap }) });
    const used = modelExecuted === true || hasToolActivity;
    if (chId !== null && run.tId !== null && used) {
      const chCtx = { channelId: chId, agentId, conversationId, channelMessageId: run.tId };
      await repo.chat.consumeChannelContext(tx, chCtx);
    }
    if (replacesRunId !== undefined) await tx.delete(AR).where(eq(AR.id, replacesRunId));
    const messages: SavedMsg[] = entries.flatMap(({ id, row, uiProgram }) => {
      if (row.role !== 'assistant') return [];
      const extra = defined({ streamBlockId: row.streamBlockId, parentToolUseId: row.content.parentToolUseId });
      return [{ id, blockIndex: row.content.blockIndex ?? 0, ...extra, uiFormat, uiProgram }];
    });
    return { written: true, messages, channelMessage };
  });
  if (result.written && openuiDiags.length)
    input.logger?.warn({ conversationId, runId, diagnostics: openuiDiags }, 'openui response resolution diagnostics');
  return result;
}
