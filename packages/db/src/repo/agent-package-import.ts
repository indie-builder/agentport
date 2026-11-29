import { fail } from '@agentport/core';
import type { Agent, ApiToolInput, ServerInput } from '@agentport/shared';
import { eq, inArray } from 'drizzle-orm';
import type { Database, Transaction } from '../client.js';
import { newId } from '../id.js';
import {
  agentHookFiles,
  agentOutputStyles,
  agentRules,
  agentServers,
  agentSkills,
  agents,
  agentWorkflows,
  apiTools,
  servers,
  skillFiles,
  skills,
} from '../schema.js';
import { loadLiveDefinition } from './agent-definitions.js';
import {
  assertDefinitionResources,
  insertAgentVersion,
  recordPublishedVersion,
} from './agent-versions.js';
import { type AgentWrite, toAgent } from './agents.js';
import { existsWhere, indexBy, insertOne, mapGroupBy, replaceAgentChildren } from './crud.js';
import { isPgCode } from './pg-errors.js';

export interface ImportAgentServerEntry {
  input: ServerInput;
  tools: Array<ApiToolInput & { enabled: boolean }> | undefined;
  secretKeys: string[];
  knowledge: boolean;
  dataDomain: boolean;
}

export interface ImportAgentSkillEntry {
  slug: string;
  name: string;
  description: string;
  body: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, unknown>;
  files: Array<{ path: string; content: string }>;
}

export interface ImportAgentRuleInput {
  slug: string;
  content: string;
  globs: string;
}

export interface ImportAgentStyleInput {
  slug: string;
  description: string;
  keepCodingInstructions: boolean;
  body: string;
  isSelected: boolean;
}

export interface ImportAgentWorkflowInput {
  slug: string;
  name: string;
  description: string;
  content: string;
}

export interface ImportAgentPackageInput {
  businessId: string;
  agent: {
    slug: string;
    values: Omit<AgentWrite, 'slug' | 'createdBy' | 'ownerBusinessId' | 'parentId'>;
    serverNames: string[];
    skillSlugs: string[];
  };
  servers: ImportAgentServerEntry[];
  skills: ImportAgentSkillEntry[];
  rules: ImportAgentRuleInput[];
  styles: ImportAgentStyleInput[];
  workflows: ImportAgentWorkflowInput[];
  hooks: {
    config: Record<string, unknown> | null;
    files: Array<{ path: string; content: string; executable: boolean }>;
  };
  children: Array<{
    slug: string;
    values: Omit<
      AgentWrite,
      'slug' | 'createdBy' | 'ownerBusinessId' | 'parentId' | 'runtimeEnvironmentId'
    >;
    serverNames: string[];
    skillSlugs: string[];
    rules: ImportAgentRuleInput[];
    outputStyles: ImportAgentStyleInput[];
  }>;
}

export interface ImportAgentPackageResult {
  agent: Agent;
  createdServers: string[];
  reusedServers: string[];
  createdSkills: string[];
  createdSubAgents: string[];
  warnings: string[];
}

function serverConfig(input: ServerInput): Record<string, unknown> {
  switch (input.kind) {
    case 'stdio':
      return { command: input.command, args: input.args };
    case 'http':
      return { url: input.url };
    case 'generated':
      return {
        baseUrl: input.baseUrl,
        mcpToken: crypto
          .getRandomValues(new Uint8Array(32))
          .toBase64({ alphabet: 'base64url', omitPadding: true }),
      };
  }
}

function nonSecretConfig(input: ServerInput): Record<string, unknown> {
  const { mcpToken: _mcpToken, ...config } = serverConfig(input);
  return config;
}

function configDiffers(input: ServerInput, existing: Record<string, unknown>): boolean {
  return Object.entries(nonSecretConfig(input)).some(
    ([key, value]) => JSON.stringify(existing[key]) !== JSON.stringify(value),
  );
}

function metadataKey(metadata: Record<string, unknown> | undefined): string {
  if (metadata === undefined || Object.keys(metadata).length === 0) return '';
  return JSON.stringify(metadata, (_key, value: unknown) =>
    value === null || typeof value !== 'object' || Array.isArray(value)
      ? value
      : Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  );
}

async function uniqueSlug(tx: Transaction, base: string): Promise<string> {
  if (!(await existsWhere(tx, agents, eq(agents.slug, base)))) return base;
  const candidate = (n: number) => {
    const suffix = `-${n}`;
    return `${base.slice(0, Math.min(60, 64 - suffix.length))}${suffix}`;
  };
  let n = 2;
  while (await existsWhere(tx, agents, eq(agents.slug, candidate(n)))) n += 1;
  return candidate(n);
}

const mapAgentRows = <T extends object>(
  entity: Parameters<typeof newId>[0],
  agentId: string,
  items: readonly T[],
) => items.map((item) => ({ id: newId(entity), agentId, ...item }));

