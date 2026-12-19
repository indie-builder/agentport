import type { PermissionId } from '@agentport/shared';
import { useQueries, useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { Controller, useWatch } from 'react-hook-form';

import { TextareaField } from '../../components/form-dialog.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/motion-collapsible.js';
import * as F from '../../components/ui/field.js';
import { can } from '../../lib/access.js';
import { cn } from '../../lib/cn.js';
import * as Q from '../../lib/queries.js';
import { DraftPreviewBody, previewServerEntry, previewVirtualServer } from './agent-workspace-preview.js';
import { ConfigSection, type DraftControl, EFFORT_OPTS, HSelectField } from './config-section-shared.js';
import { ModelAutocomplete } from './create-agent-dialog.js';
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
  const roleVal = useWatch({ control: p.control, name: 'role' });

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
      <TextareaField
        control={p.control}
        name="systemPrompt"
        label={roleVal === '数字分身' ? '工作背景与表达方式' : '系统提示词'}
        rows={16}
        mono
        placeholder="描述角色、边界与工作方式"
        disabled={p.disabled}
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
