import { renderWorkspace, type WorkspaceFiles } from '@agentport/core/workspace';
import {
  type Agent,
  type AgentInput,
  knowledgeMcpEntry,
  type McpJsonArtifactEntry,
  type Server,
} from '@agentport/shared';
import { useQueries, useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import { type Control, useWatch } from 'react-hook-form';
import { CodeBlock } from '../../../components/code-block.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../../components/motion-collapsible.js';
import { can } from '../../../lib/access.js';
import { cn } from '../../../lib/cn.js';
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
import { type AgentDraft, agentDefaults, toolLines } from '../shared.js';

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

const PREVIEW_FIELDS = [
  'slug',
  'name',
  'description',
  'model',
  'systemPrompt',
  'maxTurns',
  'permissionMode',
  'effort',
  'allowedTools',
  'disallowedTools',
] as const;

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
  const [canServers, canSkills, canPlugins, canKnowledge, canRuntimeEnvironments] = [
    can(me.data, 'servers.read'),
    can(me.data, 'skills.read'),
    can(me.data, 'plugins.read'),
    can(me.data, 'knowledge.read'),
    can(me.data, 'runtime_environments.read'),
  ];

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

  const connectorCatalog = canServers
    ? (servers.data ?? []).map((s) => ({ id: s.id, name: s.name, kind: s.kind as string }))
    : optionServers.filter((s) => s.kind !== 'knowledge');
  const skillCatalog = canSkills
    ? (skills.data ?? [])
        .filter((s) => s.status === 'published')
        .map((s) => ({
          id: s.id,
          slug: s.slug,
          name: s.name,
          description: s.description,
          body: s.body,
        }))
    : (options.data?.skills ?? []).map((s) => ({
        id: s.id,
        slug: s.slug,
        name: s.name,
        description: s.description,
        body: '',
      }));
  const pluginCatalog = canPlugins
    ? (plugins.data ?? []).map((p) => ({ id: p.id, name: p.name, hint: p.runtimeName }))
    : (options.data?.plugins ?? []).map((p) => ({ id: p.id, name: p.name, hint: p.slug }));
  const runtimeCatalog = canRuntimeEnvironments
    ? (runtimeEnvironments.data ?? []).map((e) => ({
        id: e.id,
        name: e.name,
        isDefault: e.isDefault,
      }))
    : (options.data?.runtimeEnvironments ?? []).map((e) => ({
        id: e.id,
        name: e.name,
        isDefault: false,
      }));
  const knowledgeOptions = canKnowledge
    ? (knowledgeBases.data ?? []).map((b) => ({
        id: b.serverId,
        baseId: b.id,
        label: b.name,
        slug: b.slug,
        disabled: b.status !== 'active',
        updatedAt: b.updatedAt,
      }))
    : optionServers
        .filter((s) => s.kind === 'knowledge')
        .map((s) => ({
          id: s.id,
          baseId: '',
          label: s.name,
          slug: s.name,
          disabled: false,
          updatedAt: '',
        }));

  const knowledgeServers: Server[] = knowledgeOptions
    .filter((item) => serverIds.includes(item.id))
    .map((item) => ({
      id: item.id,
      name: `kb-${item.slug}`,
      description: '',
      kind: 'knowledge',
      config: { knowledgeBaseId: item.baseId },
      createdAt: item.updatedAt,
      updatedAt: item.updatedAt,
    }));
  const boundServers = [...(canServers ? (servers.data ?? []) : []), ...knowledgeServers].filter(
    (s) => serverIds.includes(s.id),
  );
  const boundSkills = skillCatalog.filter((s) => skillIds.includes(s.id));

  const subAgentDetails = useQueries({
    queries: subAgentIds.map((id) => agentDetailQuery(id, true)),
  });
  const subAgentById = new Map(
    subAgentDetails.flatMap((q) => (q.data ? [[q.data.id, q.data] as const] : [])),
  );
  const boundSubAgents: PreviewSubAgent[] = (agents.data ?? [])
    .filter((item) => item.enabled && subAgentIds.includes(item.id))
    .map((item) => {
      const d = subAgentById.get(item.id);
      return {
        slug: d?.slug ?? item.slug ?? item.id,
        name: d?.name ?? item.name,
        description: d?.description ?? item.description,
        model: d?.model ?? agentDefaults.model,
        systemPrompt: d?.systemPrompt ?? '',
        maxTurns: d?.maxTurns ?? agentDefaults.maxTurns,
        timeoutMs: d?.timeoutMs ?? agentDefaults.timeoutMs,
        permissionMode: d?.permissionMode ?? 'default',
        effort: d?.effort ?? null,
        allowedTools: d?.allowedTools ?? [],
        disallowedTools: d?.disallowedTools ?? [],
        skills: skillCatalog.filter((s) => (d?.skillIds ?? item.skillIds ?? []).includes(s.id)),
      };
    });

  const savedSubAgents = (agents.data ?? []).filter(
    (item) => item.enabled && agent.subAgentIds.includes(item.id),
  );
  const subAgentOptions = (agents.data ?? [])
    .filter(
      (item) => item.id !== agent.id && (item.parentId === null || item.parentId === agent.id),
    )
    .map((item) => ({ id: item.id, label: item.name, hint: item.slug }));

  const serversState = canServers ? servers : options;
  const generatedIds = boundServers.filter((s) => s.kind === 'generated').map((s) => s.id);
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
    pluginCapabilities: new Map((plugins.data ?? []).map((p) => [p.id, p.capabilities])),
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

function previewEntry(server: Server): McpJsonArtifactEntry {
  if (server.kind === 'knowledge' || server.kind === 'data_domain')
    return knowledgeMcpEntry({
      apiUrl: '<平台>',
      serverId: server.id,
      runId: '<run-id>',
      runToken: '<run-token>',
    });
  if (server.kind === 'stdio')
    return {
      command: server.command,
      args: server.args,
      env: Object.fromEntries(Object.keys(server.env).map((k) => [k, '<已配置>'])),
    };
  if (server.kind === 'http')
    return {
      type: 'http',
      url: server.url,
      headers: Object.fromEntries(Object.keys(server.headers).map((k) => [k, '<已配置>'])),
    };
  return {
    type: 'http',
    url: `<平台 /mcp/${server.id}>`,
    headers: { Authorization: '<运行时注入>' },
  };
}

function DraftPreviewBody({
  view,
  control,
  servers,
  skills,
  subAgents,
}: {
  view: 'claude' | 'files';
  control: Control<AgentDraft, unknown, AgentDraft>;
  servers: Server[];
  skills: PreviewSkill[];
  subAgents: PreviewSubAgent[];
}) {
  const [
    slug,
    name,
    description,
    model,
    systemPrompt,
    maxTurns,
    permissionMode,
    effort,
    allowedTools,
    disallowedTools,
  ] = useWatch({ control, name: PREVIEW_FIELDS });
  const allowed = toolLines(allowedTools);
  const draft: WorkspaceFiles = renderWorkspace({
    agent: {
      slug,
      name,
      description,
      model,
      systemPrompt,
      maxTurns,
      permissionMode,
      effort: effort ?? null,
      allowedTools: allowed,
      disallowedTools,
    },
    servers: servers.map((s) => ({ name: s.name, entry: previewEntry(s) })),
    skills,
    subAgents,
    ...(allowed.length > 0 ? { toolsAllow: allowed } : {}),
    ...(disallowedTools.length > 0 ? { toolsDeny: disallowedTools } : {}),
  });
  const filesPreview = [
    '// .mcp.json',
    draft.mcpJson,
    `// .claude/agents/${slug || '<slug>'}.md（主智能体，仅预览）`,
    draft.agentMd,
    ...(draft.subAgents.length > 0
      ? [
          '// 子智能体文件（各用自己的配置）',
          ...draft.subAgents.map((sub) => `// .claude/agents/${sub.slug}.md`),
        ]
      : []),
  ].join('\n');

  return <CodeBlock code={view === 'claude' ? draft.claudeMd : filesPreview} maxHeight="22rem" />;
}

export function DraftPreview({
  title,
  view,
  control,
  servers,
  skills,
  subAgents,
}: {
  title: string;
  view: 'claude' | 'files';
  control: Control<AgentDraft, unknown, AgentDraft>;
  servers: Server[];
  skills: PreviewSkill[];
  subAgents: PreviewSubAgent[];
}) {
  const [open, setOpen] = useState(false);

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-item border">
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-1.5 rounded-item px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRight
          className={cn(
            'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out-soft',
            open && 'rotate-90',
          )}
          aria-hidden="true"
        />
        {title}
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted animated>
        {open ? (
          <div className="border-t p-2">
            <DraftPreviewBody
              view={view}
              control={control}
              servers={servers}
              skills={skills}
              subAgents={subAgents}
            />
          </div>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
}
