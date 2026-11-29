import { z } from 'zod';
import { effortSchema, permissionModeSchema, uiFormatSchema } from './agent.js';
import { DEFAULT_MEMORY_POLICY, memoryPolicySchema } from './memory.js';
import { openUiActionSchema } from './openui/protocol.js';
import { ATTACHMENT_LIMITS, chatAttachmentInputsSchema, outputRefSchema } from './outputs.js';
import type { RunErrorKind, WireFailureKind } from './schema-helpers.js';
import * as h from './schema-helpers.js';

const { obj: o, strictObj: so, str: s, bool: b, num: n, reqStr: rs, nullStr: ns, optStr: os } = h;
const { arr: a, en, lit, nonNegInt: nn, posInt: pi, stringMap: sm, jsonRecord: jr } = h;
const { sf, nsf, ns0f, osf, sl0f, bF, nmf } = h;

export const PORTABLE_TODO_ENV = {
  CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
  CLAUDE_CODE_ENABLE_TASKS: '0',
} as const;
/** 启用原生 TodoWrite（而非四个 Task 工具），平台据此渲染任务进度。 */
export const SANDBOX_RUNTIME_ENV = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1',
  ...PORTABLE_TODO_ENV,
} as const;
export const CHAT_AGENT_DISABLED_MESSAGE =
  '该智能体已停用，无法发起新对话；请到智能体页面启用后再试';
export const CONVERSATION_NOT_IN_AGENT_MESSAGE = '会话不存在或不属于该智能体；请从会话列表重新打开';
export const REGENERATE_MISSING_MESSAGE = '该会话没有可重新生成的回复';

export const QUESTION_LIMITS = {
  questions: 4,
  options: 4,
  header: 12,
  question: 2_000,
  optionLabel: 200,
  optionDescription: 1_000,
  answer: 2_000,
  responseBytes: 8 * 1_024,
} as const;
export const nativeQuestionSchema = o({
  question: h.nonBlankStr(QUESTION_LIMITS.question),
  header: h.nonBlankStr(QUESTION_LIMITS.header),
  options: a(
    o({
      label: h.nonBlankStr(QUESTION_LIMITS.optionLabel),
      description: s.max(QUESTION_LIMITS.optionDescription),
    }),
  )
    .min(2)
    .max(QUESTION_LIMITS.options),
  multiSelect: b,
});
export type NativeQuestion = z.infer<typeof nativeQuestionSchema>;
export const nativeQuestionsSchema = a(nativeQuestionSchema)
  .min(1)
  .max(QUESTION_LIMITS.questions)
  .superRefine((questions, ctx) => {
    const seen = new Set<string>();
    for (const [index, item] of questions.entries()) {
      if (seen.has(item.question))
        ctx.addIssue({
          code: 'custom',
          path: [index, 'question'],
          message: '问题文本重复，回答无法按问题区分',
        });
      seen.add(item.question);
    }
  });
export type NativeQuestions = z.infer<typeof nativeQuestionsSchema>;
export const nativeQuestionInputSchema = o({ questions: nativeQuestionsSchema });

const questionAnswersRecord = z.record(
  h.nonBlankStr(QUESTION_LIMITS.question),
  h.nonBlankStr(QUESTION_LIMITS.answer),
);
const answersSchema = questionAnswersRecord
  .refine((v) => Object.keys(v).length <= QUESTION_LIMITS.questions, {
    message: `一次最多回答 ${QUESTION_LIMITS.questions} 个问题`,
  })
  .refine((v) => JSON.stringify(v).length <= QUESTION_LIMITS.responseBytes, {
    message: '回答内容超出大小限制',
  });
export const questionResponseSchema = z.union([
  so({ answers: answersSchema }),
  so({ decline: lit(true) }),
]);
export type QuestionResponse = z.infer<typeof questionResponseSchema>;

const questionIndexSchema = s.regex(new RegExp(`^[0-${QUESTION_LIMITS.questions - 1}]$`));
export const publicQuestionResponseSchema = z.union([
  so({
    answers: z.record(questionIndexSchema, h.nonBlankStr(QUESTION_LIMITS.answer)),
    choices: z
      .record(questionIndexSchema, a(questionIndexSchema).min(1).max(QUESTION_LIMITS.options))
      .optional(),
  }).refine((v) => JSON.stringify(v).length <= QUESTION_LIMITS.responseBytes, {
    message: '回答内容超出大小限制',
  }),
  so({ decline: lit(true) }),
]);
export type PublicQuestionResponse = z.infer<typeof publicQuestionResponseSchema>;

