import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import * as s from '@agentport/shared';
import { forkSession, query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  createFileBoundaryHook,
  createPersonalMemoryHook,
  createSubAgentBoundaryHook,
  PERSONAL_MEMORY_FILE,
} from './memory-permissions.js';
import { createAsyncQueue, isEntryPoint } from './ndjson-stream.js';
import { createApprovalHook, createQuestionChannel } from './questions.js';
import { createSdkTranslator } from './sdk-events.js';
import { createStdinLines } from './stdin-lines.js';

const configDir = process.env.CLAUDE_CONFIG_DIR ?? s.CONFIG_CONTAINER_DIR;
const memoryDir = s.MEMORY_CONTAINER_DIR;
const workspaceDir = s.WORKSPACE_CONTAINER_DIR;
const log = (message: string) => process.stderr.write(`[runner] ${message}\n`);
const scope = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, '_');

async function openTaskInput() {
  const stdin = createStdinLines();
  const readLine = async () => {
    for (let line = await stdin.next(); line !== null; line = await stdin.next())
      if (line.trim().length > 0) return line.trim();
    return null;
  };
  const first = await readLine();
  if (first === null) throw new Error('stdin closed before task JSON arrived');
  return {
    task: s.sandboxTaskSchema.parse(JSON.parse(first)),
    readLine,
    close: () => stdin.close(),
  };
}

/** transcript 文件名是 `<sessionId>.jsonl`，跨 project 目录查找（cwd 编码可能变化）。 */
async function findSessionFile(sessionId: string) {
  try {
    for (const entry of await readdir(join(configDir, 'projects')))
      if (
        await stat(join(configDir, 'projects', entry, `${sessionId}.jsonl`)).then(
          (st) => st.isFile(),
          () => false,
        )
      )
        return entry;
  } catch {}
  return null;
}

async function resolveSession(
  input: s.SandboxTask,
): Promise<{ resume?: string; fork?: { sessionId: string }; error?: string }> {
  if (input.resumeSessionId === undefined) return {};
  if ((await findSessionFile(input.resumeSessionId)) === null)
    return {
      error: `SDK session ${input.resumeSessionId} is missing from the mounted transcript directory`,
    };
  if (input.forkFromMessageUuid === undefined) return { resume: input.resumeSessionId };
  try {
    const forked = await forkSession(input.resumeSessionId, {
      upToMessageId: input.forkFromMessageUuid,
      dir: workspaceDir,
    });
    log(`forked ${input.resumeSessionId} -> ${forked.sessionId}`);
    return { resume: forked.sessionId, fork: { sessionId: forked.sessionId } };
  } catch (err) {
    return { error: `session fork failed: ${s.errorText(err)}` };
  }
}

