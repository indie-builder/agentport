import type { Agent } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { Bot, Download, FileText, LibraryBig, Plug, Puzzle, Sparkles } from 'lucide-react';
import type { ReactNode } from 'react';
import { type Control, useController } from 'react-hook-form';
import {
  ResourceMultiPicker,
  type ResourceMultiPickerOption,
} from '../../../components/resource-multi-picker.js';
import { EmptyState, ErrorState } from '../../../components/states.js';
import { buttonVariants } from '../../../components/ui/button.js';
import { Checkbox } from '../../../components/ui/checkbox.js';
import { api } from '../../../lib/api.js';
import { type AgentDraft, mergeKnowledgeIds } from '../shared.js';
import { type AgentCatalogs, DraftPreview } from './catalog-preview.js';
import { EditorSection } from './form-sections.js';

const linkEmpty = (
  icon: ReactNode,
  title: string,
  to: '/servers' | '/knowledge' | '/skills' | '/plugins' | '/agents',
  label: string,
) => (
  <EmptyState
    variant="idle"
    scale="inline"
    icon={<span aria-hidden="true">{icon}</span>}
    title={title}
    action={
      <Link to={to} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
        {label}
      </Link>
    }
  />
);

export function CapabilitySection({
  agent,
  control,
  disabled,
  catalogs,
  onSetBindings,
}: {
  agent: Agent;
  control: Control<AgentDraft, unknown, AgentDraft>;
  disabled: boolean;
  catalogs: AgentCatalogs;
  onSetBindings: (bindings: AgentDraft['pluginBindings']) => void;
}) {
  const serverIdsField = useController({ control, name: 'serverIds' }).field;
  const skillIdsField = useController({ control, name: 'skillIds' }).field;
  const pluginBindingsField = useController({ control, name: 'pluginBindings' }).field;
  const subAgentIdsField = useController({ control, name: 'subAgentIds' }).field;

  const serverOptionIds = new Set(catalogs.connectorCatalog.map((s) => s.id));
  const selectedKnowledgeIds = serverIdsField.value.filter((id) => catalogs.knowledgeIds.has(id));
  const isSubAgent = agent.parentId !== null;

  const setPluginSelection = (pickedIds: string[]) => {
    const previous = new Map(pluginBindingsField.value.map((b) => [b.pluginId, b]));
    onSetBindings(
      pickedIds.map(
        (pluginId) => previous.get(pluginId) ?? { pluginId, allowHooks: false, allowMcp: false },
      ),
    );
  };

  const setPluginPermission = (
    pluginId: string,
    key: 'allowHooks' | 'allowMcp',
    value: boolean,
  ) => {
    onSetBindings(
      pluginBindingsField.value.map((b) => (b.pluginId === pluginId ? { ...b, [key]: value } : b)),
    );
  };

  const groups: Array<{
    key: string;
    icon: ReactNode;
    title: string;
    summary: string;
    subAgentNote?: string | undefined;
    state: { isPending: boolean; isError: boolean; error: unknown; refetch: () => unknown };
    chipsLabel: string;
    inputLabel: string;
    placeholder: string;
    searchEmptyText: string;
    options: ResourceMultiPickerOption[];
    value: string[];
    onValueChange: (next: string[]) => void;
    emptyState: ReactNode;
    beforePicker?: ReactNode;
    afterPicker?: ReactNode;
  }> = [
    {
      key: 'servers',
      icon: <Plug />,
      title: 'MCP Servers',
      summary: catalogs.serverToolSummary,
      state: catalogs.serversState,
      chipsLabel: '已选连接器',
      inputLabel: 'MCP Server',
      placeholder: '搜索并选择 server…',
      searchEmptyText: '没有匹配的 server',
      options: catalogs.connectorCatalog.map((s) => ({
        id: s.id,
        label: s.name,
        badge: s.kind,
        badgeTone: 'mono',
        keywords: [s.kind],
      })),
      value: serverIdsField.value.filter((id) => serverOptionIds.has(id)),
      onValueChange: (picked) =>
        serverIdsField.onChange([
          ...serverIdsField.value.filter((id) => !serverOptionIds.has(id)),
          ...picked,
        ]),
      emptyState: linkEmpty(<Plug />, '尚无可绑定的连接器', '/servers', '去连接器创建'),
      beforePicker: catalogs.toolQueries.map((query, index) =>
        query.isError ? (
          <ErrorState
            key={catalogs.generatedIds[index]}
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : null,
      ),
    },
    {
      key: 'knowledge',
      icon: <LibraryBig />,
      title: '知识库',
      summary: `已选 ${selectedKnowledgeIds.length}`,
      state: catalogs.knowledgeState,
      chipsLabel: '已选知识库',
      inputLabel: '知识库',
      placeholder: '搜索并选择知识库…',
      searchEmptyText: '没有匹配的知识库',
      options: catalogs.knowledgeOptions.map((item) => ({
        id: item.id,
        label: item.label,
        keywords: [item.slug],
        badge: item.disabled ? '已停用' : undefined,
        disabled: item.disabled && !serverIdsField.value.includes(item.id),
      })),
      value: selectedKnowledgeIds,
      onValueChange: (ids) =>
        serverIdsField.onChange(
          mergeKnowledgeIds(serverIdsField.value, catalogs.knowledgeIds, ids),
        ),
      emptyState: linkEmpty(<LibraryBig />, '尚无可绑定的知识库', '/knowledge', '去知识库创建'),
    },
    {
      key: 'skills',
      icon: <Sparkles />,
      title: '技能',
      summary: `已选 ${skillIdsField.value.length}`,
      state: catalogs.skillsState,
      chipsLabel: '已选技能',
      inputLabel: '技能',
      placeholder: '搜索并选择技能…',
      searchEmptyText: '没有匹配的技能',
      options: catalogs.skillCatalog.map((s) => ({
        id: s.id,
        label: s.name,
        subtitle: s.description || undefined,
        keywords: s.description ? [s.description] : undefined,
      })),
      value: skillIdsField.value,
      onValueChange: skillIdsField.onChange,
      emptyState: linkEmpty(<Sparkles />, '尚无可绑定的技能', '/skills', '去技能页创建或安装'),
    },
    {
      key: 'plugins',
      icon: <Puzzle />,
      title: '插件',
      summary:
        pluginBindingsField.value.length > 0
          ? `${pluginBindingsField.value.length} 个已启用`
          : '未启用',
      subAgentNote: isSubAgent ? '插件在会话级加载，子智能体不能单独绑定。' : undefined,
      state: catalogs.pluginsState,
      chipsLabel: '已启用插件',
      inputLabel: '插件',
      placeholder: '搜索并选择插件…',
      searchEmptyText: '没有匹配的插件',
      options: catalogs.pluginCatalog.map((p) => ({
        id: p.id,
        label: p.name,
        subtitle: p.hint,
        keywords: [p.hint],
      })),
      value: pluginBindingsField.value.map((b) => b.pluginId),
      onValueChange: setPluginSelection,
      emptyState: linkEmpty(<Puzzle />, '尚无可绑定的插件', '/plugins', '导入插件'),
      afterPicker: (
        <>
          {pluginBindingsField.value.length > 0 ? (
            <ul className="mt-2 flex flex-col gap-1.5">
              {pluginBindingsField.value.map((binding) => {
                const plugin = catalogs.pluginCatalog.find((item) => item.id === binding.pluginId);
                const caps = catalogs.canPlugins
                  ? catalogs.pluginCapabilities.get(binding.pluginId)
                  : undefined;
                if (!plugin) return null;
                return (
                  <li
                    key={binding.pluginId}
                    className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground"
                  >
                    <span className="font-medium text-fg">{plugin.name}</span>
                    {caps?.hasHooks ? (
                      <span className="flex items-center gap-1.5">
                        <Checkbox
                          id={`plugin-${binding.pluginId}-hooks`}
                          checked={binding.allowHooks}
                          disabled={disabled}
                          onCheckedChange={(c) =>
                            setPluginPermission(binding.pluginId, 'allowHooks', c === true)
                          }
                        />
                        <label htmlFor={`plugin-${binding.pluginId}-hooks`}>允许 hooks</label>
                      </span>
                    ) : null}
                    {caps && caps.mcpServers.length > 0 ? (
                      <span className="flex items-center gap-1.5">
                        <Checkbox
                          id={`plugin-${binding.pluginId}-mcp`}
                          checked={binding.allowMcp}
                          disabled={disabled}
                          onCheckedChange={(c) =>
                            setPluginPermission(binding.pluginId, 'allowMcp', c === true)
                          }
                        />
                        <label htmlFor={`plugin-${binding.pluginId}-mcp`}>允许 MCP</label>
                      </span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {catalogs.pluginCatalog.length > 0 ? (
            <p className="mt-1.5 text-sm text-muted-foreground">
              hooks 与 MCP 默认关闭：插件启动的进程以沙盒内用户权限运行，不经过平台的审批与审计。
            </p>
          ) : null}
        </>
      ),
    },
    {
      key: 'subAgents',
      icon: <Bot />,
      title: '子智能体',
      summary: subAgentIdsField.value.length > 0 ? '已启用委派' : '未启用',
      subAgentNote: isSubAgent
        ? '它本身已经是子智能体，不能再委派。子智能体只支持一层。'
        : undefined,
      state: catalogs.agents,
      chipsLabel: '已选子智能体',
      inputLabel: '子智能体',
      placeholder: '搜索并选择子智能体…',
      searchEmptyText: '没有匹配的智能体',
      options: catalogs.subAgentOptions.map((o) => ({
        id: o.id,
        label: o.label,
        subtitle: o.hint,
        keywords: o.hint ? [o.hint] : undefined,
      })),
      value: subAgentIdsField.value,
      onValueChange: subAgentIdsField.onChange,
      emptyState:
        catalogs.agents.data?.length === 0 ? (
          linkEmpty(<Bot />, '尚无可委派的专家', '/agents', '新建专家')
        ) : (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<Bot aria-hidden="true" />}
            title="没有可选的主智能体"
            description="只有未设父级的智能体才能被委派。"
          />
        ),
    },
  ];

  return (
    <EditorSection id="capability" title="能力">
      <div className="flex flex-col gap-4">
        {groups.map((item) => (
          <div key={item.key}>
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="flex items-center gap-1.5 text-sm font-medium text-fg">
                <span className="text-muted-foreground" aria-hidden="true">
                  {item.icon}
                </span>
                {item.title}
              </h3>
              <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                {item.summary}
              </span>
            </div>
            {item.subAgentNote ? (
              <p className="text-sm text-muted-foreground">{item.subAgentNote}</p>
            ) : (
              <>
                {item.beforePicker}
                <ResourceMultiPicker
                  isLoading={item.state.isPending}
                  error={item.state.isError ? item.state.error : undefined}
                  onRetry={() => void item.state.refetch()}
                  disabled={disabled}
                  chipsLabel={item.chipsLabel}
                  inputLabel={item.inputLabel}
                  placeholder={item.placeholder}
                  searchEmptyText={item.searchEmptyText}
                  options={item.options}
                  value={item.value}
                  onValueChange={item.onValueChange}
                  emptyState={item.emptyState}
                />
                {item.afterPicker}
              </>
            )}
          </div>
        ))}

        {catalogs.savedSubAgents.length > 0 ? (
          <div className="flex flex-col gap-2">
            <h3 className="flex items-center gap-1.5 text-sm font-medium text-fg">
              <FileText className="text-muted-foreground" aria-hidden="true" /> 已保存的子智能体文件
            </h3>
            <div className="flex flex-wrap gap-2">
              {catalogs.savedSubAgents.map((child) => (
                <a
                  key={child.id}
                  href={api.subAgentFileUrl(agent.id, child.id)}
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                >
                  <Download />
                  {child.slug}.md
                </a>
              ))}
            </div>
            <p className="text-sm text-muted-foreground">
              技能文件与 MCP 连接配置需来自同一工作区。
            </p>
            {subAgentIdsField.value.length !== agent.subAgentIds.length ||
            subAgentIdsField.value.some((id) => !agent.subAgentIds.includes(id)) ? (
              <p className="text-sm text-muted-foreground">绑定未保存 · 下载的是已保存版本。</p>
            ) : null}
          </div>
        ) : null}
      </div>

      <DraftPreview
        title=".mcp.json 与 frontmatter 草稿"
        view="files"
        control={control}
        servers={catalogs.boundServers}
        skills={catalogs.boundSkills}
        subAgents={catalogs.boundSubAgents}
      />
    </EditorSection>
  );
}
