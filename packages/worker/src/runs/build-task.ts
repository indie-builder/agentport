import { join } from 'node:path';
import type { WorkspaceSkill } from '@agentport/core';
import {
  hashMcpToken,
  outputDraftBlockedReason,
  prepareOutputDraft,
  publishOutputSnapshot,
  setOutputDraftBlocked,
  toOutputStyleSelection,
  unionById,
} from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { type Database, repo, schema } from '@agentport/db';
import {
  type AgentDefinition,
  type AgentDefinitionServer,
  attachmentExtension,
  effortSchema,
  INPUTS_CONTAINER_DIR,
  messageAttachments,
  OUTPUTS_CONTAINER_DIR,
  type OutputRef,
  openUiActionPartSchema,
  outputRefSchema,
  permissionModeSchema,
  type SandboxTaskInput,
  type TerminalRunStatus,
  WORKSPACE_CONTAINER_DIR,
} from '@agentport/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { MESSAGES_NOT_SAVED_ERROR } from '../messages.js';
import { refreshSessionDirectory, toHostWorkspacePath } from '../session-workspace.js';
import type { PreparedSessionContext, RunAgentDeps } from './workspace-assembly.js';

interface RunOutputsIdentity {
  workspacesDir: string;
  hostWorkspacesDir: string;
  slug: string;
  conversationId: string;
  runId: string;
}

function promptWithOpenUiAction(content: unknown, fallback: string): string {
  let parsedText: string | null = null;
  let action: Record<string, unknown> | null = null;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part !== 'object' || part === null) continue;
      const { type, text } = part as { type?: unknown; text?: unknown };
      if (type === 'text' && parsedText === null && typeof text === 'string') parsedText = text;
      else if (
        type === 'openui_action' &&
        action === null &&
        openUiActionPartSchema.safeParse(part).success
      )
        // 校验后保留原始对象：zod 会 strip 它契约之外的字段（如 params），模型不该因此丢上下文。
        action = part as Record<string, unknown>;
    }
  } else if (typeof content === 'object' && content !== null) {
    const { type, text } = content as { type?: unknown; text?: unknown };
    if (type === 'text' && typeof text === 'string') parsedText = text;
  }
  const text = parsedText ?? fallback;
  if (action === null) return text;
  let params = action.params;
  if (
    action.context !== undefined &&
    isRecord(params) &&
    'context' in params &&
    Bun.deepEquals(params.context, action.context)
  ) {
    const { context: _duplicate, ...rest } = params;
    params = Object.keys(rest).length === 0 ? undefined : rest;
  }
  const payload = JSON.stringify({
    ...(params === undefined ? {} : { params }),
    ...(action.context === undefined ? {} : { context: action.context }),
    ...(action.formState === undefined ? {} : { formState: action.formState }),
    ...(action.formName === undefined ? {} : { formName: action.formName }),
  });
  return payload === '{}' ? text : `${text}\n\n[openui_action] ${payload}`;
}

function selectedOutput(content: unknown): OutputRef | null {
  if (Array.isArray(content)) {
    for (const part of content) {
      const found = selectedOutput(part);
      if (found) return found;
    }
    return null;
  }
  if (typeof content !== 'object' || content === null) return null;
  const parsed = outputRefSchema.safeParse((content as { output?: unknown }).output);
  return parsed.success ? parsed.data : null;
}

export async function lastMessageIdOfRun(db: Database, runId: string): Promise<string> {
  const [row] = await db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(eq(schema.messages.runId, runId))
    .orderBy(desc(schema.messages.createdAt), desc(schema.messages.id))
    .limit(1);
  if (row === undefined) throw new Error(`run ${runId} has no persisted message boundary`);
  return row.id;
}