export async function runRunner(): Promise<void> {
  const { task, readLine, close: closeInput } = await openTaskInput();
  const permissionMode = task.permissionMode ?? 'dontAsk';
  const writable = s.memoryWritable(task.memoryPolicy);
  const pluginServers = task.plugins.flatMap((p) =>
    p.mcpServers.map((srv) => `plugin_${scope(p.runtimeName)}_${scope(srv)}`),
  );
  const pluginSkills = task.plugins.flatMap((p) => p.skills.map((sk) => `${p.runtimeName}:${sk}`));
  const allowSubAgents = task.allowSubAgents || task.plugins.some((p) => p.hasAgents);

  const rw = (dir: string) => [`Read(/${dir}/**)`, ...(writable ? [`Edit(/${dir}/**)`] : [])];
  const allowedTools = [
    'Bash',
    ...rw(memoryDir),
    `Read(/${workspaceDir}/.claude/skills/*/references/**)`,
    ...(task.plugins.length > 0 ? [`Read(/${workspaceDir}/.claude/plugins/*/skills/*/**)`] : []),
    ...(task.subAgents.length > 0 ? rw(s.SUBAGENT_MEMORY_CONTAINER_DIR) : []),
    `Read(/${s.OUTPUTS_CONTAINER_DIR}/**)`,
    `Edit(/${s.OUTPUTS_CONTAINER_DIR}/**)`,
    `Read(/${s.INPUTS_CONTAINER_DIR}/**)`,
    ...[...task.mcpServers, ...pluginServers].map((name) => `mcp__${name}__*`),
    ...task.extraAllowedTools.filter((rule) => !/^(Read|Write|Edit)(\(|$)/.test(rule)),
    ...(allowSubAgents ? ['Agent'] : []),
    ...(task.hasWorkflows ? ['Workflow'] : []),
  ];

  const abortController = new AbortController();
  const onSigterm = () => abortController.abort();
  process.once('SIGTERM', onSigterm);

  const disallowedTools = [
    ...new Set([
      ...s.disallowedToolsFor({
        allowedTools: task.extraAllowedTools,
        allowSubAgents,
        keepFileTools: true,
      }),
      ...task.extraDisallowedTools,
    ]),
  ];
  const instructionQueue = createAsyncQueue<SDKUserMessage>();
  const translator = createSdkTranslator({
    channelRun: task.tokenAccounting === 'channel',
    maxFieldBytes: task.maxFieldBytes ?? s.DEFAULT_SANDBOX_MAX_FIELD_BYTES,
    pluginPaths: task.plugins.map((p) => p.path),
    write: (event) => process.stdout.write(`${JSON.stringify(event)}\n`),
    log,
    isAborted: () => abortController.signal.aborted,
    onResult: () => {
      if (abortController.signal.aborted || !instructionQueue.hasPending())
        instructionQueue.finish();
    },
  });

  const userMsg = (content: string, uuid: string, priority?: 'now'): SDKUserMessage => ({
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: null,
    uuid: uuid as NonNullable<SDKUserMessage['uuid']>,
    client_composed: true,
    ...(priority && { priority }),
  });

  const questionChannel = createQuestionChannel({
    readLine: async () => {
      const line = await readLine();
      if (line === null) instructionQueue.finish();
      return line;
    },
    events: {
      requested: (event) => translator.emit({ type: 'question_requested', ...event }),
      closed: (requestId) => translator.emit({ type: 'question_closed', requestId }),
    },
    onUserMessage: ({ text, uuid }) => {
      if (!instructionQueue.push(userMsg(text, uuid, 'now')))
        log('dropped an instruction: input stream is closed');
    },
    log,
  });
  abortController.signal.addEventListener('abort', () => {
    questionChannel.close();
    instructionQueue.finish();
  });

  async function* userPrompt(): AsyncGenerator<SDKUserMessage> {
    yield userMsg(task.prompt, task.userMessageUuid);
    for (
      let next = await instructionQueue.next();
      next !== null;
      next = await instructionQueue.next()
    )
      yield next;
  }

  try {
    const session = await resolveSession(task);
    if (session.error !== undefined) {
      translator.fail('infra', session.error);
      questionChannel.close();
      closeInput();
      return;
    }
    if (session.fork !== undefined)
      translator.emit({ type: 'session_forked', sessionId: session.fork.sessionId });
    log(`starting query (model=${task.model})`);
    let activeQuery: ReturnType<typeof query> | undefined;
    try {
      activeQuery = query({
        prompt: userPrompt(),
        options: {
          cwd: workspaceDir,
          settingSources: ['project'],
          settings: {
            enableAllProjectMcpServers: true,
            autoMemoryEnabled: writable,
            ...(writable && { autoMemoryDirectory: memoryDir }),
          },
          env: { ...process.env, ...s.SANDBOX_RUNTIME_ENV },
          forwardSubagentText: true,
          permissionMode,
          ...(permissionMode !== 'dontAsk' && { canUseTool: questionChannel.canUseTool }),
          allowedTools,
          disallowedTools,
          hooks: {
            PreToolUse: [
              {
                hooks: [
                  createFileBoundaryHook({
                    memoryDir,
                    subAgentSlugs: new Set(task.subAgents.map((sub) => sub.slug)),
                    memoryWritable: writable,
                  }),
                  createSubAgentBoundaryHook({
                    servers: new Set([...task.mcpServers, ...pluginServers]),
                    skills: new Set(task.skills),
                    ...(task.plugins.length > 0 && { pluginSkills: new Set(pluginSkills) }),
                    subAgents: new Map(
                      task.subAgents.map((sub) => [
                        sub.slug,
                        { servers: new Set(sub.servers), skills: new Set(sub.skills) },
                      ]),
                    ),
                  }),
                ],
              },
              {
                matcher: 'mcp__.*',
                timeout: s.MCP_APPROVAL_HOOK_TIMEOUT_SECONDS,
                onFailure: 'block',
                hooks: [createApprovalHook(task, workspaceDir, abortController.signal)],
              },
            ],
            ...(task.memoryPolicy.injectPersonalMemory && {
              UserPromptSubmit: [{ hooks: [createPersonalMemoryHook(PERSONAL_MEMORY_FILE, log)] }],
            }),
          },
          skills: [...task.skills, ...pluginSkills],
          ...(task.plugins.length > 0 && {
            plugins: task.plugins.map((p) => ({ type: 'local' as const, path: p.path })),
          }),
          includePartialMessages: true,
          maxTurns: task.maxTurns,
          maxBudgetUsd: task.maxBudgetUsd,
          ...(task.effort !== undefined && { effort: task.effort }),
          abortController,
          model: task.model,
          ...(session.resume !== undefined && { resume: session.resume }),
        },
      });
      for await (const message of activeQuery) if (!translator.handle(message)) break;
      translator.flushFinal();
    } catch (err) {
      const message = s.errorText(err);
      log(`query failed: ${message}`);
      translator.fail(abortController.signal.aborted ? 'cancelled' : 'agent', message);
    } finally {
      instructionQueue.finish();
      questionChannel.close();
      closeInput();
      activeQuery?.close();
    }
  } finally {
    process.off('SIGTERM', onSigterm);
  }
  log('query finished');
}

if (isEntryPoint(import.meta.url)) await runRunner();
