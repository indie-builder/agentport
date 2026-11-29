import {
  type ChatEvent,
  CONFIG_CONTAINER_DIR,
  DEFAULT_SANDBOX_MAX_FIELD_BYTES,
  disallowedToolsFor,
  errorText,
  INPUTS_CONTAINER_DIR,
  MCP_APPROVAL_HOOK_TIMEOUT_SECONDS,
  MEMORY_CONTAINER_DIR,
  memoryWritable,
  OUTPUTS_CONTAINER_DIR,
  SANDBOX_RUNTIME_ENV,
  SUBAGENT_MEMORY_CONTAINER_DIR,
  WORKSPACE_CONTAINER_DIR,
} from '@agentport/shared';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createApprovalHook } from './approval-hook.js';
import {
  createFileBoundaryHook,
  createPersonalMemoryHook,
  PERSONAL_MEMORY_FILE,
} from './memory-permissions.js';
import { isEntryPoint } from './ndjson-stream.js';
import { createQuestionChannel } from './questions.js';
import { createSdkTranslator } from './sdk-events.js';
import {
  createInstructionQueue,
  openTaskInput,
  resolveSession,
  userPrompt,
} from './session-control.js';
import { createSubAgentBoundaryHook } from './sub-agent-permissions.js';

const configDir = process.env.CLAUDE_CONFIG_DIR ?? CONFIG_CONTAINER_DIR;
const memoryDir = MEMORY_CONTAINER_DIR;
const workspaceDir = WORKSPACE_CONTAINER_DIR;
const log = (message: string): void => {
  process.stderr.write(`[runner] ${message}\n`);
};
const scope = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, '_');

export async function runRunner(): Promise<void> {
  const { task, readLine, close: closeInput } = await openTaskInput();
  const permissionMode = task.permissionMode ?? 'dontAsk';
  const writable = memoryWritable(task.memoryPolicy);
  const pluginServers = task.plugins.flatMap((p) =>
    p.mcpServers.map((s) => `plugin_${scope(p.runtimeName)}_${scope(s)}`),
  );
  const pluginSkills = task.plugins.flatMap((p) => p.skills.map((s) => `${p.runtimeName}:${s}`));
  const allowSubAgents = task.allowSubAgents || task.plugins.some((p) => p.hasAgents);

  const allowedTools = [
    'Bash',
    `Read(/${memoryDir}/**)`,
    `Read(/${workspaceDir}/.claude/skills/*/references/**)`,
    ...(task.plugins.length > 0 ? [`Read(/${workspaceDir}/.claude/plugins/*/skills/*/**)`] : []),
    ...(writable ? [`Edit(/${memoryDir}/**)`] : []),
    ...(task.subAgents.length > 0
      ? [
          `Read(/${SUBAGENT_MEMORY_CONTAINER_DIR}/**)`,
          ...(writable ? [`Edit(/${SUBAGENT_MEMORY_CONTAINER_DIR}/**)`] : []),
        ]
      : []),
    `Read(/${OUTPUTS_CONTAINER_DIR}/**)`,
    `Edit(/${OUTPUTS_CONTAINER_DIR}/**)`,
    `Read(/${INPUTS_CONTAINER_DIR}/**)`,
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
      ...disallowedToolsFor({
        allowedTools: task.extraAllowedTools,
        allowSubAgents,
        keepFileTools: true,
      }),
      ...task.extraDisallowedTools,
    ]),
  ];
  const instructionQueue = createInstructionQueue(log);
  const translator = createSdkTranslator({
    channelRun: task.tokenAccounting === 'channel',
    maxFieldBytes: task.maxFieldBytes ?? DEFAULT_SANDBOX_MAX_FIELD_BYTES,
    pluginPaths: task.plugins.map((p) => p.path),
    write: (event: ChatEvent) => process.stdout.write(`${JSON.stringify(event)}\n`),
    log,
    isAborted: () => abortController.signal.aborted,
    onResult: () => {
      if (abortController.signal.aborted || !instructionQueue.hasPending())
        instructionQueue.close();
    },
  });

  const questionChannel = createQuestionChannel({
    readLine: async () => {
      const line = await readLine();
      if (line === null) instructionQueue.close();
      return line;
    },
    events: {
      requested: (event) => translator.emit({ type: 'question_requested', ...event }),
      closed: (requestId) => translator.emit({ type: 'question_closed', requestId }),
    },
    onUserMessage: (command) => instructionQueue.push(command.text, command.uuid),
    log,
  });
  abortController.signal.addEventListener('abort', () => {
    questionChannel.close();
    instructionQueue.close();
  });

  try {
    const session = await resolveSession(task, configDir, workspaceDir, log);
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
        prompt: userPrompt(task, instructionQueue),
        options: {
          cwd: workspaceDir,
          settingSources: ['project'],
          settings: {
            enableAllProjectMcpServers: true,
            autoMemoryEnabled: writable,
            ...(writable && { autoMemoryDirectory: memoryDir }),
          },
          env: { ...process.env, ...SANDBOX_RUNTIME_ENV },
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
                    subAgentSlugs: new Set(task.subAgents.map((s) => s.slug)),
                    memoryWritable: writable,
                  }),
                  createSubAgentBoundaryHook({
                    servers: new Set([...task.mcpServers, ...pluginServers]),
                    skills: new Set(task.skills),
                    ...(task.plugins.length > 0 && { pluginSkills: new Set(pluginSkills) }),
                    subAgents: new Map(
                      task.subAgents.map((s) => [
                        s.slug,
                        { servers: new Set(s.servers), skills: new Set(s.skills) },
                      ]),
                    ),
                  }),
                ],
              },
              {
                matcher: 'mcp__.*',
                timeout: MCP_APPROVAL_HOOK_TIMEOUT_SECONDS,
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
      for await (const message of activeQuery) {
        if (!translator.handle(message)) break;
      }
      translator.flushFinal();
    } catch (err) {
      const message = errorText(err);
      log(`query failed: ${message}`);
      translator.fail(abortController.signal.aborted ? 'cancelled' : 'agent', message);
    } finally {
      instructionQueue.close();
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
