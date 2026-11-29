import type { WorkspaceSkill } from '@agentport/core';
import { hashMcpToken, toOutputStyleSelection, unionById } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import {
  type AgentDefinition,
  type AgentDefinitionServer,
  effortSchema,
  messageAttachments,
  permissionModeSchema,
  type SandboxTaskInput,
  WORKSPACE_CONTAINER_DIR,
} from '@agentport/shared';
import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { refreshSessionDirectory } from '../session-workspace.js';
import { promptWithAttachments } from './attachments.js';
import { promptWithOpenUiAction } from './openui-action.js';
import { prepareRunOutputs, promptWithSelectedOutput, selectedOutput } from './outputs.js';
import type { PreparedSessionContext, RunAgentDeps } from './resolve-context.js';

export async function buildSandboxTaskContext(input: {
  deps: RunAgentDeps;
  session: PreparedSessionContext;
  runId: string;
  agentId: string;
  conversationId: string;
  channelId: string | null;
  prompt: string;
  replacesRunId: string | undefined;
  jobForkFrom: string | undefined;
  regenerateOpenuiAction: unknown;
  runLog: Logger;
}): Promise<{
  task: SandboxTaskInput;
  userMessageId: string;
  outputsHostPath: string;
  runUiFormat: 'markdown' | 'openui';
  timeoutMs: number;
}> {
  const { db, config, workspacesDir, hostWorkspacesDir, sandboxApiUrl } = input.deps;
  const {
    definition,
    effectiveAgent,
    effectiveChildren,
    childDefinitions,
    runMemoryPolicy,
    sessionPaths,
  } = input.session;
  const timeoutMs = effectiveAgent.timeoutMs;
  const runUiFormat: 'markdown' | 'openui' =
    effectiveAgent.uiFormat === 'openui' ? 'openui' : 'markdown';

  const sdkState = await repo.chat.getConversationSdkState(db, input.conversationId);
  if (!sdkState) throw new Error(`conversation ${input.conversationId} not found`);

  const userMessageRunId = input.replacesRunId ?? input.runId;
  const [userMessage] = await db
    .select({
      id: schema.messages.id,
      content: schema.messages.content,
      sdkMessageUuid: schema.messages.sdkMessageUuid,
    })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.runId, userMessageRunId),
        eq(schema.messages.role, 'user'),
        eq(schema.messages.conversationId, input.conversationId),
      ),
    )
    .limit(1);
  if (!userMessage) throw new Error(`user message for run ${input.runId} not found`);

  const chosenOutput = selectedOutput(userMessage.content);
  const openuiContent =
    input.regenerateOpenuiAction === undefined ? userMessage.content : input.regenerateOpenuiAction;
  const taskPrompt = promptWithAttachments(
    promptWithSelectedOutput(promptWithOpenUiAction(openuiContent, input.prompt), chosenOutput),
    messageAttachments(userMessage.content),
  );
  const userMessageUuid = userMessage.sdkMessageUuid ?? crypto.randomUUID();
  if (userMessage.sdkMessageUuid === null) {
    await db
      .update(schema.messages)
      .set({ sdkMessageUuid: userMessageUuid })
      .where(eq(schema.messages.id, userMessage.id));
  }

  const definitionsByAgent: Array<[string, AgentDefinition | null]> = [
    [input.agentId, definition],
    ...effectiveChildren.map(
      (row) => [row.id, childDefinitions.get(row.id) ?? null] as [string, AgentDefinition | null],
    ),
  ];
  const liveAgents = definitionsByAgent.filter(([, def]) => def === null).map(([id]) => id);
  const [liveServersByAgent, liveSkillsByAgent] = await Promise.all([
    repo.agents.getBoundServersByAgentIds(db, liveAgents),
    liveAgents.length === 0
      ? Promise.resolve(new Map<string, Array<typeof schema.skills.$inferSelect>>())
      : repo.agents.getBoundSkillsByAgentIds(db, liveAgents),
  ]);

  const bindingsByAgent = new Map<string, AgentDefinitionServer[]>(
    definitionsByAgent.map(([id, def]) => [
      id,
      def === null
        ? (liveServersByAgent.get(id) ?? []).map((server) => ({
            ...server,
            updatedAt: server.updatedAt.toISOString(),
          }))
        : def.resources.servers,
    ]),
  );
  const serverNamesByAgent = new Map(
    [...bindingsByAgent].map(([owner, rows]) => [owner, rows.map((row) => row.name)] as const),
  );
  const serverRows = unionById([...bindingsByAgent.values()]);
  const runToken = crypto
    .getRandomValues(new Uint8Array(32))
    .toBase64({ alphabet: 'base64url', omitPadding: true });
  await repo.runs.setRunMcpToken(
    db,
    input.runId,
    hashMcpToken(runToken),
    new Date(Date.now() + timeoutMs + 5 * 60_000),
    hashMcpToken(input.runId),
    serverRows.map((server) => server.id),
  );

  const generatedServers = serverRows.filter((server) => server.kind === 'generated');
  const liveGeneratedIds = generatedServers
    .filter((server) => server.tools === undefined)
    .map((server) => server.id);
  const liveTools =
    liveGeneratedIds.length === 0
      ? []
      : await repo.servers.listEnabledGeneratedToolNames(db, liveGeneratedIds);
  const serverNamesById = new Map(generatedServers.map((server) => [server.id, server.name]));
  const mcpApprovalTools = [
    ...generatedServers.flatMap((server) =>
      (server.tools ?? [])
        .filter((tool) => tool.enabled)
        .map((tool) => ({ server: server.name, tool: tool.name })),
    ),
    ...liveTools.flatMap(({ serverId, toolName }) => {
      const server = serverNamesById.get(serverId);
      return server === undefined ? [] : [{ server, tool: toolName }];
    }),
  ];

  const skillFileMap = await repo.skillFiles.getSkillFilesBySkillIds(db, [
    ...new Set([...liveSkillsByAgent.values()].flat().map((row) => row.id)),
  ]);
  const skillsByAgent = new Map<string, WorkspaceSkill[]>(
    definitionsByAgent.map(([id, def]) => [
      id,
      def === null
        ? (liveSkillsByAgent.get(id) ?? []).map((row) => ({
            ...repo.skills.toSkillDefinition(row),
            files: (skillFileMap.get(row.id) ?? []).map(({ path, content }) => ({
              path,
              content,
            })),
          }))
        : def.resources.skills.map(({ license, compatibility, metadata, ...skill }) => ({
            ...skill,
            ...(license === undefined ? {} : { license }),
            ...(compatibility === undefined ? {} : { compatibility }),
            ...(metadata === undefined ? {} : { metadata }),
          })),
    ]),
  );

  const parentServerNames = serverNamesByAgent.get(input.agentId) ?? [];
  const skillsWithFiles = skillsByAgent.get(input.agentId) ?? [];
  const subAgents = effectiveChildren.map((row) => ({
    ...row,
    skills: skillsByAgent.get(row.id) ?? [],
    serverNames: serverNamesByAgent.get(row.id) ?? [],
  }));

  const [rules, styleRows, workflows, pluginBindings, hookFiles] = await Promise.all([
    runMemoryPolicy.injectRules
      ? definition
        ? Promise.resolve(definition.rules)
        : repo.rules.listRules(db, input.agentId)
      : Promise.resolve([]),
    definition
      ? Promise.resolve(definition.outputStyles)
      : repo.outputStyles.listOutputStyles(db, input.agentId),
    effectiveAgent.parentId === null
      ? definition
        ? Promise.resolve(definition.workflows)
        : repo.workflows.listWorkflows(db, input.agentId)
      : Promise.resolve([]),
    definition
      ? Promise.resolve(definition.agent.pluginBindings)
      : repo.plugins.listAgentPluginBindings(db, input.agentId).then((rows) =>
          rows.map(({ plugin, allowHooks, allowMcp }) => ({
            pluginId: plugin.id,
            allowHooks,
            allowMcp,
          })),
        ),
    effectiveAgent.hooksEnabled
      ? (definition
          ? Promise.resolve(definition.hooks.files)
          : repo.hooks.listHookFiles(db, input.agentId)
        ).then((rows) =>
          rows.map(({ path, content, executable }) => ({ path, content, executable })),
        )
      : Promise.resolve([]),
  ]);

  const { outputStyles, selectedOutputStyle } = toOutputStyleSelection(styleRows);
  const runPlugins = await input.deps.loadAgentPlugins(
    effectiveAgent,
    pluginBindings,
    definition?.resources.plugins ?? null,
  );

  const {
    dir: workspaceDir,
    hasSubAgents,
    hasWorkflows,
  } = await input.deps.writeWorkspace({
    agent: { ...effectiveAgent, serverNames: parentServerNames },
    runId: input.runId,
    servers: await Promise.all(
      serverRows.map(async (server) => ({
        name: server.name,
        entry: await input.deps.toEntry(
          server,
          sandboxApiUrl,
          config.APP_SECRET_KEY,
          input.runId,
          runToken,
        ),
      })),
    ),
    skills: skillsWithFiles,
    subAgents,
    rules,
    outputStyles,
    selectedOutputStyle,
    workflows,
    hooks: effectiveAgent.hooksEnabled ? effectiveAgent.hooksConfig : null,
    hookFiles,
    ...(effectiveAgent.uiFormat === 'openui' && definition !== null
      ? {
          openuiTools: repo.openui.listOpenUiToolsFromSnapshot(
            effectiveAgent,
            definition.resources.servers,
          ),
        }
      : {}),
    plugins: runPlugins,
    memoryPolicy: runMemoryPolicy,
  });
  await refreshSessionDirectory(workspaceDir, sessionPaths.workspaceDir, {
    preserveMemoryMount: true,
  });
  input.runLog.info({ workspaceDir }, 'agent run started');

  const preparedOutputs = await prepareRunOutputs({
    workspacesDir,
    hostWorkspacesDir,
    slug: effectiveAgent.slug,
    conversationId: input.conversationId,
    runId: input.runId,
    ...(chosenOutput === null
      ? {}
      : { sourceRunId: chosenOutput.runId, sourcePath: chosenOutput.path }),
  });
  await refreshSessionDirectory(preparedOutputs.dir, sessionPaths.outputsDir);

  const resumeSessionId =
    input.replacesRunId !== undefined && input.jobForkFrom === undefined
      ? null
      : sdkState.sdkSessionId;
  const forkFromMessageUuid =
    input.replacesRunId !== undefined
      ? input.jobForkFrom
      : (sdkState.forkFromSdkMessageUuid ?? undefined);

  const task: SandboxTaskInput = {
    prompt: taskPrompt,
    model: effectiveAgent.model,
    maxTurns: effectiveAgent.maxTurns,
    maxBudgetUsd: Number(effectiveAgent.maxBudgetUsd),
    permissionMode: permissionModeSchema.parse(effectiveAgent.permissionMode),
    mcpServers: parentServerNames,
    mcpServerIds: Object.fromEntries(serverRows.map((server) => [server.name, server.id])),
    mcpApprovalTools,
    skills: skillsWithFiles.map((skill) => skill.slug),
    hasWorkflows,
    extraAllowedTools: effectiveAgent.allowedTools,
    extraDisallowedTools: effectiveAgent.disallowedTools,
    ...(effectiveAgent.effort === null
      ? {}
      : { effort: effortSchema.parse(effectiveAgent.effort) }),
    allowSubAgents: hasSubAgents,
    maxFieldBytes: config.SANDBOX_MAX_FIELD_BYTES,
    plugins: runPlugins.map((plugin) => ({
      path: `${WORKSPACE_CONTAINER_DIR}/.claude/plugins/${plugin.slug}`,
      runtimeName: plugin.runtimeName,
      skills: plugin.skillNames,
      mcpServers: plugin.mcpServerNames,
      hasAgents: plugin.hasAgents,
    })),
    subAgents: effectiveChildren.map((row) => ({
      slug: row.slug,
      servers: serverNamesByAgent.get(row.id) ?? [],
      skills: (skillsByAgent.get(row.id) ?? []).map((skill) => skill.slug),
    })),
    userMessageUuid,
    memoryPolicy: runMemoryPolicy,
    ...(input.channelId === null ? {} : { tokenAccounting: 'channel' as const }),
    ...(resumeSessionId === null ? {} : { resumeSessionId }),
    ...(forkFromMessageUuid === undefined ? {} : { forkFromMessageUuid }),
  };

  return {
    task,
    userMessageId: userMessage.id,
    outputsHostPath: preparedOutputs.hostPath,
    runUiFormat,
    timeoutMs,
  };
}
