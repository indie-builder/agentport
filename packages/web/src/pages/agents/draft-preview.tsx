import { renderWorkspace, type WorkspaceFiles } from '@agentport/core/workspace';
import {
  type AgentInput,
  knowledgeMcpEntry,
  type McpJsonArtifactEntry,
  type Server,
} from '@agentport/shared';
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { type Control, useWatch } from 'react-hook-form';
import { CodeBlock } from '../../components/code-block.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/motion-collapsible.js';
import { cn } from '../../lib/cn.js';
import { type AgentDraft, toolLines } from './shared.js';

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

const previewFieldNames = [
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
  ] = useWatch({
    control,
    name: previewFieldNames,
  });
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
    servers: servers.map((server) => ({ name: server.name, entry: previewEntry(server) })),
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

function previewEntry(server: Server): McpJsonArtifactEntry {
  if (server.kind === 'knowledge' || server.kind === 'data_domain') {
    return knowledgeMcpEntry({
      apiUrl: '<平台>',
      serverId: server.id,
      runId: '<run-id>',
      runToken: '<run-token>',
    });
  }
  if (server.kind === 'stdio') {
    return {
      command: server.command,
      args: server.args,
      env: Object.fromEntries(Object.keys(server.env).map((k) => [k, '<已配置>'])),
    };
  }
  if (server.kind === 'http') {
    return {
      type: 'http',
      url: server.url,
      headers: Object.fromEntries(Object.keys(server.headers).map((k) => [k, '<已配置>'])),
    };
  }
  return {
    type: 'http',
    url: `<平台 /mcp/${server.id}>`,
    headers: { Authorization: '<运行时注入>' },
  };
}
