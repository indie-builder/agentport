import type { ChatEvent, ProgressTodo, WireFailureKind } from '@agentport/shared';
import { progressTodoSchema } from '@agentport/shared';
import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';

function tokenUsage(
  modelUsage: Record<string, { inputTokens?: number; outputTokens?: number }> | undefined,
): { inputTokens?: number; outputTokens?: number } {
  if (!modelUsage) return {};
  let inputTokens = 0;
  let outputTokens = 0;
  let seen = false;
  for (const u of Object.values(modelUsage)) {
    if (typeof u.inputTokens === 'number') {
      inputTokens += u.inputTokens;
      seen = true;
    }
    if (typeof u.outputTokens === 'number') {
      outputTokens += u.outputTokens;
      seen = true;
    }
  }
  return seen ? { inputTokens, outputTokens } : {};
}

const toolResultText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .flatMap((b) =>
            typeof b === 'object' &&
            b !== null &&
            'type' in b &&
            b.type === 'text' &&
            'text' in b &&
            typeof b.text === 'string'
              ? [b.text]
              : [],
          )
          .join('\n')
      : '';

const parentTag = (id: string | null) => (id === null ? {} : { parentToolUseId: id });

export function createSdkTranslator(input: {
  channelRun: boolean;
  maxFieldBytes: number;
  pluginPaths: readonly string[];
  write: (event: ChatEvent) => void;
  log: (message: string) => void;
  isAborted: () => boolean;
  onResult: () => void;
}) {
  let emittedTerminal = false;
  let stopped = false;
  let initSessionId: string | undefined;
  let finalResult: SDKResultMessage | undefined;
  let finalCancelled = false;
  const assistantUsage = new Map<string, { inputTokens: number; outputTokens: number }>();
  const openBlocks = new Map<string, { index: number; kind: string }>();
  const todoToolIds = new Set<string>();

  const emit = (event: ChatEvent): void => {
    if (event.type === 'run_finished') emittedTerminal = true;
    input.write(event);
  };
  const warn = (logMsg: string, message: string): void => {
    input.log(logMsg);
    emit({ type: 'run_warning', message });
  };
  const fail = (kind: WireFailureKind, message: string): void => {
    if (emittedTerminal) return;
    input.log(`run failed (${kind}): ${message}`);
    emit({
      type: 'run_finished',
      status: kind === 'cancelled' ? 'cancelled' : 'failed',
      error: message,
      failureKind: kind,
      ...(initSessionId !== undefined && { sessionId: initSessionId }),
      ...(input.channelRun ? tokenUsage(Object.fromEntries(assistantUsage)) : {}),
    });
  };
  const cap = (value: string) => {
    const bytes = Buffer.byteLength(value);
    if (bytes <= input.maxFieldBytes) return { text: value, truncated: false };
    input.log(`truncated a ${bytes} byte field to ${input.maxFieldBytes} bytes`);
    return {
      text: Buffer.from(value)
        .subarray(0, input.maxFieldBytes)
        .toString('utf8')
        .replace(/\uFFFD$/, ''),
      truncated: true,
    };
  };
  const capMarked = (value: string): string => {
    const { text, truncated } = cap(value);
    return truncated ? `${text}\n…[truncated]` : text;
  };
  const todoSnapshot = (
    id: string,
    isError: boolean | undefined,
    parentId: string | null,
    res: unknown,
  ): ProgressTodo[] | undefined => {
    if (
      parentId !== null ||
      isError ||
      !todoToolIds.has(id) ||
      typeof res !== 'object' ||
      res === null
    )
      return undefined;
    const parsed = progressTodoSchema.array().safeParse((res as { newTodos?: unknown }).newTodos);
    if (!parsed.success) return undefined;
    const bytes = Buffer.byteLength(JSON.stringify(parsed.data));
    if (bytes <= input.maxFieldBytes) return parsed.data;
    input.log(`omitted a ${bytes} byte todo snapshot over the ${input.maxFieldBytes} byte limit`);
    return undefined;
  };

  const SDK_MESSAGE_HANDLERS: {
    [K in SDKMessage['type']]?: (msg: Extract<SDKMessage, { type: K }>) => void;
  } = {
    system(msg) {
      if (msg.subtype !== 'init') return;
      initSessionId = msg.session_id;
      const failed = msg.mcp_servers?.filter((s) => s.status !== 'connected') ?? [];
      if (failed.length > 0) {
        warn(
          `mcp not connected: ${failed.map((s) => `${s.name}=${s.status}`).join(', ')}`,
          `这些 MCP Server 没有连上，本次运行缺少它们的工具：${failed.map((s) => s.name).join('、')}`,
        );
      }
      const pluginErrors = msg.plugin_errors ?? [];
      if (pluginErrors.length > 0) {
        warn(
          `plugin errors: ${pluginErrors.map((e) => `${e.plugin}:${e.type}`).join(', ')}`,
          `这些插件没有完全加载：${pluginErrors.map((e) => `${e.plugin}（${e.message}）`).join('、')}`,
        );
      }
      if (
        input.pluginPaths.length > 0 &&
        !input.pluginPaths.some((p) => msg.plugins.some((l) => l.path === p))
      ) {
        fail('infra', '本次运行绑定了插件，但没有任何插件被加载；请检查插件目录挂载');
        stopped = true;
      }
    },
    assistant(msg) {
      const u = msg.message.usage;
      if (input.channelRun && msg.error === undefined && u !== undefined) {
        const prev = assistantUsage.get(msg.message.id);
        const tokens =
          u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        assistantUsage.set(msg.message.id, {
          inputTokens: Math.max(prev?.inputTokens ?? 0, tokens),
          outputTokens: Math.max(prev?.outputTokens ?? 0, u.output_tokens),
        });
      }
      const parent = parentTag(msg.parent_tool_use_id);
      const open = openBlocks.get(msg.parent_tool_use_id ?? '');
      for (const block of msg.message.content) {
        if (block.type === 'text' && block.text.length > 0) {
          const { text, truncated } = cap(block.text);
          emit({
            type: 'assistant_text',
            text,
            ...(open?.kind === 'text' && { blockIndex: open.index }),
            sdkUuid: msg.uuid,
            ...(truncated && { truncated }),
            ...parent,
          });
        } else if (block.type === 'tool_use') {
          if (block.name === 'TodoWrite' && msg.parent_tool_use_id === null)
            todoToolIds.add(block.id);
          emit({
            type: 'tool_start',
            toolUseId: block.id,
            name: block.name,
            sdkUuid: msg.uuid,
            ...parent,
          });
          emit({
            type: 'tool_input',
            toolUseId: block.id,
            json: capMarked(JSON.stringify(block.input)),
            ...parent,
          });
        }
      }
    },
    user(msg) {
      if (typeof msg.message.content === 'string') return;
      const parent = parentTag(msg.parent_tool_use_id);
      for (const b of msg.message.content) {
        if (b.type !== 'tool_result') continue;
        const todos = todoSnapshot(
          b.tool_use_id,
          b.is_error,
          msg.parent_tool_use_id,
          msg.tool_use_result,
        );
        emit({
          type: 'tool_result',
          toolUseId: b.tool_use_id,
          content: capMarked(toolResultText(b.content)),
          ...(msg.uuid !== undefined && { sdkUuid: msg.uuid }),
          ...parent,
          ...(todos !== undefined && { todos }),
        });
      }
    },
    stream_event(msg) {
      const { event } = msg;
      const parent = parentTag(msg.parent_tool_use_id);
      const key = msg.parent_tool_use_id ?? '';
      if (event.type === 'message_start' || event.type === 'message_stop') {
        openBlocks.delete(key);
      } else if (event.type === 'content_block_start') {
        const kind = event.content_block.type;
        if (kind !== 'text' && kind !== 'tool_use') return;
        openBlocks.set(key, { index: event.index, kind });
        emit({
          type: 'assistant_block_start',
          blockIndex: event.index,
          kind,
          sdkUuid: msg.uuid,
          ...parent,
        });
      } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        emit({
          type: 'text_delta',
          text: event.delta.text,
          blockIndex: event.index,
          sdkUuid: msg.uuid,
          ...parent,
        });
      } else if (event.type === 'content_block_stop') {
        if (openBlocks.get(key)?.index === event.index) openBlocks.delete(key);
        emit({ type: 'assistant_block_stop', blockIndex: event.index });
      }
    },
    result(msg) {
      finalResult = msg;
      finalCancelled = input.isAborted();
      input.onResult();
    },
  };

  return {
    emit,
    fail,
    handle(message: SDKMessage): boolean {
      const handler = SDK_MESSAGE_HANDLERS[message.type] as ((msg: SDKMessage) => void) | undefined;
      handler?.(message);
      return !stopped;
    },
    flushFinal(): void {
      const msg = finalResult;
      if (msg === undefined || emittedTerminal) return;
      const snap = input.channelRun ? tokenUsage(Object.fromEntries(assistantUsage)) : {};
      const u = msg.usage;
      const usage = input.channelRun
        ? {
            inputTokens: Math.max(
              u.input_tokens +
                (u.cache_read_input_tokens ?? 0) +
                (u.cache_creation_input_tokens ?? 0),
              snap.inputTokens ?? 0,
            ),
            outputTokens: Math.max(u.output_tokens, snap.outputTokens ?? 0),
          }
        : tokenUsage(msg.modelUsage);
      const succeeded = !finalCancelled && msg.subtype === 'success' && !msg.is_error;
      emit({
        type: 'run_finished',
        status: finalCancelled ? 'cancelled' : succeeded ? 'succeeded' : 'failed',
        costUsd: msg.total_cost_usd,
        turns: msg.num_turns,
        sessionId: msg.session_id,
        ...usage,
        ...(finalCancelled
          ? { failureKind: 'cancelled' }
          : !succeeded && {
              error:
                msg.subtype === 'success' ? msg.result : `${msg.subtype}: ${msg.errors.join('; ')}`,
              failureKind: 'agent',
            }),
      });
    },
  };
}
