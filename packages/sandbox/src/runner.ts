import { join } from 'node:path';

import * as S from '@agentport/shared';
import * as SDK from '@anthropic-ai/claude-agent-sdk';

import { type CostBaseline, findTranscript, readCostBaseline, tokenUsage, ZERO_BASELINE } from './cost-baseline.js';
import { capMarked, capUtf8, RUNNER_OUTPUT_MAX_BYTES, serializeChatEventLines } from './framing.js';
import { buildSandboxHooks } from './hooks.js';
import { pumpNdjson, writeJson } from './ndjson.js';

const defaultLog = (msg: string) => void process.stderr.write(`[runner] ${msg}\n`);
const scope = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, '_');
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const inTokens = (u: {
  input_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}) => u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);

// UserPromptExpansion 仅拦截 slash_command/mcp_prompt，不拦截 @path 文件展开。
// 含 @ 或前导 / 的输入保留 client_composed: true，防止 @path 绕过 PreToolUse 文件边界直接读 .mcp.json 等文件；
// 其余纯人类输入省略 client_composed 以恢复首轮 turn-start 上下文注入，并统一显式标记 origin: { kind: 'human' }。
const needsVerbatimPrompt = (content: string) => content.includes('@') || /^\s*\//.test(content);
const userMsg = (content: string, uuid: string, priority?: 'now'): SDK.SDKUserMessage => ({
  type: 'user',
  message: { role: 'user', content },
  parent_tool_use_id: null,
  uuid: uuid as NonNullable<SDK.SDKUserMessage['uuid']>,
  origin: { kind: 'human' },
  ...(needsVerbatimPrompt(content) ? { client_composed: true as const } : {}),
  ...(priority ? { priority } : {}),
});

const toolResultText = (c: unknown): string =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c
          .flatMap((b) => (isRec(b) && b.type === 'text' && typeof b.text === 'string' && b.text ? [b.text] : []))
          .join('\n')
      : '';

type ResolvedSession = { error: string } | { resume?: string; fork?: { sessionId: string }; baseline?: CostBaseline };

export type RunnerSdkAdapter = {
  query: typeof SDK.query;
  forkSession: typeof SDK.forkSession;
};

export interface RunnerSessionOptions {
  task: S.SandboxTask;
  env?: Record<string, string>;
  onEvent: (event: S.ChatEvent) => void;
  onTurnIdle: (sessionId?: string) => void;
  onLog?: (msg: string) => void;
  signal?: AbortSignal;
  sdk?: RunnerSdkAdapter;
}

export interface RunnerSessionHandle {
  sendCommand(cmd: S.RunnerCommand): void;
  closeInput(): void;
  abort(): void;
  readonly done: Promise<void>;
}

async function resolveSession(
  task: S.SandboxTask,
  env: Record<string, string> | undefined,
  log: (msg: string) => void,
  forkSessionFn: typeof SDK.forkSession,
): Promise<ResolvedSession> {
  const sid = task.resumeSessionId;
  if (!sid) return {};
  const projectsDir = join(
    env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? S.CONFIG_CONTAINER_DIR,
    'projects',
  );
  const transcriptPath = await findTranscript(projectsDir, sid);
  if (!transcriptPath) return { error: `SDK session ${sid} is missing from the mounted transcript directory` };
  if (!task.forkFromMessageUuid) return { resume: sid, baseline: await readCostBaseline(transcriptPath, sid) };
  try {
    const f = await forkSessionFn(sid, { upToMessageId: task.forkFromMessageUuid, dir: S.WORKSPACE_CONTAINER_DIR });
    log(`forked ${sid} -> ${f.sessionId}`);
    const forkedPath = await findTranscript(projectsDir, f.sessionId);
    const baseline = forkedPath ? await readCostBaseline(forkedPath, f.sessionId) : ZERO_BASELINE;
    return { resume: f.sessionId, fork: { sessionId: f.sessionId }, baseline };
  } catch (err) {
    return { error: `session fork failed: ${S.errorText(err)}` };
  }
}

