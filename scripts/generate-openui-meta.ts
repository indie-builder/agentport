import { dirname, resolve } from 'node:path';

import { openuiChatComponentGroups, openuiChatLibrary, openuiChatPromptOptions } from '@openuidev/react-ui/genui-lib';

const root = resolve(dirname(Bun.fileURLToPath(import.meta.url)), '..');
const spec = openuiChatLibrary.toSpec();
// 顺序即注册顺序：组件表、$defs 与提示词都按它排列，不能排序。
const names = Object.keys(spec.components);
const groups = openuiChatComponentGroups.map(({ name, components, notes }) => ({
  name,
  components: [...components],
  ...(notes !== undefined && { notes: [...notes] }),
}));
const descriptions = Object.fromEntries(names.map((n) => [n, spec.components[n]?.description ?? '']));
const prompt = { examples: openuiChatPromptOptions.examples, additionalRules: openuiChatPromptOptions.additionalRules };
const metaJson = JSON.stringify({ root: spec.root, names, descriptions, groups, prompt });
const exps = 'ROOT:root COMPONENT_NAMES:names DESCRIPTIONS:descriptions COMPONENT_GROUPS:groups PROMPT_OPTIONS:prompt'
  .split(' ')
  .map((p) => `export const OPENUI_${p.replace(':', ' = META.')};`);
const target = resolve(root, 'packages/shared/src/openui/meta.ts');
const head = '// Official @openuidev/react-ui chat metadata (regenerate via bun run openui:meta).';
const iface = `interface OpenUiMeta {\n  root: ${JSON.stringify(spec.root)};\n  names: readonly string[];\n  descriptions: Record<string, string>;\n  groups: readonly { name: string; components: readonly string[]; notes?: readonly string[] }[];\n  prompt: { examples: readonly string[]; additionalRules: readonly string[] };\n}`;
await Bun.write(
  target,
  `${[head, iface, `const META: OpenUiMeta = JSON.parse(\n  ${JSON.stringify(metaJson)},\n);`, ...exps].join('\n')}\n`,
);
console.log(`wrote ${target} (${names.length} components, ${groups.length} groups)`);
