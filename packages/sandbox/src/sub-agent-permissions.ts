import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { allowTool, denyTool } from './pre-tool-hook.js';

export interface SubAgentBoundary {
  /** 主会话自己绑定的 server；工作区 .mcp.json 是父 + 启用子级的并集。 */
  servers: Set<string>;
  skills: Set<string>;
  pluginSkills?: Set<string>;
  subAgents: Map<string, { servers: Set<string>; skills: Set<string> }>;
}

/** MCP 工具名 `mcp__<server>__<tool>`；server 名本身可能含 `__`，取最长匹配前缀。 */
function serverOf(toolName: string, known: Set<string>): string | null {
  if (!toolName.startsWith('mcp__')) return null;
  let match: string | null = null;
  for (const server of known) {
    if (
      toolName.startsWith(`mcp__${server}__`) &&
      (match === null || server.length > match.length)
    ) {
      match = server;
    }
  }
  return match;
}

function skillOf(toolInput: unknown): string | null {
  const value =
    typeof toolInput === 'object' && toolInput !== null
      ? (toolInput as { skill?: unknown }).skill
      : null;
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/^\//, '');
  return normalized.length > 0 ? normalized : null;
}

const allowedSkill = (skill: string, allowed: Set<string>): boolean => {
  if (allowed.has(skill)) return true;
  const colon = skill.indexOf(':');
  return colon > 0 && allowed.has(skill.slice(0, colon));
};

const isPluginSkill = (skill: string, pluginSkills?: Set<string>): boolean => {
  const colon = skill.indexOf(':');
  if (!pluginSkills || colon <= 0) return false;
  const prefix = `${skill.slice(0, colon)}:`;
  for (const name of pluginSkills) if (name.startsWith(prefix)) return true;
  return false;
};

export function createSubAgentBoundaryHook(boundary: SubAgentBoundary): HookCallback {
  const knownServers = new Set([
    ...boundary.servers,
    ...[...boundary.subAgents.values()].flatMap((sub) => [...sub.servers]),
  ]);
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const subAgent =
      input.agent_id === undefined ? null : boundary.subAgents.get(input.agent_type ?? '');
    if (input.agent_id !== undefined && subAgent === undefined) return {};
    if (input.tool_name === 'Skill') {
      const skill = skillOf(input.tool_input);
      if (skill === null) return {};
      if (isPluginSkill(skill, boundary.pluginSkills)) {
        return subAgent === null
          ? allowTool()
          : denyTool(`Skill ${skill} comes from a plugin, which is not bound to sub-agents.`);
      }
      return allowedSkill(skill, subAgent?.skills ?? boundary.skills)
        ? allowTool()
        : denyTool(`Skill ${skill} is not bound to this agent.`);
    }
    const server = serverOf(input.tool_name, knownServers);
    if (server === null) return {};
    return (subAgent?.servers ?? boundary.servers).has(server)
      ? allowTool()
      : denyTool(`MCP server ${server} is not bound to this agent.`);
  };
}
