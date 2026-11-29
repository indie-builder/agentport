import {
  type ChatEvent,
  type ConversationMessage,
  messageAttachments,
  type ProgressTodo,
  type PublicRunQuestion,
  progressTodoSchema,
  publicRunQuestionSchema,
  streamBlockIdOf,
} from '@agentport/shared';
import type { ConversationDetail } from './api.js';

interface UserAttachment {
  id?: string;
  filename: string;
  mimeType: string;
  size: number;
  downloadUrl?: string;
}

export type ChatItem =
  | {
      id?: string;
      kind: 'user';
      text: string;
      attachments?: UserAttachment[];
      messageId?: string;
      runId?: string;
      authorBusinessId?: string;
      self?: boolean;
    }
  | {
      id?: string;
      kind: 'text';
      text: string;
      runId?: string;
      blockIndex?: number;
      streamBlockId?: string;
      sdkUuid?: string;
      parentToolUseId?: string;
      truncated?: boolean;
      closed?: boolean;
      messageId?: string;
      /** 历史按消息自身格式渲染；智能体改回 markdown 后也不得把已存 UI 显示成源码。 */
      uiFormat?: 'markdown' | 'openui';
      uiProgram?: string;
      uiState?: unknown;
    }
  | {
      id?: string;
      kind: 'tool';
      toolUseId: string;
      name: string;
      input?: string;
      result?: string;
      /** 落库的 tool_result 消息 id：run_id 被分支/维护清空后，成果仍靠它定位。 */
      resultMessageId?: string;
      parentToolUseId?: string;
      startedAt?: number;
      endedAt?: number;
      runId?: string;
      todos?: ProgressTodo[];
      question?: PublicRunQuestion;
      todoSeq?: number;
    }
  | { id?: string; kind: 'notice'; text: string; tone: 'ok' | 'error' | 'warning' | 'muted' };

export const toolFailed = (result: string | undefined): boolean => {
  const t = result?.trimStart();
  return Boolean(
    t &&
      (t.startsWith('需要批准：') ||
        /^upstream \d{3}:/.test(t) ||
        t.startsWith('Error:') ||
        t.startsWith('error:')),
  );
};

const REPLAY_NOTICES: Record<string, string> = {
  terminal_missing: '结束事件未收到，正在读取已保存结果。',
  budget: '增量事件超出回放预算，已跳过部分增量；完整块仍会继续显示。',
};
const DEFAULT_REPLAY_NOTICE = '较早事件已截断，运行结束后将读取已保存结果。';
const REPLAY_TEXTS = new Set([...Object.values(REPLAY_NOTICES), DEFAULT_REPLAY_NOTICE]);
const runStart = (items: ChatItem[]) => items.findLastIndex((item) => item.kind === 'user') + 1;
const isReplayNotice = (item: ChatItem) => item.kind === 'notice' && REPLAY_TEXTS.has(item.text);

function findTextTarget(
  items: ChatItem[],
  blockIndex: number | undefined,
  parentToolUseId: string | undefined,
  streamBlockId: string | undefined,
): number {
  if (streamBlockId === undefined) {
    const last = items.at(-1);
    return last?.kind === 'text' &&
      last.closed !== true &&
      last.blockIndex === blockIndex &&
      last.parentToolUseId === parentToolUseId
      ? items.length - 1
      : -1;
  }
  const start = runStart(items);
  for (let i = items.length - 1; i >= start; i--) {
    const item = items[i];
    if (
      item?.kind === 'text' &&
      item.streamBlockId === streamBlockId &&
      item.parentToolUseId === parentToolUseId
    )
      return i;
  }
  return -1;
}

const pickTrace = (
  ev: {
    blockIndex?: number | undefined;
    sdkUuid?: string | undefined;
    parentToolUseId?: string | undefined;
  },
  streamBlockId: string | undefined,
) => ({
  ...(ev.blockIndex === undefined ? {} : { blockIndex: ev.blockIndex }),
  ...(streamBlockId === undefined ? {} : { streamBlockId }),
  ...(ev.sdkUuid === undefined ? {} : { sdkUuid: ev.sdkUuid }),
  ...(ev.parentToolUseId === undefined ? {} : { parentToolUseId: ev.parentToolUseId }),
});

