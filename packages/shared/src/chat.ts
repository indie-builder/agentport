import { z } from 'zod';

import { effortSchema, permissionModeSchema, serverTestResultSchema, uiFormatSchema } from './agent.js';
import {
  cursorPageSchema,
  HTTP_URL_ONLY_MESSAGE,
  pageQuerySchema,
  redactJson,
  redactSecrets,
  type RunErrorKind,
  runErrorKindSchema,
  runStatusSchema,
  runTriggerSchema,
  userEnvVarKeySchema,
  type WireFailureKind,
} from './base.js';
import { DEFAULT_MEMORY_POLICY, memoryPolicySchema } from './memory.js';
import { isSafeOpenUrl } from './openui/segment.js';
import { DEFAULT_JOB_RETENTION } from './run-stream.js';
import * as Z from './z.js';

const { T, TS, E, arr, du, iso, n, ne, obj, rec, s, sn, tr } = Z;
type Inf<T extends z.ZodType> = Z.Inf<T>;

export { ATTACHMENT_LIMITS } from './z.js';

export const WORKSPACE_CONTAINER_DIR = '/workspace';
export const PLUGIN_CACHE_CONTAINER_DIR = '/mnt/plugin-cache';
export const OUTPUTS_CONTAINER_DIR = '/mnt/outputs';
export const INPUTS_CONTAINER_DIR = '/mnt/inputs';
export const CONFIG_CONTAINER_DIR = '/home/bun/.claude';
export const MEMORY_CONTAINER_DIR = '/mnt/agent-memory';
export const USER_CONTAINER_DIR = '/mnt/user';
export const SUBAGENT_MEMORY_CONTAINER_DIR = '/workspace/.claude/agent-memory';

const actShape =
  'params:r0,message:ne:65536,context:uo,formState:ro,formName:so:256,messageId:neo,blockKey:neo:256' as const;
const openUiActionSchema = du('type', [
  T(`type:l:continue_conversation,${actShape}`),
  T(`type:l:open_url,${actShape}`, { params: obj({ url: s.refine(isSafeOpenUrl, HTTP_URL_ONLY_MESSAGE) }) }),
]);
export type OpenUiAction = Inf<typeof openUiActionSchema>;

const MIME_ROWS =
  'text/plain|.txt|txt;text/markdown|.md|md;text/csv|.csv|csv;text/tab-separated-values|.tsv|tsv;application/json|.json|json;application/x-ndjson|.jsonl|jsonl;image/png|.png|png;image/jpeg|.jpg|jpg,jpeg;image/gif|.gif|gif;image/webp|.webp|webp;application/pdf|.pdf|pdf'
    .split(';')
    .map((r) => r.split('|'));
const attachmentMimeTypeSchema = E(
  'text/plain,text/markdown,text/csv,text/tab-separated-values,application/json,application/x-ndjson,image/png,image/jpeg,image/gif,image/webp,application/pdf',
);
export type AttachmentMimeType = Inf<typeof attachmentMimeTypeSchema>;
const EXT_MIME = new Map<string, AttachmentMimeType>(
  MIME_ROWS.flatMap(([m, , es]) => (es ?? '').split(',').map((ext) => [ext, m as AttachmentMimeType] as const)),
);
const MIME_EXT = Object.fromEntries(MIME_ROWS.map(([m, ext]) => [m, ext])) as Record<AttachmentMimeType, string>;
export function attachmentMimeForFilename(filename: string): AttachmentMimeType | null {
  const base = filename.slice(Math.max(filename.lastIndexOf('/'), filename.lastIndexOf('\\')) + 1);
  const dot = base.lastIndexOf('.');
  return dot <= 0 || dot === base.length - 1 ? null : (EXT_MIME.get(base.slice(dot + 1).toLowerCase()) ?? null);
}
export const attachmentExtension = (mime: AttachmentMimeType): string => MIME_EXT[mime];
export const isTextAttachment = (mime: AttachmentMimeType): boolean =>
  mime.startsWith('text/') || mime === 'application/json' || mime === 'application/x-ndjson';
export const attachmentByteLimit = (mime: AttachmentMimeType): number =>
  mime.startsWith('image/')
    ? Z.ATTACHMENT_LIMITS.imageBytes
    : mime === 'application/pdf'
      ? Z.ATTACHMENT_LIMITS.pdfBytes
      : Z.ATTACHMENT_LIMITS.textBytes;
