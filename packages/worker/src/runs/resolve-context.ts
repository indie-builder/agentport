import type { WorkspacePlugin } from '@agentport/core';
import { resolveWorkspaceMemoryPolicy } from '@agentport/core/workspace-input';
import { type createDb, type Database, repo, schema } from '@agentport/db';
import type {
  Agent,
  AgentDefinition,
  AgentDefinitionServer,
  ExecutionSubject,
  McpJsonArtifactEntry,
  MemoryPolicy,
} from '@agentport/shared';
import { asc, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { applyAgentDefinition, resolveAgentExecutionConfig } from '../agent-snapshot.js';
import type { Config } from '../config.js';
import {
  personalMemoryBusinessIdForRun,
  projectPersonalMemory,
} from '../memory/personal-memory.js';
import { memoryMountFor, type SessionSandboxSpec } from '../sandbox/sessions.js';
import { ensureSessionWorkspace, toHostWorkspacePath } from '../session-workspace.js';
import type { WorkspaceAssemblyInput } from './workspace-assembly.js';

type AgentRow = typeof schema.agents.$inferSelect;
type ServerRow = AgentDefinitionServer;

export interface RunAgentDeps {
  db: Database;
  client: ReturnType<typeof createDb>['client'];
  config: Config;
  workspacesDir: string;
  hostWorkspacesDir: string;
  sandboxApiUrl: string;
  loadAgentPlugins: (
    agent: AgentRow,
    bindings: Agent['pluginBindings'],
    plugins: AgentDefinition['resources']['plugins'] | null,
  ) => Promise<WorkspacePlugin[]>;
  toEntry: (
    server: ServerRow,
    apiUrl: string,
    secretKey: string,
    runId: string,
    runToken: string,
  ) => Promise<McpJsonArtifactEntry>;
  writeWorkspace: (
    input: WorkspaceAssemblyInput,
  ) => Promise<{ dir: string; hasSubAgents: boolean; hasWorkflows: boolean }>;
}

export async function prepareSessionContext(input: {
  deps: RunAgentDeps;
  runId: string;
  agentId: string;
  conversationId: string;
  channelId: string | null;
  agentVersion: number | null;
  definitionSnapshot: AgentDefinition | null;
  subject: ExecutionSubject;
  runLog: Logger;
}) {
  const { db, client, workspacesDir, hostWorkspacesDir } = input.deps;
  const { agent, definition, effectiveAgent } = await resolveAgentExecutionConfig(
    db,
    {
      agentId: input.agentId,
      agentVersion: input.agentVersion,
      definitionSnapshot: input.definitionSnapshot,
    },
    { requireVersion: true, logger: input.runLog },
  );
  const resolvedMemoryPolicy = resolveWorkspaceMemoryPolicy(
    definition?.memoryPolicy ?? agent.memoryPolicy,
    { mode: 'run', channelId: input.channelId },
  );
  const runMemoryPolicy: MemoryPolicy =
    input.definitionSnapshot === null
      ? resolvedMemoryPolicy
      : { ...resolvedMemoryPolicy, writeMode: 'proposal_only' };

  const childRefs =
    definition === null
      ? await db
          .select({ id: schema.agents.id, publishedVersion: schema.agents.publishedVersion })
          .from(schema.agents)
          .where(eq(schema.agents.parentId, input.agentId))
          .orderBy(asc(schema.agents.id))
      : definition.resources.subAgents;
  const liveChildById =
    definition === null
      ? null
      : new Map(
          (
            await repo.agents.getAgentsByIds(
              db,
              childRefs.map(({ id }) => id),
            )
          ).map((row) => [row.id, row] as const),
        );
  const children = await Promise.all(
    childRefs
      .filter(({ id }) => liveChildById === null || liveChildById.get(id)?.enabled === true)
      .map(async ({ id, publishedVersion }) => {
        const version =
          publishedVersion === null
            ? null
            : await repo.agentVersions.getAgentVersion(db, id, publishedVersion);
        if (publishedVersion !== null && version === null) {
          throw new Error(`agent ${id} version ${publishedVersion} not found`);
        }
        const childDefinition = version?.definition ?? null;
        if (childDefinition !== null) {
          return {
            row: { ...applyAgentDefinition(childDefinition), enabled: true },
            definition: childDefinition,
          };
        }
        const row = liveChildById?.get(id) ?? (await repo.agents.getAgent(db, id));
        if (!row) throw new Error(`agent ${id} not found`);
        return { row, definition: null };
      }),
  );
  const enabledChildren =
    liveChildById === null ? children.filter(({ row }) => row.enabled) : children;
  const effectiveChildren = enabledChildren.map(({ row }) => row);
  const childDefinitions = new Map(
    enabledChildren.map(({ row, definition: childDef }) => [row.id, childDef]),
  );

  const personalBusinessId = personalMemoryBusinessIdForRun({
    subject: input.subject,
    channelId: input.channelId,
    policy: runMemoryPolicy,
  });
  if (personalBusinessId !== undefined) {
    await projectPersonalMemory(db, client, workspacesDir, personalBusinessId);
  }
  const sessionPaths = await ensureSessionWorkspace({
    workspacesDir,
    slug: effectiveAgent.slug,
    conversationId: input.conversationId,
    ...(personalBusinessId === undefined ? {} : { businessId: personalBusinessId }),
    subAgentSlugs: effectiveChildren.map((row) => row.slug).sort(),
  });
  if (definition !== null && definition.resources.runtimeEnvironment === null) {
    throw new Error('运行定义缺少固定的运行环境');
  }

  const toHost = (dir: string) => toHostWorkspacePath({ workspacesDir, hostWorkspacesDir }, dir);
  const spec: SessionSandboxSpec = {
    agentId: input.agentId,
    conversationId: input.conversationId,
    runtimeEnvironmentId:
      definition?.resources.runtimeEnvironment?.id ?? effectiveAgent.runtimeEnvironmentId,
    ...(definition === null || agent.isDefault
      ? {}
      : {
          runtimeEnvironmentVersionId: definition.resources.runtimeEnvironment?.versionId ?? null,
        }),
    workspaceDir: toHost(sessionPaths.workspaceDir),
    outputsDir: toHost(sessionPaths.outputsDir),
    inputsDir: toHost(sessionPaths.inputsDir),
    ...memoryMountFor(runMemoryPolicy, toHost(sessionPaths.memoryDir)),
    sessionsDir: toHost(sessionPaths.sessionsDir),
    ...(sessionPaths.personalDir === undefined
      ? {}
      : { personalDir: toHost(sessionPaths.personalDir) }),
    subAgentMemoryDirs: sessionPaths.subAgentMemoryDirs.map((dir) => ({
      slug: dir.slug,
      memoryDir: toHost(dir.memoryDir),
    })),
  };

  return {
    definition,
    effectiveAgent,
    effectiveChildren,
    childDefinitions,
    runMemoryPolicy,
    sessionPaths,
    spec,
  };
}

export type PreparedSessionContext = Awaited<ReturnType<typeof prepareSessionContext>>;
