import { BUILTIN_TOOLS, DEFAULT_DISALLOWED_TOOLS } from '@agentport/shared';
import { type Control, useWatch } from 'react-hook-form';
import { Toggle } from '../../../components/ui/toggle.js';
import { type AgentDraft, isFileTool, toolLines } from '../shared.js';

function builtinEnabled(
  subAgentIds: readonly string[],
  allowedTools: string,
  disallowedTools: readonly string[],
  tool: string,
): boolean {
  if ((tool === 'Agent' || tool === 'TaskStop') && subAgentIds.length > 0) return true;
  if (disallowedTools.includes(tool)) return false;
  return !DEFAULT_DISALLOWED_TOOLS.includes(tool) || toolLines(allowedTools).includes(tool);
}

export function BuiltinToolsPicker({
  control,
  isSubAgent,
  disabled,
  onUpdateTools,
}: {
  control: Control<AgentDraft, unknown, AgentDraft>;
  isSubAgent: boolean;
  disabled: boolean;
  onUpdateTools: (allowedTools: string, disallowedTools: string[]) => void;
}) {
  const [subAgentIds, allowedTools, disallowedTools] = useWatch({
    control,
    name: ['subAgentIds', 'allowedTools', 'disallowedTools'],
  });

  const toggleBuiltin = (tool: string): void => {
    if (tool === 'Agent' || tool === 'TaskStop') return;
    const enabled = builtinEnabled(subAgentIds, allowedTools, disallowedTools, tool);
    const currentTools = toolLines(allowedTools);
    onUpdateTools(
      (enabled ? currentTools.filter((item) => item !== tool) : [...currentTools, tool]).join('\n'),
      enabled
        ? [...new Set([...disallowedTools, tool])]
        : disallowedTools.filter((item) => item !== tool),
    );
  };

  const toggleFileTool = (tool: string): void => {
    const enabled = !disallowedTools.includes(tool);
    onUpdateTools(
      toolLines(allowedTools)
        .filter((rule) => rule !== tool)
        .join('\n'),
      enabled
        ? [...new Set([...disallowedTools, tool])]
        : disallowedTools.filter((rule) => rule !== tool),
    );
  };

  const fileToolLabels = isSubAgent
    ? { on: '默认启用（仅自身记忆）', off: '已显式禁用', restore: '默认记忆范围' }
    : { on: '已启用（受路径限制）', off: '已禁用', restore: '默认文件范围' };

  return (
    <div>
      <h3 className="mb-2 text-sm font-medium text-fg">内置工具</h3>
      <p className="mb-2 max-w-[70ch] text-sm text-muted-foreground">
        {isSubAgent
          ? '子智能体默认读写自身记忆目录内的 Markdown；关闭工具不会关闭 MEMORY.md 自动加载。自定义允许项不扩大文件范围，其他禁用规则仍生效；Bash 可访问同一容器的可写挂载。子级禁用规则带路径时也会禁用整个工具。'
          : '主会话可用原生文件工具读写记忆 Markdown 与本轮成果，并只读附件与技能参考；关闭某个工具不等于 Bash 无法读写文件，Bash 仍受 Docker 挂载边界约束。恢复保留已有规则；文件工具的自定义允许项不扩大平台范围，路径禁用规则由 SDK 判断；平台文件边界始终保留。'}
      </p>
      <div className="flex flex-wrap gap-2">
        {BUILTIN_TOOLS.map((tool) => {
          const fileTool = isFileTool(tool);
          const enabled = fileTool
            ? !disallowedTools.includes(tool)
            : builtinEnabled(subAgentIds, allowedTools, disallowedTools, tool);
          const fixed = tool === 'Agent' || tool === 'TaskStop';
          return (
            <Toggle
              key={tool}
              variant="outline"
              size="sm"
              pressed={enabled}
              onPressedChange={() => (fileTool ? toggleFileTool(tool) : toggleBuiltin(tool))}
              disabled={fixed || disabled}
              title={
                fixed
                  ? enabled
                    ? '由子智能体绑定放行；解绑子智能体后自动禁用'
                    : '绑定子智能体后自动放行'
                  : fileTool
                    ? `${enabled ? fileToolLabels.on : fileToolLabels.off}：点击${enabled ? '禁用' : `恢复${fileToolLabels.restore}`}`
                    : enabled
                      ? '已放行：点击禁用'
                      : '已禁用：点击放行'
              }
              mono
            >
              {tool}
              <span className="sr-only">
                {fileTool
                  ? `：${enabled ? fileToolLabels.on : fileToolLabels.off}`
                  : enabled
                    ? '：已启用'
                    : '：已禁用'}
                {fixed ? '，由子智能体绑定决定' : ''}
              </span>
            </Toggle>
          );
        })}
      </div>
    </div>
  );
}