export async function publishRunOutputsIfSettled(
  identity: RunOutputsIdentity,
  input: {
    status: TerminalRunStatus;
    userMessageId: string;
    afterMessageId: string | (() => Promise<string>);
    messagesWritten?: boolean;
    messageSaveError?: string;
    retrying: boolean;
    cleanupError?: string;
  },
): Promise<{ published: boolean; problem?: string }> {
  const storage = { root: identity.workspacesDir, ...identity };
  if (input.cleanupError !== undefined) await setOutputDraftBlocked(storage, input.cleanupError);
  if (input.messagesWritten === false) {
    return {
      published: false,
      problem: `${MESSAGES_NOT_SAVED_ERROR}：${input.messageSaveError ?? '消息保存被拒绝，运行可能已由外部终止'}`,
    };
  }
  const blocked = await outputDraftBlockedReason(storage);
  const problem =
    blocked !== null
      ? `容器未能确认停止，产出未发布：${blocked}`
      : input.retrying
        ? '基础设施重试中，本轮产出未发布'
        : undefined;
  if (problem !== undefined) return { published: false, problem };
  await publishOutputSnapshot({
    root: identity.workspacesDir,
    slug: identity.slug,
    conversationId: identity.conversationId,
    runId: identity.runId,
    status: input.status,
    userMessageId: input.userMessageId,
    afterMessageId:
      typeof input.afterMessageId === 'string'
        ? input.afterMessageId
        : await input.afterMessageId(),
  });
  await setOutputDraftBlocked(storage, null);
  return { published: true };
}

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

  const [sdkState, userMessages] = await Promise.all([
    repo.chat.getConversationSdkState(db, input.conversationId),
    db
      .select({
        id: schema.messages.id,
        content: schema.messages.content,
        sdkMessageUuid: schema.messages.sdkMessageUuid,
      })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.runId, input.replacesRunId ?? input.runId),
          eq(schema.messages.role, 'user'),
          eq(schema.messages.conversationId, input.conversationId),
        ),
      )
      .limit(1),
  ]);
  if (!sdkState) throw new Error(`conversation ${input.conversationId} not found`);
  const [userMessage] = userMessages;
  if (!userMessage) throw new Error(`user message for run ${input.runId} not found`);

  const chosenOutput = selectedOutput(userMessage.content);
  const basePrompt = promptWithOpenUiAction(
    input.regenerateOpenuiAction ?? userMessage.content,
    input.prompt,
  );
  const withOutput =
    chosenOutput === null
      ? basePrompt
      : `${basePrompt}\n\n用户选择了上一版交付文件作为修改对象：${join(OUTPUTS_CONTAINER_DIR, chosenOutput.path)}\n直接在该路径上修改；未改动的文件保持原样，用户会看到新版本。`;
  const attachments = messageAttachments(userMessage.content);
  const taskPrompt =
    attachments.length === 0
      ? withOutput
      : [
          withOutput,
          '',
          '用户随本轮消息提供了这些附件，已只读挂载到容器内：',
          ...attachments.map(
            (a) =>
              `- ${JSON.stringify(a.filename)}：${join(INPUTS_CONTAINER_DIR, `${a.id}${attachmentExtension(a.mimeType)}`)}（${a.mimeType}，${a.size} bytes）`,
          ),
          `先 Read 相关资料再分析；读取失败要明确说明。输入只读，交付写 ${OUTPUTS_CONTAINER_DIR}。`,
        ].join('\n');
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
        ? (liveServersByAgent.get(id) ?? []).map((s) => ({
            ...s,
            updatedAt: s.updatedAt.toISOString(),
          }))
        : def.resources.servers,
    ]),
  );
  const serverNamesByAgent = new Map(
    [...bindingsByAgent].map(([owner, rows]) => [owner, rows.map((r) => r.name)] as const),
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
    serverRows.map((s) => s.id),
  );

  const generatedServers = serverRows.filter((s) => s.kind === 'generated');
  const liveGeneratedIds = generatedServers.filter((s) => s.tools === undefined).map((s) => s.id);
  const liveTools =
    liveGeneratedIds.length === 0
      ? []
      : await repo.servers.listEnabledGeneratedToolNames(db, liveGeneratedIds);
  const serverNamesById = new Map(generatedServers.map((s) => [s.id, s.name]));
  const mcpApprovalTools = [
    ...generatedServers.flatMap((s) =>
      (s.tools ?? []).filter((t) => t.enabled).map((t) => ({ server: s.name, tool: t.name })),
    ),
    ...liveTools.flatMap(({ serverId, toolName }) => {
      const server = serverNamesById.get(serverId);
      return server === undefined ? [] : [{ server, tool: toolName }];
    }),
  ];

  const skillFileMap = await repo.skillFiles.getSkillFilesBySkillIds(db, [
    ...new Set([...liveSkillsByAgent.values()].flat().map((r) => r.id)),
  ]);
  const skillsByAgent = new Map<string, WorkspaceSkill[]>(
    definitionsByAgent.map(([id, def]) => [
      id,
      def === null
        ? (liveSkillsByAgent.get(id) ?? []).map((row) => ({
            ...repo.skills.toSkillDefinition(row),
            files: (skillFileMap.get(row.id) ?? []).map(({ path, content }) => ({ path, content })),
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

  const [rules, styleRows, workflows, pluginBindings, rawHookFiles] = await Promise.all([
    runMemoryPolicy.injectRules
      ? (definition?.rules ?? repo.rules.listRules(db, input.agentId))
      : [],
    definition?.outputStyles ?? repo.outputStyles.listOutputStyles(db, input.agentId),
    effectiveAgent.parentId === null
      ? (definition?.workflows ?? repo.workflows.listWorkflows(db, input.agentId))
      : [],
    definition?.agent.pluginBindings ??
      repo.plugins.listAgentPluginBindings(db, input.agentId).then((rows) =>
        rows.map(({ plugin, allowHooks, allowMcp }) => ({
          pluginId: plugin.id,
          allowHooks,
          allowMcp,
        })),
      ),
    effectiveAgent.hooksEnabled
      ? (definition?.hooks.files ?? repo.hooks.listHookFiles(db, input.agentId))
      : [],
  ]);
  const hookFiles = rawHookFiles.map(({ path, content, executable }) => ({
    path,
    content,
    executable,
  }));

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

  const draftDir = await prepareOutputDraft({
    root: workspacesDir,
    slug: effectiveAgent.slug,
    conversationId: input.conversationId,
    runId: input.runId,
    ...(chosenOutput === null
      ? {}
      : { sourceRunId: chosenOutput.runId, sourcePath: chosenOutput.path }),
  });
  await refreshSessionDirectory(draftDir, sessionPaths.outputsDir);

  const resumeSessionId =
    input.replacesRunId !== undefined && input.jobForkFrom === undefined
      ? null
      : sdkState.sdkSessionId;
  const forkFromMessageUuid =
    input.replacesRunId !== undefined
      ? input.jobForkFrom
      : (sdkState.forkFromSdkMessageUuid ?? undefined);
  return {
    task: {
      prompt: taskPrompt,
      model: effectiveAgent.model,
      maxTurns: effectiveAgent.maxTurns,
      maxBudgetUsd: Number(effectiveAgent.maxBudgetUsd),
      permissionMode: permissionModeSchema.parse(effectiveAgent.permissionMode),
      mcpServers: parentServerNames,
      mcpServerIds: Object.fromEntries(serverRows.map((s) => [s.name, s.id])),
      mcpApprovalTools,
      skills: skillsWithFiles.map((s) => s.slug),
      hasWorkflows,
      extraAllowedTools: effectiveAgent.allowedTools,
      extraDisallowedTools: effectiveAgent.disallowedTools,
      ...(effectiveAgent.effort === null
        ? {}
        : { effort: effortSchema.parse(effectiveAgent.effort) }),
      allowSubAgents: hasSubAgents,
      maxFieldBytes: config.SANDBOX_MAX_FIELD_BYTES,
      plugins: runPlugins.map((p) => ({
        path: `${WORKSPACE_CONTAINER_DIR}/.claude/plugins/${p.slug}`,
        runtimeName: p.runtimeName,
        skills: p.skillNames,
        mcpServers: p.mcpServerNames,
        hasAgents: p.hasAgents,
      })),
      subAgents: effectiveChildren.map((row) => ({
        slug: row.slug,
        servers: serverNamesByAgent.get(row.id) ?? [],
        skills: (skillsByAgent.get(row.id) ?? []).map((s) => s.slug),
      })),
      userMessageUuid,
      memoryPolicy: runMemoryPolicy,
      ...(input.channelId === null ? {} : { tokenAccounting: 'channel' as const }),
      ...(resumeSessionId === null ? {} : { resumeSessionId }),
      ...(forkFromMessageUuid === undefined ? {} : { forkFromMessageUuid }),
    },
    userMessageId: userMessage.id,
    outputsHostPath: toHostWorkspacePath({ workspacesDir, hostWorkspacesDir }, draftDir),
    runUiFormat,
    timeoutMs,
  };
}
