import { join } from 'node:path';
import * as s from '@agentport/shared';
import type { CanUseTool, HookCallback, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { denyTool } from './memory-permissions.js';

const STATUS_LABEL = { denied: '已拒绝', expired: '已过期', cancelled: '已取消' } as const;
const DENY = {
  other: '本次运行只允许通过原生提问向用户澄清；其他工具调用必须先获得授权。',
  subagent: '子智能体不能向用户提问。',
  closed: '运行已结束，问题已关闭。',
  declined: '用户暂不回答这个问题。',
  mismatch: '回答与问题不匹配，问题已关闭。',
  aborted: '运行已取消，问题已关闭。',
} as const;

async function resolveTarget(
  workspaceDir: string,
  task: s.SandboxTask,
  server: string,
  tool: string,
) {
  const config: unknown = JSON.parse(await Bun.file(join(workspaceDir, '.mcp.json')).text());
  const servers =
    typeof config === 'object' && config !== null && 'mcpServers' in config
      ? config.mcpServers
      : null;
  if (typeof servers !== 'object' || servers === null) return '无法读取平台工具审批连接。';
  const entry: unknown = Reflect.get(servers, server);
  if (typeof entry !== 'object' || entry === null) return '平台工具审批连接缺失。';
  const conn = s.httpServerSchema.parse({ ...entry, name: server, kind: 'http' });
  const serverId = task.mcpServerIds[server];
  const headers = new Headers(conn.headers);
  const runId = headers.get(s.APPROVAL_RUN_ID_HEADER);
  const url = new URL(conn.url);
  const suffix = serverId === undefined ? '' : s.mcpEndpointPath(serverId);
  if (
    serverId === undefined ||
    !url.pathname.endsWith(suffix) ||
    runId === null ||
    !headers.get('authorization')?.startsWith('Bearer ')
  )
    return '平台工具审批凭证缺失。';
  headers.set('content-type', 'application/json');
  return {
    url: new URL(
      `${url.origin}${url.pathname.slice(0, -suffix.length)}${s.toolApprovalPath(serverId, runId, tool)}`,
    ),
    headers,
  };
}

function retryDelay(raw: string | null, backoff: number) {
  const [sec, at] = [
    raw === null ? Number.NaN : Number(raw),
    raw === null ? Number.NaN : Date.parse(raw),
  ];
  return Math.max(
    2_000,
    Number.isFinite(sec) ? sec * 1_000 : Number.isFinite(at) ? at - Date.now() : backoff,
  );
}

export function createApprovalHook(
  task: s.SandboxTask,
  workspaceDir: string,
  runSignal: AbortSignal,
): HookCallback {
  const tools = new Map(task.mcpApprovalTools.map((t) => [`mcp__${t.server}__${t.tool}`, t]));
  return async (input, _toolUseId, options) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const tool = tools.get(input.tool_name);
    if (tool === undefined) return {};
    const signal = AbortSignal.any([
      options.signal,
      runSignal,
      AbortSignal.timeout(s.MCP_APPROVAL_WAIT_MS),
    ]);
    if (signal.aborted) return denyTool('运行已取消，工具调用未执行。');
    const target = await resolveTarget(workspaceDir, task, tool.server, tool.tool);
    if (typeof target === 'string') return denyTool(target);

    const { promise: aborted, resolve } = Promise.withResolvers<void>();
    const onAbort = () => resolve();
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });

    let approvalId: string | null = null;
    let [failures, backoff, expiresAt] = [0, 2_000, Number.POSITIVE_INFINITY];
    try {
      while (!signal.aborted && Date.now() < expiresAt) {
        let [delay, responded] = [2_000, false];
        try {
          target.url.search =
            approvalId === null ? '' : `?approvalId=${encodeURIComponent(approvalId)}`;
          const res = await fetch(target.url, {
            method: approvalId === null ? 'PUT' : 'GET',
            headers: target.headers,
            ...(approvalId === null && { body: JSON.stringify(input.tool_input) }),
            redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
          });
          responded = true;
          failures = 0;
          if ([401, 403, 404, 409].includes(res.status))
            return denyTool('工具审批授权已失效，调用未执行。');
          if (res.status === 429) delay = retryDelay(res.headers.get('retry-after'), backoff);
          else if (res.ok) {
            const state = s.toolApprovalResponseSchema.parse(await res.json());
            if (signal.aborted) break;
            if (approvalId !== null && state.approvalId !== approvalId)
              return denyTool('工具审批身份不一致，调用未执行。');
            if (state.status === 'approved')
              return Date.now() >= expiresAt ? denyTool('工具审批已过期，调用未执行。') : {};
            if (state.status !== 'pending')
              return denyTool(`工具审批${STATUS_LABEL[state.status]}，调用未执行。`);
            if (state.approvalId === null) return denyTool('工具审批未登记，调用未执行。');
            approvalId = state.approvalId;
            expiresAt =
              state.expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(state.expiresAt);
            backoff = 2_000;
          } else if (res.status >= 500) [delay, backoff] = [backoff, Math.min(backoff * 2, 5_000)];
          else return denyTool('工具审批请求失败，调用未执行。');
        } catch {
          if (!responded) failures += 1;
          [delay, backoff] = [backoff, Math.min(backoff * 2, 5_000)];
        }
        if (Date.now() >= expiresAt) return denyTool('工具审批已过期，调用未执行。');
        if (!signal.aborted && failures >= 3) return denyTool('工具审批服务不可达，调用未执行。');
        await Promise.race([
          Bun.sleep(Math.min(delay, Math.max(0, expiresAt - Date.now()))),
          aborted,
        ]);
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    return denyTool('工具审批等待已取消或超时，调用未执行。');
  };
}

