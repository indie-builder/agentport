import { z } from 'zod';
import { effortSchema, permissionModeSchema, uiFormatSchema } from './agent.js';
import { ATTACHMENT_LIMITS, chatAttachmentInputsSchema } from './attachments.js';
import { DEFAULT_MEMORY_POLICY, memoryPolicySchema } from './memory.js';
import { openUiActionSchema } from './openui/protocol.js';
import { outputRefSchema } from './outputs.js';
import { cursorPageSchema, cursorQuerySchema } from './pagination.js';
import { nativeQuestionsSchema, publicRunQuestionSchema } from './questions.js';
import {
  type RunErrorKind,
  runStatusSchema,
  terminalRunStatusSchema,
  type WireFailureKind,
  wireFailureKindSchema,
} from './run-state.js';
import {
  jsonRecord,
  maxUtf8Bytes,
  nonNegInt,
  nullStr,
  optStr,
  posInt,
  reqStr,
  stringMap,
  strList,
  trimmedStr,
} from './schema-helpers.js';

export const PORTABLE_TODO_ENV = {
  CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
  CLAUDE_CODE_ENABLE_TASKS: '0',
} as const;

export const SANDBOX_RUNTIME_ENV = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1',
  // 启用原生 TodoWrite（而非四个 Task 工具），平台据此渲染任务进度。
  ...PORTABLE_TODO_ENV,
} as const;

export const CHAT_AGENT_DISABLED_MESSAGE =
  '该智能体已停用，无法发起新对话；请到智能体页面启用后再试';

export const CONVERSATION_NOT_IN_AGENT_MESSAGE = '会话不存在或不属于该智能体；请从会话列表重新打开';

export const REGENERATE_MISSING_MESSAGE = '该会话没有可重新生成的回复';

export const chatRequestSchema = z
  .strictObject({
    agentId: z.string().optional(),
    conversationId: z.string().optional(),
    message: z
      .string()
      .refine(
        maxUtf8Bytes(ATTACHMENT_LIMITS.messageBytes),
        `消息超过 ${ATTACHMENT_LIMITS.messageBytes / 1024} KiB（UTF-8 编码）`,
      )
      .nullable(),
    attachments: chatAttachmentInputsSchema.optional(),
    openuiAction: openUiActionSchema.optional(),
    output: outputRefSchema.optional(),
  })
  .refine(
    (value) =>
      (value.message !== null && value.message.trim().length > 0) ||
      (value.attachments?.length ?? 0) > 0,
    { message: '消息正文或附件至少提供一项', path: ['message'] },
  );
export type ChatRequest = z.infer<typeof chatRequestSchema>;

export const chatMessageRoleSchema = z.enum(['user', 'assistant', 'tool']);
export type ChatMessageRole = z.infer<typeof chatMessageRoleSchema>;

export const progressTodoSchema = z.object({
  content: z.string(),
  activeForm: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed']),
});
export type ProgressTodo = z.infer<typeof progressTodoSchema>;

const streamTrace = { sdkUuid: optStr, parentToolUseId: optStr };
const textBlockTrace = { ...streamTrace, blockIndex: nonNegInt.optional(), streamBlockId: optStr };

export const chatEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('run_started'), runId: z.string(), conversationId: z.string() }),
  z.object({
    type: z.literal('replay_truncated'),
    reason: z.enum(['retention', 'bytes', 'budget', 'terminal_missing']),
  }),
  z.object({
    type: z.literal('assistant_block_start'),
    blockIndex: nonNegInt,
    kind: z.enum(['text', 'tool_use']),
    ...streamTrace,
    streamBlockId: optStr,
  }),
  z.object({ type: z.literal('assistant_block_stop'), blockIndex: nonNegInt }),
  z.object({ type: z.literal('text_delta'), text: z.string(), ...textBlockTrace }),
  z.object({
    type: z.literal('tool_start'),
    toolUseId: z.string(),
    name: z.string(),
    ...streamTrace,
  }),
  z.object({
    type: z.literal('tool_input'),
    toolUseId: z.string(),
    json: z.string(),
    parentToolUseId: optStr,
  }),
  z.object({
    type: z.literal('tool_result'),
    toolUseId: z.string(),
    content: z.string(),
    todos: z.array(progressTodoSchema).optional(),
    ...streamTrace,
  }),
  z.object({
    type: z.literal('assistant_text'),
    text: z.string(),
    ...textBlockTrace,
    truncated: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('question_requested'),
    requestId: z.string(),
    toolUseId: z.string(),
    questions: nativeQuestionsSchema,
  }),
  z.object({ type: z.literal('question_closed'), requestId: z.string() }),
  z.object({ type: z.literal('question_updated'), question: publicRunQuestionSchema }),
  z.object({ type: z.literal('session_forked'), sessionId: z.string() }),
  z.object({
    type: z.literal('run_finished'),
    status: terminalRunStatusSchema,
    messageIds: z
      .array(
        z.object({
          id: z.string(),
          blockIndex: z.number(),
          streamBlockId: optStr,
          parentToolUseId: optStr,
          uiFormat: uiFormatSchema.optional(),
          uiProgram: nullStr.optional(),
          uiState: z.unknown().optional(),
        }),
      )
      .optional(),
    costUsd: z.number().optional(),
    turns: z.number().optional(),
    sessionId: optStr,
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    error: optStr,
    failureKind: wireFailureKindSchema.optional(),
  }),
  z.object({ type: z.literal('run_unavailable'), message: z.string() }),
  z.object({ type: z.literal('run_warning'), message: z.string() }),
  z.object({ type: z.literal('error'), message: z.string() }),
]);
export type ChatEvent = z.infer<typeof chatEventSchema>;

