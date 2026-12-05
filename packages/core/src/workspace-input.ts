import {
  type AgentInput,
  type McpJsonArtifactEntry,
  type MemoryPolicy,
  type OpenUiToolDescriptor,
  type PreviewMcpJsonArtifactEntry,
  resolveMemoryPolicy,
} from '@agentport/shared';
import type {
  WorkspaceAgent,
  WorkspaceInput,
  WorkspacePlugin,
  WorkspaceSkill,
} from './workspace.js';

export const WORKSPACE_FILE_MODE = 0o600;
export const WORKSPACE_DIR_MODE = 0o700;

export interface WorkspaceAgentRow {
  slug: string;
  name: string;
  description: string;
  model: string;
  systemPromptMd: string;
  maxTurns: number;
  permissionMode: AgentInput['permissionMode'];
  uiFormat: AgentInput['uiFormat'];
  effort: NonNullable<AgentInput['effort']> | null;
  allowedTools: string[];
  disallowedTools: string[];
  enabled: boolean;
  skills?: WorkspaceSkill[];
  serverNames?: string[];
}

export function toWorkspaceAgent(row: WorkspaceAgentRow): WorkspaceAgent {
  const { systemPromptMd: systemPrompt, enabled: _e, serverNames, skills, ...rest } = row;
  return {
    ...rest,
    systemPrompt,
    ...(serverNames ? { serverNames } : {}),
    ...(skills ? { skills } : {}),
  };
}

export function resolveWorkspaceMemoryPolicy(
  value: unknown,
  context: { mode: 'preview' } | { mode: 'run'; channelId: string | null },
): MemoryPolicy {
  const policy = resolveMemoryPolicy(value);
  return context.mode === 'run' && context.channelId !== null
    ? { ...policy, writeMode: 'proposal_only' }
    : policy;
}

type OutputStyleEntry = {
  slug: string;
  description: string;
  keepCodingInstructions: boolean;
  body: string;
};

export function toWorkspaceInput<
  TEntry extends McpJsonArtifactEntry | PreviewMcpJsonArtifactEntry = McpJsonArtifactEntry,
>(params: {
  agent: WorkspaceAgentRow;
  servers: Array<{ name: string; entry: TEntry }>;
  skills: WorkspaceSkill[];
  subAgents: WorkspaceAgentRow[];
  workflows?: Array<{ slug: string; content: string }>;
  rules?: Array<{ slug: string; content: string; globs: string }>;
  outputStyles?: OutputStyleEntry[];
  selectedOutputStyle?: string | null;
  hooks?: Record<string, unknown> | null;
  hookFiles?: Array<{ path: string; content: string; executable: boolean }>;
  openuiTools?: OpenUiToolDescriptor[];
  plugins?: WorkspacePlugin[];
  memoryPolicy?: MemoryPolicy;
}): WorkspaceInput<TEntry> {
  const { agent, memoryPolicy } = params;
  return {
    agent: toWorkspaceAgent(agent),
    servers: params.servers,
    skills: params.skills,
    subAgents: params.subAgents.filter((row) => row.enabled).map(toWorkspaceAgent),
    ...(params.workflows?.length ? { workflows: params.workflows } : {}),
    ...(memoryPolicy?.injectRules !== false && params.rules?.length ? { rules: params.rules } : {}),
    ...(params.outputStyles?.length ? { outputStyles: params.outputStyles } : {}),
    ...(params.selectedOutputStyle ? { selectedOutputStyle: params.selectedOutputStyle } : {}),
    ...(params.hooks && Object.keys(params.hooks).length > 0 ? { hooks: params.hooks } : {}),
    ...(params.hookFiles?.length ? { hookFiles: params.hookFiles } : {}),
    ...(params.plugins?.length ? { plugins: params.plugins } : {}),
    ...(agent.allowedTools.length > 0 ? { toolsAllow: agent.allowedTools } : {}),
    ...(agent.disallowedTools.length > 0 ? { toolsDeny: agent.disallowedTools } : {}),
    ...(params.openuiTools?.length ? { openuiTools: params.openuiTools } : {}),
    ...(memoryPolicy ? { memoryPolicy } : {}),
  };
}

export function toOutputStyleSelection(rows: Array<OutputStyleEntry & { isSelected: boolean }>): {
  outputStyles: OutputStyleEntry[];
  selectedOutputStyle: string | null;
} {
  return {
    outputStyles: rows.map(({ slug, description, keepCodingInstructions, body }) => ({
      slug,
      description,
      keepCodingInstructions,
      body,
    })),
    selectedOutputStyle: rows.find((r) => r.isSelected)?.slug ?? null,
  };
}