export type ChatAttachmentInput = Inf<typeof Z.chatAttachmentInputSchema>;
export const messageAttachmentSchema = T('filename:ne,size:pi', {
  id: z.uuid('附件 id 必须是 UUID'),
  mimeType: attachmentMimeTypeSchema,
  sha256: s.regex(/^[a-f0-9]{64}$/, '附件 sha256 非法'),
});
export type MessageAttachment = Inf<typeof messageAttachmentSchema>;
export function messageAttachments(content: unknown): MessageAttachment[] {
  const c = Array.isArray(content) ? content[0] : content;
  if (typeof c !== 'object' || c === null || !('attachments' in c)) return [];
  const parsed = arr(messageAttachmentSchema).safeParse(c.attachments);
  return parsed.success ? parsed.data : [];
}

export type OutputStatus = Inf<typeof Z.terminalRunStatusSchema>;
export const segmentIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const outputOwnerIdSchema = s.regex(segmentIdPattern, '产出目录名非法');
export const outputPathSchema = ne
  .max(1024)
  .refine(
    (p) =>
      !p.startsWith('/') &&
      !p.includes('\\') &&
      !p.includes('\0') &&
      p.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
    { message: '产出路径必须是安全的相对路径' },
  );
export const outputRefSchema = TS('runId:ne', { path: outputPathSchema });
export type OutputRef = Inf<typeof outputRefSchema>;
export const outputShareSchema = T('id,runId,sha256:sha,createdAt,revokedAt:sn,urlPath', { path: outputPathSchema });
export type OutputShare = Inf<typeof outputShareSchema>;
export const publicOutputShareSchema = obj({ file: T('name,size:ni,mediaType,sha256:sha,createdAt') });
export type PublicOutputShare = Inf<typeof publicOutputShareSchema>;
export const outputFileSchema = T(
  'runId:ne,size:ni,sha256:sha,mediaType:ne,createdAt:ne,userMessageId:ne,afterMessageId:ne',
  {
    path: outputPathSchema,
    status: Z.terminalRunStatusSchema,
  },
);
export type OutputFile = Inf<typeof outputFileSchema>;
export const outputListSchema = cursorPageSchema(outputFileSchema);
export type OutputList = Inf<typeof outputListSchema>;
export const outputContentSchema = obj({ file: outputFileSchema, content: s });
export type OutputContent = Inf<typeof outputContentSchema>;
export const outputManifestSchema = T('version:ln:1,runId:ne,createdAt:ne,userMessageId:ne,afterMessageId:ne', {
  status: Z.terminalRunStatusSchema,
  files: arr(T('size:ni,sha256:sha,mediaType:ne,changed:b', { path: outputPathSchema })),
});
export type OutputManifest = Inf<typeof outputManifestSchema>;

const nonBlank = (max: number) => ne.max(max).refine((v) => v.trim().length > 0, { message: '不能为空' });
const nativeQuestionSchema = T('multiSelect:b', {
  question: nonBlank(2_000),
  header: nonBlank(12),
  options: arr(T('description:s:1000', { label: nonBlank(200) }))
    .min(2)
    .max(4),
});
export type NativeQuestion = Inf<typeof nativeQuestionSchema>;
const nativeQuestionsSchema = arr(nativeQuestionSchema)
  .min(1)
  .max(4)
  .superRefine((qs, ctx) => {
    const seen = new Set<string>();
    for (const [idx, item] of qs.entries()) {
      if (seen.has(item.question))
        ctx.addIssue({ code: 'custom', path: [idx, 'question'], message: '问题文本重复，回答无法按问题区分' });
      seen.add(item.question);
    }
  });
export type NativeQuestions = Inf<typeof nativeQuestionsSchema>;
export const nativeQuestionInputSchema = obj({ questions: nativeQuestionsSchema });
const answersSchema = z
  .record(nonBlank(2_000), nonBlank(2_000))
  .refine((a) => Object.keys(a).length <= 4, { message: '一次最多回答 4 个问题' })
  .refine((a) => JSON.stringify(a).length <= 8 * 1024, { message: '回答内容超出大小限制' });
export const questionResponseSchema = z.union([TS('', { answers: answersSchema }), TS('decline:lb:true')]);
const qIdx = s.regex(/^[0-3]$/);
export const publicQuestionResponseSchema = z.union([
  TS('', {
    answers: z.record(qIdx, nonBlank(2_000)),
    choices: z.record(qIdx, arr(qIdx).min(1).max(4)).optional(),
  }).refine((r) => JSON.stringify(r).length <= 8 * 1024, { message: '回答内容超出大小限制' }),
  TS('decline:lb:true'),
]);
export type PublicQuestionResponse = Inf<typeof publicQuestionResponseSchema>;
export const runQuestionStatusSchema = E('pending,answered,declined,closed,expired');
export type RunQuestionStatus = Inf<typeof runQuestionStatusSchema>;
export const questionPhase = (
  q: { status: RunQuestionStatus; expiresAt: Date },
  now = new Date(),
): RunQuestionStatus =>
  q.status !== 'pending' ? q.status : q.expiresAt.getTime() <= now.getTime() ? 'expired' : 'pending';
