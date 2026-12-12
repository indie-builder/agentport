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
  return tool === undefined ? undefined : `allowedTools 中的「${tool}」被运行时固定禁用，无法放行；请移除该项`;
}

type AgentConfig = Omit<AgentInput, 'slug' | 'serverIds' | 'skillIds' | 'subAgentIds' | 'pluginBindings'>;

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

const PATCH_KEYS =
  'name role description model allowedTools disallowedTools permissionMode uiFormat effort enabled visibility tags maxTurns timeoutMs runtimeEnvironmentId'.split(
    ' ',
  ) as (keyof AgentPatch)[];

export function toAgentPatch(input: {
  [K in keyof AgentPatch]?: AgentPatch[K] | undefined;
}): Partial<repo.agents.AgentWrite> {
  const { systemPrompt, maxBudgetUsd, monthlyBudgetUsd, budgetAlertRatio } = input;
  const patch: Record<string, unknown> = Object.fromEntries(
    PATCH_KEYS.flatMap((k) => (input[k] === undefined ? [] : [[k, input[k]]])),
  );
  if (systemPrompt !== undefined) patch.systemPromptMd = systemPrompt;
  if (maxBudgetUsd !== undefined) patch.maxBudgetUsd = String(maxBudgetUsd);
  if (monthlyBudgetUsd !== undefined)
    patch.monthlyBudgetUsd = monthlyBudgetUsd === null ? null : String(monthlyBudgetUsd);
  if (budgetAlertRatio !== undefined) patch.budgetAlertRatio = String(budgetAlertRatio);
  return patch as Partial<repo.agents.AgentWrite>;
}
