import {
  type ChatEvent,
  type ProgressTodo,
  type PublicRunQuestion,
  streamBlockIdOf,
} from '@agentport/shared';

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
      /** 助手消息内的块序号；同一消息的不同块不能合并，但会被 SDK 的后续消息重用。 */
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
      /** 原生提问的落库快照；取消/失败没有 tool_result 时也靠它展示问题。 */
      question?: PublicRunQuestion;
      /** tool_result 到达才编号；早开始的调用可能晚确认，选清单必须按它排序。 */
      todoSeq?: number;
    }
  | { id?: string; kind: 'notice'; text: string; tone: 'ok' | 'error' | 'warning' | 'muted' };

export const toolFailed = (result: string | undefined): boolean => {
  if (result === undefined) return false;
  const t = result.trimStart();
  return (
    t.startsWith('需要批准：') ||
    /^upstream \d{3}:/.test(t) ||
    t.startsWith('Error:') ||
    t.startsWith('error:')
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

const textTrace = (
  event: {
    blockIndex?: number | undefined;
    sdkUuid?: string | undefined;
    parentToolUseId?: string | undefined;
  },
  streamBlockId: string | undefined,
) => ({
  ...(event.blockIndex === undefined ? {} : { blockIndex: event.blockIndex }),
  ...(streamBlockId === undefined ? {} : { streamBlockId }),
  ...(event.sdkUuid === undefined ? {} : { sdkUuid: event.sdkUuid }),
  ...(event.parentToolUseId === undefined ? {} : { parentToolUseId: event.parentToolUseId }),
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
        return [...items, { kind: 'text', text: event.text, ...textTrace(event, streamBlockId) }];
      }
      const next: ChatItem = {
        kind: 'text',
        text: event.text,
        closed: true,
        ...textTrace(event, streamBlockId),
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
