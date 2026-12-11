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

export const openUiPromptOptions = (input: { tools?: OpenUiToolDescriptor[]; extraRules?: string[] } = {}) => ({
  inlineMode: true as const,
  editMode: true as const,
  examples: [...OPENUI_PROMPT_OPTIONS.examples],
  additionalRules: [...OPENUI_PROMPT_OPTIONS.additionalRules, ...(input.extraRules ?? [])],
  ...(input.tools?.length ? { tools: input.tools } : {}),
});
