import { fail } from '@agentport/core';
import type { agentOutputStyles, agentRules, servers, skills } from '@agentport/db';
import type { Agent } from '@agentport/shared';
import {
  AGENT_PACKAGE_LIMITS,
  findSkillResourcePathConflict,
  knowledgeTokenEnv,
  mcpEndpointPath,
  skillFileInputSchema,
} from '@agentport/shared';
import { unsupportedAllowedTool } from '../write.js';

export type ServerRow = typeof servers.$inferSelect;
export type SkillRow = typeof skills.$inferSelect;
export type RuleRow = typeof agentRules.$inferSelect;
export type StyleRow = typeof agentOutputStyles.$inferSelect;

export interface AgentPackageImportResult {
  agent: Agent;
  createdServers: string[];
  reusedServers: string[];
  createdSkills: string[];
  createdSubAgents: string[];
  warnings: string[];
}

export interface AgentPackageFiles {
  files: Record<string, string>;
  slug: string;
  warnings: string[];
  executablePaths?: readonly string[];
}

export interface PackageResourceAuthorization {
  kind: 'server' | 'skill' | 'plugin' | 'runtime_environment';
  resourceId: string;
  ownerBusinessId: string | null;
}

export interface PackageAuthorization {
  authorizeResource?: (resource: PackageResourceAuthorization) => Promise<void>;
}

export interface ImportCounts {
  servers: number;
  skills: number;
  files: number;
  workflows: number;
  rules: number;
  outputStyles: number;
  hookFiles: number;
  subAgents: number;
}

export function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = out.get(key);
    if (list) list.push(row);
    else out.set(key, [row]);
  }
  return out;
}

export function assertLimit(
  count: number,
  max: number,
  message: string,
  code: 'INVALID_INPUT' | 'CONFLICT' = 'INVALID_INPUT',
): void {
  if (count > max) fail(code, message);
}

export function checkAllowedTools(tools: string[], path: string): string[] {
  const reason = unsupportedAllowedTool(tools);
  if (reason !== undefined) fail('INVALID_INPUT', reason, { path: `${path}/allowedTools` });
  return tools;
}

export function assertSkillResourcePaths(
  skill: string,
  files: Array<{ path: string; content: string }>,
  mode: 'import' | 'export' = 'import',
): Array<{ path: string; content: string }> {
  assertLimit(
    files.length,
    AGENT_PACKAGE_LIMITS.skillFiles,
    `技能「${skill}」的资源文件超过 ${AGENT_PACKAGE_LIMITS.skillFiles} 个，请减少后重试`,
    mode === 'export' ? 'CONFLICT' : 'INVALID_INPUT',
  );
  for (const file of files) {
    const parsed = skillFileInputSchema.shape.path.safeParse(file.path);
    if (!parsed.success) {
      const reason = parsed.error.issues[0]?.message ?? '路径格式不合法';
      fail('INVALID_INPUT', `技能「${skill}」的资源路径「${file.path}」不合法：${reason}`, {
        path: `.claude/skills/${skill}/${file.path}`,
      });
    }
  }
  const conflict = findSkillResourcePathConflict(files.map((file) => file.path));
  if (conflict !== undefined) {
    fail('INVALID_INPUT', `技能「${skill}」的资源路径「${conflict.path}」冲突或占用了 SKILL.md`, {
      path: `.claude/skills/${skill}/${conflict.path}`,
    });
  }
  return files;
}

export function dataDomainTokenEnv(serverName: string): string {
  return `DATA_DOMAIN_${serverName.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_TOKEN`;
}

export function managedPackageEntries(
  row: Pick<ServerRow, 'id' | 'name' | 'description' | 'kind'>,
  selfUrl: string,
) {
  const url = `${selfUrl.replace(/\/$/, '')}${mcpEndpointPath(row.id)}`;
  const tokenEnv =
    row.kind === 'knowledge' ? knowledgeTokenEnv(row.name) : dataDomainTokenEnv(row.name);
  return {
    server: {
      name: row.name,
      description: row.description,
      kind: 'http' as const,
      url,
      secretKeys: [tokenEnv],
    },
    mcpEntry: {
      type: 'http' as const,
      url,
      headers: { Authorization: `Bearer \${${tokenEnv}}` },
    },
  };
}