async function syncImportedAgentChildren(
  tx: Transaction,
  agentId: string,
  input: {
    serverIds: string[];
    skillIds: string[];
    rules: ImportAgentRuleInput[];
    styles: ImportAgentStyleInput[];
    workflows?: ImportAgentWorkflowInput[];
    hookFiles?: Array<{ path: string; content: string; executable: boolean }>;
  },
): Promise<void> {
  await replaceAgentChildren(
    tx,
    agentServers,
    agentId,
    input.serverIds.map((serverId) => ({ agentId, serverId })),
  );
  await replaceAgentChildren(
    tx,
    agentSkills,
    agentId,
    input.skillIds.map((skillId) => ({ agentId, skillId })),
  );
  await replaceAgentChildren(tx, agentRules, agentId, mapAgentRows('rule', agentId, input.rules));
  await replaceAgentChildren(
    tx,
    agentOutputStyles,
    agentId,
    mapAgentRows('outputStyle', agentId, input.styles),
  );
  await replaceAgentChildren(
    tx,
    agentWorkflows,
    agentId,
    mapAgentRows('agentWorkflow', agentId, input.workflows ?? []),
  );
  await replaceAgentChildren(
    tx,
    agentHookFiles,
    agentId,
    mapAgentRows('agentHookFile', agentId, input.hookFiles ?? []),
  );
}

