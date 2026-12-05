import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { openuiChatComponentGroups, openuiChatLibrary, openuiChatPromptOptions } from '@openuidev/react-ui/genui-lib';

const root = resolve(dirname(Bun.fileURLToPath(import.meta.url)), '..');
const spec = openuiChatLibrary.toSpec();
// 顺序即注册顺序：组件表、$defs 与提示词都按它排列，不能排序。
const names = Object.keys(spec.components);
const descriptions = Object.fromEntries(names.map((name) => [name, spec.components[name]?.description ?? '']));

const componentGroups = openuiChatComponentGroups.map((group) => ({
  name: group.name,
  components: [...group.components],
  ...(group.notes === undefined ? {} : { notes: [...group.notes] }),
}));

const metaJson = JSON.stringify({
  root: spec.root,
  names,
  descriptions,
  groups: componentGroups,
  prompt: {
    examples: openuiChatPromptOptions.examples,
    additionalRules: openuiChatPromptOptions.additionalRules,
  },
});

const source = `// Official @openuidev/react-ui chat metadata (regenerate via bun run openui:meta).
interface OpenUiMeta {
  root: ${JSON.stringify(spec.root)};
  names: readonly string[];
  descriptions: Record<string, string>;
  groups: readonly { name: string; components: readonly string[]; notes?: readonly string[] }[];
  prompt: { examples: readonly string[]; additionalRules: readonly string[] };
}
const META: OpenUiMeta = JSON.parse(
  ${JSON.stringify(metaJson)},
);
export const OPENUI_ROOT = META.root;
export const OPENUI_COMPONENT_NAMES = META.names;
export const OPENUI_DESCRIPTIONS = META.descriptions;
export const OPENUI_COMPONENT_GROUPS = META.groups;
export const OPENUI_PROMPT_OPTIONS = META.prompt;
`;

const target = resolve(root, 'packages/shared/src/openui/meta.ts');
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, source);
console.log(`wrote ${target} (${names.length} components, ${componentGroups.length} groups)`);
