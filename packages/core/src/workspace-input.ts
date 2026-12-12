import * as S from '@agentport/shared';

import type { WorkspaceAgent, WorkspaceInput, WorkspaceSkill } from './workspace.js';

export const WORKSPACE_FILE_MODE = 0o600;
export const WORKSPACE_DIR_MODE = 0o700;

export type WorkspaceAgentRow = Record<'slug' | 'name' | 'description' | 'model' | 'systemPromptMd', string> & {
  maxTurns: number;
  permissionMode: S.AgentInput['permissionMode'];
  uiFormat: S.AgentInput['uiFormat'];
  effort: NonNullable<S.AgentInput['effort']> | null;
  allowedTools: string[];
  disallowedTools: string[];
  enabled: boolean;
  skills?: WorkspaceSkill[];
  serverNames?: string[];
};
type OutputStyleEntry = { slug: string; description: string; keepCodingInstructions: boolean; body: string };

export const toWorkspaceAgent = ({
  systemPromptMd: systemPrompt,
  enabled: _e,
  serverNames,
  skills,
  ...rest
}: WorkspaceAgentRow): WorkspaceAgent => ({
  ...rest,
  systemPrompt,
  ...(serverNames && { serverNames }),
  ...(skills && { skills }),
});
export const resolveWorkspaceMemoryPolicy = (
  value: unknown,
  context: { mode: 'preview' } | { mode: 'run'; channelId: string | null },
): S.MemoryPolicy => {
  const policy = S.resolveMemoryPolicy(value);
  return context.mode === 'run' && context.channelId !== null ? { ...policy, writeMode: 'proposal_only' } : policy;
};
export function toWorkspaceInput<
  TEntry extends S.McpJsonArtifactEntry | S.PreviewMcpJsonArtifactEntry = S.McpJsonArtifactEntry,
>(
  p: Omit<WorkspaceInput<TEntry>, 'agent' | 'subAgents' | 'skills' | 'toolsAllow' | 'toolsDeny' | 'openuiPrompt'> & {
    agent: WorkspaceAgentRow;
    skills: WorkspaceSkill[];
    subAgents: WorkspaceAgentRow[];
  },
): WorkspaceInput<TEntry> {
  const { agent, memoryPolicy } = p;
  return {
    agent: toWorkspaceAgent(agent),
    servers: p.servers,
    skills: p.skills,
    subAgents: p.subAgents.filter((row) => row.enabled).map(toWorkspaceAgent),
    ...(p.workflows?.length && { workflows: p.workflows }),
    ...(memoryPolicy?.injectRules !== false && p.rules?.length && { rules: p.rules }),
    ...(p.outputStyles?.length && { outputStyles: p.outputStyles }),
    ...(p.selectedOutputStyle && { selectedOutputStyle: p.selectedOutputStyle }),
    ...(p.hooks && Object.keys(p.hooks).length > 0 && { hooks: p.hooks }),
    ...(p.hookFiles?.length && { hookFiles: p.hookFiles }),
    ...(p.plugins?.length && { plugins: p.plugins }),
    ...(agent.allowedTools.length && { toolsAllow: agent.allowedTools }),
    ...(agent.disallowedTools.length && { toolsDeny: agent.disallowedTools }),
    ...(p.openuiTools?.length && { openuiTools: p.openuiTools }),
    ...(memoryPolicy && { memoryPolicy }),
  };
}
export const toOutputStyleSelection = (rows: Array<OutputStyleEntry & { isSelected: boolean }>) => ({
  outputStyles: rows.map(({ isSelected: _, ...rest }) => rest),
  selectedOutputStyle: rows.find((r) => r.isSelected)?.slug ?? null,
});