export function streamBlockIdOf(event: ChatEvent): string | undefined {
  if (!('streamBlockId' in event)) return undefined;
  return typeof event.streamBlockId === 'string' ? event.streamBlockId : undefined;
}

export function wireFailureKind(reason: RunErrorKind): WireFailureKind {
  return reason === 'cancelled' || reason === 'infra' ? reason : 'agent';
}

export const agentRunJobSchema = z.object({
  runId: z.string(),
  agentId: z.string(),
  conversationId: z.string(),
  prompt: z.string(),
  requestId: optStr,
  replacesRunId: optStr,
  regenerateContent: z.object({ openuiAction: z.array(jsonRecord).optional() }).optional(),
  forkFromMessageUuid: z.uuid().optional(),
});
export type AgentRunJob = z.infer<typeof agentRunJobSchema>;

export const sandboxTaskSchema = z.strictObject({
  prompt: z.string(),
  model: z.string(),
  maxTurns: posInt,
  maxBudgetUsd: z.number().positive(),
  permissionMode: permissionModeSchema.optional(),
  mcpServers: strList.default([]),
  mcpServerIds: stringMap.default({}),
  mcpApprovalTools: z.array(z.object({ server: z.string(), tool: z.string() })).default([]),
  skills: strList.default([]),
  hasWorkflows: z.boolean().default(false),
  extraAllowedTools: strList.default([]),
  extraDisallowedTools: strList.default([]),
  effort: effortSchema.optional(),
  allowSubAgents: z.boolean().default(false),
  maxFieldBytes: posInt.optional(),
  plugins: z
    .array(
      z.object({
        path: reqStr,
        runtimeName: reqStr,
        skills: strList.default([]),
        mcpServers: strList.default([]),
        hasAgents: z.boolean().default(false),
      }),
    )
    .default([]),
  subAgents: z
    .array(
      z.object({ slug: z.string(), servers: strList.default([]), skills: strList.default([]) }),
    )
    .default([]),
  resumeSessionId: optStr,
  userMessageUuid: z.uuid(),
  forkFromMessageUuid: z.uuid().optional(),
  memoryPolicy: memoryPolicySchema.default(DEFAULT_MEMORY_POLICY),
  tokenAccounting: z.enum(['default', 'channel']).optional(),
});
export type SandboxTask = z.infer<typeof sandboxTaskSchema>;
export type SandboxTaskInput = z.input<typeof sandboxTaskSchema>;

export const evalRunJobSchema = z.object({ evalRunId: z.string() });
export type EvalRunJob = z.infer<typeof evalRunJobSchema>;

export function judge(output: string, expectation: string): boolean {
  if (expectation.trim().length === 0) return output.trim().length > 0;
  return output.toLowerCase().includes(expectation.trim().toLowerCase());
}

export const conversationRenameSchema = z.object({ title: trimmedStr(128) });

export const publicConversationSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  title: z.string(),
  createdAt: z.string(),
});

export const conversationSummarySchema = publicConversationSchema.extend({
  agentName: z.string(),
  updatedAt: z.string(),
  lastMessage: z
    .object({ role: z.string(), text: z.string(), createdAt: z.string() })
    .nullable()
    .default(null),
});
export type ConversationSummary = z.infer<typeof conversationSummarySchema>;

export const conversationBranchSchema = publicConversationSchema.extend({
  parentId: nullStr,
  branchOfMessageId: nullStr,
});
export type ConversationBranch = z.infer<typeof conversationBranchSchema>;

export const conversationMessageSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  role: z.string(),
  content: z.unknown(),
  runId: nullStr.default(null),
  createdAt: z.string(),
  uiFormat: uiFormatSchema.default('markdown'),
  uiProgram: nullStr.default(null),
  uiState: z.unknown().nullable().default(null),
});
export type ConversationMessage = z.infer<typeof conversationMessageSchema>;

export const conversationRunMetricsSchema = z.object({
  runId: z.string(),
  status: runStatusSchema,
  turns: z.number().nullable().default(null),
  durationMs: z.number().nullable().default(null),
  endedAt: nullStr.default(null),
  tokens: z.number().nullable().default(null),
  costUsd: z.number().nullable().default(null),
  error: nullStr.default(null),
});
export type ConversationRunMetrics = z.infer<typeof conversationRunMetricsSchema>;

export const conversationDetailSchema = z.object({
  conversation: publicConversationSchema,
  messages: z.array(conversationMessageSchema),
  runMetrics: z.array(conversationRunMetricsSchema).default([]),
  nextCursor: nullStr,
});
export type ConversationDetail = z.infer<typeof conversationDetailSchema>;

export const conversationSearchQuerySchema = cursorQuerySchema({ max: 50, default: 20 }).extend({
  q: z.string().trim().max(200).default(''),
  agentId: reqStr.optional(),
});

export const conversationSearchMatchSchema = z.object({
  kind: z.enum(['id', 'title', 'message']),
  excerpt: nullStr,
});

export const conversationSearchItemSchema = publicConversationSchema
  .pick({ id: true, agentId: true, title: true })
  .extend({
    agentName: z.string(),
    updatedAt: z.string(),
    match: conversationSearchMatchSchema.nullable(),
  });
export type ConversationSearchItem = z.infer<typeof conversationSearchItemSchema>;

export const conversationSearchResponseSchema = cursorPageSchema(conversationSearchItemSchema);
export type ConversationSearchResponse = z.infer<typeof conversationSearchResponseSchema>;
