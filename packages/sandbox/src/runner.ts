import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import * as S from '@agentport/shared';
import {
  type CanUseTool,
  forkSession,
  type PermissionResult,
  query,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';

import * as H from './hooks.js';
import { isEntry, openStdinLines } from './ndjson.js';

const log = (msg: string) => void process.stderr.write(`[runner] ${msg}\n`);
const scope = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, '_');
const inTokens = (u: {
  input_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}) => u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);

const cap = (value: string, max: number) => {
  const bytes = Buffer.byteLength(value);
  if (bytes <= max) return { text: value, truncated: false };
  log(`truncated a ${bytes} byte field to ${max} bytes`);
  return {
    text: Buffer.from(value)
      .subarray(0, max)
      .toString('utf8')
      .replace(/\uFFFD$/, ''),
    truncated: true,
  };
};
const capMarked = (v: string, max: number) => {
  const r = cap(v, max);
  return r.truncated ? `${r.text}\n…[truncated]` : r.text;
};

function tokenUsage(usage: Record<string, { inputTokens?: number; outputTokens?: number }> | undefined) {
  if (!usage) return {};
  let [inputTokens, outputTokens, seen] = [0, 0, false];
  for (const u of Object.values(usage)) {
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

const toolResultText = (c: unknown): string => {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  const isText = (b: unknown): b is { type: 'text'; text: string } =>
    typeof b === 'object' &&
    b !== null &&
    'type' in b &&
    b.type === 'text' &&
    'text' in b &&
    typeof b.text === 'string';
  return c
    .filter(isText)
    .map((b) => b.text)
    .filter(Boolean)
    .join('\n');
};

type CostBaseline = { costUsd: number; inputTokens: number; outputTokens: number };
const ZERO_BASELINE: CostBaseline = { costUsd: 0, inputTokens: 0, outputTokens: 0 };

async function findTranscriptPath(projectsDir: string, sessionId: string): Promise<string | null> {
  const dirs = await readdir(projectsDir).catch(() => []);
  const hits = await Promise.all(
    dirs.map(async (d) => {
      const file = join(projectsDir, d, `${sessionId}.jsonl`);
      const st = await stat(file).catch(() => null);
      return st?.isFile() ? file : null;
    }),
  );
  return hits.find((p): p is string => p !== null) ?? null;
}

async function readTranscriptCostBaseline(transcriptPath: string, sessionId: string): Promise<CostBaseline> {
  const text = await readFile(transcriptPath, 'utf8').catch(() => '');
  let baseline = ZERO_BASELINE;
  for (const line of text.split('\n')) {
    if (!line.includes('"cost-state"')) continue;
    try {
      const row = JSON.parse(line) as {
        type?: unknown;
        sessionId?: unknown;
        totalCostUSD?: unknown;
        modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number }>;
      };
      if (row.type !== 'cost-state' || row.sessionId !== sessionId) continue;
      const tok = tokenUsage(row.modelUsage);
      baseline = {
        costUsd:
          typeof row.totalCostUSD === 'number' && Number.isFinite(row.totalCostUSD) && row.totalCostUSD >= 0
            ? row.totalCostUSD
            : 0,
        inputTokens: tok.inputTokens ?? 0,
        outputTokens: tok.outputTokens ?? 0,
      };
    } catch {}
  }
  return baseline;
}

async function resolveSession(task: S.SandboxTask) {
  const sid = task.resumeSessionId;
  if (!sid) return {};
  const projectsDir = join(process.env.CLAUDE_CONFIG_DIR ?? S.CONFIG_CONTAINER_DIR, 'projects');
  const transcriptPath = await findTranscriptPath(projectsDir, sid);
  if (!transcriptPath) return { error: `SDK session ${sid} is missing from the mounted transcript directory` };
  if (!task.forkFromMessageUuid) {
    return { resume: sid, baseline: await readTranscriptCostBaseline(transcriptPath, sid) };
  }
  try {
    const f = await forkSession(sid, {
      upToMessageId: task.forkFromMessageUuid,
      dir: S.WORKSPACE_CONTAINER_DIR,
    });
    log(`forked ${sid} -> ${f.sessionId}`);
    const forkedPath = await findTranscriptPath(projectsDir, f.sessionId);
    const baseline = forkedPath ? await readTranscriptCostBaseline(forkedPath, f.sessionId) : ZERO_BASELINE;
    return { resume: f.sessionId, fork: { sessionId: f.sessionId }, baseline };
  } catch (err) {
    return { error: `session fork failed: ${S.errorText(err)}` };
  }
}

export async function runRunner(): Promise<void> {
  const stdin = openStdinLines();
  const first = await stdin.next();
  if (first === null) throw new Error('stdin closed before task JSON arrived');
  const task = S.sandboxTaskSchema.parse(JSON.parse(first));

  const [W, M, SM] = [S.WORKSPACE_CONTAINER_DIR, S.MEMORY_CONTAINER_DIR, S.SUBAGENT_MEMORY_CONTAINER_DIR];
  const channelRun = task.tokenAccounting === 'channel';
  const maxBytes = task.maxFieldBytes ?? S.DEFAULT_SANDBOX_MAX_FIELD_BYTES;
  const permissionMode = task.permissionMode ?? 'dontAsk';
  const memWrite = S.memoryWritable(task.memoryPolicy);
  const pluginServers = task.plugins.flatMap((p) =>
    p.mcpServers.map((s) => `plugin_${scope(p.runtimeName)}_${scope(s)}`),
  );
  const pluginSkills = task.plugins.flatMap((p) => p.skills.map((s) => `${p.runtimeName}:${s}`));
  const allowAgents = task.allowSubAgents || task.plugins.some((p) => p.hasAgents);
  const R = (p: string) => `Read(/${p}/**)`;
  const E = (p: string) => `Edit(/${p}/**)`;
  const allowedTools = [
    'Bash',
    R(M),
    R(`${W}/.claude/skills/*/references`),
    ...(task.plugins.length ? [R(`${W}/.claude/plugins/*/skills/*`)] : []),
    ...(memWrite ? [E(M)] : []),
    ...(task.subAgents.length ? [R(SM), ...(memWrite ? [E(SM)] : [])] : []),
    R(S.OUTPUTS_CONTAINER_DIR),
    E(S.OUTPUTS_CONTAINER_DIR),
    R(S.INPUTS_CONTAINER_DIR),
    ...[...task.mcpServers, ...pluginServers].map((n) => `mcp__${n}__*`),
    ...task.extraAllowedTools.filter((r) => !/^(Read|Write|Edit)(\(|$)/.test(r)),
    ...(allowAgents ? ['Agent'] : []),
    ...(task.hasWorkflows ? ['Workflow'] : []),
  ];
  const disallowedTools = [
    ...new Set([
      ...S.disallowedToolsFor({
        allowedTools: task.extraAllowedTools,
        allowSubAgents: allowAgents,
        keepFileTools: true,
      }),
      ...task.extraDisallowedTools,
    ]),
  ];

  const ac = new AbortController();
  const onSigterm = () => ac.abort();
  process.once('SIGTERM', onSigterm);
  const persistent = task.persistentKey !== undefined;
  let idleWaiting = false;
  let hasNextTurn = false;
  let emittedTerminal = false;
  let initSessionId: string | undefined;
  let processStartCostUsd = 0;
  let [prevTotalCostUsd, prevModelInputTokens, prevModelOutputTokens] = [0, 0, 0];
  const assistantUsage = new Map<string, { inputTokens: number; outputTokens: number }>();
  const emit = (event: S.ChatEvent) => {
    if (event.type === 'run_finished') emittedTerminal = true;
    process.stdout.write(`${JSON.stringify(event)}\n`);
  };
  const failRun = (kind: S.WireFailureKind, error: string) => {
    if (emittedTerminal) return;
    log(`run failed (${kind}): ${error}`);
    const status = kind === 'cancelled' ? 'cancelled' : 'failed';
    const tok = channelRun ? tokenUsage(Object.fromEntries(assistantUsage)) : {};
    const sid = initSessionId ? { sessionId: initSessionId } : {};
    emit({ type: 'run_finished', status, error, failureKind: kind, ...sid, ...tok });
  };

  const queue: SDKUserMessage[] = [];
  let [qClosed, stopped] = [false, false];
  let qWake: (() => void) | undefined;
  const wakeQueue = () => {
    const w = qWake;
    qWake = undefined;
    w?.();
  };
  const closeQueue = () => {
    if (qClosed) return;
    qClosed = true;
    wakeQueue();
  };
  type Pending = {
    raw: unknown;
    questions: S.NativeQuestion[];
    resolve: (r: PermissionResult) => void;
    signal: AbortSignal;
    onAbort: () => void;
  };
  const pending = new Map<string, Pending>();
  const denyRes = (message: string): PermissionResult => ({ behavior: 'deny', message });
  const settleQ = (id: string, result: PermissionResult, closed: boolean) => {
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

  let activeQuery: ReturnType<typeof query> | undefined;
  let finalResult: SDKResultMessage | undefined;
  let finalCancelled = false;
  const openBlocks = new Map<string, { index: number; kind: string }>();
  const todoIds = new Set<string>();
  const pTag = (id: string | null) => (id ? { parentToolUseId: id } : {});
  const emitTurnFinished = (result: SDKResultMessage, cancelled: boolean) => {
    if (emittedTerminal) return;
    const rawModel = tokenUsage(result.modelUsage);
    const snap = channelRun ? tokenUsage(Object.fromEntries(assistantUsage)) : undefined;
    const usage = snap
      ? {
          inputTokens: Math.max(inTokens(result.usage), snap.inputTokens ?? 0),
          outputTokens: Math.max(result.usage.output_tokens, snap.outputTokens ?? 0),
        }
      : rawModel.inputTokens !== undefined || rawModel.outputTokens !== undefined
        ? {
            ...(rawModel.inputTokens !== undefined
              ? { inputTokens: Math.max(0, rawModel.inputTokens - prevModelInputTokens) }
              : {}),
            ...(rawModel.outputTokens !== undefined
              ? { outputTokens: Math.max(0, rawModel.outputTokens - prevModelOutputTokens) }
              : {}),
          }
        : {};
    const costUsd = Math.max(0, result.total_cost_usd - prevTotalCostUsd);
    prevTotalCostUsd = result.total_cost_usd;
    if (rawModel.inputTokens !== undefined) prevModelInputTokens = rawModel.inputTokens;
    if (rawModel.outputTokens !== undefined) prevModelOutputTokens = rawModel.outputTokens;
    const ok = !cancelled && result.subtype === 'success' && !result.is_error;
    const errMsg = result.subtype === 'success' ? result.result : `${result.subtype}: ${result.errors.join('; ')}`;
    const errInfo = cancelled
      ? { failureKind: 'cancelled' as const }
      : ok
        ? {}
        : { error: errMsg, failureKind: 'agent' as const };
    emit({
      type: 'run_finished',
      status: cancelled ? 'cancelled' : ok ? 'succeeded' : 'failed',
      costUsd,
      turns: result.num_turns,
      sessionId: result.session_id,
      ...usage,
      ...errInfo,
    });
  };

  const handleInputLine = (line: string) => {
    let cmd: S.RunnerCommand;
    try {
      cmd = S.runnerCommandSchema.parse(JSON.parse(line));
    } catch {
      return log('ignored a malformed stdin command');
    }
    if (cmd.type === 'next_turn') {
      if (!persistent || !idleWaiting || qClosed) return log('ignored unexpected next_turn command');
      idleWaiting = false;
      hasNextTurn = true;
      emittedTerminal = false;
      finalResult = undefined;
      finalCancelled = false;
      assistantUsage.clear();
      openBlocks.clear();
      todoIds.clear();
      const uuid = cmd.userMessageUuid as NonNullable<SDKUserMessage['uuid']>;
      queue.push({
        type: 'user',
        message: { role: 'user', content: cmd.prompt },
        parent_tool_use_id: null,
        uuid,
        client_composed: true,
      });
      return wakeQueue();
    }
    if (cmd.type === 'user_message') {
      if (qClosed || idleWaiting) return log('dropped an instruction: input stream is closed');
      const uuid = cmd.uuid as NonNullable<SDKUserMessage['uuid']>;
      queue.push({
        type: 'user',
        message: { role: 'user', content: cmd.text },
        parent_tool_use_id: null,
        uuid,
        client_composed: true,
        priority: 'now',
      });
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
  void (async () => {
    for (;;) {
      const line = await stdin.next().catch((err) => {
        log(`stdin command read failed: ${S.errorText(err)}`);
        return null;
      });
      if (line === null) {
        closeQueue();
        return closeQ();
      }
      if (stopped) return;
      handleInputLine(line);
    }
  })();

  const denyP = (msg: string) => Promise.resolve(denyRes(msg));
  const canUseTool: CanUseTool = (toolName, toolInput, opts) => {
    if (toolName !== 'AskUserQuestion')
      return denyP('本次运行只允许通过原生提问向用户澄清；其他工具调用必须先获得授权。');
    if (opts.agentID !== undefined) return denyP('子智能体不能向用户提问。');
    if (stopped) return denyP('运行已结束，问题已关闭。');
    const parsed = S.nativeQuestionInputSchema.safeParse(toolInput);
    if (!parsed.success) return denyP(`无法向用户展示这个问题：${parsed.error.issues[0]?.message ?? '提问参数不合法'}`);
    if (pending.has(opts.requestId)) return denyP('重复的提问请求。');
    return new Promise<PermissionResult>((resolve) => {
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

  const handleMsg = (msg: SDKMessage): boolean => {
    if (emittedTerminal) return true;
    if (msg.type === 'system' && msg.subtype === 'init') {
      initSessionId = msg.session_id;
      const failed = msg.mcp_servers?.filter((s) => s.status !== 'connected') ?? [];
      if (failed.length) {
        log(`mcp not connected: ${failed.map((s) => `${s.name}=${s.status}`).join(', ')}`);
        const names = failed.map((s) => s.name).join('、');
        emit({
          type: 'run_warning',
          message: `这些 MCP Server 没有连上，本次运行缺少它们的工具：${names}`,
        });
      }
      const pErrs = msg.plugin_errors ?? [];
      if (pErrs.length) {
        log(`plugin errors: ${pErrs.map((e) => `${e.plugin}:${e.type}`).join(', ')}`);
        const list = pErrs.map((e) => `${e.plugin}（${e.message}）`).join('、');
        emit({ type: 'run_warning', message: `这些插件没有完全加载：${list}` });
      }
      if (task.plugins.length && !task.plugins.some((p) => msg.plugins.some((l) => l.path === p.path))) {
        failRun('infra', '本次运行绑定了插件，但没有任何插件被加载；请检查插件目录挂载');
        return false;
      }
    } else if (msg.type === 'assistant') {
      const u = msg.message.usage;
      if (channelRun && msg.error === undefined && u) {
        const prev = assistantUsage.get(msg.message.id);
        assistantUsage.set(msg.message.id, {
          inputTokens: Math.max(prev?.inputTokens ?? 0, inTokens(u)),
          outputTokens: Math.max(prev?.outputTokens ?? 0, u.output_tokens),
        });
      }
      const p = pTag(msg.parent_tool_use_id);
      const open = openBlocks.get(msg.parent_tool_use_id ?? '');
      for (const b of msg.message.content) {
        if (b.type === 'text' && b.text) {
          const { text, truncated } = cap(b.text, maxBytes);
          const idx = open?.kind === 'text' ? { blockIndex: open.index } : {};
          const tr = truncated ? { truncated } : {};
          emit({ type: 'assistant_text', text, ...idx, sdkUuid: msg.uuid, ...tr, ...p });
        } else if (b.type === 'tool_use') {
          if (b.name === 'TodoWrite' && msg.parent_tool_use_id === null) todoIds.add(b.id);
          emit({ type: 'tool_start', toolUseId: b.id, name: b.name, sdkUuid: msg.uuid, ...p });
          const json = capMarked(JSON.stringify(b.input), maxBytes);
          emit({ type: 'tool_input', toolUseId: b.id, json, ...p });
        }
      }
    } else if (msg.type === 'user' && Array.isArray(msg.message.content)) {
      const p = pTag(msg.parent_tool_use_id);
      const uid = msg.uuid ? { sdkUuid: msg.uuid } : {};
      for (const b of msg.message.content) {
        if (b.type !== 'tool_result') continue;
        let todos: S.ProgressTodo[] | undefined;
        const canTodo =
          msg.parent_tool_use_id === null &&
          !b.is_error &&
          todoIds.has(b.tool_use_id) &&
          typeof msg.tool_use_result === 'object' &&
          msg.tool_use_result !== null;
        if (canTodo) {
          const raw = (msg.tool_use_result as { newTodos?: unknown }).newTodos;
          const parsed = S.progressTodoSchema.array().safeParse(raw);
          if (parsed.success) {
            const bytes = Buffer.byteLength(JSON.stringify(parsed.data));
            if (bytes > maxBytes) log(`omitted a ${bytes} byte todo snapshot over the ${maxBytes} byte limit`);
            else todos = parsed.data;
          }
        }
        const content = capMarked(toolResultText(b.content), maxBytes);
        const td = todos ? { todos } : {};
        emit({ type: 'tool_result', toolUseId: b.tool_use_id, content, ...uid, ...p, ...td });
      }
    } else if (msg.type === 'stream_event') {
      const ev = msg.event;
      const p = pTag(msg.parent_tool_use_id);
      const key = msg.parent_tool_use_id ?? '';
      if (ev.type === 'message_start' || ev.type === 'message_stop') openBlocks.delete(key);
      else if (ev.type === 'content_block_start') {
        const kind = ev.content_block.type;
        if (kind === 'text' || kind === 'tool_use') {
          openBlocks.set(key, { index: ev.index, kind });
          emit({
            type: 'assistant_block_start',
            blockIndex: ev.index,
            kind,
            sdkUuid: msg.uuid,
            ...p,
          });
        }
      } else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
        const text = ev.delta.text;
        emit({ type: 'text_delta', text, blockIndex: ev.index, sdkUuid: msg.uuid, ...p });
      } else if (ev.type === 'content_block_stop') {
        if (openBlocks.get(key)?.index === ev.index) openBlocks.delete(key);
        emit({ type: 'assistant_block_stop', blockIndex: ev.index });
      }
    } else if (msg.type === 'result') {
      if (msg.session_id) initSessionId = msg.session_id;
      const cancelled = ac.signal.aborted;
      if (!cancelled && queue.length > 0) {
        finalResult = msg;
        finalCancelled = false;
        return true;
      }
      const ok = !cancelled && msg.subtype === 'success' && !msg.is_error;
      // maxBudgetUsd counts only spend since this query() started (excludes restored transcript cost).
      // Recycle when cumulative process spend reaches 80% or remaining headroom cannot cover another turn of the same cost.
      const processSpendUsd = Math.max(0, msg.total_cost_usd - processStartCostUsd);
      const turnCostUsd = Math.max(0, msg.total_cost_usd - prevTotalCostUsd);
      const stayWarm =
        persistent &&
        ok &&
        !stopped &&
        !qClosed &&
        processSpendUsd < task.maxBudgetUsd * 0.8 &&
        task.maxBudgetUsd - processSpendUsd > turnCostUsd;
      if (stayWarm) {
        emitTurnFinished(msg, false);
        finalResult = undefined;
        idleWaiting = true;
        process.stdout.write(`${JSON.stringify({ type: 'turn_idle', sessionId: msg.session_id })}\n`);
        return true;
      }
      finalResult = msg;
      finalCancelled = cancelled;
      closeQueue();
    }
    return true;
  };

  try {
    const session = await resolveSession(task);
    if (session.error) return failRun('infra', session.error);
    if (session.baseline) {
      processStartCostUsd = session.baseline.costUsd;
      prevTotalCostUsd = session.baseline.costUsd;
      prevModelInputTokens = session.baseline.inputTokens;
      prevModelOutputTokens = session.baseline.outputTokens;
    }
    if (session.fork) emit({ type: 'session_forked', sessionId: session.fork.sessionId });
    log(`starting query (model=${task.model})`);
    async function* userPrompt(): AsyncGenerator<SDKUserMessage> {
      const uuid = task.userMessageUuid as NonNullable<SDKUserMessage['uuid']>;
      yield {
        type: 'user',
        message: { role: 'user', content: task.prompt },
        parent_tool_use_id: null,
        uuid,
        client_composed: true,
      };
      for (;;) {
        while (!queue.length) {
          if (qClosed) return;
          await new Promise<void>((r) => {
            qWake = r;
          });
        }
        const next = queue.shift();
        if (next) yield next;
      }
    }

    const subAgents = new Map(
      task.subAgents.map((s) => [s.slug, { servers: new Set(s.servers), skills: new Set(s.skills) }]),
    );
    const fileHook = H.createFileBoundaryHook({
      memoryDir: M,
      subAgentSlugs: new Set(task.subAgents.map((s) => s.slug)),
      memoryWritable: memWrite,
    });
    const subHook = H.createSubAgentBoundaryHook({
      servers: new Set([...task.mcpServers, ...pluginServers]),
      skills: new Set(task.skills),
      ...(task.plugins.length ? { pluginSkills: new Set(pluginSkills) } : {}),
      subAgents,
    });
    const approvalRule = {
      matcher: 'mcp__.*',
      timeout: S.MCP_APPROVAL_HOOK_TIMEOUT_SECONDS,
      onFailure: 'block' as const,
      hooks: [H.createApprovalHook(task, W, ac.signal)],
    };
    const userPromptHook = task.memoryPolicy.injectPersonalMemory
      ? { UserPromptSubmit: [{ hooks: [H.createPersonalMemoryHook(H.PERSONAL_MEMORY_FILE, log)] }] }
      : {};
    const pluginsOpt = task.plugins.length
      ? { plugins: task.plugins.map((p) => ({ type: 'local' as const, path: p.path })) }
      : {};
    activeQuery = query({
      prompt: userPrompt(),
      options: {
        cwd: W,
        settingSources: ['project'],
        settings: {
          enableAllProjectMcpServers: true,
          autoMemoryEnabled: memWrite,
          ...(memWrite ? { autoMemoryDirectory: M } : {}),
        },
        env: { ...process.env, ...S.SANDBOX_RUNTIME_ENV },
        forwardSubagentText: true,
        permissionMode,
        ...(permissionMode === 'dontAsk' ? {} : { canUseTool }),
        allowedTools,
        disallowedTools,
        hooks: { PreToolUse: [{ hooks: [fileHook, subHook] }, approvalRule], ...userPromptHook },
        skills: [...task.skills, ...pluginSkills],
        ...pluginsOpt,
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
    stdin.close();
    activeQuery?.close();
    process.off('SIGTERM', onSigterm);
  }
  log('query finished');
}

if (isEntry(import.meta.url)) await runRunner();
