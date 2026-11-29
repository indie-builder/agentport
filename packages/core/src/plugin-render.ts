import { isRecord } from './record.js';
import type { WorkspacePlugin } from './workspace.js';

const MANIFEST_PATH = '.claude-plugin/plugin.json';
const MCP_PATH = '.mcp.json';

function parseObject(content: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function renderPlugin(params: {
  slug: string;
  runtimeName: string;
  allowHooks: boolean;
  allowMcp: boolean;
  files: Array<{ path: string; content: string; executable: boolean }>;
}): WorkspacePlugin {
  const kept = params.files.filter(
    (file) =>
      (params.allowHooks || (file.path !== 'hooks' && !file.path.startsWith('hooks/'))) &&
      (params.allowMcp || file.path !== MCP_PATH),
  );
  const manifestFile = kept.find((file) => file.path === MANIFEST_PATH);
  const manifest = manifestFile ? parseObject(manifestFile.content) : null;
  // SDK 以 manifest 的 name 作插件命名空间，必须与任务里传的名字一致。
  const rewrite =
    manifest !== null &&
    (manifest.name !== params.runtimeName ||
      (!params.allowHooks && manifest.hooks !== undefined) ||
      (!params.allowMcp && manifest.mcpServers !== undefined));
  if (manifest !== null) {
    if (!params.allowHooks) delete manifest.hooks;
    if (!params.allowMcp) delete manifest.mcpServers;
    manifest.name = params.runtimeName;
  }

  const files = kept.map((file) =>
    file.path === MANIFEST_PATH && rewrite && manifest !== null
      ? { ...file, content: `${JSON.stringify(manifest, null, 2)}\n` }
      : file,
  );
  const mcpNames = new Set<string>();
  if (params.allowMcp) {
    if (manifest && isRecord(manifest.mcpServers)) {
      for (const name of Object.keys(manifest.mcpServers)) mcpNames.add(name);
    }
    const mcpContent = files.find((file) => file.path === MCP_PATH)?.content;
    const parsedMcp = mcpContent === undefined ? null : parseObject(mcpContent);
    const servers = parsedMcp === null ? null : (parsedMcp.mcpServers ?? parsedMcp);
    if (isRecord(servers)) for (const name of Object.keys(servers)) mcpNames.add(name);
  }

  return {
    slug: params.slug,
    runtimeName: params.runtimeName,
    skillNames: files.flatMap((file) => {
      const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(file.path);
      return match?.[1] ? [match[1]] : [];
    }),
    mcpServerNames: [...mcpNames],
    hasAgents: files.some((file) => /^agents\/.+\.md$/.test(file.path)),
    files,
  };
}
