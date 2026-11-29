import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { errorText, type SandboxTask, sandboxTaskSchema } from '@agentport/shared';
import { forkSession, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { createAsyncQueue } from './ndjson-stream.js';
import { createStdinLines } from './stdin-lines.js';

export async function openTaskInput() {
  const stdin = createStdinLines();
  const readLine = async (): Promise<string | null> => {
    for (let line = await stdin.next(); line !== null; line = await stdin.next()) {
      const trimmed = line.trim();
      if (trimmed.length > 0) return trimmed;
    }
    return null;
  };
  const first = await readLine();
  if (first === null) throw new Error('stdin closed before task JSON arrived');
  return { task: sandboxTaskSchema.parse(JSON.parse(first)), readLine, close: () => stdin.close() };
}

/** transcript 文件名是 `<sessionId>.jsonl`，跨 project 目录查找（cwd 编码可能变化）。 */
async function findSessionFile(configDir: string, sessionId: string): Promise<string | null> {
  try {
    const entries = await readdir(join(configDir, 'projects'));
    for (const entry of entries) {
      const candidate = join(configDir, 'projects', entry, `${sessionId}.jsonl`);
      try {
        if ((await stat(candidate)).isFile()) return candidate;
      } catch {}
    }
  } catch {}
  return null;
}

export async function resolveSession(
  input: SandboxTask,
  configDir: string,
  workspaceDir: string,
  log: (message: string) => void,
): Promise<{ resume?: string; fork?: { sessionId: string }; error?: string }> {
  if (input.resumeSessionId === undefined) return {};
  if ((await findSessionFile(configDir, input.resumeSessionId)) === null) {
    return {
      error: `SDK session ${input.resumeSessionId} is missing from the mounted transcript directory`,
    };
  }
  if (input.forkFromMessageUuid === undefined) return { resume: input.resumeSessionId };
  try {
    const forked = await forkSession(input.resumeSessionId, {
      upToMessageId: input.forkFromMessageUuid,
      dir: workspaceDir,
    });
    log(`forked ${input.resumeSessionId} -> ${forked.sessionId}`);
    return { resume: forked.sessionId, fork: { sessionId: forked.sessionId } };
  } catch (err) {
    return { error: `session fork failed: ${errorText(err)}` };
  }
}

export function createInstructionQueue(log: (message: string) => void) {
  const queue = createAsyncQueue<SDKUserMessage>();
  return {
    push(text: string, uuid: string): void {
      const ok = queue.push({
        type: 'user',
        message: { role: 'user', content: text },
        parent_tool_use_id: null,
        uuid: uuid as NonNullable<SDKUserMessage['uuid']>,
        client_composed: true,
        priority: 'now',
      });
      if (!ok) log('dropped an instruction: input stream is closed');
    },
    close: queue.finish,
    hasPending: queue.hasPending,
    next: queue.next,
  };
}

export async function* userPrompt(
  task: SandboxTask,
  instructionQueue: ReturnType<typeof createInstructionQueue>,
): AsyncGenerator<SDKUserMessage> {
  yield {
    type: 'user',
    message: { role: 'user', content: task.prompt },
    parent_tool_use_id: null,
    uuid: task.userMessageUuid as NonNullable<SDKUserMessage['uuid']>,
    client_composed: true,
  };
  for (
    let next = await instructionQueue.next();
    next !== null;
    next = await instructionQueue.next()
  )
    yield next;
}