const runQuestionSchema = T(
  'requestId:ne:256,runId:ne,toolUseId:ne:256,createdAt,resolvedAt:sn,expiresAt,closeReason:sn:1000,status:e:pending|answered|declined|closed|expired',
  { questions: nativeQuestionsSchema, answers: z.record(nonBlank(2_000), nonBlank(2_000)).nullable() },
);
export type RunQuestion = Inf<typeof runQuestionSchema>;
export const publicRunQuestionSchema = runQuestionSchema.extend({
  questions: arr(T('question,header,multiSelect:b', { options: arr(T('label,description', { value: qIdx })) })),
  answers: z.record(qIdx, s).nullable(),
});
export type PublicRunQuestion = Inf<typeof publicRunQuestionSchema>;
const sandboxInputCommandSchema = du('type', [
  T('type:l:question_response,requestId:ne:256', { response: questionResponseSchema }),
  T('type:l:user_message,text:ne:32000,uuid:uuid'),
]);
export type SandboxInputCommand = Inf<typeof sandboxInputCommandSchema>;
export const publicRunQuestion = (q: RunQuestion): PublicRunQuestion => ({
  ...q,
  questions: q.questions.map((it) => ({
    ...it,
    question: redactSecrets(it.question),
    header: redactSecrets(it.header),
    options: it.options.map((o, idx) => ({
      value: String(idx),
      label: redactSecrets(o.label),
      description: redactSecrets(o.description),
    })),
  })),
  answers:
    q.answers === null
      ? null
      : Object.fromEntries(q.questions.map((it, idx) => [String(idx), redactSecrets(q.answers?.[it.question] ?? '')])),
  closeReason: q.closeReason === null ? null : redactSecrets(q.closeReason),
});

export const PORTABLE_TODO_ENV = { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', CLAUDE_CODE_ENABLE_TASKS: '0' } as const;
export const SANDBOX_RUNTIME_ENV = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1',
  ...PORTABLE_TODO_ENV,
} as const;
export const CHAT_AGENT_DISABLED_MESSAGE = '该智能体已停用，无法发起新对话；请到智能体页面启用后再试';
export const CONVERSATION_NOT_IN_AGENT_MESSAGE = '会话不存在或不属于该智能体；请从会话列表重新打开';
export const REGENERATE_MISSING_MESSAGE = '该会话没有可重新生成的回复';

export const chatContextRefKindSchema = E('knowledge_base,knowledge_document,skill');
export type ChatContextRefKind = Inf<typeof chatContextRefKindSchema>;
export const chatContextRefSchema = TS('kind:e:knowledge_base|knowledge_document|skill,id:ne:200,label:tneo:200');
export type ChatContextRef = Inf<typeof chatContextRefSchema>;

