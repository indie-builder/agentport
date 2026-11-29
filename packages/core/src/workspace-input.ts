import type * as s from '@agentport/shared';
import * as sh from '@agentport/shared';
import type { WorkspaceAgent, WorkspaceInput, WorkspaceSkill } from './workspace.js';

export const WORKSPACE_FILE_MODE = 0o600;
export const WORKSPACE_DIR_MODE = 0o700;

export type WorkspaceAgentRow = Omit<WorkspaceAgent, 'systemPrompt' | 'effort'> & {
  description: string;
  systemPromptMd: string;
  permissionMode: s.AgentInput['permissionMode'];
  uiFormat: s.AgentInput['uiFormat'];
  effort: NonNullable<s.AgentInput['effort']> | null;
  allowedTools: string[];
  disallowedTools: string[];
  enabled: boolean;
};

export function toWorkspaceAgent(row: WorkspaceAgentRow): WorkspaceAgent {
  const { systemPromptMd, enabled: _enabled, serverNames, skills, ...rest } = row;
  return {
    ...rest,
    systemPrompt: systemPromptMd,
    ...(serverNames && { serverNames }),
    ...(skills && { skills }),
  };
}

export function resolveWorkspaceMemoryPolicy(
  value: unknown,
  context: { mode: 'preview' } | { mode: 'run'; channelId: string | null },
): s.MemoryPolicy {
  const policy = sh.resolveMemoryPolicy(value);
  return context.mode === 'run' && context.channelId !== null
    ? { ...policy, writeMode: 'proposal_only' }
    : policy;
}

export function toWorkspaceInput<
  TEntry extends s.McpJsonArtifactEntry | s.PreviewMcpJsonArtifactEntry = s.McpJsonArtifactEntry,
>(
  params: Omit<
    WorkspaceInput<TEntry>,
    'agent' | 'subAgents' | 'rules' | 'toolsAllow' | 'toolsDeny'
  > & {
    agent: WorkspaceAgentRow;
    skills: WorkspaceSkill[];
    subAgents: WorkspaceAgentRow[];
    rules?: Array<{ slug: string; content: string; globs: string }>;
  },
): WorkspaceInput<TEntry> {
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
    ...(memoryPolicy && { memoryPolicy }),
  };
}

export const toOutputStyleSelection = (
  rows: Array<{
    slug: string;
    description: string;
    keepCodingInstructions: boolean;
    body: string;
    isSelected: boolean;
  }>,
) => ({
  outputStyles: rows.map(({ isSelected: _selected, ...style }) => style),
  selectedOutputStyle: rows.find((r) => r.isSelected)?.slug ?? null,
});
