import type { PermissionId } from '@agentport/shared';
import { useQueries, useQuery } from '@tanstack/react-query';
import { ChevronRight, FileText, Plus } from 'lucide-react';
import { useRef, useState } from 'react';
import { Controller, useWatch } from 'react-hook-form';

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/motion-collapsible.js';
import { Button } from '../../components/ui/button.js';
import * as F from '../../components/ui/field.js';
import * as P from '../../components/ui/popover.js';
import { Textarea } from '../../components/ui/textarea.js';
import { can } from '../../lib/access.js';
import { cn } from '../../lib/cn.js';
import * as Q from '../../lib/queries.js';
import { DraftPreviewBody, previewServerEntry, previewVirtualServer } from './agent-workspace-preview.js';
import { ConfigSection, type DraftControl, EFFORT_OPTS, HSelectField } from './config-section-shared.js';
import { ModelAutocomplete } from './create-agent-dialog.js';
import { ENTERPRISE_PROMPT_TEMPLATES, insertTextAtSelection, PROMPT_VARIABLE_CHIPS } from './prompt-templates.js';
import * as Sh from './shared.js';

function BehaviorPreviewLoader(p: { control: DraftControl; isSubAgent: boolean; canManageBindings: boolean }) {
  const me = useQuery(Q.meQuery);
  const perm = (id: PermissionId) => can(me.data, id);
  const perms = {
    srv: perm('servers.read'),
    kb: perm('knowledge.read'),
    dd: perm('data_domains.read'),
    sk: perm('skills.read'),
    pl: perm('plugins.read'),
    rt: perm('runtime_environments.read'),
  };
  const needOptions = p.canManageBindings && (!perms.srv || !perms.kb || !perms.dd || !perms.sk);
  const options = Q.useAgentOptions(needOptions);
  const servers = Q.useServers(perms.srv);
  const knowledgeBases = Q.useKnowledgeBases(perms.kb);
  const dataDomains = Q.useDataDomains(perms.dd);
  const skills = Q.useSkills({ status: 'published', enabled: perms.sk });
  const agents = Q.useExperts();

  const [serverIds, skillIds, subAgentIds] = useWatch({
    control: p.control,
    name: ['serverIds', 'skillIds', 'subAgentIds'],
  });
  const subDetails = useQueries({
    queries: !p.isSubAgent ? subAgentIds.map((id) => Q.agentDetailQuery(id, true)) : [],
  });

  const cat = Sh.buildCatalog({
    can: perms,
    options: options.data,
    servers: servers.data,
    kbs: knowledgeBases.data,
    dds: dataDomains.data,
    skills: skills.data,
    plugins: undefined,
    runtimes: undefined,
    agents: agents.data,
    subDetails,
    subAgentIds,
  });
  const drain = Sh.configDrainFlags({
    needCap: false,
    needCapOrPreview: true,
    isSubAgent: p.isSubAgent,
    perms,
    need: { srv: perms.srv, dd: perms.dd, sk: perms.sk, pl: false, rt: false },
    activated: new Set(),
    serverIds,
    skillIds,
    subAgentIds,
    pluginIds: [],
    servers: servers.data,
    kbs: knowledgeBases.data,
    dds: dataDomains.data,
    skills: skills.data,
    plugins: undefined,
    options: options.data,
    agents: agents.data,
    subDetails,
    cat,
  });
  Q.useDrainPages(skills, drain.skills);
  Q.useDrainPages(servers, drain.servers);
  Q.useDrainPages(dataDomains, drain.dataDomains);

  const idSet = new Set(serverIds);
  const previewServers = [
    ...(perms.srv ? (servers.data ?? []).filter((s) => idSet.has(s.id)).map(previewServerEntry) : []),
    ...cat.kbOpts.filter((o) => idSet.has(o.id)).map((o) => previewVirtualServer(`kb-${o.hint}`, o.id, 'knowledge')),
    ...(perms.srv
      ? []
      : cat.ddOpts.filter((o) => idSet.has(o.id)).map((o) => previewVirtualServer(o.serverName, o.id, 'data_domain'))),
  ];
  const boundSkills = cat.skillCat.filter((s) => skillIds.includes(s.id));

  return (
    <DraftPreviewBody
      view="claude"
      control={p.control}
      servers={previewServers}
      skills={boundSkills}
      subAgents={cat.boundSubAgents}
    />
  );
}

