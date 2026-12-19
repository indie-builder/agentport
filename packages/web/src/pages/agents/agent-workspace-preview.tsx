import { renderWorkspace, type WorkspaceFiles } from '@agentport/core/workspace';
import { knowledgeMcpEntry, type McpJsonArtifactEntry, type Server } from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { ChevronRight, FileCode, FileText } from 'lucide-react';
import { Fragment, type ReactNode, useState } from 'react';
import { type Control, useWatch } from 'react-hook-form';

import { CodeBlock } from '../../components/code-block.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/motion-collapsible.js';
import * as St from '../../components/states.js';
import { cn } from '../../lib/cn.js';
import * as Q from '../../lib/queries.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';
import { CompactSelect } from './create-agent-dialog.js';
import * as Sh from './shared.js';

export function WorkspaceFilesBrowser(p: {
  agentId: string;
  activeFile?: string | undefined;
  onFileChange: (file: string) => unknown;
  dirty?: boolean;
  headerAction?: ReactNode;
  id?: string;
}) {
  const files = Q.useAgentFiles(p.agentId, true);
  const entries = files.data ? Sh.listWorkspaceFiles(files.data) : Sh.baseFileEntries;
  const entry = entries.find((e) => e.id === (p.activeFile ?? '.mcp.json')) ?? entries[0];
  const resolvedId = entry?.id;
  const [optimisticId, commitId] = useOptimisticValue(resolvedId ?? null);
  const selectFile = (next: string) => commitId(next, () => p.onFileChange(next));
  const groups = [...new Set(entries.map((e) => e.group))].map((label) => ({
    label,
    entries: entries.filter((e) => e.group === label),
  }));
  const notes = [
    entry?.id === '.mcp.json' && '密钥在运行时注入，此处显示为占位符。',
    p.dirty && '显示上次保存的文件；未保存内容见配置草稿。',
  ].filter((x): x is string => Boolean(x));

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-[70ch] text-sm text-muted-foreground">这里展示只读投影，编辑请到配置、专家记忆或指令。</p>
        {p.headerAction}
      </div>
      <div className="grid items-start gap-5 md:grid-cols-[220px_minmax(0,1fr)]">
        <nav aria-label="工作区文件" className="-mx-2 hidden min-w-0 md:block">
          <ul className="flex flex-col gap-0.5">
            {groups.map((g) => (
              <Fragment key={g.label}>
                <li className="min-w-0">
                  <p className="px-2 pt-1 pb-0.5 text-xs text-muted-foreground">{g.label}</p>
                </li>
                {g.entries.map((e) => (
                  <li key={e.id} className="min-w-0">
                    <ButtonPrimitive
                      aria-current={resolvedId === e.id ? 'true' : undefined}
                      onClick={() => selectFile(e.id)}
                      className={cn(
                        'flex w-full items-center rounded-icon px-2 py-1.5 text-sm transition-colors duration-150 ease-out-soft md:text-left',
                        resolvedId === e.id
                          ? 'bg-selected font-medium text-selected-foreground'
                          : 'text-muted-foreground hover:bg-hover',
                      )}
                    >
                      <span className="inline-flex min-w-0 items-center gap-1.5">
                        {e.id === '.mcp.json' ? <FileCode aria-hidden="true" /> : <FileText aria-hidden="true" />}
                        <span className="truncate" title={e.path}>
                          {e.path}
                          {e.group === '输出风格' &&
                          files.data?.selectedOutputStyle &&
                          e.id === `.claude/output-styles/${files.data.selectedOutputStyle}.md`
                            ? ' · 已启用'
                            : ''}
                        </span>
                      </span>
                    </ButtonPrimitive>
                  </li>
                ))}
              </Fragment>
            ))}
          </ul>
        </nav>
        <div className="flex min-w-0 flex-col gap-3 md:hidden">
          <CompactSelect
            value={optimisticId}
            ariaLabel="当前文件"
            placeholder="选择文件"
            className="w-full min-w-0"
            groups={groups.map((g) => ({
              label: g.label,
              options: g.entries.map((e) => ({ value: e.id, label: e.path })),
            }))}
            onValueChange={(next) => selectFile(next)}
          />
        </div>
        <div id={p.id} className="min-w-0 scroll-mt-4 cds-card-surface rounded-card bg-surface px-6 py-5">
          <div className="flex flex-col gap-3">
            {notes.map((n) => (
              <p key={n} className="rounded-item bg-chip px-3 py-2 text-sm text-muted-foreground">
                {n}
              </p>
            ))}
            {files.isPending && <St.LoadingState rows={6} />}
            {files.isError && <St.ErrorState error={files.error} onRetry={() => void files.refetch()} />}
            {!files.isPending &&
              !files.isError &&
              files.data &&
              entry &&
              (entry.content ? (
                <CodeBlock key={entry.id} code={entry.content} lineNumbers maxHeight="calc(100vh - 22rem)" />
              ) : (
                <St.EmptyState
                  variant="idle"
                  scale="inline"
                  icon={<FileText className="size-4" aria-hidden="true" />}
                  title="该文件当前没有内容"
                />
              ))}
            <p className="py-2 text-sm text-muted-foreground">
              除根文件外，路径相对 <code className="font-mono">.claude/</code>；agent md 仅供预览，不落盘。
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

type RenderInput = Parameters<typeof renderWorkspace>[0];
export type PreviewServerEntry = RenderInput['servers'][number];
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

const maskRec = (obj: Record<string, unknown>) => Object.fromEntries(Object.keys(obj).map((k) => [k, '<已配置>']));
export const previewVirtualServer = (
  name: string,
  serverId: string,
  kind: 'knowledge' | 'data_domain',
): PreviewServerEntry => ({
  name,
  kind,
  entry: knowledgeMcpEntry({ apiUrl: '<平台>', serverId, runId: '<run-id>', runToken: '<run-token>' }),
});
export function previewServerEntry(s: Server): PreviewServerEntry {
  if (s.kind === 'knowledge' || s.kind === 'data_domain') return previewVirtualServer(s.name, s.id, s.kind);
  const entry: McpJsonArtifactEntry =
    s.kind === 'stdio'
      ? { command: s.command, args: s.args, env: maskRec(s.env) }
      : s.kind === 'http'
        ? { type: 'http', url: s.url, headers: maskRec(s.headers) }
        : { type: 'http', url: `<平台 /mcp/${s.id}>`, headers: { Authorization: '<运行时注入>' } };
  return { name: s.name, kind: s.kind, entry };
}

const formatFiles = (draft: WorkspaceFiles, slug: string) =>
  [
    '// .mcp.json',
    draft.mcpJson,
    `// .claude/agents/${slug || '<slug>'}.md（主智能体，仅预览）`,
    draft.agentMd,
    ...(draft.subAgents.length > 0
      ? ['// 子智能体文件（各用自己的配置）', ...draft.subAgents.map((s) => `// .claude/agents/${s.slug}.md`)]
      : []),
  ].join('\n');

export function DraftPreview(p: {
  title: string;
  view: 'claude' | 'files';
  control: Control<Sh.AgentDraft, unknown, Sh.AgentDraft>;
  servers: PreviewServerEntry[];
  skills: NonNullable<RenderInput['skills']>;
  subAgents: NonNullable<RenderInput['subAgents']>;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        p.onOpenChange?.(next);
      }}
      className="rounded-item border"
    >
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-1.5 rounded-item px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRight
          className={cn(
            'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out-soft',
            open && 'rotate-90',
          )}
          aria-hidden="true"
        />
        {p.title}
      </CollapsibleTrigger>
      <CollapsibleContent animated>
        <div className="border-t p-2">
          <DraftPreviewBody {...p} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function DraftPreviewBody(p: {
  view: 'claude' | 'files';
  control: Control<Sh.AgentDraft, unknown, Sh.AgentDraft>;
  servers: PreviewServerEntry[];
  skills: NonNullable<RenderInput['skills']>;
  subAgents: NonNullable<RenderInput['subAgents']>;
}) {
  const [slug, name, description, model, systemPrompt, maxTurns, permissionMode, effort, allowedRaw, disallowedTools] =
    useWatch({ control: p.control, name: PREVIEW_FIELDS });
  const allowedTools = Sh.toolLines(allowedRaw);
  const draft = renderWorkspace({
    agent: {
      slug,
      name,
      description,
      model,
      systemPrompt,
      maxTurns,
      permissionMode,
      effort: effort ?? null,
      allowedTools,
      disallowedTools,
    },
    servers: p.servers,
    skills: p.skills,
    subAgents: p.subAgents,
    ...(allowedTools.length > 0 ? { toolsAllow: allowedTools } : {}),
    ...(disallowedTools.length > 0 ? { toolsDeny: disallowedTools } : {}),
  });
  return <CodeBlock code={p.view === 'claude' ? draft.claudeMd : formatFiles(draft, slug)} maxHeight="22rem" />;
}
