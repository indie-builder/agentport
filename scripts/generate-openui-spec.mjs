import { dirname, resolve } from 'node:path';

const root = resolve(dirname(Bun.fileURLToPath(import.meta.url)), '..');
const mod = await import(Bun.pathToFileURL(resolve(root, 'packages/web/src/openui/library.tsx')).href);
const spec = {
  ...mod.library.toSpec(),
  schema: mod.library.toJSONSchema(),
  ...(mod.promptOptions ? { promptOptions: mod.promptOptions } : {}),
};
const target = resolve(root, 'packages/core/src/generated/openui.spec.json');
await Bun.write(target, `${JSON.stringify(spec)}\n`);
console.log(`wrote ${target} (${Object.keys(spec.components).length} components)`);