export const chatRequestSchema = TS(
  'agentId:so,conversationId:so,modelOverride:tneo:120,effortOverride:e?:low|medium|high',
  {
    message: s
      .refine(
        (v) => Z.utf8Bytes(v) <= Z.ATTACHMENT_LIMITS.messageBytes,
        `消息超过 ${Z.ATTACHMENT_LIMITS.messageBytes / 1024} KiB（UTF-8 编码）`,
      )
      .nullable(),
    attachmentIds: Z.chatAttachmentIdsSchema.optional(),
    openuiAction: openUiActionSchema.optional(),
    output: outputRefSchema.optional(),
    contextRefs: arr(chatContextRefSchema).max(10).optional(),
  },
).refine((v) => (v.message !== null && v.message.trim().length > 0) || (v.attachmentIds?.length ?? 0) > 0, {
  message: '消息正文或附件至少提供一项',
  path: ['message'],
});
export type ChatRequest = Inf<typeof chatRequestSchema>;
export const sessionSecretItemSchema = T('key,maskedValue,updatedAt');
export type SessionSecretItem = Inf<typeof sessionSecretItemSchema>;
export const sessionSecretUpsertInputSchema = TS('value:ne:8192', {
  key: userEnvVarKeySchema,
});
export type SessionSecretUpsertInput = Inf<typeof sessionSecretUpsertInputSchema>;
export const stagedAttachmentResponseSchema = T('attachmentId:uuid,name:ne,size:pi', {
  mediaType: attachmentMimeTypeSchema,
});
export const chatPrewarmRequestSchema = TS('agentId:ne,conversationId:neo');
export const chatPrewarmResponseSchema = obj({ accepted: Z.b });
export const userRealtimeEventSchema = du('type', [
  T('type:l:run_status,conversationId:so,runId:so,status:so'),
  T('type:l:approval_pending,conversationId:so,runId:so'),
  T('type:l:question_pending,conversationId:so,runId:so'),
  T('type:l:notification_unread,count:nio'),
]);
export type UserRealtimeEvent = Inf<typeof userRealtimeEventSchema>;
export const chatMessageRoleSchema = E('user,assistant,tool');
export type ChatMessageRole = Inf<typeof chatMessageRoleSchema>;
export const progressTodoSchema = T('content,activeForm,status:e:pending|in_progress|completed');
export type ProgressTodo = Inf<typeof progressTodoSchema>;
export const chatEventSchema = du('type', [
  T('type:l:run_started,runId,conversationId'),
  T('type:l:replay_truncated,reason:e:retention|bytes|budget|terminal_missing'),
  T('type:l:assistant_block_start,blockIndex:ni,kind:e:text|tool_use,sdkUuid:so,parentToolUseId:so,streamBlockId:so'),
  T('type:l:assistant_block_stop,blockIndex:ni,parentToolUseId:so'),
  T('type:l:text_delta,text,blockIndex:nio,sdkUuid:so,parentToolUseId:so,streamBlockId:so'),
  T('type:l:tool_start,toolUseId,name,sdkUuid:so,parentToolUseId:so'),
  T('type:l:tool_input,toolUseId,json,parentToolUseId:so'),
  T('type:l:tool_result,toolUseId,content,sdkUuid:so,parentToolUseId:so', {
    todos: arr(progressTodoSchema).optional(),
  }),
  T('type:l:assistant_text,text,blockIndex:nio,sdkUuid:so,parentToolUseId:so,streamBlockId:so,truncated:bo'),
  T('type:l:question_requested,requestId,toolUseId', { questions: nativeQuestionsSchema }),
  T('type:l:question_closed,requestId'),
  T('type:l:question_updated', { question: publicRunQuestionSchema }),
  T('type:l:session_forked,sessionId'),
  T(
    'type:l:run_finished,costUsd:no,turns:no,sessionId:so,inputTokens:no,outputTokens:no,cacheReadTokens:no,cacheCreationTokens:no,ttftMs:no,durationApiMs:no,terminalReason:so,startupFailureReason:so,error:so',
    {
      status: Z.terminalRunStatusSchema,
      messageIds: arr(
        T('id,blockIndex:n,streamBlockId:so,parentToolUseId:so,uiProgram:sno,uiState:uo', {
          uiFormat: uiFormatSchema.optional(),
        }),
      ).optional(),
      failureKind: Z.wireFailureKindSchema.optional(),
    },
  ),
  T('type:l:run_unavailable,message'),
  T('type:l:run_warning,message'),
  T('type:l:error,message'),
]);
export type ChatEvent = Inf<typeof chatEventSchema>;
export const streamBlockIdOf = (event: ChatEvent): string | undefined =>
  'streamBlockId' in event && typeof event.streamBlockId === 'string' ? event.streamBlockId : undefined;
export const wireFailureKind = (reason: RunErrorKind): WireFailureKind =>
  reason === 'cancelled' ? 'cancelled' : reason === 'infra' ? 'infra' : 'agent';
export function redactChatEvent(e: ChatEvent): ChatEvent {
  if (e.type === 'assistant_text' || e.type === 'text_delta') return { ...e, text: redactSecrets(e.text) };
  if (e.type === 'tool_input') return { ...e, json: redactJson(e.json) };
  if (e.type === 'tool_result')
    return {
      ...e,
      content: redactSecrets(e.content),
      ...(e.todos
        ? {
            todos: e.todos.map((t) => ({
              ...t,
              content: redactSecrets(t.content),
              activeForm: redactSecrets(t.activeForm),
            })),
          }
        : {}),
    };
  if (e.type === 'error' || e.type === 'run_warning' || e.type === 'run_unavailable')
    return { ...e, message: redactSecrets(e.message) };
  return e.type === 'run_finished' && e.error !== undefined ? { ...e, error: redactSecrets(e.error) } : e;
}

export const agentRunJobSchema = T(
  'runId,agentId,conversationId,prompt,requestId:so,replacesRunId:so,forkFromMessageUuid:uuido',
  {
    regenerateContent: obj({ openuiAction: arr(rec()).optional() }).optional(),
  },
);
export type AgentRunJob = Inf<typeof agentRunJobSchema>;
const dynamicHttpMcpServerSchema = TS('type:l:http,url:ne,headers:sr0');
const dynamicMcpServersSchema = rec(dynamicHttpMcpServerSchema);
export type DynamicMcpServers = Inf<typeof dynamicMcpServersSchema>;