export async function importAgentPackage(
  db: Database,
  input: ImportAgentPackageInput,
  authorizeResource?: (resource: {
    kind: 'server' | 'skill';
    resourceId: string;
    ownerBusinessId: string | null;
  }) => Promise<void>,
): Promise<ImportAgentPackageResult> {
  const warnings: string[] = [];
  const created = await db
    .transaction(async (tx) => {
      const createdServers: string[] = [];
      const reusedServers: string[] = [];
      const createdSkills: string[] = [];
      const existingServers =
        input.servers.length === 0
          ? []
          : await tx
              .select()
              .from(servers)
              .where(
                inArray(
                  servers.name,
                  input.servers.map((entry) => entry.input.name),
                ),
              );
      const existingByName = indexBy(existingServers, (row) => row.name);
      const serverIdsByName = new Map(existingServers.map((row) => [row.name, row.id]));
      for (const {
        input: serverInput,
        tools,
        secretKeys,
        knowledge,
        dataDomain,
      } of input.servers) {
        const existing = existingByName.get(serverInput.name);
        if (existing !== undefined) {
          await authorizeResource?.({
            kind: 'server',
            resourceId: existing.id,
            ownerBusinessId: existing.ownerBusinessId,
          });
          if (
            (existing.kind === 'knowledge' || existing.kind === 'data_domain') &&
            serverInput.kind === 'http'
          ) {
            const label = existing.kind === 'knowledge' ? '知识库' : '数据域';
            reusedServers.push(serverInput.name);
            warnings.push(
              `「${serverInput.name}」是${label}连接，已复用对应的${label}；凭据由运行时注入，不需要重新填写`,
            );
            continue;
          }
          if (existing.kind !== serverInput.kind) {
            fail(
              'INVALID_INPUT',
              `已存在同名 Server「${serverInput.name}」，但类型不同（${existing.kind} / ${serverInput.kind}），无法复用；请先在包内改名`,
            );
          }
          reusedServers.push(serverInput.name);
          if (configDiffers(serverInput, existing.config)) {
            warnings.push(
              `已存在同名 Server「${serverInput.name}」，其配置与导入包不同，已保留原配置`,
            );
          }
          if (tools !== undefined && tools.length > 0) {
            warnings.push(
              `已存在同名 Server「${serverInput.name}」，其 ${tools.length} 个工具保留原配置，未按导入包覆盖`,
            );
          }
          continue;
        }
        const row = insertOne(
          await tx
            .insert(servers)
            .values({
              id: newId('server'),
              name: serverInput.name,
              kind: serverInput.kind,
              description: serverInput.description,
              config: serverConfig(serverInput),
              secretsEncrypted: null,
              ownerBusinessId: input.businessId,
            })
            .returning(),
          'server',
        );
        if (secretKeys.length > 0) {
          warnings.push(
            knowledge
              ? `「${serverInput.name}」是知识库连接：请在本实例的专家配置里绑定对应知识库，导出的地址与凭据不会生效`
              : dataDomain
                ? `「${serverInput.name}」是数据域连接：请在本实例的专家配置里绑定对应数据域，导出的地址与凭据不会生效`
                : `「${serverInput.name}」的密钥需要重新填写：${secretKeys.join(', ')}`,
          );
        }
        serverIdsByName.set(row.name, row.id);
        createdServers.push(row.name);
        if (tools && tools.length > 0) {
          await tx
            .insert(apiTools)
            .values(tools.map((tool) => ({ id: newId('tool'), serverId: row.id, ...tool })));
        }
      }
      const existingSkills =
        input.skills.length === 0
          ? []
          : await tx
              .select()
              .from(skills)
              .where(
                inArray(
                  skills.slug,
                  input.skills.map((skill) => skill.slug),
                ),
              );
      const existingSkillBySlug = indexBy(existingSkills, (row) => row.slug);
      const skillIdsBySlug = new Map(existingSkills.map((row) => [row.slug, row.id]));
      const existingFiles =
        existingSkills.length === 0
          ? []
          : await tx
              .select()
              .from(skillFiles)
              .where(
                inArray(
                  skillFiles.skillId,
                  existingSkills.map((skill) => skill.id),
                ),
              );
      const existingFilesBySkillId = mapGroupBy(existingFiles, (file) => file.skillId);
      for (const skillInput of input.skills) {
        const existing = existingSkillBySlug.get(skillInput.slug);
        if (existing) {
          await authorizeResource?.({
            kind: 'skill',
            resourceId: existing.id,
            ownerBusinessId: existing.ownerBusinessId,
          });
          if (
            existing.name !== skillInput.name ||
            existing.description !== skillInput.description ||
            existing.body !== skillInput.body
          ) {
            warnings.push(`已存在同名技能「${skillInput.slug}」，其内容与导入包不同，已保留原配置`);
          }
          if (
            (existing.license ?? null) !== (skillInput.license ?? null) ||
            (existing.compatibility ?? null) !== (skillInput.compatibility ?? null) ||
            metadataKey(existing.metadata) !== metadataKey(skillInput.metadata)
          ) {
            warnings.push(
              `已存在同名技能「${skillInput.slug}」，其来源信息与导入包不同，已保留原配置`,
            );
          }
          const files = existingFilesBySkillId.get(existing.id) ?? [];
          const contents = new Map(files.map((file) => [file.path, file.content]));
          if (
            files.length !== skillInput.files.length ||
            skillInput.files.some((file) => contents.get(file.path) !== file.content)
          ) {
            warnings.push(
              `已存在同名技能「${skillInput.slug}」，其资源文件与导入包不同，已保留原文件`,
            );
          }
          continue;
        }
        const { files, ...skillValues } = skillInput;
        const row = insertOne(
          await tx
            .insert(skills)
            .values({ id: newId('skill'), ...skillValues, ownerBusinessId: input.businessId })
            .returning(),
          'skill',
        );
        if (files.length > 0) {
          await tx
            .insert(skillFiles)
            .values(files.map((file) => ({ id: newId('skillFile'), skillId: row.id, ...file })));
        }
        skillIdsBySlug.set(row.slug, row.id);
        createdSkills.push(row.slug);
      }
      const slug = await uniqueSlug(tx, input.agent.slug);
      if (slug !== input.agent.slug) {
        warnings.push(`slug "${input.agent.slug}" 已存在，导入为 "${slug}"`);
      }
      const resolve = (names: string[], ids: Map<string, string>): string[] =>
        names.map((name) => ids.get(name)).filter((id): id is string => id !== undefined);
      const serverIds = resolve(input.agent.serverNames, serverIdsByName);
      const skillIds = resolve(input.agent.skillSlugs, skillIdsBySlug);
      const row = insertOne(
        await tx
          .insert(agents)
          .values({
            id: newId('agent'),
            slug,
            createdBy: input.businessId,
            ownerBusinessId: input.businessId,
            ...input.agent.values,
            hooksEnabled: false,
            hooksConfig: input.hooks.config,
          })
          .returning(),
        'agent',
      );
      await syncImportedAgentChildren(tx, row.id, {
        serverIds,
        skillIds,
        rules: input.rules,
        styles: input.styles,
        workflows: input.workflows,
        hookFiles: input.hooks.files,
      });
      const createdSubAgents: string[] = [];
      const childIds: string[] = [];
      for (const child of input.children) {
        const childSlug = await uniqueSlug(tx, child.slug);
        if (childSlug !== child.slug) {
          warnings.push(`子智能体 slug "${child.slug}" 已存在，导入为 "${childSlug}"`);
        }
        const childRow = insertOne(
          await tx
            .insert(agents)
            .values({
              id: newId('agent'),
              slug: childSlug,
              parentId: row.id,
              createdBy: input.businessId,
              ownerBusinessId: input.businessId,
              ...child.values,
            })
            .returning(),
          'sub-agent',
        );
        await syncImportedAgentChildren(tx, childRow.id, {
          serverIds: resolve(child.serverNames, serverIdsByName),
          skillIds: resolve(child.skillSlugs, skillIdsBySlug),
          rules: child.rules,
          styles: child.outputStyles,
        });
        childIds.push(childRow.id);
        createdSubAgents.push(childRow.slug);
      }
      let rootRow = row;
      for (const id of [...childIds, row.id]) {
        const definition = await loadLiveDefinition(tx, id);
        if (!definition) throw new Error('imported agent disappeared before versioning');
        if (id === row.id) await assertDefinitionResources(tx, definition);
        const version = await insertAgentVersion(tx, id, definition.agent, definition);
        const published = await recordPublishedVersion(tx, id, version);
        if (id === row.id && published) rootRow = published;
      }
      return {
        agent: toAgent(rootRow, serverIds, skillIds, childIds),
        createdServers,
        reusedServers,
        createdSkills,
        createdSubAgents,
      };
    })
    .catch((err: unknown): never => {
      if (isPgCode(err, '23505')) {
        fail('CONFLICT', '导入期间同名 Server、技能或智能体被其他请求占用，请重试');
      }
      throw err;
    });
  return { ...created, warnings };
}
