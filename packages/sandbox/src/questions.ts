import {
  errorText,
  type NativeQuestion,
  nativeQuestionInputSchema,
  type SandboxInputCommand,
  sandboxInputCommandSchema,
} from '@agentport/shared';
import type { CanUseTool, PermissionResult } from '@anthropic-ai/claude-agent-sdk';

interface PendingQuestion {
  rawQuestions: unknown;
  questions: NativeQuestion[];
  resolve(result: PermissionResult): void;
  signal: AbortSignal;
  onAbort: () => void;
}

const DENY_OTHER = '本次运行只允许通过原生提问向用户澄清；其他工具调用必须先获得授权。';
const DENY_SUBAGENT = '子智能体不能向用户提问。';
const DENY_CLOSED = '运行已结束，问题已关闭。';
const DENY_DECLINED = '用户暂不回答这个问题。';
const DENY_MISMATCH = '回答与问题不匹配，问题已关闭。';
const DENY_ABORTED = '运行已取消，问题已关闭。';
const deny = (message: string) => Promise.resolve<PermissionResult>({ behavior: 'deny', message });

export function createQuestionChannel(input: {
  readLine: () => Promise<string | null>;
  events: {
    requested(event: { requestId: string; toolUseId: string; questions: NativeQuestion[] }): void;
    closed(requestId: string): void;
  };
  log?: (message: string) => void;
  onUserMessage?: (command: { text: string; uuid: string }) => void;
}): { canUseTool: CanUseTool; close(): void } {
  const pending = new Map<string, PendingQuestion>();
  let stopped = false;
  const log = input.log ?? (() => undefined);

  const settle = (requestId: string, result: PermissionResult, notifyClosed: boolean): void => {
    const entry = pending.get(requestId);
    if (entry === undefined) return;
    pending.delete(requestId);
    entry.signal.removeEventListener('abort', entry.onAbort);
    if (notifyClosed) input.events.closed(requestId);
    entry.resolve(result);
  };

  const close = (): void => {
    if (stopped) return;
    stopped = true;
    for (const id of [...pending.keys()])
      settle(id, { behavior: 'deny', message: DENY_CLOSED }, true);
  };

  const respond = (cmd: Extract<SandboxInputCommand, { type: 'question_response' }>): void => {
    const entry = pending.get(cmd.requestId);
    if (entry === undefined) {
      log(`ignored a response for unknown or settled question ${cmd.requestId}`);
      return;
    }
    if ('decline' in cmd.response) {
      settle(cmd.requestId, { behavior: 'deny', message: DENY_DECLINED }, true);
      return;
    }
    const expected = new Set(entry.questions.map((q) => q.question));
    const keys = Object.keys(cmd.response.answers);
    if (keys.length !== expected.size || keys.some((key) => !expected.has(key))) {
      log(`closed question ${cmd.requestId}: answers do not match its questions`);
      settle(cmd.requestId, { behavior: 'deny', message: DENY_MISMATCH }, true);
      return;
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
        log(`stdin command read failed: ${errorText(err)}`);
        return null;
      });
      if (line === null) {
        close();
        return;
      }
      if (stopped) return;
      let command: SandboxInputCommand;
      try {
        command = sandboxInputCommandSchema.parse(JSON.parse(line));
      } catch {
        log('ignored a malformed stdin command');
        continue;
      }
      if (command.type === 'user_message') {
        if (input.onUserMessage) input.onUserMessage({ text: command.text, uuid: command.uuid });
        else log('ignored a user_message command: no instruction runtime attached');
      } else {
        respond(command);
      }
    }
  })();

  const canUseTool: CanUseTool = (toolName, toolInput, options) => {
    if (toolName !== 'AskUserQuestion') return deny(DENY_OTHER);
    // SDK 文档：子智能体不可用提问；这里再 fail closed，不依赖上游是否拦截。
    if (options.agentID !== undefined) return deny(DENY_SUBAGENT);
    if (stopped) return deny(DENY_CLOSED);
    const parsed = nativeQuestionInputSchema.safeParse(toolInput);
    if (!parsed.success)
      return deny(`无法向用户展示这个问题：${parsed.error.issues[0]?.message ?? '提问参数不合法'}`);
    if (pending.has(options.requestId)) return deny('重复的提问请求。');

    return new Promise<PermissionResult>((resolve) => {
      const onAbort = (): void =>
        settle(options.requestId, { behavior: 'deny', message: DENY_ABORTED }, true);
      pending.set(options.requestId, {
        rawQuestions: (toolInput as { questions: unknown }).questions,
        questions: parsed.data.questions,
        resolve,
        signal: options.signal,
        onAbort,
      });
      if (options.signal.aborted) {
        onAbort();
        return;
      }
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