export function BehaviorSection(p: {
  control: DraftControl;
  isSubAgent: boolean;
  disabled: boolean;
  canManageBindings: boolean;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const roleVal = useWatch({ control: p.control, name: 'role' });

  const focusCaret = (pos: number) => {
    requestAnimationFrame(() => {
      const el = promptRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  return (
    <ConfigSection id="behavior" title="行为">
      <F.FieldGroup className="gap-5">
        <Controller
          control={p.control}
          name="model"
          render={({ field, fieldState }) => (
            <F.Field
              data-disabled={p.disabled}
              orientation="horizontal"
              className="gap-3"
              data-invalid={Boolean(fieldState.error)}
            >
              <F.FieldContent>
                <F.FieldLabel htmlFor="agent-model">模型</F.FieldLabel>
                <F.FieldError id="agent-model-error">{fieldState.error?.message}</F.FieldError>
              </F.FieldContent>
              <ModelAutocomplete
                id="agent-model"
                value={field.value}
                onChange={field.onChange}
                onBlur={field.onBlur}
                inputRef={field.ref}
                disabled={p.disabled}
                invalid={Boolean(fieldState.error)}
                className="w-64"
              />
            </F.Field>
          )}
        />
        <HSelectField
          control={p.control}
          name="effort"
          id="agent-effort"
          label="推理强度"
          options={EFFORT_OPTS}
          disabled={p.disabled}
          cls="w-40"
        />
      </F.FieldGroup>
      <Controller
        control={p.control}
        name="systemPrompt"
        render={({ field, fieldState }) => {
          const curVal = field.value ?? '';
          const handleInsert = (snippet: string, wrapWithNewline = false) => {
            const el = promptRef.current;
            const start = el ? el.selectionStart : curVal.length;
            const end = el ? el.selectionEnd : curVal.length;
            const prefix = wrapWithNewline && start > 0 && !curVal.slice(0, start).endsWith('\n\n') ? '\n\n' : '';
            const res = insertTextAtSelection(curVal, `${prefix}${snippet}`, start, end);
            field.onChange(res.value);
            focusCaret(res.caret);
          };
          return (
            <F.Field data-disabled={p.disabled} data-invalid={Boolean(fieldState.error)}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <F.FieldLabel htmlFor="agent-system-prompt">
                  {roleVal === '数字分身' ? '工作背景与表达方式' : '系统提示词'}
                </F.FieldLabel>
                <P.Popover open={templateOpen} onOpenChange={setTemplateOpen}>
                  <P.PopoverTrigger
                    render={
                      <Button type="button" variant="outline" size="xs" disabled={p.disabled}>
                        <FileText data-icon="inline-start" aria-hidden="true" /> 插入模板
                      </Button>
                    }
                  />
                  <P.PopoverContent align="end" padding="sm" gap="none" className="w-80">
                    <div className="px-2 py-1.5 text-2xs font-medium text-muted-foreground">企业提示词模板库</div>
                    <ul className="flex flex-col gap-0.5">
                      {ENTERPRISE_PROMPT_TEMPLATES.map((tpl) => (
                        <li
                          key={tpl.id}
                          className="flex flex-col gap-1 rounded-item px-2 py-2 transition-colors hover:bg-hover"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-medium text-fg">{tpl.title}</span>
                            <div className="flex shrink-0 items-center gap-1">
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                onClick={() => {
                                  handleInsert(tpl.content, true);
                                  setTemplateOpen(false);
                                }}
                              >
                                <Plus data-icon="inline-start" aria-hidden="true" /> 插入
                              </Button>
                              {curVal.trim().length > 0 && (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="xs"
                                  onClick={() => {
                                    field.onChange(tpl.content);
                                    setTemplateOpen(false);
                                    focusCaret(tpl.content.length);
                                  }}
                                >
                                  替换
                                </Button>
                              )}
                            </div>
                          </div>
                          <p className="text-2xs leading-relaxed text-muted-foreground">{tpl.summary}</p>
                        </li>
                      ))}
                    </ul>
                  </P.PopoverContent>
                </P.Popover>
              </div>
              <div className="flex flex-wrap items-center gap-1.5" aria-label="可插入变量占位符">
                <span className="text-2xs text-muted-foreground">变量占位符：</span>
                {PROMPT_VARIABLE_CHIPS.map((chip) => (
                  <button
                    key={chip.token}
                    type="button"
                    disabled={p.disabled}
                    title={`在光标处插入 ${chip.token}（${chip.label}）`}
                    onClick={() => handleInsert(chip.token)}
                    className="inline-flex h-6 items-center gap-1 rounded-pill border border-line bg-chip px-2 font-mono text-2xs text-fg transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <span>{chip.token}</span>
                    <span className="font-sans text-muted-foreground">{chip.label}</span>
                  </button>
                ))}
              </div>
              <Textarea
                id="agent-system-prompt"
                name={field.name}
                value={curVal}
                onChange={field.onChange}
                onBlur={field.onBlur}
                ref={(el) => {
                  field.ref(el);
                  promptRef.current = el;
                }}
                rows={16}
                placeholder="描述角色、边界与工作方式"
                disabled={p.disabled}
                aria-invalid={Boolean(fieldState.error)}
                className="font-mono text-xs"
              />
              <F.FieldError>{fieldState.error?.message}</F.FieldError>
            </F.Field>
          );
        }}
      />
      <Collapsible open={previewOpen} onOpenChange={setPreviewOpen} className="rounded-item border">
        <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-1.5 rounded-item px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <ChevronRight
            className={cn(
              'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out-soft',
              previewOpen && 'rotate-90',
            )}
            aria-hidden="true"
          />
          CLAUDE.md 草稿
        </CollapsibleTrigger>
        <CollapsibleContent animated>
          <div className="border-t p-2">
            {previewOpen && (
              <BehaviorPreviewLoader
                control={p.control}
                isSubAgent={p.isSubAgent}
                canManageBindings={p.canManageBindings}
              />
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </ConfigSection>
  );
}
