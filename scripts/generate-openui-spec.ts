import { dirname, resolve } from 'node:path';

interface OpenUiLibraryModule {
  library: { toSpec(): { components: Record<string, unknown> } & Record<string, unknown> };
  promptOptions?: unknown;
}

const root = resolve(dirname(Bun.fileURLToPath(import.meta.url)), '..');
const mod = (await import(
  Bun.pathToFileURL(resolve(root, 'packages/web/src/openui/library.tsx')).href
)) as OpenUiLibraryModule;
const spec = { ...mod.library.toSpec(), ...(mod.promptOptions ? { promptOptions: mod.promptOptions } : {}) };
const target = resolve(root, 'packages/core/src/generated/openui.spec.json');
await Bun.write(target, `${JSON.stringify(spec)}\n`);
console.log(`wrote ${target} (${Object.keys(spec.components).length} components)`);