export const sandboxTaskSchema = TS(
  'prompt,model,maxTurns:pi,maxFieldBytes:pio,mcpServers:sa0,mcpServerIds:sr0,skills:sa0,hasWorkflows:b0,extraAllowedTools:sa0,extraDisallowedTools:sa0,allowSubAgents:b0,resumeSessionId:so,userMessageUuid:uuid,forkFromMessageUuid:uuido,tokenAccounting:e?:default|channel,persistentKey:neo:128',
  {
    maxBudgetUsd: n.positive(),
    permissionMode: permissionModeSchema.optional(),
    mcpApprovalTools: arr(T('server,tool')).default([]),
    dynamicMcpServers: dynamicMcpServersSchema.optional(),
    effort: effortSchema.optional(),
    plugins: arr(T('path:ne,runtimeName:ne,skills:sa0,mcpServers:sa0,hasAgents:b0')).default([]),
    subAgents: arr(T('slug,servers:sa0,skills:sa0')).default([]),
    memoryPolicy: memoryPolicySchema.default(DEFAULT_MEMORY_POLICY),
  },
);
export type SandboxTask = Inf<typeof sandboxTaskSchema>;
export type SandboxTaskInput = z.input<typeof sandboxTaskSchema>;
export const evalRunJobSchema = T('evalRunId');
export type EvalRunJob = Inf<typeof evalRunJobSchema>;
export const judge = (output: string, expectation: string): boolean =>
  expectation.trim().length === 0
    ? output.trim().length > 0
    : output.toLowerCase().includes(expectation.trim().toLowerCase());

export const conversationRenameSchema = T('title:tne:128');
export const conversationSummarySchema = T('id,agentId,agentName,title,createdAt,updatedAt,pinnedAt:sno', {
  lastMessage: T('role,text,createdAt').nullable().default(null),
});
export type ConversationSummary = Inf<typeof conversationSummarySchema>;
export const publicConversationSchema = T('id,agentId,title,createdAt,pinnedAt:sno');
export const conversationBranchSchema = publicConversationSchema.extend({ parentId: sn, branchOfMessageId: sn });
const convMsgSchema = T(
  'id,conversationId,role,content:u,runId:sn0,createdAt,uiProgram:sn0,uiState:un0,uiFormat:e=markdown:markdown|openui',
);
export type ConversationMessage = Inf<typeof convMsgSchema>;
const convMetricsSchema = T('runId,turns:nn0,durationMs:nn0,endedAt:sn0,tokens:nn0,costUsd:nn0,error:sn0', {
  status: runStatusSchema,
});
export type ConversationRunMetrics = Inf<typeof convMetricsSchema>;
export const conversationDetailSchema = T('nextCursor:sn', {
  conversation: publicConversationSchema,
  messages: arr(convMsgSchema),
  runMetrics: arr(convMetricsSchema).default([]),
});
export type ConversationDetail = Inf<typeof conversationDetailSchema>;
export const conversationSearchQuerySchema = Z.cursorQuerySchema({ max: 50, default: 20 }).extend({
  q: tr.max(200).default(''),
  agentId: ne.optional(),
});
const convSearchItemSchema = T('id,agentId,agentName,title,updatedAt', {
  match: T('kind:e:id|title|message,excerpt:sn').nullable(),
});
export type ConversationSearchItem = Inf<typeof convSearchItemSchema>;
export const conversationSearchResponseSchema = cursorPageSchema(convSearchItemSchema);

const runCoreSchema = T('id,agentId,agentName:sn,startedAt:sn,endedAt:sn,latencyMs:nn,costUsd:sn,turns:nn,error:sn', {
  status: runStatusSchema,
});
export const runListItemSchema = runCoreSchema.extend({
  ...T('inputTokens:nn,outputTokens:nn,scheduleId:sno,agentVersion:nno').shape,
  trigger: runTriggerSchema.optional(),
});
export type RunListItem = Inf<typeof runListItemSchema>;
const runStepSchema = du('kind', [
  T('kind:l:user,at,text,messageId:so'),
  T('kind:l:assistant,at,text,messageId:so'),
  T('kind:l:tool,at,name:sn,toolUseId:sn,content:u,result:uo,parentToolUseId:sn', {
    question: publicRunQuestionSchema.optional(),
  }),
]);
export type RunStep = Inf<typeof runStepSchema>;
export const runDetailSchema = obj({
  run: runListItemSchema.extend({
    ...T('conversationId,initiatedBy:sn,sessionId:sn,sandboxId:sn').shape,
    runtimeEnvironment: Z.resolvedRuntimeEnvironmentSchema.nullable(),
    errorKind: runErrorKindSchema.nullable().optional(),
  }),
  steps: arr(runStepSchema),
  conversation: T('id,agentId,title'),
});
export type RunDetail = Inf<typeof runDetailSchema>;
export const overviewSchema = obj({
  window: T('days:n,since'),
  counts: T('servers:n,agents:n,runs:n,running:n,failed:n,tokens:n,costUsd:n,avgLatencyMs:nn'),
  agents: arr(
    T(
      'agentId,name,slug,createdAt:sn,enabled:b,lastRunStartTime:sn,runCount:n,totalCost:n,errorRate:n,latencyP50:nn,latencyP99:nn,totalTokens:n',
    ),
  ),
  recent: arr(runCoreSchema),
});
export type Overview = Inf<typeof overviewSchema>;
export type OverviewAgentRow = Overview['agents'][number];
export const overviewTimeseriesSchema = arr(T('date,runs:n,failed:n,costUsd:n,tokens:n'));
export type OverviewTimeseriesPoint = Inf<typeof overviewTimeseriesSchema>[number];

