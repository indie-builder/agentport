import {
  type ConversationMessage,
  messageAttachments,
  type PublicRunQuestion,
  progressTodoSchema,
  publicRunQuestionSchema,
} from '@agentport/shared';
import type { ConversationDetail } from '../api.js';
import type { ChatItem } from './events.js';

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
const optStr = (record: Record<string, unknown>, key: string): string | undefined =>
  typeof record[key] === 'string' ? record[key] : undefined;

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
      const attachments = messageAttachments(content).map(({ id, filename, mimeType, size }) => ({
        id,
        filename,
        mimeType,
        size,
        ...(message.conversationId
          ? { downloadUrl: attachmentDownloadUrl(message.conversationId, id) }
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
      const parentToolUseId = record ? optStr(record, 'parentToolUseId') : undefined;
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
  if (
    snapshot.conversationId !== data.conversation.id ||
    snapshot.boundaryId === null ||
    snapshot.count > items.length
  )
    return null;
  const boundary = snapshot.messages.findLast((message) => message.id === snapshot.boundaryId);
  if (!boundary) return null;

  const messages = new Map(snapshot.messages.map((message) => [message.id, message]));
  let added = false;
  for (const message of data.messages) {
    const older =
      message.createdAt !== boundary.createdAt
        ? message.createdAt < boundary.createdAt
        : message.id <= boundary.id;
    if (messages.has(message.id) || !older) continue;
    messages.set(message.id, message);
    added = true;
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

export function titleFromDetail(detail: ConversationDetail): string {
  const firstUser = detail.messages.find((message) => message.role === 'user');
  return (detail.conversation.title || blockText(firstUser?.content) || '未命名会话').slice(0, 80);
}
