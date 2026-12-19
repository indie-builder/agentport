import { type Agent, BUILTIN_TOOLS } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useWatch } from 'react-hook-form';

import { FormField, SelectField, TextareaField } from '../../components/form-dialog.js';
import * as St from '../../components/states.js';
import { buttonVariants } from '../../components/ui/button.js';
import * as F from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Toggle } from '../../components/ui/toggle.js';
import { can } from '../../lib/access.js';
import { runtimeEnvironmentOptions } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import {
  CONFIG_MSG,
  ConfigSection,
  type DraftControl,
  HSelect,
  HSelectField,
  NumberRow,
  PERMISSION_OPTS,
  UI_FORMAT_OPTS,
} from './config-section-shared.js';
import * as Sh from './shared.js';

export function IdentitySection(p: { full: Agent; control: DraftControl; disabled: boolean }) {
  const roleVal = useWatch({ control: p.control, name: 'role' });
  const roleItems = Sh.roleOptions.some((o) => o.value === roleVal)
    ? Sh.roleOptions
    : [{ value: roleVal, label: roleVal }, ...Sh.roleOptions];

  return (
    <ConfigSection id="identity" title="身份">
      <F.FieldGroup className="grid gap-5 sm:grid-cols-2">
        <FormField control={p.control} name="name" label="名称" required disabled={p.disabled} />
        <SelectField control={p.control} name="role" label="角色" options={roleItems} disabled={p.disabled} />
        <FormField
          control={p.control}
          name="description"
          label="描述"
          placeholder="一句话说明它擅长什么"
          className="sm:col-span-2"
          disabled={p.disabled}
        />
        <SelectField
          control={p.control}
          name="visibility"
          label="可见范围"
          options={Sh.VISIBILITY_OPTS}
          description="组织可见需发布后对其他成员开放。"
          disabled={p.disabled}
        />
        <FormField
          control={p.control}
          name="tags"
          label="标签"
          placeholder="客服、写作"
          description="用逗号分隔，最多 10 个。"
          disabled={p.disabled}
        />
        <F.Field className="gap-1.5 sm:col-span-2" data-disabled="true">
          <F.FieldLabel htmlFor="agent-slug">Slug</F.FieldLabel>
          <Input id="agent-slug" value={p.full.slug} className="font-mono" disabled />
          <F.FieldDescription id="agent-slug-hint">创建后不可修改</F.FieldDescription>
        </F.Field>
      </F.FieldGroup>
    </ConfigSection>
  );
}

export function PermissionsSection(p: {
  control: DraftControl;
  getValues: () => Sh.AgentDraft;
  set: <K extends keyof Sh.AgentDraft>(key: K, value: Sh.AgentDraft[K]) => void;
  isSubAgent: boolean;
  disabled: boolean;
}) {
  const [subAgentIds, allowedToolsDraft, disallowedTools] = useWatch({
    control: p.control,
    name: ['subAgentIds', 'allowedTools', 'disallowedTools'],
  });

  const toggleTool = (tool: string, fileTool: boolean) => {
    if (!fileTool && (tool === 'Agent' || tool === 'TaskStop')) return;
    const cur = p.getValues();
    const on = fileTool ? !cur.disallowedTools.includes(tool) : Sh.builtinOn(cur, tool);
    const lines = Sh.toolLines(cur.allowedTools);
    p.set('allowedTools', (fileTool || on ? lines.filter((t) => t !== tool) : [...lines, tool]).join('\n'));
    p.set(
      'disallowedTools',
      on ? [...new Set([...cur.disallowedTools, tool])] : cur.disallowedTools.filter((t) => t !== tool),
    );
  };

  return (
    <ConfigSection id="permissions" title="权限">
      <div className="flex flex-col gap-2 rounded-item bg-warning-soft px-3 py-2 text-sm text-warning">
        <p>{CONFIG_MSG.warn1}</p>
        <p>{CONFIG_MSG.warn2}</p>
      </div>
      <F.FieldGroup className="gap-5">
        <HSelectField
          control={p.control}
          name="permissionMode"
          id="agent-perm"
          label="权限模式"
          options={PERMISSION_OPTS}
          disabled={p.disabled}
          description={CONFIG_MSG.permDesc}
          cls="w-64"
        />
        <TextareaField
          control={p.control}
          name="allowedTools"
          label="自定义允许的工具"
          description={CONFIG_MSG.allowDesc}
          rows={3}
          mono
          placeholder={'mcp__jsonplaceholder__get_user\nmcp__crm__*'}
          disabled={p.disabled}
        />
      </F.FieldGroup>
      <div>
        <h3 className="mb-2 text-sm font-medium text-fg">内置工具</h3>
        <p className="mb-2 max-w-[70ch] text-sm text-muted-foreground">
          {p.isSubAgent ? CONFIG_MSG.subTools : CONFIG_MSG.mainTools}
        </p>
        <div className="flex flex-wrap gap-2">
          {BUILTIN_TOOLS.map((tool) => {
            const m = Sh.toolToggleMeta(
              tool,
              { subAgentIds, allowedTools: allowedToolsDraft, disallowedTools },
              p.isSubAgent,
            );
            return (
              <Toggle
                key={tool}
                variant="outline"
                size="sm"
                pressed={m.on}
                onPressedChange={() => toggleTool(tool, m.fileTool)}
                disabled={m.fixed || p.disabled}
                title={m.title}
                mono
              >
                {tool}
                <span className="sr-only">{m.sr}</span>
              </Toggle>
            );
          })}
        </div>
      </div>
    </ConfigSection>
  );
}

