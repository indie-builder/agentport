import type { Agent, AgentInput, Server } from '@agentport/shared';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { type Control, useWatch } from 'react-hook-form';
import { can } from '../../../lib/access.js';
import { runtimeEnvironmentOptions } from '../../../lib/format.js';
import {
  agentDetailQuery,
  meQuery,
  toolsQuery,
  useAgentOptions,
  useDrainPages,
  useExperts,
  useKnowledgeBases,
  usePlugins,
  useRuntimeEnvironments,
  useServers,
  useSkills,
} from '../../../lib/queries.js';
import { type AgentDraft, agentDefaults } from '../shared.js';

type PreviewSkill = { slug: string; name: string; description: string; body: string };
type PreviewSubAgent = {
  slug: string;
  name: string;
  description: string;
  model: string;
  systemPrompt: string;
  maxTurns: number;
  timeoutMs: number;
  permissionMode: AgentInput['permissionMode'];
  effort?: AgentInput['effort'] | null;
  allowedTools: string[];
  disallowedTools: string[];
  skills?: PreviewSkill[];
};

export function useAgentCatalogs({
  agent,
  control,
  canBindings,
}: {
  agent: Agent;
  control: Control<AgentDraft, unknown, AgentDraft>;
  canBindings: boolean;
}) {
  const me = useQuery(meQuery);
  const canServers = can(me.data, 'servers.read');
  const canSkills = can(me.data, 'skills.read');
  const canPlugins = can(me.data, 'plugins.read');
  const canKnowledge = can(me.data, 'knowledge.read');
  const canRuntimeEnvironments = can(me.data, 'runtime_environments.read');

  const options = useAgentOptions(canBindings);
  const servers = useServers(canServers);
  const knowledgeBases = useKnowledgeBases(canKnowledge);
  const skills = useSkills({ enabled: canSkills });
  const plugins = usePlugins({ enabled: canPlugins });
  const agents = useExperts();
  const runtimeEnvironments = useRuntimeEnvironments(canRuntimeEnvironments);
  useDrainPages(skills);
  useDrainPages(plugins);
  useDrainPages(servers);
  useDrainPages(runtimeEnvironments);

  const [serverIds, skillIds, subAgentIds] = useWatch({
    control,
    name: ['serverIds', 'skillIds', 'subAgentIds'],
  });

  const optionServers = options.data?.servers ?? [];
  const connectorCatalog = useMemo(
    () =>
      canServers
        ? (servers.data ?? []).map((server) => ({
            id: server.id,
            name: server.name,
            kind: server.kind as string,
          }))
        : optionServers.filter((server) => server.kind !== 'knowledge'),
    [canServers, servers.data, optionServers],
  );
  const skillCatalog = useMemo(
    () =>
      canSkills
        ? (skills.data ?? [])
            .filter((skill) => skill.status === 'published')
            .map((skill) => ({
              id: skill.id,
              slug: skill.slug,
              name: skill.name,
              description: skill.description,
              body: skill.body,
            }))
        : (options.data?.skills ?? []).map((skill) => ({
            id: skill.id,
            slug: skill.slug,
            name: skill.name,
            description: skill.description,
            body: '',
          })),
    [canSkills, skills.data, options.data],
  );
  const pluginCatalog = useMemo(
    () =>
      canPlugins
        ? (plugins.data ?? []).map((plugin) => ({
            id: plugin.id,
            name: plugin.name,
            hint: plugin.runtimeName,
          }))
        : (options.data?.plugins ?? []).map((plugin) => ({
            id: plugin.id,
            name: plugin.name,
            hint: plugin.slug,
          })),
    [canPlugins, plugins.data, options.data],
  );
  const runtimeCatalog = useMemo(
    () =>
      canRuntimeEnvironments
        ? (runtimeEnvironments.data ?? []).map((env) => ({
            id: env.id,
            name: env.name,
            isDefault: env.isDefault,
          }))
        : (options.data?.runtimeEnvironments ?? []).map((env) => ({
            id: env.id,
            name: env.name,
            isDefault: false,
          })),
    [canRuntimeEnvironments, runtimeEnvironments.data, options.data],
  );

  const knowledgeOptions = useMemo(
    () =>
      canKnowledge
        ? (knowledgeBases.data ?? []).map((base) => ({
            id: base.serverId,
            baseId: base.id,
            label: base.name,
            slug: base.slug,
            disabled: base.status !== 'active',
            updatedAt: base.updatedAt,
          }))
        : optionServers
            .filter((server) => server.kind === 'knowledge')
            .map((server) => ({
              id: server.id,
              baseId: '',
              label: server.name,
              slug: server.name,
              disabled: false,
              updatedAt: '',
            })),
    [canKnowledge, knowledgeBases.data, optionServers],
  );

  const knowledgeServers = useMemo<Server[]>(
    () =>
      knowledgeOptions
        .filter((item) => serverIds.includes(item.id))
        .map((item) => ({
          id: item.id,
          name: `kb-${item.slug}`,
          description: '',
          kind: 'knowledge',
          config: { knowledgeBaseId: item.baseId },
          createdAt: item.updatedAt,
          updatedAt: item.updatedAt,
        })),
    [knowledgeOptions, serverIds],
  );

  const boundServers = useMemo(
    () =>
      [...(canServers ? (servers.data ?? []) : []), ...knowledgeServers].filter((server) =>
        serverIds.includes(server.id),
      ),
    [canServers, servers.data, knowledgeServers, serverIds],
  );
  const boundSkills = useMemo(
    () => skillCatalog.filter((skill) => skillIds.includes(skill.id)),
    [skillCatalog, skillIds],
  );
  const subAgentDetails = useQueries({
    queries: subAgentIds.map((id) => agentDetailQuery(id, true)),
  });
  const subAgentById = new Map(
    subAgentDetails.flatMap((query) => (query.data ? [[query.data.id, query.data] as const] : [])),
  );
  const boundSubAgents = useMemo<PreviewSubAgent[]>(
    () =>
      (agents.data ?? [])
        .filter((item) => item.enabled && subAgentIds.includes(item.id))
        .map((item) => {
          const detail = subAgentById.get(item.id);
          return {
            slug: detail?.slug ?? item.slug ?? item.id,
            name: detail?.name ?? item.name,
            description: detail?.description ?? item.description,
            model: detail?.model ?? agentDefaults.model,
            systemPrompt: detail?.systemPrompt ?? '',
            maxTurns: detail?.maxTurns ?? agentDefaults.maxTurns,
            timeoutMs: detail?.timeoutMs ?? agentDefaults.timeoutMs,
            permissionMode: detail?.permissionMode ?? 'default',
            effort: detail?.effort ?? null,
            allowedTools: detail?.allowedTools ?? [],
            disallowedTools: detail?.disallowedTools ?? [],
            skills: skillCatalog.filter((skill) =>
              (detail?.skillIds ?? item.skillIds ?? []).includes(skill.id),
            ),
          };
        }),
    [agents.data, subAgentIds, skillCatalog, subAgentById],
  );
  const savedSubAgents = useMemo(
    () => (agents.data ?? []).filter((item) => item.enabled && agent.subAgentIds.includes(item.id)),
    [agents.data, agent.subAgentIds],
  );
  const subAgentOptions = (agents.data ?? [])
    .filter(
      (item) => item.id !== agent.id && (item.parentId === null || item.parentId === agent.id),
    )
    .map((item) => ({ id: item.id, label: item.name, hint: item.slug }));

  const serversState = canServers ? servers : options;
  const generatedIds = boundServers
    .filter((server) => server.kind === 'generated')
    .map((server) => server.id);
  const toolQueries = useQueries({ queries: generatedIds.map((id) => toolsQuery(id)) });
  const toolCount = toolQueries.reduce(
    (sum, q) => sum + (q.data?.filter((t) => t.enabled).length ?? 0),
    0,
  );
  const toolCountPending = serversState.isPending || toolQueries.some((q) => q.isPending);
  const toolCountUnknown = serversState.isError || toolQueries.some((q) => q.isError);
  const unknownServerCount = boundServers.length - generatedIds.length;
  const serverToolSummary =
    serverIds.length === 0
      ? '将获得 0 个工具'
      : toolCountUnknown
        ? '工具数量未知'
        : toolCountPending
          ? '工具数量加载中…'
          : `将获得 ${toolCount} 个工具${unknownServerCount > 0 ? ` · 另 ${unknownServerCount} 个 server 连接后确定` : ''}`;

  return {
    canPlugins,
    canKnowledge,
    connectorCatalog,
    skillCatalog,
    pluginCatalog,
    runtimeCatalog,
    runtimeEnvironmentItems: runtimeEnvironmentOptions(runtimeCatalog),
    knowledgeOptions,
    knowledgeIds: useMemo(
      () => new Set(knowledgeOptions.map((item) => item.id)),
      [knowledgeOptions],
    ),
    pluginCapabilities: new Map(
      (plugins.data ?? []).map((plugin) => [plugin.id, plugin.capabilities]),
    ),
    serversState,
    skillsState: canSkills ? skills : options,
    pluginsState: canPlugins ? plugins : options,
    knowledgeState: canKnowledge ? knowledgeBases : options,
    runtimeState: canRuntimeEnvironments ? runtimeEnvironments : options,
    agents,
    boundServers,
    boundSkills,
    boundSubAgents,
    savedSubAgents,
    subAgentOptions,
    generatedIds,
    toolQueries,
    serverToolSummary,
  };
}

export type AgentCatalogs = ReturnType<typeof useAgentCatalogs>;