function buildSdkToolConfig(task: S.SandboxTask) {
  const [W, M, SM] = [S.WORKSPACE_CONTAINER_DIR, S.MEMORY_CONTAINER_DIR, S.SUBAGENT_MEMORY_CONTAINER_DIR];
  const permissionMode = task.permissionMode ?? 'dontAsk';
  const memWrite = S.memoryWritable(task.memoryPolicy);
  const pluginServers = task.plugins.flatMap((p) =>
    p.mcpServers.map((s) => `plugin_${scope(p.runtimeName)}_${scope(s)}`),
  );
  const pluginSkills = task.plugins.flatMap((p) => p.skills.map((s) => `${p.runtimeName}:${s}`));
  const allowAgents = task.allowSubAgents || task.plugins.some((p) => p.hasAgents);
  const readRule = (p: string) => `Read(/${p}/**)`;
  const editRule = (p: string) => `Edit(/${p}/**)`;
  const allowedTools = [
    'Bash',
    readRule(M),
    readRule(`${W}/.claude/skills/*/references`),
    ...(task.plugins.length ? [readRule(`${W}/.claude/plugins/*/skills/*`)] : []),
    ...(memWrite ? [editRule(M)] : []),
    ...(task.subAgents.length ? [readRule(SM), ...(memWrite ? [editRule(SM)] : [])] : []),
    readRule(S.OUTPUTS_CONTAINER_DIR),
    editRule(S.OUTPUTS_CONTAINER_DIR),
    readRule(S.INPUTS_CONTAINER_DIR),
    ...[...task.mcpServers, ...pluginServers].map((n) => `mcp__${n}__*`),
    ...task.extraAllowedTools.filter((r) => !/^(Read|Write|Edit)(\(|$)/.test(r)),
    ...(allowAgents ? ['Agent'] : []),
    ...(task.hasWorkflows ? ['Workflow'] : []),
  ];
  const hasSkills =
    task.skills.length > 0 || pluginSkills.length > 0 || task.subAgents.some((s) => s.skills.length > 0);
  const tools = S.sandboxBuiltinToolsFor({
    allowedTools: task.extraAllowedTools,
    allowSubAgents: allowAgents,
    allowAskUser: permissionMode !== 'dontAsk',
    hasSkills,
    hasWorkflows: task.hasWorkflows,
  });
  return {
    permissionMode,
    memWrite,
    pluginServers,
    pluginSkills,
    allowedTools,
    tools,
    disallowedTools: [...new Set(task.extraDisallowedTools)],
  };
}

export function startRunnerSession(opts: RunnerSessionOptions): RunnerSessionHandle {
  const { task, env } = opts;
  const log = opts.onLog ?? defaultLog;
  const logTruncated = (bytes: number, max: number) => log(`truncated a ${bytes} byte field to ${max} bytes`);
  const channelRun = task.tokenAccounting === 'channel';
  const maxBytes = Math.min(task.maxFieldBytes ?? S.DEFAULT_SANDBOX_MAX_FIELD_BYTES, RUNNER_OUTPUT_MAX_BYTES);
  const toolConfig = buildSdkToolConfig(task);

  const ac = new AbortController();
  const onExternalAbort = () => ac.abort();
  if (opts.signal?.aborted) ac.abort();
  else opts.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const persistent = task.persistentKey !== undefined;
  const expectDynamicMcp = task.dynamicMcpServers !== undefined && Object.keys(task.dynamicMcpServers).length > 0;
  let currentDynamicMcpServers: S.DynamicMcpServers | undefined = task.dynamicMcpServers;

  let idleWaiting = false;
  let settingUpTurn = false;
  let hasNextTurn = false;
  let emittedTerminal = false;
  let qClosed = false;
  let stopped = false;
  let finalCancelled = false;
  let queuedInstructions: SDK.SDKUserMessage[] = [];
  let processStartCostUsd = 0;
  let prevTotalCostUsd = 0;
  let prevModelInputTokens = 0;
  let prevModelOutputTokens = 0;
  let prevModelCacheReadTokens = 0;
  let prevModelCacheCreationTokens = 0;
  let initSessionId: string | undefined;
  let qWake: (() => void) | undefined;
  let activeQuery: ReturnType<typeof SDK.query> | undefined;
  let finalResult: SDK.SDKResultMessage | undefined;

  const assistantUsage = new Map<string, { inputTokens: number; outputTokens: number }>();
  const textBlockIndices = new Map<string, number[]>();
  const todoIds = new Set<string>();
  const msgIdByUuid = new Map<string, string>();
  const toolIdsByUuid = new Map<string, string[]>();
  const supersededUuids = new Set<string>();
  const supersededToolIds = new Set<string>();
  const emittedAssistantUuids = new Set<string>();
  const emittedToolIds = new Set<string>();
  const queue: SDK.SDKUserMessage[] = [userMsg(task.prompt, task.userMessageUuid)];

  const emit = (event: S.ChatEvent) => {
    if (event.type === 'run_finished') emittedTerminal = true;
    opts.onEvent(event);
  };
  const warn = (logMsg: string, message: string) => {
    log(logMsg);
    emit({ type: 'run_warning', message: capMarked(message, maxBytes, logTruncated) });
  };
  const failRun = (kind: S.WireFailureKind, error: string) => {
    if (emittedTerminal) return;
    const bounded = capMarked(error, maxBytes, logTruncated);
    log(`run failed (${kind}): ${bounded}`);
    emit({
      type: 'run_finished',
      status: kind === 'cancelled' ? 'cancelled' : 'failed',
      error: bounded,
      failureKind: kind,
      ...(initSessionId ? { sessionId: initSessionId } : {}),
      ...(channelRun ? tokenUsage(Object.fromEntries(assistantUsage)) : {}),
    });
  };
  const wakeQueue = () => {
    qWake?.();
    qWake = undefined;
  };
  const closeQueue = () => {
    if (qClosed) return;
    qClosed = true;
    wakeQueue();
  };

  type Pending = {
    raw: unknown;
    questions: S.NativeQuestion[];
    resolve: (r: SDK.PermissionResult) => void;
    signal: AbortSignal;
    onAbort: () => void;
  };
  const pending = new Map<string, Pending>();
  const denyRes = (message: string): SDK.PermissionResult => ({ behavior: 'deny', message });
  const settleQ = (id: string, result: SDK.PermissionResult, closed: boolean) => {
    const e = pending.get(id);
    if (!e) return;
    pending.delete(id);
    e.signal.removeEventListener('abort', e.onAbort);
    if (closed) emit({ type: 'question_closed', requestId: id });
    e.resolve(result);
  };
  const closeQ = () => {
    if (stopped) return;
    stopped = true;
    for (const id of pending.keys()) settleQ(id, denyRes('运行已结束，问题已关闭。'), true);
  };
  ac.signal.addEventListener('abort', () => {
    closeQ();
    closeQueue();
  });

  const pTag = (id: string | null) => (id ? { parentToolUseId: id } : {});

  const emitTurnFinished = (result: SDK.SDKResultMessage, cancelled: boolean) => {
    if (emittedTerminal) return;
    const {
      inputTokens: mi,
      outputTokens: mo,
      cacheReadTokens: mcr,
      cacheCreationTokens: mcc,
    } = tokenUsage(result.modelUsage);
    const snap = channelRun ? tokenUsage(Object.fromEntries(assistantUsage)) : undefined;
    const usage = snap
      ? {
          inputTokens: Math.max(inTokens(result.usage), snap.inputTokens ?? 0),
          outputTokens: Math.max(result.usage.output_tokens, snap.outputTokens ?? 0),
        }
      : {
          ...(mi !== undefined ? { inputTokens: Math.max(0, mi - prevModelInputTokens) } : {}),
          ...(mo !== undefined ? { outputTokens: Math.max(0, mo - prevModelOutputTokens) } : {}),
        };
    const cacheReadTokens =
      mcr !== undefined
        ? Math.max(0, mcr - prevModelCacheReadTokens)
        : typeof result.usage.cache_read_input_tokens === 'number'
          ? result.usage.cache_read_input_tokens
          : undefined;
    const cacheCreationTokens =
      mcc !== undefined
        ? Math.max(0, mcc - prevModelCacheCreationTokens)
        : typeof result.usage.cache_creation_input_tokens === 'number'
          ? result.usage.cache_creation_input_tokens
          : undefined;
    const costUsd = Math.max(0, result.total_cost_usd - prevTotalCostUsd);
    prevTotalCostUsd = result.total_cost_usd;
    if (mi !== undefined) prevModelInputTokens = mi;
    if (mo !== undefined) prevModelOutputTokens = mo;
    if (mcr !== undefined) prevModelCacheReadTokens = mcr;
    if (mcc !== undefined) prevModelCacheCreationTokens = mcc;

    const ok = !cancelled && result.subtype === 'success' && !result.is_error;
    const terminalReason = result.terminal_reason;
    const startupFailureReason = result.subtype !== 'success' ? result.startup_failure_reason : undefined;
    const ttftMs =
      result.subtype === 'success' && typeof result.ttft_ms === 'number' && Number.isFinite(result.ttft_ms)
        ? result.ttft_ms
        : undefined;
    const durationApiMs =
      typeof result.duration_api_ms === 'number' && Number.isFinite(result.duration_api_ms)
        ? result.duration_api_ms
        : undefined;
    const diagParts = [
      `status=${cancelled ? 'cancelled' : ok ? 'succeeded' : 'failed'}`,
      `subtype=${result.subtype}`,
      `turns=${result.num_turns}`,
      `duration_ms=${result.duration_ms}`,
      `duration_api_ms=${result.duration_api_ms}`,
      ...(ttftMs !== undefined ? [`ttft_ms=${ttftMs}`] : []),
      ...(terminalReason !== undefined ? [`terminal_reason=${terminalReason}`] : []),
      ...(startupFailureReason !== undefined ? [`startup_failure_reason=${startupFailureReason}`] : []),
    ];
    log(`turn finished (${diagParts.join(' ')})`);

    const reasonTags = [
      ...(startupFailureReason !== undefined ? [`startup=${startupFailureReason}`] : []),
      ...(terminalReason !== undefined ? [`terminal=${terminalReason}`] : []),
    ];
    const baseError = result.subtype === 'success' ? result.result : `${result.subtype}: ${result.errors.join('; ')}`;
    const rawError = reasonTags.length ? `${baseError} [${reasonTags.join(', ')}]` : baseError;
    const tail = cancelled
      ? { failureKind: 'cancelled' as const }
      : ok
        ? {}
        : { error: capMarked(rawError, maxBytes, logTruncated), failureKind: 'agent' as const };
    const diag = {
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(durationApiMs !== undefined ? { durationApiMs } : {}),
      ...(terminalReason !== undefined ? { terminalReason } : {}),
      ...(startupFailureReason !== undefined ? { startupFailureReason } : {}),
    };
    emit({
      type: 'run_finished',
      status: cancelled ? 'cancelled' : ok ? 'succeeded' : 'failed',
      costUsd,
      turns: result.num_turns,
      sessionId: result.session_id,
      ...usage,
      ...diag,
      ...tail,
    });
  };

  const resetTurnTracking = () => {
    idleWaiting = false;
    hasNextTurn = true;
    emittedTerminal = false;
    finalResult = undefined;
    finalCancelled = false;
    assistantUsage.clear();
    textBlockIndices.clear();
    todoIds.clear();
    msgIdByUuid.clear();
    toolIdsByUuid.clear();
    supersededUuids.clear();
    supersededToolIds.clear();
    emittedAssistantUuids.clear();
    emittedToolIds.clear();
  };

  const handleNextTurn = (cmd: S.RunnerNextTurn) => {
    if (!persistent || !idleWaiting || settingUpTurn || qClosed) return log('ignored unexpected next_turn command');
    resetTurnTracking();
    if (!expectDynamicMcp) {
      currentDynamicMcpServers = undefined;
      queue.push(userMsg(cmd.prompt, cmd.userMessageUuid));
      return wakeQueue();
    }
    const nextServers = cmd.dynamicMcpServers;
    if (!nextServers || Object.keys(nextServers).length === 0 || !activeQuery) {
      failRun('infra', '常驻运行缺少本轮 MCP 凭证配置，已拒绝复用');
      return closeQueue();
    }
    currentDynamicMcpServers = nextServers;
    settingUpTurn = true;
    queuedInstructions = [];
    const q = activeQuery;
    void (async () => {
      try {
        const res = await q.setMcpServers(nextServers);
        if (ac.signal.aborted || stopped || qClosed) return;
        const errs = Object.entries(res.errors);
        if (errs.length) {
          warn(
            `mcp refresh errors: ${errs.map(([n, m]) => `${n}=${m}`).join(', ')}`,
            `这些 MCP Server 没有连上，本次运行缺少它们的工具：${errs.map(([n]) => n).join('、')}`,
          );
        }
        queue.push(userMsg(cmd.prompt, cmd.userMessageUuid), ...queuedInstructions);
        queuedInstructions = [];
        settingUpTurn = false;
        wakeQueue();
      } catch (err) {
        queuedInstructions = [];
        settingUpTurn = false;
        if (!ac.signal.aborted && !stopped) failRun('infra', `刷新 MCP 连接失败：${S.errorText(err)}`);
        closeQueue();
      }
    })();
  };

  const handleCommand = (cmd: S.RunnerCommand) => {
    if (stopped) return;
    if (cmd.type === 'next_turn') return handleNextTurn(cmd);
    if (cmd.type === 'user_message') {
      if (qClosed || idleWaiting) return log('dropped an instruction: input stream is closed');
      const msg = userMsg(cmd.text, cmd.uuid, 'now');
      if (settingUpTurn) return void queuedInstructions.push(msg);
      queue.push(msg);
      return wakeQueue();
    }
    const entry = pending.get(cmd.requestId);
    if (!entry) return log(`ignored a response for unknown or settled question ${cmd.requestId}`);
    if ('decline' in cmd.response) return settleQ(cmd.requestId, denyRes('用户暂不回答这个问题。'), true);
    const expected = new Set(entry.questions.map((q) => q.question));
    const keys = Object.keys(cmd.response.answers);
    if (keys.length !== expected.size || keys.some((k) => !expected.has(k))) {
      log(`closed question ${cmd.requestId}: answers do not match its questions`);
      return settleQ(cmd.requestId, denyRes('回答与问题不匹配，问题已关闭。'), true);
    }
    const updatedInput = { questions: entry.raw, answers: cmd.response.answers };
    settleQ(cmd.requestId, { behavior: 'allow', updatedInput }, false);
  };

  const denyP = (msg: string) => Promise.resolve(denyRes(msg));
  const canUseTool: SDK.CanUseTool = (toolName, toolInput, opts) => {
    if (toolName !== 'AskUserQuestion')
      return denyP('本次运行只允许通过原生提问向用户澄清；其他工具调用必须先获得授权。');
    if (opts.agentID !== undefined) return denyP('子智能体不能向用户提问。');
    if (stopped) return denyP('运行已结束，问题已关闭。');
    const parsed = S.nativeQuestionInputSchema.safeParse(toolInput);
    if (!parsed.success) return denyP(`无法向用户展示这个问题：${parsed.error.issues[0]?.message ?? '提问参数不合法'}`);
    if (pending.has(opts.requestId)) return denyP('重复的提问请求。');
    return new Promise<SDK.PermissionResult>((resolve) => {
      const onAbort = () => settleQ(opts.requestId, denyRes('运行已取消，问题已关闭。'), true);
      pending.set(opts.requestId, {
        raw: (toolInput as { questions: unknown }).questions,
        questions: parsed.data.questions,
        resolve,
        signal: opts.signal,
        onAbort,
      });
      if (opts.signal.aborted) return onAbort();
      opts.signal.addEventListener('abort', onAbort, { once: true });
      const { requestId, toolUseID: toolUseId } = opts;
      emit({ type: 'question_requested', requestId, toolUseId, questions: parsed.data.questions });
    });
  };

  const handleSystemInit = (msg: Extract<SDK.SDKMessage, { type: 'system'; subtype: 'init' }>): boolean => {
    initSessionId = msg.session_id;
    const failed = msg.mcp_servers?.filter((s) => s.status !== 'connected') ?? [];
    if (failed.length) {
      warn(
        `mcp not connected: ${failed.map((s) => `${s.name}=${s.status}`).join(', ')}`,
        `这些 MCP Server 没有连上，本次运行缺少它们的工具：${failed.map((s) => s.name).join('、')}`,
      );
    }
    const pErrs = msg.plugin_errors ?? [];
    if (pErrs.length) {
      warn(
        `plugin errors: ${pErrs.map((e) => `${e.plugin}:${e.type}`).join(', ')}`,
        `这些插件没有完全加载：${pErrs.map((e) => `${e.plugin}（${e.message}）`).join('、')}`,
      );
    }
    if (task.plugins.length && !task.plugins.some((p) => msg.plugins.some((l) => l.path === p.path))) {
      failRun('infra', '本次运行绑定了插件，但没有任何插件被加载；请检查插件目录挂载');
      return false;
    }
    return true;
  };

  const handleAssistantMsg = (msg: Extract<SDK.SDKMessage, { type: 'assistant' }>) => {
    const key = msg.parent_tool_use_id ?? '';
    if (msg.supersedes?.length) {
      log(`assistant message ${msg.uuid} supersedes ${msg.supersedes.join(', ')}`);
      textBlockIndices.delete(key);
      for (const oldUuid of msg.supersedes) {
        supersededUuids.add(oldUuid);
        const oldMsgId = msgIdByUuid.get(oldUuid);
        if (oldMsgId) assistantUsage.delete(oldMsgId);
        for (const tid of toolIdsByUuid.get(oldUuid) ?? []) {
          todoIds.delete(tid);
          supersededToolIds.add(tid);
        }
      }
    }
    if (supersededUuids.has(msg.uuid) || emittedAssistantUuids.has(msg.uuid)) return;
    emittedAssistantUuids.add(msg.uuid);
    msgIdByUuid.set(msg.uuid, msg.message.id);
    const u = msg.message.usage;
    if (channelRun && msg.error === undefined && u) {
      const prev = assistantUsage.get(msg.message.id);
      assistantUsage.set(msg.message.id, {
        inputTokens: Math.max(prev?.inputTokens ?? 0, inTokens(u)),
        outputTokens: Math.max(prev?.outputTokens ?? 0, u.output_tokens),
      });
    }
    const p = pTag(msg.parent_tool_use_id);
    const textIndices = textBlockIndices.get(key);
    const toolIds: string[] = [];
    for (const [i, b] of msg.message.content.entries()) {
      if (b.type === 'text') {
        const blockIndex = textIndices?.shift() ?? i;
        if (!b.text) continue;
        const { text, truncated } = capUtf8(b.text, maxBytes, logTruncated);
        emit({
          type: 'assistant_text',
          text,
          blockIndex,
          sdkUuid: msg.uuid,
          ...(truncated ? { truncated } : {}),
          ...p,
        });
      } else if (b.type === 'tool_use') {
        if (supersededToolIds.has(b.id) || emittedToolIds.has(b.id)) continue;
        emittedToolIds.add(b.id);
        toolIds.push(b.id);
        if (b.name === 'TodoWrite' && msg.parent_tool_use_id === null) todoIds.add(b.id);
        emit({ type: 'tool_start', toolUseId: b.id, name: b.name, sdkUuid: msg.uuid, ...p });
        emit({
          type: 'tool_input',
          toolUseId: b.id,
          json: capMarked(JSON.stringify(b.input), maxBytes, logTruncated),
          ...p,
        });
      }
    }
    if (textIndices && textIndices.length === 0) textBlockIndices.delete(key);
    if (toolIds.length) toolIdsByUuid.set(msg.uuid, toolIds);
  };

  const handleUserMsg = (msg: Extract<SDK.SDKMessage, { type: 'user' }>) => {
    if (!Array.isArray(msg.message.content)) return;
    if (msg.uuid && supersededUuids.has(msg.uuid)) return;
    const p = pTag(msg.parent_tool_use_id);
    const uid = msg.uuid ? { sdkUuid: msg.uuid } : {};
    for (const b of msg.message.content) {
      if (b.type !== 'tool_result' || supersededToolIds.has(b.tool_use_id)) continue;
      const parsed =
        msg.parent_tool_use_id === null && !b.is_error && todoIds.has(b.tool_use_id) && isRec(msg.tool_use_result)
          ? S.progressTodoSchema.array().safeParse(msg.tool_use_result.newTodos)
          : null;
      let todos: S.ProgressTodo[] | undefined;
      if (parsed?.success) {
        const bytes = Buffer.byteLength(JSON.stringify(parsed.data));
        if (bytes > maxBytes) log(`omitted a ${bytes} byte todo snapshot over the ${maxBytes} byte limit`);
        else todos = parsed.data;
      }
      const content = capMarked(toolResultText(b.content), maxBytes, logTruncated);
      emit({ type: 'tool_result', toolUseId: b.tool_use_id, content, ...uid, ...p, ...(todos ? { todos } : {}) });
    }
  };

  const handleStreamEvent = (msg: Extract<SDK.SDKMessage, { type: 'stream_event' }>) => {
    if (supersededUuids.has(msg.uuid)) return;
    const ev = msg.event;
    const p = pTag(msg.parent_tool_use_id);
    const key = msg.parent_tool_use_id ?? '';
    if (ev.type === 'message_start') {
      textBlockIndices.delete(key);
    } else if (ev.type === 'content_block_start') {
      const kind = ev.content_block.type;
      if (kind === 'text') {
        const list = textBlockIndices.get(key);
        if (list) list.push(ev.index);
        else textBlockIndices.set(key, [ev.index]);
      }
      if (kind === 'text' || kind === 'tool_use') {
        emit({ type: 'assistant_block_start', blockIndex: ev.index, kind, sdkUuid: msg.uuid, ...p });
      }
    } else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
      emit({ type: 'text_delta', text: ev.delta.text, blockIndex: ev.index, sdkUuid: msg.uuid, ...p });
    } else if (ev.type === 'content_block_stop') {
      emit({ type: 'assistant_block_stop', blockIndex: ev.index, ...p });
    }
  };

  const handleResultMsg = (msg: Extract<SDK.SDKMessage, { type: 'result' }>) => {
    if (msg.session_id) initSessionId = msg.session_id;
    const cancelled = ac.signal.aborted;
    if (!cancelled && queue.length > 0) {
      finalResult = msg;
      finalCancelled = false;
      return;
    }
    const ok = !cancelled && msg.subtype === 'success' && !msg.is_error;
    // maxBudgetUsd counts only spend since this query() started (excludes restored transcript cost).
    // Recycle when cumulative process spend reaches 80% or remaining headroom cannot cover another turn of the same cost.
    const spend = Math.max(0, msg.total_cost_usd - processStartCostUsd);
    const turnCost = Math.max(0, msg.total_cost_usd - prevTotalCostUsd);
    if (
      persistent &&
      ok &&
      !stopped &&
      !qClosed &&
      spend < task.maxBudgetUsd * 0.8 &&
      task.maxBudgetUsd - spend > turnCost
    ) {
      emitTurnFinished(msg, false);
      currentDynamicMcpServers = undefined;
      finalResult = undefined;
      idleWaiting = true;
      opts.onTurnIdle(msg.session_id);
      return;
    }
    finalResult = msg;
    finalCancelled = cancelled;
    closeQueue();
  };

  const handleMsg = (msg: SDK.SDKMessage): boolean => {
    if (emittedTerminal) return true;
    if (msg.type === 'system' && msg.subtype === 'init') return handleSystemInit(msg);
    if (msg.type === 'assistant') handleAssistantMsg(msg);
    else if (msg.type === 'user') handleUserMsg(msg);
    else if (msg.type === 'stream_event') handleStreamEvent(msg);
    else if (msg.type === 'result') handleResultMsg(msg);
    return true;
  };

  const queryFn = opts.sdk?.query ?? SDK.query;
  const forkSessionFn = opts.sdk?.forkSession ?? SDK.forkSession;
  const done = (async () => {
    try {
      const session = await resolveSession(task, env, log, forkSessionFn);
      if ('error' in session) return failRun('infra', session.error);
      if (session.baseline) {
        processStartCostUsd = prevTotalCostUsd = session.baseline.costUsd;
        prevModelInputTokens = session.baseline.inputTokens;
        prevModelOutputTokens = session.baseline.outputTokens;
        prevModelCacheReadTokens = session.baseline.cacheReadTokens;
        prevModelCacheCreationTokens = session.baseline.cacheCreationTokens;
      }
      if (session.fork) emit({ type: 'session_forked', sessionId: session.fork.sessionId });
      log(`starting query (model=${task.model})`);
      async function* userPrompt(): AsyncGenerator<SDK.SDKUserMessage> {
        while (queue.length || !qClosed) {
          if (!queue.length) {
            await new Promise<void>((r) => {
              qWake = r;
            });
          }
          const next = queue.shift();
          if (next) yield next;
        }
      }
      const pluginsOpt = task.plugins.length
        ? {
            plugins: task.plugins.map((p) => ({ type: 'local' as const, path: p.path })),
            pluginDelivery: 'initialize' as const,
          }
        : {};
      const dynamicMcpOpt =
        expectDynamicMcp && task.dynamicMcpServers
          ? {
              mcpServers: task.dynamicMcpServers,
              mcpServersDelivery: 'initialize' as const,
            }
          : {};
      activeQuery = queryFn({
        prompt: userPrompt(),
        options: {
          cwd: S.WORKSPACE_CONTAINER_DIR,
          settingSources: ['project'],
          settings: {
            enableAllProjectMcpServers: !expectDynamicMcp,
            autoMemoryEnabled: toolConfig.memWrite,
            ...(toolConfig.memWrite ? { autoMemoryDirectory: S.MEMORY_CONTAINER_DIR } : {}),
          },
          settingsDelivery: 'initialize',
          env: { ...process.env, ...env, ...S.SANDBOX_RUNTIME_ENV },
          forwardSubagentText: true,
          permissionMode: toolConfig.permissionMode,
          ...(toolConfig.permissionMode === 'dontAsk' ? {} : { canUseTool }),
          tools: toolConfig.tools,
          allowedTools: toolConfig.allowedTools,
          ...(toolConfig.disallowedTools.length ? { disallowedTools: toolConfig.disallowedTools } : {}),
          hooks: buildSandboxHooks(
            task,
            toolConfig.pluginServers,
            toolConfig.pluginSkills,
            toolConfig.memWrite,
            ac.signal,
            log,
            () => currentDynamicMcpServers,
          ),
          skills: [...task.skills, ...toolConfig.pluginSkills],
          ...pluginsOpt,
          ...dynamicMcpOpt,
          includePartialMessages: true,
          maxTurns: task.maxTurns,
          maxBudgetUsd: task.maxBudgetUsd,
          ...(task.effort ? { effort: task.effort } : {}),
          abortController: ac,
          model: task.model,
          ...(session.resume ? { resume: session.resume } : {}),
        },
      });
      for await (const msg of activeQuery) if (!handleMsg(msg)) break;

      if (finalResult && !emittedTerminal) emitTurnFinished(finalResult, finalCancelled);
      else if (!emittedTerminal) {
        if (ac.signal.aborted) failRun('cancelled', '运行已取消');
        else if (hasNextTurn) failRun('infra', '常驻查询在返回本轮结果前已结束');
      }
    } catch (err) {
      const message = S.errorText(err);
      log(`query failed: ${message}`);
      failRun(ac.signal.aborted ? 'cancelled' : 'agent', message);
    } finally {
      closeQueue();
      closeQ();
      activeQuery?.close();
      opts.signal?.removeEventListener('abort', onExternalAbort);
    }
    log('query finished');
  })();
  return {
    sendCommand: handleCommand,
    closeInput: () => {
      closeQueue();
      closeQ();
    },
    abort: () => ac.abort(),
    done,
  };
}

