import {
  type ChatEvent,
  type ChatMessageRole,
  type PublicRunQuestion,
  redactJson,
  redactSecrets,
  streamBlockIdOf,
} from '@agentport/shared';

export interface MessageRow {
  role: ChatMessageRole;
  content: unknown;
  sdkMessageUuid?: string;
  streamBlockId?: string;
}

function parseToolInput(raw: string | undefined): unknown {
  if (raw === undefined) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
}

export function buildMessageRows(events: ChatEvent[]): MessageRow[] {
  const rows: MessageRow[] = [];
  const toolNames = new Map<string, string>();
  const toolInputs = new Map<string, string>();
  const toolParents = new Map<string, string>();
  const toolUuids = new Map<string, string>();
  const questions = new Map<string, PublicRunQuestion>();
  const answeredToolIds = new Set<string>();

  for (const event of events) {
    if (event.type === 'question_updated') questions.set(event.question.toolUseId, event.question);
  }

  const pushToolUse = (
    toolUseId: string,
    defaultName: string | null,
    parentToolUseId: string | undefined,
    sdkMessageUuid: string | undefined,
  ): void => {
    const question = questions.get(toolUseId);
    rows.push({
      role: 'tool',
      content: {
        type: 'tool_use',
        id: toolUseId,
        name: toolNames.get(toolUseId) ?? defaultName,
        input: parseToolInput(toolInputs.get(toolUseId)),
        ...(parentToolUseId === undefined ? {} : { parentToolUseId }),
        ...(question === undefined ? {} : { question }),
      },
      ...(sdkMessageUuid === undefined ? {} : { sdkMessageUuid }),
    });
  };

  const handlers: {
    [K in ChatEvent['type']]?: (event: Extract<ChatEvent, { type: K }>) => void;
  } = {
    assistant_text: (event) => {
      if (event.text.trim().length === 0) return;
      const streamBlockId = streamBlockIdOf(event);
      rows.push({
        role: 'assistant',
        content: {
          type: 'text',
          text: redactSecrets(event.text),
          ...(event.blockIndex === undefined ? {} : { blockIndex: event.blockIndex }),
          ...(event.parentToolUseId === undefined
            ? {}
            : { parentToolUseId: event.parentToolUseId }),
          ...(event.truncated === true ? { truncated: true } : {}),
        },
        ...(event.sdkUuid === undefined ? {} : { sdkMessageUuid: event.sdkUuid }),
        ...(streamBlockId === undefined ? {} : { streamBlockId }),
      });
    },
    tool_start: (event) => {
      toolNames.set(event.toolUseId, event.name);
      if (event.sdkUuid !== undefined) toolUuids.set(event.toolUseId, event.sdkUuid);
      if (event.parentToolUseId !== undefined) {
        toolParents.set(event.toolUseId, event.parentToolUseId);
      }
    },
    tool_input: (event) => {
      toolInputs.set(event.toolUseId, redactJson(event.json));
    },
    tool_result: (event) => {
      answeredToolIds.add(event.toolUseId);
      const question = questions.get(event.toolUseId);
      const parentToolUseId = event.parentToolUseId ?? toolParents.get(event.toolUseId);
      const sdkMessageUuid = event.sdkUuid ?? toolUuids.get(event.toolUseId);
      pushToolUse(event.toolUseId, null, parentToolUseId, sdkMessageUuid);
      rows.push({
        role: 'tool',
        content: {
          type: 'tool_result',
          toolUseId: event.toolUseId,
          name: toolNames.get(event.toolUseId) ?? null,
          content: redactSecrets(event.content),
          ...(event.todos === undefined
            ? {}
            : {
                todos: event.todos.map((todo) => ({
                  content: redactSecrets(todo.content),
                  activeForm: redactSecrets(todo.activeForm),
                  status: todo.status,
                })),
              }),
          ...(parentToolUseId === undefined ? {} : { parentToolUseId }),
          ...(question === undefined ? {} : { question }),
        },
        ...(sdkMessageUuid === undefined ? {} : { sdkMessageUuid }),
      });
    },
  };

  for (const event of events) {
    const handler = handlers[event.type] as ((e: ChatEvent) => void) | undefined;
    handler?.(event);
  }

  for (const toolUseId of new Set([...toolNames.keys(), ...questions.keys()])) {
    if (answeredToolIds.has(toolUseId)) continue;
    pushToolUse(
      toolUseId,
      questions.has(toolUseId) ? 'AskUserQuestion' : null,
      toolParents.get(toolUseId),
      toolUuids.get(toolUseId),
    );
  }

  return rows;
}