export const runQuestionStatusSchema = en(['pending', 'answered', 'declined', 'closed', 'expired']);
export type RunQuestionStatus = z.infer<typeof runQuestionStatusSchema>;
export const questionPhase = (
  q: { status: RunQuestionStatus; expiresAt: Date },
  now = new Date(),
): RunQuestionStatus =>
  q.status !== 'pending'
    ? q.status
    : q.expiresAt.getTime() <= now.getTime()
      ? 'expired'
      : 'pending';

export const runQuestionSchema = o({
  requestId: rs.max(256),
  runId: rs,
  toolUseId: rs.max(256),
  questions: nativeQuestionsSchema,
  status: runQuestionStatusSchema,
  answers: questionAnswersRecord.nullable(),
  ...sf('createdAt expiresAt'),
  resolvedAt: ns,
  closeReason: s.max(1_000).nullable(),
});
export type RunQuestion = z.infer<typeof runQuestionSchema>;
export const publicRunQuestionSchema = runQuestionSchema.extend({
  questions: a(
    o({
      ...sf('question header'),
      multiSelect: b,
      options: a(o({ value: questionIndexSchema, ...sf('label description') })),
    }),
  ),
  answers: z.record(questionIndexSchema, s).nullable(),
});
export type PublicRunQuestion = z.infer<typeof publicRunQuestionSchema>;

export const sandboxInputCommandSchema = z.discriminatedUnion('type', [
  o({ type: lit('question_response'), requestId: rs.max(256), response: questionResponseSchema }),
  o({ type: lit('user_message'), text: rs.max(32000), uuid: z.uuid() }),
]);
export type SandboxInputCommand = z.infer<typeof sandboxInputCommandSchema>;

export const chatRequestSchema = so({
  ...osf('agentId conversationId'),
  message: s
    .refine(
      h.maxUtf8Bytes(ATTACHMENT_LIMITS.messageBytes),
      `消息超过 ${ATTACHMENT_LIMITS.messageBytes / 1024} KiB（UTF-8 编码）`,
    )
    .nullable(),
  attachments: chatAttachmentInputsSchema.optional(),
  openuiAction: openUiActionSchema.optional(),
  output: outputRefSchema.optional(),
}).refine(
  (v) => (v.message !== null && v.message.trim().length > 0) || (v.attachments?.length ?? 0) > 0,
  { message: '消息正文或附件至少提供一项', path: ['message'] },
);
export type ChatRequest = z.infer<typeof chatRequestSchema>;
export const chatMessageRoleSchema = en(['user', 'assistant', 'tool']);
export type ChatMessageRole = z.infer<typeof chatMessageRoleSchema>;
export const progressTodoSchema = o({
  ...sf('content activeForm'),
  status: en(['pending', 'in_progress', 'completed']),
});
export type ProgressTodo = z.infer<typeof progressTodoSchema>;

const replayReasons = ['retention', 'bytes', 'budget', 'terminal_missing'] as const;
const streamTrace = osf('sdkUuid parentToolUseId');
const textBlockTrace = { ...streamTrace, blockIndex: nn.optional(), streamBlockId: os };
export const chatEventSchema = z.discriminatedUnion('type', [
  o({ type: lit('run_started'), ...sf('runId conversationId') }),
  o({ type: lit('replay_truncated'), reason: en(replayReasons) }),
  o({
    type: lit('assistant_block_start'),
    blockIndex: nn,
    kind: en(['text', 'tool_use']),
    ...streamTrace,
    streamBlockId: os,
  }),
  o({ type: lit('assistant_block_stop'), blockIndex: nn }),
  o({ type: lit('text_delta'), text: s, ...textBlockTrace }),
  o({ type: lit('tool_start'), ...sf('toolUseId name'), ...streamTrace }),
  o({ type: lit('tool_input'), ...sf('toolUseId json'), parentToolUseId: os }),
  o({
    type: lit('tool_result'),
    ...sf('toolUseId content'),
    todos: a(progressTodoSchema).optional(),
    ...streamTrace,
  }),
  o({ type: lit('assistant_text'), text: s, ...textBlockTrace, truncated: b.optional() }),
  o({
    type: lit('question_requested'),
    ...sf('requestId toolUseId'),
    questions: nativeQuestionsSchema,
  }),
  o({ type: lit('question_closed'), requestId: s }),
  o({ type: lit('question_updated'), question: publicRunQuestionSchema }),
  o({ type: lit('session_forked'), sessionId: s }),
  o({
    type: lit('run_finished'),
    status: h.terminalRunStatusSchema,
    messageIds: a(
      o({
        id: s,
        blockIndex: n,
        ...osf('streamBlockId parentToolUseId'),
        uiFormat: uiFormatSchema.optional(),
        uiProgram: ns.optional(),
        uiState: z.unknown().optional(),
      }),
    ).optional(),
    costUsd: n.optional(),
    turns: n.optional(),
    sessionId: os,
    inputTokens: n.optional(),
    outputTokens: n.optional(),
    error: os,
    failureKind: h.wireFailureKindSchema.optional(),
  }),
  o({ type: lit('run_unavailable'), message: s }),
  o({ type: lit('run_warning'), message: s }),
  o({ type: lit('error'), message: s }),
]);
export type ChatEvent = z.infer<typeof chatEventSchema>;
export const streamBlockIdOf = (event: ChatEvent) =>
  'streamBlockId' in event && typeof event.streamBlockId === 'string'
    ? event.streamBlockId
    : undefined;
