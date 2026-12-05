import type { WorkspaceFiles } from '@agentport/core';
import {
  decryptSecrets,
  renderPlugin,
  renderWorkspace,
  toOutputStyleSelection,
  unionById,
} from '@agentport/core';
import { resolveWorkspaceMemoryPolicy, toWorkspaceInput } from '@agentport/core/workspace-input';
import { repo, type schema } from '@agentport/db';
import {
  generatedMcpEntry,
  knowledgeMcpEntry,
  type PreviewMcpJsonArtifactEntry,
  previewMcpEntry,
  SECRET_MASK,
} from '@agentport/shared';
import type { AppContext } from '../../http/context.js';

type ServerRow = typeof schema.servers.$inferSelect;
const RUNTIME_AUTH_NOTE = 'Authorization 由运行时注入，不在此显示。';
const maskValues = (keys: string[], omitAuth = false): Record<string, string> =>
  Object.fromEntries(
    keys
      .filter((k) => !(omitAuth && k.toLowerCase() === 'authorization'))
      .map((k) => [k, SECRET_MASK]),
  );

function toEntry(
  row: ServerRow,
  secretKeys: string[],
  apiUrl: string,
): PreviewMcpJsonArtifactEntry {
  const ctx = { apiUrl, serverId: row.id, runId: '<run-id>', runToken: '<run-token>' };
  if (row.kind === 'knowledge' || row.kind === 'data_domain')
    return { ...knowledgeMcpEntry(ctx), _note: RUNTIME_AUTH_NOTE };
  const cfg = row.kind === 'stdio' ? row.config.env : row.config.headers;
  const values = maskValues([
    ...(cfg && typeof cfg === 'object' ? Object.keys(cfg) : []),
    ...secretKeys,
  ]);
  if (row.kind === 'stdio' || row.kind === 'http') return previewMcpEntry(row, values);
  return {
    ...generatedMcpEntry(ctx, values),
    headers: maskValues(Object.keys(values), true),
    _note: RUNTIME_AUTH_NOTE,
  };
}

export async function renderAgentWorkspace(
  app: Pick<AppContext, 'db' | 'config'>,
  agentId: string,
): Promise<WorkspaceFiles | null> {
  const agent = await repo.agents.getAgent(app.db, agentId);
  if (!agent) return null;
  const [skills, subAgentRows] = await Promise.all([
    repo.agents.getBoundSkills(app.db, agent.id),
    repo.agents.listSubAgents(app.db, agent.id),
  ]);
  const enabledChildIds = subAgentRows.filter((r) => r.enabled).map((r) => r.id);
  const [serversByAgent, childSkills] = await Promise.all([
    repo.agents.getBoundServersByAgentIds(app.db, [agent.id, ...enabledChildIds]),
    repo.agents.getBoundSkillsByAgentIds(app.db, enabledChildIds),
  ]);
  const rootServers = serversByAgent.get(agent.id) ?? [];
  const serverRows = unionById([
    rootServers,
    ...enabledChildIds.map((id) => serversByAgent.get(id) ?? []),
  ]);
  const memoryPolicy = resolveWorkspaceMemoryPolicy(agent.memoryPolicy, { mode: 'preview' });
  const [servers, skillFiles, rules, workflows, hookRows, styleRows, openuiTools, pluginBindings] =
    await Promise.all([
      Promise.all(
        serverRows.map(async (row) => ({
          name: row.name,
          entry: toEntry(
            row,
            row.secretsEncrypted
              ? Object.keys(await decryptSecrets(row.secretsEncrypted, app.config.APP_SECRET_KEY))
              : [],
            app.config.SANDBOX_API_URL,
          ),
        })),
      ),
      repo.servers.getSkillFilesBySkillIds(app.db, [
        ...new Set([...skills, ...[...childSkills.values()].flat()].map((s) => s.id)),
      ]),
      memoryPolicy.injectRules ? repo.agents.listRules(app.db, agent.id) : [],
      agent.parentId === null ? repo.agents.listWorkflows(app.db, agent.id) : [],
      agent.hooksEnabled ? repo.agents.listHookFiles(app.db, agent.id) : [],
      repo.agents.listOutputStyles(app.db, agent.id),
      agent.uiFormat === 'openui' ? repo.chat.listOpenUiTools(app.db, agent.id) : [],
      agent.parentId === null ? repo.servers.listAgentPluginBindings(app.db, agent.id) : [],
    ]);
  const pluginFiles = await repo.servers.getPluginFilesByPluginIds(
    app.db,
    pluginBindings.map(({ plugin }) => plugin.id),
  );
  const withFiles = (s: (typeof skills)[number]) => ({
    ...repo.servers.toSkillDefinition(s),
    files: (skillFiles.get(s.id) ?? []).map(({ path, content }) => ({ path, content })),
  });
  const { outputStyles, selectedOutputStyle } = toOutputStyleSelection(styleRows);
  return renderWorkspace(
    toWorkspaceInput({
      memoryPolicy,
      agent: { ...agent, serverNames: rootServers.map((s) => s.name) },
      servers,
      skills: skills.map(withFiles),
      subAgents: subAgentRows.map((row) => ({
        ...row,
        skills: (childSkills.get(row.id) ?? []).map(withFiles),
        serverNames: (serversByAgent.get(row.id) ?? []).map((s) => s.name),
      })),
      workflows,
      rules,
      outputStyles,
      selectedOutputStyle,
      ...(agent.hooksEnabled && agent.hooksConfig ? { hooks: agent.hooksConfig } : {}),
      hookFiles: hookRows.map(({ path, content, executable }) => ({ path, content, executable })),
      openuiTools,
      plugins: pluginBindings.map(({ plugin, allowHooks, allowMcp }) =>
        renderPlugin({
          slug: plugin.slug,
          runtimeName: plugin.runtimeName,
          allowHooks,
          allowMcp,
          files: (pluginFiles.get(plugin.id) ?? []).map(({ path, content, executable }) => ({
            path,
            content,
            executable,
          })),
        }),
      ),
    }),
  );
}
