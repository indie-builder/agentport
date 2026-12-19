import { OPENUI_PROMPT_OPTIONS } from './meta.js';
import type { OpenUiToolDescriptor } from './segment.js';

export { createOpenUiDefinitions, type OpenUiKit } from './definitions.js';
export {
  OPENUI_COMPONENT_GROUPS,
  OPENUI_COMPONENT_NAMES,
  OPENUI_DESCRIPTIONS,
  OPENUI_PROMPT_OPTIONS,
  OPENUI_ROOT,
} from './meta.js';
export * from './segment.js';

export type OpenUiRuleScope = 'always' | 'standalone_only' | 'no_tools_only';

const SCOPED_UPSTREAM_RULES: Readonly<Record<string, Exclude<OpenUiRuleScope, 'always'>>> = {
  'When asked about data, generate realistic/plausible data': 'no_tools_only',
  'Every response is a single Card(children) — children stack vertically automatically. No layout params are needed on Card.':
    'standalone_only',
};

export const OPENUI_TAGGED_RULES: ReadonlyArray<{ text: string; scope: OpenUiRuleScope }> =
  OPENUI_PROMPT_OPTIONS.additionalRules.map((text) => ({
    text,
    scope: SCOPED_UPSTREAM_RULES[text] ?? 'always',
  }));

export const selectOpenUiRules = (opts: { inlineMode: boolean; hasTools: boolean }): string[] =>
  OPENUI_TAGGED_RULES.filter(
    (r) => !(opts.inlineMode && r.scope === 'standalone_only') && !(opts.hasTools && r.scope === 'no_tools_only'),
  ).map((r) => r.text);

export const openUiPromptOptions = (input: { tools?: OpenUiToolDescriptor[]; extraRules?: string[] } = {}) => ({
  inlineMode: true as const,
  editMode: true as const,
  examples: [...OPENUI_PROMPT_OPTIONS.examples],
  additionalRules: [...OPENUI_PROMPT_OPTIONS.additionalRules, ...(input.extraRules ?? [])],
  ...(input.tools?.length ? { tools: input.tools } : {}),
});