export const wireFailureKind = (reason: RunErrorKind): WireFailureKind =>
  reason === 'cancelled' || reason === 'infra' ? reason : 'agent';

export const agentRunJobSchema = o({
  ...sf('runId agentId conversationId prompt'),
  ...osf('requestId replacesRunId'),
  regenerateContent: o({ openuiAction: a(jr).optional() }).optional(),
  forkFromMessageUuid: z.uuid().optional(),
});
export type AgentRunJob = z.infer<typeof agentRunJobSchema>;

export const sandboxTaskSchema = so({
  ...sf('prompt model'),
  maxTurns: pi,
  maxBudgetUsd: n.positive(),
  permissionMode: permissionModeSchema.optional(),
  ...sl0f('mcpServers skills extraAllowedTools extraDisallowedTools'),
  mcpServerIds: sm.default({}),
  mcpApprovalTools: a(o(sf('server tool'))).default([]),
  ...h.bFf('hasWorkflows allowSubAgents'),
  effort: effortSchema.optional(),
  maxFieldBytes: pi.optional(),
  plugins: a(
    o({ ...h.rsf('path runtimeName'), ...sl0f('skills mcpServers'), hasAgents: bF }),
  ).default([]),
  subAgents: a(o({ slug: s, ...sl0f('servers skills') })).default([]),
  resumeSessionId: os,
  userMessageUuid: z.uuid(),
  forkFromMessageUuid: z.uuid().optional(),
  memoryPolicy: memoryPolicySchema.default(DEFAULT_MEMORY_POLICY),
  tokenAccounting: en(['default', 'channel']).optional(),
});
export type SandboxTask = z.infer<typeof sandboxTaskSchema>;
export type SandboxTaskInput = z.input<typeof sandboxTaskSchema>;
export const evalRunJobSchema = o({ evalRunId: s });
export type EvalRunJob = z.infer<typeof evalRunJobSchema>;
export const judge = (output: string, expectation: string) =>
  expectation.trim().length === 0
    ? output.trim().length > 0
    : output.toLowerCase().includes(expectation.trim().toLowerCase());

export const conversationRenameSchema = o({ title: h.trimmedStr(128) });
export const publicConversationSchema = o(sf('id agentId title createdAt'));
export const conversationSummarySchema = publicConversationSchema.extend({
  ...sf('agentName updatedAt'),
  lastMessage: o(sf('role text createdAt')).nullable().default(null),
});
export type ConversationSummary = z.infer<typeof conversationSummarySchema>;
export const conversationBranchSchema = publicConversationSchema.extend(
  nsf('parentId branchOfMessageId'),
);
export type ConversationBranch = z.infer<typeof conversationBranchSchema>;
export const conversationMessageSchema = o({
  ...sf('id conversationId role createdAt'),
  content: z.unknown(),
  ...ns0f('runId uiProgram'),
  uiFormat: uiFormatSchema.default('markdown'),
  uiState: z.unknown().nullable().default(null),
});
export type ConversationMessage = z.infer<typeof conversationMessageSchema>;
export const conversationRunMetricsSchema = o({
  runId: s,
  status: h.runStatusSchema,
  ...nmf('turns durationMs tokens costUsd'),
  ...ns0f('endedAt error'),
});
export type ConversationRunMetrics = z.infer<typeof conversationRunMetricsSchema>;
export const conversationDetailSchema = o({
  conversation: publicConversationSchema,
  messages: a(conversationMessageSchema),
  runMetrics: a(conversationRunMetricsSchema).default([]),
  nextCursor: ns,
});
export type ConversationDetail = z.infer<typeof conversationDetailSchema>;
export const conversationSearchQuerySchema = h
  .cursorQuerySchema({ max: 50, default: 20 })
  .extend({ q: s.trim().max(200).default(''), agentId: rs.optional() });
