import type { repo } from '@agentport/db';
import {
  type AgentInput,
  type AgentPatch,
  CONFIGURABLE_DISALLOWED_TOOLS,
  DEFAULT_DISALLOWED_TOOLS,
} from '@agentport/shared';

const blockedAllowedTools = new Set(
  DEFAULT_DISALLOWED_TOOLS.filter((tool) => !CONFIGURABLE_DISALLOWED_TOOLS.includes(tool)),
);

export function unsupportedAllowedTool(tools: string[]): string | undefined {
  const tool = tools.find((rule) => blockedAllowedTools.has(rule.split('(')[0]?.trim() ?? rule));
  return tool === undefined
    ? undefined
    : `allowedTools 中的「${tool}」被运行时固定禁用，无法放行；请移除该项`;
}

type AgentConfig = Omit<
  AgentInput,
  'slug' | 'serverIds' | 'skillIds' | 'subAgentIds' | 'pluginBindings'
>;

export function toAgentConfigValues(input: AgentConfig) {
  const { systemPrompt, effort, maxBudgetUsd, monthlyBudgetUsd, budgetAlertRatio, ...rest } = input;
  return {
    ...rest,
    systemPromptMd: systemPrompt,
    effort: effort ?? null,
    maxBudgetUsd: String(maxBudgetUsd),
    monthlyBudgetUsd: monthlyBudgetUsd === null ? null : String(monthlyBudgetUsd),
    budgetAlertRatio: String(budgetAlertRatio),
  };
}

const DIRECT_PATCH_KEYS = [
  'name',
  'role',
  'description',
  'model',
  'allowedTools',
  'disallowedTools',
  'permissionMode',
  'uiFormat',
  'effort',
  'enabled',
  'visibility',
  'tags',
  'maxTurns',
  'timeoutMs',
  'runtimeEnvironmentId',
] as const;

export function toAgentPatch(
  input: { [K in keyof AgentPatch]?: AgentPatch[K] | undefined },
): Partial<repo.agents.AgentWrite> {
  const patch: Record<string, unknown> = {};
  for (const k of DIRECT_PATCH_KEYS) {
    if (input[k] !== undefined) patch[k] = input[k];
  }
  if (input.systemPrompt !== undefined) patch.systemPromptMd = input.systemPrompt;
  if (input.maxBudgetUsd !== undefined) patch.maxBudgetUsd = String(input.maxBudgetUsd);
  if (input.monthlyBudgetUsd !== undefined)
    patch.monthlyBudgetUsd =
      input.monthlyBudgetUsd === null ? null : String(input.monthlyBudgetUsd);
  if (input.budgetAlertRatio !== undefined) patch.budgetAlertRatio = String(input.budgetAlertRatio);
  return patch as Partial<repo.agents.AgentWrite>;
}
