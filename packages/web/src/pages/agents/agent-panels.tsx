import { renderWorkspace, type WorkspaceFiles } from '@agentport/core/workspace';
import {
  type AgentInput,
  knowledgeMcpEntry,
  type McpJsonArtifactEntry,
  type PermissionId,
  type Server,
} from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { ChevronRight, FileCode, FileText } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { type ComponentType, Fragment, type ReactNode, useState } from 'react';
import { type Control, useWatch } from 'react-hook-form';
import { HooksPanel } from '../../components/agent/hooks-panel.js';
import { WorkflowsPanel } from '../../components/agent/workflow-panel.js';
import { CodeBlock } from '../../components/code-block.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { OutputStylesPanel, RulesPanel } from '../../components/memory/memory-panel.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/motion-collapsible.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select.js';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { hasAnyGrant } from '../../lib/access.js';
import { cn } from '../../lib/cn.js';
import type { AgentInstruction } from '../../lib/detail-tabs.js';
import { useAgentFiles } from '../../lib/queries.js';
import { useEditStateNotify } from '../../lib/use-edit-state-notify.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';
import {
  type AgentDraft,
  availableInstructions,
  baseFileEntries,
  listWorkspaceFiles,
  toolLines,
} from './shared.js';

const WRITE_PERMS: Record<AgentInstruction, PermissionId> = {
  rules: 'agents.rules.write',
  styles: 'agents.styles.write',
  workflows: 'agents.workflows.write',
  hooks: 'agents.hooks.write',
};
type PanelProps = {
  agentId: string;
  canWrite: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onPendingChange: (pending: boolean) => void;
};
const PANELS: Record<AgentInstruction, ComponentType<PanelProps>> = {
  rules: RulesPanel,
  styles: OutputStylesPanel,
  workflows: WorkflowsPanel,
  hooks: HooksPanel,
};