export const conversationSearchMatchSchema = o({
  kind: en(['id', 'title', 'message']),
  excerpt: ns,
});
export const conversationSearchItemSchema = publicConversationSchema
  .pick({ id: true, agentId: true, title: true })
  .extend({ ...sf('agentName updatedAt'), match: conversationSearchMatchSchema.nullable() });
export type ConversationSearchItem = z.infer<typeof conversationSearchItemSchema>;
export const conversationSearchResponseSchema = h.cursorPageSchema(conversationSearchItemSchema);
export type ConversationSearchResponse = z.infer<typeof conversationSearchResponseSchema>;

const mask = (secret: string) => (secret.length > 4 ? `${secret.slice(0, 4)}***` : '***');
export const BEARER_TOKEN_PATTERN = /(\bBearer\s+)(?=[A-Za-z0-9._~+/=-]{8})([A-Za-z0-9._~+/=-]+)/gi;
export const PROVIDER_KEY_PATTERNS = [
  /\bsk-(?=[A-Za-z0-9_-]{10})[A-Za-z0-9_-]+/g,
  /\bghp_(?=[A-Za-z0-9_-]{16})[A-Za-z0-9_-]+/g,
] as const;
export const SECRET_PATTERNS = {
  bearer: BEARER_TOKEN_PATTERN,
  providerKeys: PROVIDER_KEY_PATTERNS,
} as const;
const ASSIGNMENT =
  /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|KEY)[A-Za-z0-9_]*)=("[^"\n]*"|'[^'\n]*'|[^\s,;&]+)/gi;
const BASE64URL = /[A-Za-z0-9_-]+/g;
const looksRandom = (t: string) => /[a-z]/.test(t) && /[A-Z]/.test(t) && /\d/.test(t);

export function redactSecrets(text: string) {
  const withBearer = text.replace(
    BEARER_TOKEN_PATTERN,
    (_m, p: string, t: string) => `${p}${mask(t)}`,
  );
  return PROVIDER_KEY_PATTERNS.reduce((acc, pat) => acc.replace(pat, mask), withBearer)
    .replace(ASSIGNMENT, (_m, k: string, v: string) => {
      const q = v[0] === '"' || v[0] === "'" ? v[0] : '';
      return `${k}=${q}${mask(q ? v.slice(1, -1) : v)}${q}`;
    })
    .replace(BASE64URL, (m) => (m.length >= 32 && looksRandom(m) ? mask(m) : m));
}

function redactJsonValue(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactJsonValue);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactJsonValue(v)]));
}
export function redactJson(json: string) {
  try {
    return JSON.stringify(redactJsonValue(JSON.parse(json)));
  } catch {
    return redactSecrets(json);
  }
}

export function redactChatEvent(event: ChatEvent): ChatEvent {
  switch (event.type) {
    case 'assistant_text':
    case 'text_delta':
      return { ...event, text: redactSecrets(event.text) };
    case 'tool_input':
      return { ...event, json: redactJson(event.json) };
    case 'tool_result':
      return {
        ...event,
        content: redactSecrets(event.content),
        ...(event.todos !== undefined && {
          todos: event.todos.map((t) => ({
            ...t,
            content: redactSecrets(t.content),
            activeForm: redactSecrets(t.activeForm),
          })),
        }),
      };
    case 'error':
    case 'run_warning':
    case 'run_unavailable':
      return { ...event, message: redactSecrets(event.message) };
    case 'run_finished':
      return event.error === undefined ? event : { ...event, error: redactSecrets(event.error) };
    default:
      return event;
  }
}

export const publicRunQuestion = (question: RunQuestion): PublicRunQuestion => ({
  ...question,
  questions: question.questions.map((item) => ({
    ...item,
    question: redactSecrets(item.question),
    header: redactSecrets(item.header),
    options: item.options.map((opt, idx) => ({
      value: String(idx),
      label: redactSecrets(opt.label),
      description: redactSecrets(opt.description),
    })),
  })),
  answers:
    question.answers === null
      ? null
      : Object.fromEntries(
          question.questions.map((item, idx) => [
            String(idx),
            redactSecrets(question.answers?.[item.question] ?? ''),
          ]),
        ),
  closeReason: question.closeReason === null ? null : redactSecrets(question.closeReason),
});