export function applyEvent(items: ChatItem[], event: ChatEvent): ChatItem[] {
  const streamBlockId = streamBlockIdOf(event);
  switch (event.type) {
    case 'text_delta':
    case 'assistant_text': {
      // 同一段 = 同一个 run 内块身份，且归属同一层；不能用 sdkUuid 判等（每帧都变）。
      const index = findTextTarget(items, event.blockIndex, event.parentToolUseId, streamBlockId);
      const prev = index >= 0 ? items[index] : undefined;
      if (event.type === 'text_delta') {
        if (prev?.kind === 'text')
          return prev.closed === true
            ? items
            : items.with(index, { ...prev, text: prev.text + event.text });
        return [...items, { kind: 'text', text: event.text, ...pickTrace(event, streamBlockId) }];
      }
      const next: ChatItem = {
        kind: 'text',
        text: event.text,
        closed: true,
        ...pickTrace(event, streamBlockId),
        ...(event.truncated === true ? { truncated: true } : {}),
      };
      return prev?.kind === 'text' ? items.with(index, { ...prev, ...next }) : [...items, next];
    }
    case 'assistant_block_start': {
      if (streamBlockId !== undefined) return items;
      const last = items.at(-1);
      return last?.kind === 'text' && last.blockIndex === event.blockIndex
        ? items.with(-1, { ...last, closed: true })
        : items;
    }
    case 'tool_start':
      return [
        ...items,
        {
          kind: 'tool',
          toolUseId: event.toolUseId,
          name: event.name,
          startedAt: Date.now(),
          ...(event.parentToolUseId === undefined
            ? {}
            : { parentToolUseId: event.parentToolUseId }),
        },
      ];
    case 'tool_input':
      return items.map((item) =>
        item.kind === 'tool' && item.toolUseId === event.toolUseId
          ? { ...item, input: event.json }
          : item,
      );
    case 'tool_result': {
      const maxSeq = items.reduce(
        (max, item) => (item.kind === 'tool' ? Math.max(max, item.todoSeq ?? 0) : max),
        0,
      );
      const seq = event.todos === undefined ? {} : { todos: event.todos, todoSeq: maxSeq + 1 };
      return items.map((item) =>
        item.kind === 'tool' && item.toolUseId === event.toolUseId
          ? { ...item, result: event.content, endedAt: Date.now(), ...seq }
          : item,
      );
    }
    case 'replay_truncated':
      return items.slice(runStart(items)).some(isReplayNotice)
        ? items
        : [
            ...items,
            {
              kind: 'notice',
              tone: 'muted',
              text: REPLAY_NOTICES[event.reason] ?? DEFAULT_REPLAY_NOTICE,
            },
          ];
    case 'run_finished':
      return items.map((item) =>
        item.kind === 'tool' && item.result === undefined && item.endedAt === undefined
          ? { ...item, endedAt: Date.now() }
          : item,
      );
    case 'run_warning':
      return [...items, { kind: 'notice', tone: 'warning', text: event.message }];
    case 'error':
    case 'run_unavailable':
      return [...items, { kind: 'notice', tone: 'error', text: event.message }];
    case 'run_started': {
      const start = runStart(items);
      if (start === 0) return items;
      const notice = items.slice(start).findLast(isReplayNotice);
      return notice === undefined ? items.slice(0, start) : [...items.slice(0, start), notice];
    }
    default:
      return items;
  }
}

