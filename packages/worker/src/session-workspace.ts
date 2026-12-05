import { chmod, cp, lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import * as core from '@agentport/core';
import { toWorkspaceInput } from '@agentport/core/workspace-input';
import { type Database, idPrefixes, plugins as pluginsTable, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { inArray } from 'drizzle-orm';
import type { Logger } from 'pino';

export const runWorkspaceDir = (root: string, slug: string, runId: string) =>
  join(root, slug, runId);
export const toHostWorkspacePath = (
  i: { workspacesDir: string; hostWorkspacesDir: string },
  dir: string,
) => join(i.hostWorkspacesDir, relative(i.workspacesDir, dir));

const writeText = (p: string, content: string, exec = false) =>
  writeFile(p, content, {
    encoding: 'utf8',
    mode: exec ? core.WORKSPACE_DIR_MODE : core.WORKSPACE_FILE_MODE,
  });

async function writeTree(
  dir: string,
  entries: ReadonlyArray<{ path: string; content: string; executable?: boolean }>,
  keepEmpty = false,
) {
  await rm(dir, { recursive: true, force: true });
  if (!entries.length && !keepEmpty) return;
  await mkdir(dir, { mode: core.WORKSPACE_DIR_MODE, recursive: true });
  for (const e of entries) {
    const dst = join(dir, e.path);
    if (e.path.includes('/'))
      await mkdir(join(dst, '..'), { mode: core.WORKSPACE_DIR_MODE, recursive: true });
    await writeText(dst, e.content, e.executable);
  }
}

async function materializeWorkspace(rootDir: string, f: core.WorkspaceFiles) {
  const c = join(rootDir, '.claude');
  const mapSlug = <T extends { slug: string; content: string }>(arr: T[], ext: string) =>
    arr.map((x) => ({ path: `${x.slug}.${ext}`, content: x.content }));
  await writeTree(join(c, 'agents'), mapSlug(f.subAgents, 'md'), true);
  await writeText(join(rootDir, '.mcp.json'), f.mcpJson);
  await Bun.write(join(rootDir, 'CLAUDE.md'), f.claudeMd);
  const skills = f.skills.flatMap((s) => [
    { path: `${s.slug}/SKILL.md`, content: s.content },
    ...s.files.map((x) => ({ path: `${s.slug}/${x.path}`, content: x.content })),
  ]);
  await writeTree(join(c, 'skills'), skills);
  await writeTree(join(c, 'workflows'), mapSlug(f.workflows, 'js'));
  await writeTree(join(c, 'rules'), mapSlug(f.rules, 'md'));
  await writeTree(join(c, 'output-styles'), mapSlug(f.outputStyles, 'md'));
  await writeTree(join(c, 'hooks'), f.hookFiles);
  await writeTree(
    join(c, 'plugins'),
    f.plugins.flatMap((p) => p.files.map((x) => ({ ...x, path: `${p.slug}/${x.path}` }))),
  );
  if (f.plugins.length) await chmod(join(c, 'plugins'), core.WORKSPACE_DIR_MODE);
  await writeText(join(c, 'settings.json'), f.settingsJson);
  await chmod(rootDir, core.WORKSPACE_DIR_MODE);
  await chmod(c, core.WORKSPACE_DIR_MODE);
  await chmod(join(rootDir, '.mcp.json'), core.WORKSPACE_FILE_MODE);
}

const assertRealDir = async (dir: string, label: string) => {
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${label}: ${dir}`);
};

export async function ensureSessionWorkspace(
  root: string,
  slug: string,
  conversationId: string,
  businessId?: string,
  subAgentSlugs: string[] = [],
) {
  const agent = join(root, slug);
  const session = core.sessionSandboxDir(root, slug, conversationId);
  const personalDir = businessId ? core.personalMemoryDir(root, businessId) : undefined;
  const paths = {
    workspaceDir: join(session, 'workspace'),
    outputsDir: join(session, 'outputs'),
    inputsDir: core.conversationInputsDir({ root, slug, conversationId }),
    memoryDir: join(agent, 'agent-memory'),
    sessionsDir: core.sdkSessionDir(root, slug, conversationId),
    ...(personalDir ? { personalDir } : {}),
  };
  const subAgentMemoryDirs = [...subAgentSlugs]
    .sort()
    .map((s) => ({ slug: s, memoryDir: join(root, s, 'agent-memory') }));
  const dirs = [
    agent,
    core.sessionSandboxesRoot(root, slug),
    session,
    join(agent, 'conversation-inputs'),
    core.sdkSessionsRoot(root, slug),
    paths.workspaceDir,
    paths.outputsDir,
    paths.inputsDir,
    paths.memoryDir,
    paths.sessionsDir,
    ...(personalDir ? [join(root, '_users'), personalDir] : []),
    ...subAgentMemoryDirs.flatMap(({ slug: s, memoryDir }) => [
      join(root, s),
      memoryDir,
      join(paths.workspaceDir, '.claude'),
      join(paths.workspaceDir, '.claude', 'agent-memory'),
      join(paths.workspaceDir, '.claude', 'agent-memory', s),
    ]),
  ];
  for (const dir of dirs) {
    await mkdir(dir, { recursive: true, mode: core.WORKSPACE_DIR_MODE });
    await assertRealDir(dir, 'Session path must be a real directory');
    await chmod(dir, core.WORKSPACE_DIR_MODE);
  }
  return { ...paths, subAgentMemoryDirs };
}

export async function refreshSessionDirectory(
  source: string,
  target: string,
  preserveMemoryMount = false,
) {
  const check = async (p: string) => {
    const info = await lstat(p);
    if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))) {
      throw new Error(`Session copy requires regular files without links: ${p}`);
    }
    if (info.isDirectory()) for (const n of await readdir(p)) await check(join(p, n));
  };
  await check(source);
  await assertRealDir(target, 'Session target must be a real directory');
  const replace = async (from: string, to: string, skip?: string) => {
    for (const n of await readdir(to))
      if (n !== skip) await rm(join(to, n), { recursive: true, force: true });
    for (const n of await readdir(from))
      if (n !== skip) await cp(join(from, n), join(to, n), { recursive: true });
  };
  if (!preserveMemoryMount) return replace(source, target);

  const [srcC, dstC] = [join(source, '.claude'), join(target, '.claude')];
  const [srcInfo, dstInfo] = await Promise.all([
    lstat(srcC).catch(() => null),
    lstat(dstC).catch(() => null),
  ]);
  if (srcInfo && !srcInfo.isDirectory())
    throw new Error(`Session source .claude must be a directory: ${srcC}`);
  if (dstInfo && (!dstInfo.isDirectory() || dstInfo.isSymbolicLink())) {
    throw new Error(`Session target .claude must be a real directory: ${dstC}`);
  }
  await replace(source, target, '.claude');
  if (!srcInfo && !dstInfo) return;

  const mem = join(dstC, 'agent-memory');
  const memInfo = await lstat(mem).catch(() => null);
  if (memInfo && (!memInfo.isDirectory() || memInfo.isSymbolicLink())) {
    throw new Error(`Session memory mount must be a real directory: ${mem}`);
  }
  await mkdir(dstC, { recursive: true, mode: core.WORKSPACE_DIR_MODE });
  if (!srcInfo) {
    for (const n of await readdir(dstC))
      if (n !== 'agent-memory') await rm(join(dstC, n), { recursive: true, force: true });
    return;
  }
  await replace(srcC, dstC, 'agent-memory');
}

export async function sweepStaleWorkspaces(db: Database, workspacesDir: string, logger: Logger) {
  const rows = await db
    .select({ id: schema.agentRuns.id })
    .from(schema.agentRuns)
    .where(inArray(schema.agentRuns.status, [...S.ACTIVE_RUN_STATUSES]));
  const liveIds = new Set(rows.map((r) => r.id));
  const prefix = `${idPrefixes.run}_`;
  const agents = await readdir(workspacesDir, { withFileTypes: true }).catch(
    (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return [];
      throw e;
    },
  );
  let removed = 0;
  for (const agent of agents) {
    if (!agent.isDirectory()) continue;
    for (const run of await readdir(resolve(workspacesDir, agent.name), { withFileTypes: true })) {
      if (!run.isDirectory() || !run.name.startsWith(prefix) || liveIds.has(run.name)) continue;
      await rm(runWorkspaceDir(workspacesDir, agent.name, run.name), {
        recursive: true,
        force: true,
      });
      removed += 1;
    }
  }
  logger.info({ removed }, 'stale workspaces removed');
}

type AgentRow = typeof schema.agents.$inferSelect;
const parseAgent = <T extends AgentRow>(row: T) => ({
  ...row,
  permissionMode: S.permissionModeSchema.parse(row.permissionMode),
  uiFormat: S.uiFormatSchema.parse(row.uiFormat),
  effort: S.effortSchema.nullable().parse(row.effort),
});

async function toMcpEntry(
  server: S.AgentDefinitionServer,
  apiUrl: string,
  secretKey: string,
  runId: string,
  runToken: string,
): Promise<S.McpJsonArtifactEntry> {
  if (server.kind === 'knowledge' || server.kind === 'data_domain') {
    return S.knowledgeMcpEntry({ apiUrl, serverId: server.id, runId, runToken });
  }
  const secrets = server.secretsEncrypted
    ? await core.decryptSecrets(server.secretsEncrypted, secretKey)
    : {};
  const input = S.serverInputSchema.parse({
    ...server.config,
    name: server.name,
    kind: server.kind,
  });
  if (input.kind === 'generated')
    return S.generatedMcpEntry({ apiUrl, serverId: server.id, runId, runToken }, input.headers);
  return S.previewMcpEntry(
    { kind: input.kind, config: input },
    { ...(input.kind === 'stdio' ? input.env : input.headers), ...secrets },
  );
}

async function loadAgentPlugins(
  db: Database,
  logger: Logger,
  agent: AgentRow,
  bindings: S.Agent['pluginBindings'],
  snapshotPlugins: S.AgentDefinition['resources']['plugins'] | null,
): Promise<core.WorkspacePlugin[]> {
  if (agent.parentId !== null) {
    logger.warn({ agentId: agent.id }, 'sub-agent cannot bind plugins; ignoring bindings');
    return [];
  }
  if (!bindings.length) return [];
  const ids = bindings.map((b) => b.pluginId);
  const [rows, filesById] =
    snapshotPlugins === null
      ? await Promise.all([
          db
            .select({
              id: pluginsTable.id,
              slug: pluginsTable.slug,
              runtimeName: pluginsTable.runtimeName,
            })
            .from(pluginsTable)
            .where(inArray(pluginsTable.id, ids)),
          repo.servers.getPluginFilesByPluginIds(db, ids),
        ])
      : [snapshotPlugins, new Map(snapshotPlugins.map((p) => [p.id, p.files]))];
  const byId = new Map(rows.map((p) => [p.id, p]));
  return bindings
    .flatMap(({ pluginId, allowHooks, allowMcp }) => {
      const p = byId.get(pluginId);
      if (!p) return [];
      const files = (filesById.get(p.id) ?? []).map(({ path, content, executable }) => ({
        path,
        content,
        executable,
      }));
      return [
        core.renderPlugin({
          slug: p.slug,
          runtimeName: p.runtimeName,
          allowHooks,
          allowMcp,
          files,
        }),
      ];
    })
    .filter((p) => {
      if (p.files.length > 0) return true;
      logger.warn({ agentId: agent.id, slug: p.slug }, 'plugin has nothing authorized; skipped');
      return false;
    });
}

export async function assembleRunWorkspace(input: {
  db: Database;
  workspacesDir: string;
  apiUrl: string;
  secretKey: string;
  logger: Logger;
  runId: string;
  agent: AgentRow;
  def: S.AgentDefinition | null;
  children: Array<{ row: AgentRow; def: S.AgentDefinition | null }>;
  uiFormat: 'markdown' | 'openui';
  memoryPolicy: S.MemoryPolicy;
}) {
  const {
    db,
    workspacesDir,
    apiUrl,
    secretKey,
    logger,
    runId,
    agent: eff,
    def,
    children,
    uiFormat,
    memoryPolicy,
  } = input;
  const { agents: A, servers: SV, runs: R, chat: C } = repo;
  const agentId = eff.id;
  const effChildren = children.map((c) => c.row);

  const defsByAgent: Array<[string, S.AgentDefinition | null]> = [
    [agentId, def],
    ...children.map((c): [string, S.AgentDefinition | null] => [c.row.id, c.def]),
  ];
  const liveIds = defsByAgent.filter(([, d]) => !d).map(([id]) => id);
  const [liveServers, liveSkills] = await Promise.all([
    A.getBoundServersByAgentIds(db, liveIds),
    liveIds.length
      ? A.getBoundSkillsByAgentIds(db, liveIds)
      : Promise.resolve(new Map<string, Array<typeof schema.skills.$inferSelect>>()),
  ]);
  const bindings = new Map<string, S.AgentDefinitionServer[]>(
    defsByAgent.map(([id, d]) => [
      id,
      d
        ? d.resources.servers
        : (liveServers.get(id) ?? []).map((s) => ({ ...s, updatedAt: s.updatedAt.toISOString() })),
    ]),
  );
  const serverNames = new Map([...bindings].map(([id, rows]) => [id, rows.map((r) => r.name)]));
  const serverRows = core.unionById([...bindings.values()]);
  const runToken = crypto
    .getRandomValues(new Uint8Array(32))
    .toBase64({ alphabet: 'base64url', omitPadding: true });
  const exp = new Date(Date.now() + eff.timeoutMs + 5 * 60_000);
  await R.setRunMcpToken(
    db,
    runId,
    core.hashMcpToken(runToken),
    exp,
    core.hashMcpToken(runId),
    serverRows.map((s) => s.id),
  );

  const genServers = serverRows.filter((s) => s.kind === 'generated');
  const liveGenIds = genServers.filter((s) => s.tools === undefined).map((s) => s.id);
  const liveSkillIds = [...new Set([...liveSkills.values()].flat().map((r) => r.id))];
  const loadBindings = () =>
    SV.listAgentPluginBindings(db, agentId).then((rs): S.Agent['pluginBindings'] =>
      rs.map(({ plugin, allowHooks, allowMcp }) => ({ pluginId: plugin.id, allowHooks, allowMcp })),
    );
  const [liveTools, skillFiles, rules, styleRows, workflows, pluginBindings, rawHooks] =
    await Promise.all([
      liveGenIds.length ? SV.listEnabledGeneratedToolNames(db, liveGenIds) : [],
      SV.getSkillFilesBySkillIds(db, liveSkillIds),
      memoryPolicy.injectRules ? (def?.rules ?? A.listRules(db, agentId)) : [],
      def?.outputStyles ?? A.listOutputStyles(db, agentId),
      eff.parentId === null ? (def?.workflows ?? A.listWorkflows(db, agentId)) : [],
      def ? def.agent.pluginBindings : loadBindings(),
      eff.hooksEnabled ? (def?.hooks.files ?? A.listHookFiles(db, agentId)) : [],
    ]);
  const genNameById = new Map(genServers.map((s) => [s.id, s.name]));
  const mcpApprovalTools = [
    ...genServers.flatMap((s) =>
      (s.tools ?? []).filter((t) => t.enabled).map((t) => ({ server: s.name, tool: t.name })),
    ),
    ...liveTools.flatMap(({ serverId, toolName }) => {
      const server = genNameById.get(serverId);
      return server ? [{ server, tool: toolName }] : [];
    }),
  ];
  const skillsByAgent = new Map<string, core.WorkspaceSkill[]>(
    defsByAgent.map(([id, d]) => [
      id,
      d
        ? d.resources.skills.map(({ license, compatibility, metadata, ...s }) => ({
            ...s,
            ...(license === undefined ? {} : { license }),
            ...(compatibility === undefined ? {} : { compatibility }),
            ...(metadata === undefined ? {} : { metadata }),
          }))
        : (liveSkills.get(id) ?? []).map((r) => ({
            ...SV.toSkillDefinition(r),
            files: (skillFiles.get(r.id) ?? []).map(({ path, content }) => ({ path, content })),
          })),
    ]),
  );

  const parentServers = serverNames.get(agentId) ?? [];
  const skillsWithFiles = skillsByAgent.get(agentId) ?? [];
  const runPlugins = await loadAgentPlugins(
    db,
    logger,
    eff,
    pluginBindings,
    def?.resources.plugins ?? null,
  );
  const servers = await Promise.all(
    serverRows.map(async (s) => ({
      name: s.name,
      entry: await toMcpEntry(s, apiUrl, secretKey, runId, runToken),
    })),
  );
  const parsedAgent = parseAgent({ ...eff, uiFormat, serverNames: parentServers });
  const openuiTools =
    uiFormat === 'openui'
      ? def
        ? C.listOpenUiToolsFromSnapshot(eff, def.resources.servers)
        : await C.listOpenUiTools(db, eff.id)
      : [];
  const files = core.renderWorkspace(
    toWorkspaceInput({
      agent: parsedAgent,
      servers,
      skills: skillsWithFiles,
      subAgents: effChildren.map((r) =>
        parseAgent({
          ...r,
          skills: skillsByAgent.get(r.id) ?? [],
          serverNames: serverNames.get(r.id) ?? [],
        }),
      ),
      rules,
      ...core.toOutputStyleSelection(styleRows),
      workflows,
      ...(eff.hooksEnabled && eff.hooksConfig ? { hooks: eff.hooksConfig } : {}),
      hookFiles: rawHooks.map(({ path, content, executable }) => ({ path, content, executable })),
      openuiTools,
      plugins: runPlugins,
      memoryPolicy,
    }),
  );
  const dir = runWorkspaceDir(workspacesDir, eff.slug, runId);
  await materializeWorkspace(dir, files);
  logger.debug(
    { runId, dir, mode: core.WORKSPACE_FILE_MODE.toString(8) },
    'workspace permissions applied',
  );
  return {
    dir,
    parentServers,
    serverRows,
    serverNames,
    mcpApprovalTools,
    skillsWithFiles,
    skillsByAgent,
    runPlugins,
    hasSubAgents: files.subAgents.length > 0,
    hasWorkflows: files.workflows.length > 0,
  };
}