export const evalJudgeModeSchema = E('contains,llm');
export type EvalJudgeMode = Inf<typeof evalJudgeModeSchema>;
export const evalRunStatusSchema = E('running,succeeded,failed,cancelled');
export type EvalRunStatus = Inf<typeof evalRunStatusSchema>;
export const evalToolNamesSchema = arr(ne.max(200)).max(50);
export const evalCaseFieldsSchema = T(
  'name:tne:128,prompt:ne:20000,expectation:d:5000,judgeMode:e=contains:contains|llm',
  {
    expectedTools: evalToolNamesSchema.optional(),
    forbiddenTools: evalToolNamesSchema.optional(),
  },
);
export const evalDatasetSchema = T('format:l:agentport/eval@1,exportedAt:iso', {
  cases: arr(evalCaseFieldsSchema).max(500),
});
export type EvalDataset = Inf<typeof evalDatasetSchema>;
export const evalDatasetImportResultSchema = T('imported:ni,skipped:ni,warnings:sa');
export type EvalDatasetImportResult = Inf<typeof evalDatasetImportResultSchema>;
const evalRunSchema = T(
  'id,agentId,agentVersion:nno,total:n,passed:n,error:sn,createdAt,finishedAt:sn,status:e:running|succeeded|failed|cancelled',
  {
    resourceVersions: Z.agentResourceVersionsSchema.nullable().optional(),
  },
);
export type EvalRun = Inf<typeof evalRunSchema>;
export const evalRunPageSchema = cursorPageSchema(evalRunSchema);
export const evalRunListQuerySchema = pageQuerySchema.extend({ agentId: ne.optional() });
const evalResultSchema = T('caseId:sn,name,prompt,expectation,passed:b,output,judgeReason:sn,runId:sn');
export const evalRunExportSchema = T('format:l:agentport/eval-run@1,exportedAt:iso,configurationPinned:lb:false', {
  evalRun: evalRunSchema,
  results: arr(evalResultSchema).max(500),
});
export type EvalRunExport = Inf<typeof evalRunExportSchema>;
export const evalComparisonSchema = obj({
  baseRun: evalRunSchema,
  headRun: evalRunSchema,
  rows: arr(
    T('key,status:e:improved|regressed|unchanged|changed_inputs|base_only|head_only|unverified', {
      base: evalResultSchema.nullable(),
      head: evalResultSchema.nullable(),
    }),
  ),
});
export type EvalComparison = Inf<typeof evalComparisonSchema>;
export const evalRunDetailSchema = obj({ evalRun: evalRunSchema, results: arr(evalResultSchema) });

export const runFeedbackDecisionSchema = E('accepted,rejected');
export type RunFeedbackDecision = Inf<typeof runFeedbackDecisionSchema>;
export const runFeedbackSchema = T(
  'id,conversationId,runId,messageId:sn,outputSha256:sn,comment,reason,evalCaseId:sn,createdBy,createdAt:iso,decision:e:accepted|rejected,rating:in:1..5',
  { outputPath: outputPathSchema.nullable() },
);
export const runFeedbackListSchema = obj({ items: arr(runFeedbackSchema) });
const fbText = (label: string) =>
  z
    .string({ error: `${label}必须是文本` })
    .trim()
    .max(2000, `${label}不能超过 2000 个字符`)
    .optional()
    .default('');
export const submitRunFeedbackSchema = TS('decision:e:accepted|rejected', {
  rating: z
    .number({ error: '评分必须是数字' })
    .int('评分必须是整数')
    .min(1, '评分须在 1 到 5 之间')
    .max(5, '评分须在 1 到 5 之间')
    .nullable()
    .optional(),
  comment: fbText('评价'),
  reason: fbText('拒绝原因'),
  messageId: z
    .string({ error: '消息 ID 必须是文本' })
    .min(1, '消息 ID 不能为空')
    .max(200, '消息 ID 不能超过 200 个字符')
    .nullable()
    .optional(),
  outputPath: outputPathSchema.nullable().optional(),
})
  .refine((v) => v.decision !== 'rejected' || v.reason.length > 0, {
    message: '拒绝成果时必须填写原因',
    path: ['reason'],
  })
  .refine((v) => !(v.messageId != null && v.outputPath != null), {
    message: '消息锚点与成果路径不能同时指定',
    path: ['outputPath'],
  });