export function latestTopLevelTodos(items: ChatItem[]): ProgressTodo[] | undefined {
  let latest: Extract<ChatItem, { kind: 'tool' }> | undefined;
  for (const item of items) {
    if (item.kind !== 'tool' || item.parentToolUseId !== undefined || item.todos === undefined)
      continue;
    if (latest === undefined || (item.todoSeq ?? 0) >= (latest.todoSeq ?? 0)) latest = item;
  }
  return latest?.todos?.length ? latest.todos : undefined;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
const optStr = (record: Record<string, unknown> | null, key: string): string | undefined =>
  record && typeof record[key] === 'string' ? (record[key] as string) : undefined;

function blockText(block: unknown): string | null {
  if (typeof block === 'string') return block;
  const record = asRecord(block);
  return record?.type === 'text' && typeof record.text === 'string' ? record.text : null;
}

export function questionFromContent(content: unknown): PublicRunQuestion | undefined {
  const parsed = publicRunQuestionSchema.safeParse(asRecord(content)?.question);
  return parsed.success ? parsed.data : undefined;
}

export const attachmentDownloadUrl = (conversationId: string, attachmentId: string): string =>
  `/api/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}/download`;

export function historyToItems(messages: ConversationMessage[]): ChatItem[] {
  const items: ChatItem[] = [];
  const toolIndex = new Map<string, number>();
  let todoSeq = 0;

  for (const message of messages) {
    const { content, role } = message;
    const run = message.runId ? { runId: message.runId } : {};

    if (role === 'user') {
      const attachments = messageAttachments(content).map((a) => ({
        id: a.id,
        filename: a.filename,
        mimeType: a.mimeType,
        size: a.size,
        ...(message.conversationId
          ? { downloadUrl: attachmentDownloadUrl(message.conversationId, a.id) }
          : {}),
      }));
      const parts = Array.isArray(content)
        ? content.map(blockText).filter((p): p is string => p !== null)
        : [];
      const text =
        blockText(content) ??
        (Array.isArray(content) && (parts.length > 0 || attachments.length > 0)
          ? parts.join('\n')
          : null);
      if (text !== null) {
        items.push({
          id: `${message.id}:0`,
          kind: 'user',
          text,
          ...run,
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(message.conversationId ? { messageId: message.id } : {}),
        });
      }
      continue;
    }

    const blocks = Array.isArray(content) ? content : [content];
    const anchor =
      message.conversationId && message.uiFormat === 'openui' ? { messageId: message.id } : {};
    for (const [blockIndex, block] of blocks.entries()) {
      const id = `${message.id}:${blockIndex}`;
      const record = asRecord(block);
      const parentToolUseId = optStr(record, 'parentToolUseId');
      const text = blockText(block);
      if (text !== null) {
        items.push({
          id,
          kind: 'text',
          text,
          ...run,
          ...anchor,
          ...(typeof record?.blockIndex === 'number' ? { blockIndex: record.blockIndex } : {}),
          ...(parentToolUseId ? { parentToolUseId } : {}),
          ...(record?.truncated === true ? { truncated: true } : {}),
          ...(message.uiFormat ? { uiFormat: message.uiFormat } : {}),
          ...(typeof message.uiProgram === 'string' ? { uiProgram: message.uiProgram } : {}),
          ...(message.uiState == null ? {} : { uiState: message.uiState }),
        });
        continue;
      }
      if (!record) continue;
      const question = questionFromContent(record);
      if (record.type === 'tool_use' && (typeof record.name === 'string' || record.id)) {
        const toolUseId =
          optStr(record, 'id') ?? optStr(record, 'toolUseId') ?? crypto.randomUUID();
        if (!toolIndex.has(toolUseId)) toolIndex.set(toolUseId, items.length);
        items.push({
          id,
          kind: 'tool',
          toolUseId,
          name: optStr(record, 'name') ?? '未知工具',
          input: JSON.stringify(record.input ?? {}, null, 2),
          ...(question ? { question } : {}),
          ...run,
          ...(parentToolUseId ? { parentToolUseId } : {}),
        });
      } else if (record.type === 'tool_result') {
        // worker 落库用 toolUseId，SDK 原始块用 tool_use_id；两种都要认。
        const toolUseId = optStr(record, 'toolUseId') ?? optStr(record, 'tool_use_id') ?? '';
        const parsedTodos =
          record.todos === undefined ? null : progressTodoSchema.array().safeParse(record.todos);
        const todos = parsedTodos?.success ? parsedTodos.data : undefined;
        if (todos !== undefined) todoSeq += 1;
        const patch = {
          result: blockText(record.content) ?? '',
          ...(todos ? { todos, todoSeq } : {}),
          ...(parentToolUseId ? { parentToolUseId } : {}),
          ...(question ? { question } : {}),
        };
        const index = toolIndex.get(toolUseId);
        const existing = index === undefined ? undefined : items[index];
        if (index !== undefined && existing?.kind === 'tool') {
          items[index] = { ...existing, ...patch, resultMessageId: message.id };
        } else {
          items.push({ id, kind: 'tool', toolUseId, name: '未知工具', ...patch });
          if (!toolIndex.has(toolUseId)) toolIndex.set(toolUseId, items.length - 1);
        }
      }
    }
  }
  return items;
}

export interface HistorySnapshot {
  conversationId: string;
  boundaryId: string | null;
  messages: ConversationMessage[];
  count: number;
}

export const snapshotHistory = (data: ConversationDetail, items: ChatItem[]): HistorySnapshot => ({
  conversationId: data.conversation.id,
  boundaryId: data.messages.at(-1)?.id ?? null,
  messages: data.messages,
  count: items.length,
});

export function mergeOlderHistory(
  snapshot: HistorySnapshot,
  data: ConversationDetail,
  items: ChatItem[],
): { items: ChatItem[]; snapshot: HistorySnapshot } | null {
  const boundary =
    snapshot.conversationId === data.conversation.id &&
    snapshot.boundaryId !== null &&
    snapshot.count <= items.length
      ? snapshot.messages.findLast((m) => m.id === snapshot.boundaryId)
      : undefined;
  if (!boundary) return null;

  const messages = new Map(snapshot.messages.map((m) => [m.id, m]));
  let added = false;
  for (const m of data.messages) {
    const older =
      m.createdAt !== boundary.createdAt ? m.createdAt < boundary.createdAt : m.id <= boundary.id;
    if (!messages.has(m.id) && older) {
      messages.set(m.id, m);
      added = true;
    }
  }
  if (!added) return null;

  const ordered = [...messages.values()].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  const history = historyToItems(ordered);
  return {
    items: [...history, ...items.slice(snapshot.count)],
    snapshot: { ...snapshot, messages: ordered, count: history.length },
  };
}

export const titleFromDetail = (detail: ConversationDetail): string =>
  (
    detail.conversation.title ||
    blockText(detail.messages.find((m) => m.role === 'user')?.content) ||
    '未命名会话'
  ).slice(0, 80);
