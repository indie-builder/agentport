import { fail } from '@agentport/core';
import { assertSafeUrl, assertServerEndpoint } from '@agentport/core/net-guard';
import type { Database } from '@agentport/db';
import { repo, servers } from '@agentport/db';
import type { AgentInput, PackageServer, ServerInput } from '@agentport/shared';
import { knowledgeTokenEnv, mcpEndpointPath } from '@agentport/shared';
import { and, inArray } from 'drizzle-orm';
import { toAgentConfigValues } from '../write.js';
import type { parseAgentPackage } from './parse.js';
import {
  type AgentPackageImportResult,
  dataDomainTokenEnv,
  type ImportCounts,
  type PackageAuthorization,
} from './shared.js';

type ParsedPackage = ReturnType<typeof parseAgentPackage>;

function toServerInput(entry: PackageServer): ServerInput {
  const base = { name: entry.name, description: entry.description };
  switch (entry.kind) {
    case 'stdio':
      return { ...base, kind: 'stdio', command: entry.command, args: entry.args, env: {} };
    case 'http':
      return { ...base, kind: 'http', url: entry.url, headers: {} };
    case 'generated':
      return { ...base, kind: 'generated', baseUrl: entry.baseUrl, headers: {} };
  }
}

function toAgentValues(
  input: Omit<AgentInput, 'serverIds' | 'skillIds' | 'subAgentIds' | 'runtimeEnvironmentId'>,
  runtimeEnvironmentId: string | null = null,
) {
  return toAgentConfigValues({ ...input, runtimeEnvironmentId });
}

async function resolveRuntimeEnvironmentId(
  db: Database,
  explicitId: string | undefined,
  packageName: string | undefined,
): Promise<string | null> {
  if (explicitId === undefined && packageName === undefined) return null;
  const environment =
    explicitId !== undefined
      ? await repo.runtimeEnvironments.getRuntimeEnvironment(db, explicitId)
      : packageName === undefined
        ? null
        : await repo.runtimeEnvironments.getRuntimeEnvironmentByName(db, packageName);
  if (environment === null) {
    fail(
      'INVALID_REFERENCE',
      explicitId !== undefined
        ? '导入时选择的运行环境不存在，请刷新后重新选择'
        : `导入包绑定的运行环境「${packageName}」在本机不存在；请先创建同名环境，或选择目标环境后重试`,
    );
  }
  if (
    (await repo.runtimeEnvironments.resolveOnlineRuntimeEnvironment(db, environment.id)) === null
  ) {
    fail(
      'INVALID_REFERENCE',
      `运行环境「${environment.name}」还没有可用的线上版本；请先完成构建并发布后再导入`,
    );
  }
  return environment.id;
}

export async function importAgentPackage(
  db: Database,
  parsed: ParsedPackage,
  options: {
    nodeEnv: string;
    selfUrl: string;
    businessId: string;
    privateHostAllowlist?: string | undefined;
    runtimeEnvironmentId?: string | undefined;
  },
  authorization?: PackageAuthorization,
): Promise<AgentPackageImportResult & { counts: ImportCounts }> {
  const runtimeEnvironmentId = await resolveRuntimeEnvironmentId(
    db,
    options.runtimeEnvironmentId,
    parsed.runtimeEnvironmentName,
  );
  if (runtimeEnvironmentId !== null && authorization?.authorizeResource !== undefined) {
    const environment = await repo.runtimeEnvironments.getRuntimeEnvironmentRow(
      db,
      runtimeEnvironmentId,
    );
    if (environment !== null) {
      await authorization.authorizeResource({
        kind: 'runtime_environment',
        resourceId: environment.id,
        ownerBusinessId: environment.ownerBusinessId,
      });
    }
  }
  const serverEntries = parsed.servers.map((entry) => ({
    input: toServerInput(entry),
    tools: entry.kind === 'generated' ? entry.tools : undefined,
    secretKeys: entry.secretKeys,
    knowledge: entry.kind === 'http' && entry.secretKeys.includes(knowledgeTokenEnv(entry.name)),
    dataDomain: entry.kind === 'http' && entry.secretKeys.includes(dataDomainTokenEnv(entry.name)),
  }));
  const knownManaged = new Map<string, string>();
  const managedNames = serverEntries
    .filter((entry) => entry.knowledge || entry.dataDomain)
    .map((entry) => entry.input.name);
  if (managedNames.length > 0) {
    const rows = await db
      .select({ id: servers.id, name: servers.name, kind: servers.kind })
      .from(servers)
      .where(
        and(
          inArray(servers.name, managedNames),
          inArray(servers.kind, ['knowledge', 'data_domain']),
        ),
      );
    for (const row of rows) {
      knownManaged.set(
        `${row.kind}:${row.name}`,
        `${options.selfUrl.replace(/\/$/, '')}${mcpEndpointPath(row.id)}`,
      );
    }
  }
  for (const { input, knowledge, dataDomain } of serverEntries) {
    if (
      input.kind === 'http' &&
      ((knowledge && knownManaged.get(`knowledge:${input.name}`) === input.url) ||
        (dataDomain && knownManaged.get(`data_domain:${input.name}`) === input.url))
    ) {
      continue;
    }
    if (input.kind === 'http') await assertSafeUrl(input.url, options.nodeEnv);
    else if (input.kind === 'generated') {
      await assertServerEndpoint(input.baseUrl, {
        nodeEnv: options.nodeEnv,
        allowlist: options.privateHostAllowlist ?? '',
      });
    }
  }
  const created = await repo.agentPackageImport.importAgentPackage(
    db,
    {
      businessId: options.businessId,
      agent: {
        slug: parsed.agent.input.slug,
        values: toAgentValues(parsed.agent.input, runtimeEnvironmentId),
        serverNames: parsed.agent.serverNames,
        skillSlugs: parsed.agent.skillSlugs,
      },
      servers: serverEntries,
      skills: parsed.skills,
      rules: parsed.rules,
      styles: parsed.styles,
      workflows: parsed.workflows,
      hooks: parsed.hooks,
      children: parsed.children.map((child) => ({
        slug: child.input.slug,
        values: toAgentValues(child.input),
        serverNames: child.serverNames,
        skillSlugs: child.skillSlugs,
        rules: child.rules,
        outputStyles: child.outputStyles,
      })),
    },
    authorization?.authorizeResource,
  );
  return {
    ...created,
    counts: {
      servers: serverEntries.length,
      skills: parsed.skills.length,
      files: parsed.skills.reduce((count, skill) => count + skill.files.length, 0),
      workflows: parsed.workflows.length,
      rules:
        parsed.rules.length +
        parsed.children.reduce((count, child) => count + child.rules.length, 0),
      outputStyles:
        parsed.styles.length +
        parsed.children.reduce((count, child) => count + child.outputStyles.length, 0),
      hookFiles: parsed.hooks.files.length,
      subAgents: created.createdSubAgents.length,
    },
  };
}