export const SCHEDULE_TRIGGERS_QUEUE = 'schedule-triggers';
export const scheduleTriggerJobSchema = T('scheduleId:ne,runId:so,conversationId:so,messageId:so,triggerAt:io');
export type ScheduleTriggerJob = Inf<typeof scheduleTriggerJobSchema>;
export const scheduleTriggerArgs = (scheduleId: string, cron: string, timezone: string) =>
  [
    scheduleId,
    { pattern: cron, tz: timezone },
    {
      name: 'trigger' as const,
      data: { scheduleId },
      opts: { attempts: 3, backoff: { type: 'exponential' as const, delay: 5_000 }, ...DEFAULT_JOB_RETENTION },
    },
  ] as const;
export function describeScheduleCron(cron: string): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return '自定义计划';
  const [min = '', hour = '', day = '', month = '', weekday = ''] = parts;
  if (month !== '*') return '自定义计划';
  if (hour === '*' && day === '*' && weekday === '*') {
    const iv = /^\*\/([1-9]\d*)$/.exec(min);
    if (iv && Number(iv[1]) <= 59) return `每 ${Number(iv[1])} 分钟`;
    if (/^\d+$/.test(min) && Number(min) <= 59) return `每小时第 ${Number(min)} 分`;
  }
  if (!/^\d+$/.test(min) || Number(min) > 59 || !/^\d+$/.test(hour) || Number(hour) > 23) return '自定义计划';
  const time = `${String(Number(hour)).padStart(2, '0')}:${String(Number(min)).padStart(2, '0')}`;
  if (day === '*' && weekday === '*') return `每天 ${time}`;
  if (day === '*' && /^[0-7](,[0-7])*$/.test(weekday)) {
    const names = '周日,周一,周二,周三,周四,周五,周六'.split(',');
    return `每${weekday
      .split(',')
      .map((v) => names[Number(v) % 7])
      .join('、')} ${time}`;
  }
  return weekday === '*' && /^\d+$/.test(day) && Number(day) >= 1 && Number(day) <= 31
    ? `每月 ${Number(day)} 日 ${time}`
    : '自定义计划';
}

export const SANDBOX_PROBES_QUEUE = 'sandbox-probes';
export const SANDBOX_PROBE_CONNECT_TIMEOUT_MS = 5_000;
export const SANDBOX_PROBE_STARTUP_TIMEOUT_MS = 10_000;
export const SANDBOX_PROBE_WAIT_TIMEOUT_MS =
  SANDBOX_PROBE_STARTUP_TIMEOUT_MS + SANDBOX_PROBE_CONNECT_TIMEOUT_MS * 2 + 5_000;
export const SANDBOX_PROBE_STDERR_MAX_BYTES = 8 * 1024;
export const sandboxProbeJobSchema = T('serverId:ne,runtimeEnvironmentId:neno');
export type SandboxProbeJob = Inf<typeof sandboxProbeJobSchema>;
export const sandboxProbeTaskSchema = T('kind:l:stdio,command:ne,args:sa0,env:sr0');
export const sandboxProbeOutputSchema = serverTestResultSchema.pick({
  ok: true,
  serverInfo: true,
  tools: true,
  error: true,
});
export function limitToolCatalog(tools: readonly Z.McpToolSummary[]): Z.McpToolSummary[] {
  const catalog = tools.map((t) =>
    Object.fromEntries(
      Object.entries({
        name: t.name,
        title: t.title,
        description: t.description,
        inputSchema: t.inputSchema,
        outputSchema: t.outputSchema,
      }).filter(([, v]) => v !== undefined),
    ),
  ) as Z.McpToolSummary[];
  if (catalog.length > 1000) throw new Error(`工具目录过大（${catalog.length} 个工具，上限 1000），已拒绝返回`);
  if (Z.utf8Bytes(JSON.stringify(catalog)) > 1_048_576) throw new Error('工具目录超过 1048576 字节上限，已拒绝返回');
  return catalog;
}