interface PendingQuestion {
  rawQuestions: unknown;
  questions: s.NativeQuestion[];
  resolve(result: PermissionResult): void;
  signal: AbortSignal;
  onAbort: () => void;
}
const denyPerm = (message: string) =>
  Promise.resolve<PermissionResult>({ behavior: 'deny', message });

export function createQuestionChannel(input: {
  readLine: () => Promise<string | null>;
  events: {
    requested(event: { requestId: string; toolUseId: string; questions: s.NativeQuestion[] }): void;
    closed(requestId: string): void;
  };
  log?: (message: string) => void;
  onUserMessage?: (command: { text: string; uuid: string }) => void;
}): { canUseTool: CanUseTool; close(): void } {
  const pending = new Map<string, PendingQuestion>();
  let stopped = false;
  const log = input.log ?? (() => undefined);

  const settle = (requestId: string, result: PermissionResult, notifyClosed: boolean) => {
    const entry = pending.get(requestId);
    if (entry === undefined) return;
    pending.delete(requestId);
    entry.signal.removeEventListener('abort', entry.onAbort);
    if (notifyClosed) input.events.closed(requestId);
    entry.resolve(result);
  };
  const close = () => {
    if (stopped) return;
    stopped = true;
    for (const id of [...pending.keys()])
      settle(id, { behavior: 'deny', message: DENY.closed }, true);
  };
  const respond = (cmd: Extract<s.SandboxInputCommand, { type: 'question_response' }>) => {
    const entry = pending.get(cmd.requestId);
    if (entry === undefined)
      return log(`ignored a response for unknown or settled question ${cmd.requestId}`);
    if ('decline' in cmd.response)
      return settle(cmd.requestId, { behavior: 'deny', message: DENY.declined }, true);
    const expected = new Set(entry.questions.map((q) => q.question));
    const keys = Object.keys(cmd.response.answers);
    if (keys.length !== expected.size || keys.some((k) => !expected.has(k))) {
      log(`closed question ${cmd.requestId}: answers do not match its questions`);
      return settle(cmd.requestId, { behavior: 'deny', message: DENY.mismatch }, true);
    }
    settle(
      cmd.requestId,
      {
        behavior: 'allow',
        updatedInput: { questions: entry.rawQuestions, answers: cmd.response.answers },
      },
      false,
    );
  };

  void (async () => {
    for (;;) {
      const line = await input.readLine().catch((err) => {
        log(`stdin command read failed: ${s.errorText(err)}`);
        return null;
      });
      if (line === null || stopped) return close();
      let command: s.SandboxInputCommand;
      try {
        command = s.sandboxInputCommandSchema.parse(JSON.parse(line));
      } catch {
        log('ignored a malformed stdin command');
        continue;
      }
      if (command.type === 'user_message') {
        if (input.onUserMessage) input.onUserMessage({ text: command.text, uuid: command.uuid });
        else log('ignored a user_message command: no instruction runtime attached');
      } else respond(command);
    }
  })();

  const canUseTool: CanUseTool = (toolName, toolInput, options) => {
    if (toolName !== 'AskUserQuestion') return denyPerm(DENY.other);
    // SDK 文档：子智能体不可用提问；这里再 fail closed，不依赖上游是否拦截。
    if (options.agentID !== undefined) return denyPerm(DENY.subagent);
    if (stopped) return denyPerm(DENY.closed);
    const parsed = s.nativeQuestionInputSchema.safeParse(toolInput);
    if (!parsed.success)
      return denyPerm(
        `无法向用户展示这个问题：${parsed.error.issues[0]?.message ?? '提问参数不合法'}`,
      );
    if (pending.has(options.requestId)) return denyPerm('重复的提问请求。');

    return new Promise<PermissionResult>((resolve) => {
      const onAbort = () =>
        settle(options.requestId, { behavior: 'deny', message: DENY.aborted }, true);
      pending.set(options.requestId, {
        rawQuestions: (toolInput as { questions: unknown }).questions,
        questions: parsed.data.questions,
        resolve,
        signal: options.signal,
        onAbort,
      });
      if (options.signal.aborted) return onAbort();
      options.signal.addEventListener('abort', onAbort, { once: true });
      input.events.requested({
        requestId: options.requestId,
        toolUseId: options.toolUseID,
        questions: parsed.data.questions,
      });
    });
  };
  return { canUseTool, close };
}