export async function runRunner(): Promise<void> {
  process.stdin.unref?.();
  let onCmd: ((line: string) => void) | undefined;
  let gotFirst = false;
  const early: string[] = [];
  const firstP = Promise.withResolvers<string | null>();
  const stdin = pumpNdjson(Bun.stdin.stream(), {
    onLine: (line) => {
      if (!gotFirst) {
        gotFirst = true;
        firstP.resolve(line);
      } else if (onCmd) {
        onCmd(line);
      } else {
        early.push(line);
      }
    },
    onError: (err) => defaultLog(`stdin stream error: ${S.errorText(err)}`),
  });
  void stdin.done.then(() => firstP.resolve(null));
  const first = await firstP.promise;
  if (first === null) throw new Error('stdin closed before task JSON arrived');
  const task = S.sandboxTaskSchema.parse(JSON.parse(first));
  const ac = new AbortController();
  const onSigterm = () => ac.abort();
  process.once('SIGTERM', onSigterm);
  const session = startRunnerSession({
    task,
    signal: ac.signal,
    onLog: defaultLog,
    onEvent: (event) => {
      for (const line of serializeChatEventLines(event, RUNNER_OUTPUT_MAX_BYTES, defaultLog)) {
        process.stdout.write(`${line}\n`);
      }
    },
    onTurnIdle: (sessionId) => {
      const idleLine = JSON.stringify(sessionId ? { type: 'turn_idle', sessionId } : { type: 'turn_idle' });
      if (Buffer.byteLength(idleLine, 'utf8') <= RUNNER_OUTPUT_MAX_BYTES) {
        process.stdout.write(`${idleLine}\n`);
      } else {
        defaultLog(`turn_idle payload exceeded ${RUNNER_OUTPUT_MAX_BYTES} bytes; omitting sessionId`);
        writeJson({ type: 'turn_idle' });
      }
    },
  });
  onCmd = (line) => {
    const cmd = S.parseJsonAs(line, S.runnerCommandSchema);
    if (!cmd) return defaultLog('ignored a malformed stdin command');
    session.sendCommand(cmd);
  };
  for (const line of early.splice(0)) onCmd(line);
  void stdin.done.then(() => session.closeInput());
  try {
    await session.done;
  } finally {
    stdin.stop();
    process.off('SIGTERM', onSigterm);
  }
}

if (import.meta.main) await runRunner();