export const SUPERVISOR_CANCEL_GRACE_MS = 5_000;
export const APPROVAL_RUN_ID_HEADER = 'x-agentport-run-id';
export const supervisorInputSchema = du('type', [
  T('type:l:start,runId:ne,env:sr', { task: sandboxTaskSchema }),
  T('type:l:input,runId:ne', { command: sandboxInputCommandSchema }),
  T('type:l:cancel,runId:ne'),
]);
export type SupervisorInput = Inf<typeof supervisorInputSchema>;
export type SupervisorInputFrame = z.input<typeof supervisorInputSchema>;
export const supervisorOutputSchema = du('type', [
  T('type:l:ready'),
  T('type:l:started,runId:ne'),
  T('type:l:event,runId:ne', { event: chatEventSchema }),
  T('type:l:stderr,runId:ne,text'),
  T('type:l:settled,runId:ne,code:in,signal:sn,stopped:b,error:so'),
  T('type:l:rejected,runId,code:e:BUSY|NOT_ACTIVE|INVALID_COMMAND|SPAWN_FAILED,message'),
]);
export type SupervisorOutput = Inf<typeof supervisorOutputSchema>;
export const runnerOutputSchema = z.union([chatEventSchema, T('type:l:turn_idle,sessionId:so')]);
const runnerNextTurnSchema = T('type:l:next_turn,runId:ne,prompt:s,userMessageUuid:uuid', {
  dynamicMcpServers: dynamicMcpServersSchema.optional(),
});
export type RunnerNextTurn = Inf<typeof runnerNextTurnSchema>;
export const runnerCommandSchema = z.union([sandboxInputCommandSchema, runnerNextTurnSchema]);
export type RunnerCommand = Inf<typeof runnerCommandSchema>;
export const SESSION_CLEANUP_REQUEST_CHANNEL = 'session-cleanup:requests';
export const SESSION_CLEANUP_TIMEOUT_MS = 10_000;
export const sessionCleanupAckChannel = (requestId: string): string => `session-cleanup:ack:${requestId}`;
const sessionCleanupTargetSchema = T('conversationId:ne,sandboxIds:nea');
export type SessionCleanupTarget = Inf<typeof sessionCleanupTargetSchema>;
export const sessionCleanupRequestSchema = T('requestId:ne,deadline:pi', {
  targets: arr(sessionCleanupTargetSchema).min(1),
});
export type SessionCleanupRequest = Inf<typeof sessionCleanupRequestSchema>;
export const sessionCleanupAckSchema = du('ok', [T('ok:lb:true,requestId:ne'), T('ok:lb:false,requestId:ne,error')]);
export type SessionCleanupAck = Inf<typeof sessionCleanupAckSchema>;
export type ExecutionSettlement =
  { state: 'stopped'; code: number | null; signal: string | null } | { state: 'unconfirmed'; error: string };

const personalSessionSchema = T('id,createdAt:iso,updatedAt:iso,expiresAt:iso,ipAddress:sn,userAgent:sn,current:b');
export type PersonalSession = Inf<typeof personalSessionSchema>;
export const personalSessionListSchema = obj({ items: arr(personalSessionSchema) });
const personalOutputShareSchema = outputShareSchema.extend({ conversationId: s, conversationTitle: s, agentId: s });
export type PersonalOutputShare = Inf<typeof personalOutputShareSchema>;
export const personalOutputShareListSchema = cursorPageSchema(personalOutputShareSchema);
export const personalUsageSummarySchema = T(
  'days:i:1..90,since:iso,until:iso,runCount:ni,succeeded:ni,failed:ni,cancelled:ni,timeout:ni,queued:ni,running:ni,inputTokens:ni,outputTokens:ni,costUsd:sn,costRecordedRuns:ni,costMissingRuns:ni',
);
const personalRunSchema = runListItemSchema.extend({ trigger: runTriggerSchema, createdAt: iso, conversationId: sn });
export type PersonalRun = Inf<typeof personalRunSchema>;
export const personalRunListSchema = cursorPageSchema(personalRunSchema);
export const personalShareListQuerySchema = pageQuerySchema.strict();
const personalRunFilter = T('days:ci:1..90=30,agentId:neo', {
  status: runStatusSchema.optional(),
  trigger: runTriggerSchema.optional(),
});
export const personalUsageQuerySchema = TS('days:ci:1..90=30');
export const personalRunListQuerySchema = pageQuerySchema.extend(personalRunFilter.shape).strict();
export type PersonalRunListQuery = Inf<typeof personalRunListQuerySchema>;
export const personalRunExportQuerySchema = personalRunFilter.strict();
export type PersonalRunExportQuery = Inf<typeof personalRunExportQuerySchema>;
export const personalRunExportSchema = T('format:l:agentport/personal-usage@1,exportedAt:iso,truncated:b', {
  items: arr(personalRunSchema),
});
export const personalOutputListQuerySchema = TS('q:tneo:128', { limit: pageQuerySchema.shape.limit });
const personalOutputItemSchema = T(
  'conversationId,conversationTitle,agentId,agentName,runId,path,size:n,mimeType,createdAt',
);
export type PersonalOutputItem = Inf<typeof personalOutputItemSchema>;
export const personalOutputListSchema = T('truncated:b', { items: arr(personalOutputItemSchema) });
export type PersonalOutputList = Inf<typeof personalOutputListSchema>;
