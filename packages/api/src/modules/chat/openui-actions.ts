import { fail } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import {
  type OpenUiAction,
  openUiActionPartSchema,
  outputRefSchema,
  segmentOpenUi,
} from '@agentport/shared';
import { z } from 'zod';
import { MESSAGE_NOT_IN_CONVERSATION_MESSAGE } from './access.js';

export const OPENUI_ACTION_MAX_BYTES = 64 * 1024;
export const openUiActionContentSchema = z.tuple([
  z.object({ type: z.literal('text'), text: z.string(), output: outputRefSchema.optional() }),
  openUiActionPartSchema.extend({
    params: z.record(z.string(), z.unknown()).optional(),
    messageId: z.string().optional(),
    blockKey: z.string().optional(),
  }),
]);
type OpenUiActionPart = z.infer<typeof openUiActionContentSchema>[1];

export function openUiActionContent(
  action: OpenUiAction,
): z.infer<typeof openUiActionContentSchema> {
  const params: Record<string, unknown> = action.params;
  const context = action.context !== undefined ? action.context : params.context;
  return [
    { type: 'text', text: action.message },
    {
      type: 'openui_action',
      params: action.params,
      ...(context === undefined ? {} : { context }),
      ...(action.formState === undefined ? {} : { formState: action.formState }),
      ...(action.formName === undefined ? {} : { formName: action.formName }),
      ...(action.messageId === undefined ? {} : { messageId: action.messageId }),
      ...(action.blockKey === undefined ? {} : { blockKey: action.blockKey }),
    },
  ];
}

function walkLeaves(value: unknown, fn: (v: string) => unknown): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((item) => walkLeaves(item, fn));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walkLeaves(v, fn)]));
  }
  return value;
}

function collectStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(collectStrings);
  return value !== null && typeof value === 'object'
    ? Object.values(value).flatMap(collectStrings)
    : [];
}

function collectKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(collectKeys);
  return value !== null && typeof value === 'object'
    ? Object.entries(value).flatMap(([k, v]) => [k, ...collectKeys(v)])
    : [];
}

export function openUiActionPolicyInputs(action: OpenUiActionPart): {
  values: string[];
  keys: string[];
  apply: (redactedValues: readonly string[]) => OpenUiActionPart;
} {
  return {
    values: [
      ...collectStrings(action.params),
      ...collectStrings(action.context),
      ...collectStrings(action.formState),
      ...collectStrings(action.formName),
    ],
    keys: [
      ...collectKeys(action.params),
      ...collectKeys(action.context),
      ...collectKeys(action.formState),
    ],
    apply(redactedValues) {
      let cursor = 0;
      const next = () => redactedValues[cursor++] ?? '';
      return {
        ...action,
        ...(action.params === undefined
          ? {}
          : { params: walkLeaves(action.params, next) as Record<string, unknown> }),
        ...(action.context === undefined ? {} : { context: walkLeaves(action.context, next) }),
        ...(action.formState === undefined
          ? {}
          : { formState: walkLeaves(action.formState, next) as Record<string, unknown> }),
        ...(action.formName === undefined
          ? {}
          : { formName: walkLeaves(action.formName, next) as string }),
      };
    },
  };
}

export function sourcePairingProblem(action: OpenUiAction): string | null {
  const { messageId, blockKey } = action;
  if (messageId === undefined && blockKey === undefined) return null;
  if (messageId === undefined) return '动作缺少来源消息 id，请刷新页面后重试';
  if (blockKey === undefined) return '动作缺少来源 UI 段，请刷新页面后重试';
  return null;
}

const hasOpenUiBlock = (text: string, blockKey: string) =>
  segmentOpenUi(text).some((segment) => segment.kind === 'openui' && segment.blockKey === blockKey);

export async function requireOpenUiMessageBlock(
  db: Database,
  conversationId: string,
  messageId: string,
  blockKey: string,
  messages: {
    notOpenUi: string;
    subAgent: string;
    missingContent?: string;
  },
) {
  const message = await repo.openui.getMessageInConversation(db, conversationId, messageId);
  if (!message) return fail('NOT_FOUND', MESSAGE_NOT_IN_CONVERSATION_MESSAGE);
  if (message.role !== 'assistant' || message.uiFormat !== 'openui') {
    return fail('INVALID_INPUT', messages.notOpenUi);
  }
  const content = message.content as Record<string, unknown> | null;
  if (typeof content?.parentToolUseId === 'string') {
    return fail('FORBIDDEN', messages.subAgent);
  }
  const contentText = typeof content?.text === 'string' ? content.text : null;
  if (messages.missingContent !== undefined && contentText === null) {
    return fail('INVALID_INPUT', messages.missingContent);
  }
  if (!hasOpenUiBlock(message.uiProgram ?? contentText ?? '', blockKey)) {
    return fail('INVALID_INPUT', `该消息没有 ${blockKey} 这个界面段；请刷新后重试`);
  }
  return message;
}

export async function checkOpenUiActionSource(
  db: Database,
  conversationId: string | undefined,
  action: OpenUiAction,
): Promise<string | null> {
  const pairing = sourcePairingProblem(action);
  if (pairing !== null) return pairing;
  const { messageId, blockKey } = action;
  if (messageId === undefined || blockKey === undefined) return null;
  if (conversationId === undefined) return '动作来源不属于任何会话，请刷新页面后重试';
  const row = await repo.openui.getMessageInConversation(db, conversationId, messageId);
  if (!row) return '动作来源消息不存在或不属于该会话，请刷新页面后重试';
  if (row.role !== 'assistant' || row.uiFormat !== 'openui') {
    return '动作来源不是生成式 UI 的助手消息，请刷新页面后重试';
  }
  const content = row.content;
  if (
    typeof content === 'object' &&
    content !== null &&
    typeof (content as { parentToolUseId?: unknown }).parentToolUseId === 'string'
  ) {
    return '动作来源不是主助手消息，请刷新页面后重试';
  }
  const text = row.uiProgram ?? repo.chat.messageText(content) ?? '';
  return hasOpenUiBlock(text, blockKey) ? null : '动作来源的 UI 段已不存在，请刷新页面后重试';
}