function RuntimeEnvironmentField(p: {
  control: DraftControl;
  set: <K extends keyof Sh.AgentDraft>(key: K, value: Sh.AgentDraft[K]) => void;
  disabled: boolean;
  canManageBindings: boolean;
  canReadRuntime: boolean;
}) {
  const options = Q.useAgentOptions(p.canManageBindings && !p.canReadRuntime);
  const runtimeEnvs = Q.useRuntimeEnvironments(p.canReadRuntime);
  Q.useDrainPages(runtimeEnvs, p.canReadRuntime);

  const runtimeEnvVal = useWatch({ control: p.control, name: 'runtimeEnvironmentId' });
  const runtimeCat = p.canReadRuntime
    ? (runtimeEnvs.data ?? []).map(({ id, name, isDefault }) => ({ id, name, isDefault }))
    : (options.data?.runtimeEnvironments ?? []).map(({ id, name }) => ({ id, name, isDefault: false }));
  const defaultEnv = runtimeCat.find((e) => e.isDefault);
  const resolvedEnv = runtimeEnvVal === null || runtimeEnvVal === defaultEnv?.id ? 'default' : runtimeEnvVal;
  const runtimeState = p.canReadRuntime ? runtimeEnvs : options;

  return (
    <>
      <HSelect
        id="agent-runtime-environment"
        label="运行环境"
        value={resolvedEnv}
        options={runtimeEnvironmentOptions(runtimeCat)}
        onChange={(v) => v !== resolvedEnv && p.set('runtimeEnvironmentId', v === 'default' ? null : v)}
        disabled={p.disabled || runtimeState.isPending || runtimeState.isError}
        cls="w-64"
      />
      {runtimeState.isError && <St.ErrorState error={runtimeState.error} onRetry={() => void runtimeState.refetch()} />}
    </>
  );
}

export function LimitsSection(p: {
  control: DraftControl;
  set: <K extends keyof Sh.AgentDraft>(key: K, value: Sh.AgentDraft[K]) => void;
  isSubAgent: boolean;
  disabled: boolean;
  canManageBindings: boolean;
}) {
  const me = useQuery(Q.meQuery);
  const canReadRuntime = can(me.data, 'runtime_environments.read');
  const canReadGovernance = can(me.data, 'governance.read');
  const canManageGovernance = can(me.data, 'governance.manage');

  return (
    <ConfigSection id="limits" title="运行限制">
      <F.FieldGroup className="gap-5">
        {!p.isSubAgent && (
          <RuntimeEnvironmentField
            control={p.control}
            set={p.set}
            disabled={p.disabled}
            canManageBindings={p.canManageBindings}
            canReadRuntime={canReadRuntime}
          />
        )}
        {Sh.limitSpecsFor(p.isSubAgent).map((spec) => (
          <NumberRow key={spec[0]} control={p.control} spec={spec} disabled={p.disabled} />
        ))}
        <HSelectField
          control={p.control}
          name="uiFormat"
          id="agent-ui-format"
          label="回复格式"
          options={UI_FORMAT_OPTS}
          disabled={p.disabled}
        />
      </F.FieldGroup>
      {!p.isSubAgent && canReadGovernance && (
        <div className="flex items-center justify-between gap-3 border-t pt-4">
          <span className="text-sm font-medium text-fg">月度预算</span>
          <Link
            to="/governance"
            search={{ tab: 'budgets' }}
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            {canManageGovernance ? '在治理中配置' : '查看预算'}
          </Link>
        </div>
      )}
    </ConfigSection>
  );
}