export function AgentInstructions({
  agentId,
  permissions,
  instruction,
  isSubAgent = false,
  onInstructionChange,
  onDirtyChange,
  onPendingChange,
}: {
  agentId: string;
  permissions: readonly PermissionId[];
  instruction: AgentInstruction;
  isSubAgent?: boolean;
  onInstructionChange: (next: AgentInstruction) => void;
  onDirtyChange: (dirty: boolean) => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const options = availableInstructions(permissions, isSubAgent);
  const Panel = PANELS[instruction];
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [nextInst, setNextInst] = useState<AgentInstruction | null>(null);
  useEditStateNotify(dirty, pending, onDirtyChange, onPendingChange);

  const switchTo = (next: AgentInstruction) => {
    if (next === instruction || pending) return;
    if (dirty) setNextInst(next);
    else onInstructionChange(next);
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {options.length > 1 && (
        <Tabs value={instruction} onValueChange={(next) => switchTo(next as AgentInstruction)}>
          <TabsList aria-label="指令类型">
            {options.map((i) => (
              <TabsTrigger
                key={i.id}
                value={i.id}
                aria-disabled={pending}
                title={pending ? '正在保存，稍后可切换' : undefined}
                className={
                  pending ? 'cursor-not-allowed aria-disabled:pointer-events-auto' : undefined
                }
              >
                {i.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      )}
      <div className="min-w-0 cds-card-surface rounded-card bg-surface px-6 py-5">
        <Panel
          agentId={agentId}
          canWrite={hasAnyGrant(permissions, WRITE_PERMS[instruction])}
          onDirtyChange={setDirty}
          onPendingChange={setPending}
        />
      </div>
      <ConfirmDialog
        open={nextInst !== null}
        onClose={() => setNextInst(null)}
        title="放弃未保存的修改并切换？"
        description="当前指令还有未保存的内容，切换后会丢失。"
        confirmLabel="放弃并切换"
        confirmDisabled={pending}
        onConfirm={async () => {
          if (nextInst) {
            onInstructionChange(nextInst);
            setNextInst(null);
          }
        }}
      />
    </div>
  );
}

export function WorkspaceFilesBrowser({
  agentId,
  activeFile,
  onFileChange,
  dirty = false,
  headerAction,
  id,
}: {
  agentId: string;
  activeFile?: string | undefined;
  onFileChange: (file: string) => void;
  dirty?: boolean;
  headerAction?: ReactNode;
  id?: string;
}) {
  const files = useAgentFiles(agentId, true);
  const entries = files.data ? listWorkspaceFiles(files.data) : baseFileEntries;
  const entry = entries.find((e) => e.id === (activeFile ?? '.mcp.json')) ?? entries[0];
  const resolvedId = entry?.id;
  const [optimisticId, commitId] = useOptimisticValue(resolvedId ?? null);
  const selectFile = (next: string) => commitId(next, () => onFileChange(next));
  const groups = [...new Set(entries.map((e) => e.group))];
  const disabled = files.isPending || files.isError || !files.data;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-[70ch] text-sm text-muted-foreground">
          这里展示只读投影，编辑请到配置、专家记忆或指令。
        </p>
        {headerAction}
      </div>
      <div className="grid items-start gap-5 md:grid-cols-[220px_minmax(0,1fr)]">
        <nav aria-label="工作区文件" className="-mx-2 hidden min-w-0 md:block">
          <ul className="flex flex-col gap-0.5">
            {groups.map((group) => (
              <Fragment key={group}>
                <li className="min-w-0">
                  <p className="px-2 pt-1 pb-0.5 text-xs text-muted-foreground">{group}</p>
                </li>
                {entries
                  .filter((e) => e.group === group)
                  .map((e) => (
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
                          {e.id === '.mcp.json' ? (
                            <FileCode aria-hidden="true" />
                          ) : (
                            <FileText aria-hidden="true" />
                          )}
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
          <Select
            value={optimisticId}
            items={entries.map((e) => ({ value: e.id, label: e.path }))}
            onValueChange={(next, details) => (next === null ? details.cancel() : selectFile(next))}
          >
            <SelectTrigger className="w-full min-w-0" aria-label="当前文件">
              <SelectValue className="truncate" placeholder="选择文件" />
            </SelectTrigger>
            <SelectContent>
              {groups.map((group) => (
                <SelectGroup key={group}>
                  <SelectGroupLabel>{group}</SelectGroupLabel>
                  {entries
                    .filter((e) => e.group === group)
                    .map((e) => (
                      <SelectItem key={e.id} value={e.id}>
                        {e.path}
                      </SelectItem>
                    ))}
                </SelectGroup>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div
          id={id}
          className="min-w-0 scroll-mt-4 cds-card-surface rounded-card bg-surface px-6 py-5"
        >
          <div className="flex flex-col gap-3">
            {entry?.id === '.mcp.json' && (
              <p className="rounded-item bg-chip px-3 py-2 text-sm text-muted-foreground">
                密钥在运行时注入，此处显示为占位符。
              </p>
            )}
            {dirty && (
              <p className="rounded-item bg-chip px-3 py-2 text-sm text-muted-foreground">
                显示上次保存的文件；未保存内容见配置草稿。
              </p>
            )}
            {files.isPending && <LoadingState rows={6} />}
            {files.isError && (
              <ErrorState error={files.error} onRetry={() => void files.refetch()} />
            )}
            {!disabled &&
              entry &&
              (entry.content ? (
                <CodeBlock
                  key={entry.id}
                  code={entry.content}
                  lineNumbers
                  maxHeight="calc(100vh - 22rem)"
                />
              ) : (
                <EmptyState
                  variant="idle"
                  scale="inline"
                  icon={<FileText className="size-4" aria-hidden="true" />}
                  title="该文件当前没有内容"
                />
              ))}
            <p className="py-2 text-sm text-muted-foreground">
              除根文件外，路径相对 <code className="font-mono">.claude/</code>；agent md
              仅供预览，不落盘。
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

export type PreviewSkill = { slug: string; name: string; description: string; body: string };
export type PreviewSubAgent = {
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

function previewEntry(s: Server): McpJsonArtifactEntry {
  if (s.kind === 'knowledge' || s.kind === 'data_domain') {
    return knowledgeMcpEntry({
      apiUrl: '<平台>',
      serverId: s.id,
      runId: '<run-id>',
      runToken: '<run-token>',
    });
  }
  if (s.kind === 'stdio') {
    return {
      command: s.command,
      args: s.args,
      env: Object.fromEntries(Object.keys(s.env).map((k) => [k, '<已配置>'])),
    };
  }
  if (s.kind === 'http') {
    return {
      type: 'http',
      url: s.url,
      headers: Object.fromEntries(Object.keys(s.headers).map((k) => [k, '<已配置>'])),
    };
  }
  return { type: 'http', url: `<平台 /mcp/${s.id}>`, headers: { Authorization: '<运行时注入>' } };
}

const formatFiles = (draft: WorkspaceFiles, slug: string) =>
  [
    '// .mcp.json',
    draft.mcpJson,
    `// .claude/agents/${slug || '<slug>'}.md（主智能体，仅预览）`,
    draft.agentMd,
    ...(draft.subAgents.length > 0
      ? [
          '// 子智能体文件（各用自己的配置）',
          ...draft.subAgents.map((s) => `// .claude/agents/${s.slug}.md`),
        ]
      : []),
  ].join('\n');

export function DraftPreview(p: {
  title: string;
  view: 'claude' | 'files';
  control: Control<AgentDraft, unknown, AgentDraft>;
  servers: Server[];
  skills: PreviewSkill[];
  subAgents: PreviewSubAgent[];
}) {
  const [open, setOpen] = useState(false);
  const reduce = useReducedMotion();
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
        {p.title}
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted>
        <AnimatePresence initial={false}>
          {open && (
            <motion.div
              key="body"
              initial={{ height: 0 }}
              animate={{ height: 'auto' }}
              exit={{ height: 0 }}
              transition={reduce ? { duration: 0 } : { duration: 0.15, ease: 'easeOut' }}
              className="overflow-hidden"
            >
              <div className="border-t p-2">
                <DraftPreviewBody {...p} />
              </div>
            </motion.div>
          )}
        </AnimatePresence>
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
    allowedRaw,
    disallowedTools,
  ] = useWatch({ control, name: PREVIEW_FIELDS });
  const allowedTools = toolLines(allowedRaw);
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
    servers: servers.map((s) => ({ name: s.name, entry: previewEntry(s) })),
    skills,
    subAgents,
    ...(allowedTools.length > 0 ? { toolsAllow: allowedTools } : {}),
    ...(disallowedTools.length > 0 ? { toolsDeny: disallowedTools } : {}),
  });
  return (
    <CodeBlock
      code={view === 'claude' ? draft.claudeMd : formatFiles(draft, slug)}
      maxHeight="22rem"
    />
  );
}
