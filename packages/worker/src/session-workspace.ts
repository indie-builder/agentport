import { chmod, cp, lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import * as core from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { toWorkspaceInput } from '@agentport/core/workspace-input';
import { type Database, idPrefixes, plugins as pluginsTable, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { inArray } from 'drizzle-orm';

export const runWorkspaceDir = (root: string, slug: string, runId: string) => join(root, slug, runId);
export const toHostWorkspacePath = (i: { workspacesDir: string; hostWorkspacesDir: string }, dir: string) =>
  join(i.hostWorkspacesDir, relative(i.workspacesDir, dir));

const WORKSPACE_IO_CONCURRENCY = 16;
const WORKSPACE_SYNC_CACHE_MAX = 256;

interface WorkspaceSyncState {
  treeHash: string;
  files: Map<string, { hash: string; executable: boolean }>;
}

const workspaceSyncCache = new Map<string, WorkspaceSyncState>();

const assertRealDir = async (dir: string, label: string) => {
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${label}: ${dir}`);
};

function expandStaticWorkspace(f: core.WorkspaceFiles) {
  const entries: Array<{ path: string; content: string; executable: boolean }> = [
    { path: 'CLAUDE.md', content: f.claudeMd, executable: false },
    { path: '.claude/settings.json', content: f.settingsJson, executable: false },
    ...f.subAgents.map((s) => ({ path: `.claude/agents/${s.slug}.md`, content: s.content, executable: false })),
    ...f.skills.flatMap((s) => [
      { path: `.claude/skills/${s.slug}/SKILL.md`, content: s.content, executable: false },
      ...s.files.map((x) => ({ path: `.claude/skills/${s.slug}/${x.path}`, content: x.content, executable: false })),
    ]),
    ...f.workflows.map((w) => ({ path: `.claude/workflows/${w.slug}.js`, content: w.content, executable: false })),
    ...f.rules.map((r) => ({ path: `.claude/rules/${r.slug}.md`, content: r.content, executable: false })),
    ...f.outputStyles.map((s) => ({
      path: `.claude/output-styles/${s.slug}.md`,
      content: s.content,
      executable: false,
    })),
    ...f.hookFiles.map((h) => ({
      path: `.claude/hooks/${h.path}`,
      content: h.content,
      executable: Boolean(h.executable),
    })),
    ...f.plugins.flatMap((p) =>
      p.files.map((x) => ({
        path: `.claude/plugins/${p.slug}/${x.path}`,
        content: x.content,
        executable: Boolean(x.executable),
      })),
    ),
  ];
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const desiredDirs = new Set<string>(['.claude', '.claude/agents']);
  const fileMap = new Map<string, { hash: string; executable: boolean }>();
  const treeHasher = new Bun.CryptoHasher('sha256');
  for (const e of entries) {
    const hash = core.sha256Hex(e.content);
    fileMap.set(e.path, { hash, executable: e.executable });
    treeHasher.update(`${e.path}\0${e.executable ? '1' : '0'}\0${hash}\n`);
    const parts = e.path.split('/');
    for (let i = 1; i < parts.length; i += 1) desiredDirs.add(parts.slice(0, i).join('/'));
  }
  return { entries, fileMap, desiredDirs, treeHash: treeHasher.digest('hex') };
}

async function atomicWriteWorkspaceFile(dst: string, content: string, mode: number): Promise<void> {
  const tempPath = join(dirname(dst), `.${basename(dst)}.${crypto.randomUUID()}.tmp`);
  let renamed = false;
  try {
    await writeFile(tempPath, content, { encoding: 'utf8', mode, flag: 'wx' });
    await chmod(tempPath, mode);
    await rename(tempPath, dst);
    renamed = true;
  } finally {
    if (!renamed) await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function writeMcpJson(rootDir: string, content: string): Promise<void> {
  const mcpPath = join(rootDir, '.mcp.json');
  const existing = await lstat(mcpPath).catch(() => null);
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) {
    throw new Error(`Session .mcp.json must be a regular file without links: ${mcpPath}`);
  }
  await atomicWriteWorkspaceFile(mcpPath, content, core.WORKSPACE_FILE_MODE);
}

async function isWarmCacheValid(
  stableWs: string,
  entries: ReadonlyArray<{ path: string; executable: boolean }>,
  desiredDirs: ReadonlySet<string>,
): Promise<boolean> {
  const claudeDir = join(stableWs, '.claude');
  const [wsInfo, memInfo] = await Promise.all([
    lstat(stableWs).catch(() => null),
    lstat(join(claudeDir, 'agent-memory')).catch(() => null),
  ]);
  if (!wsInfo || wsInfo.isSymbolicLink() || !wsInfo.isDirectory()) return false;
  if (memInfo && (memInfo.isSymbolicLink() || !memInfo.isDirectory())) return false;

  const limit = core.createConcurrencyLimit(WORKSPACE_IO_CONCURRENCY);
  const [dirsOk, filesOk] = await Promise.all([
    Promise.all(
      [...desiredDirs].map((rel) =>
        limit(async () => {
          const info = await lstat(join(stableWs, rel)).catch(() => null);
          return info !== null && !info.isSymbolicLink() && info.isDirectory();
        }),
      ),
    ),
    Promise.all(
      entries.map((e) =>
        limit(async () => {
          const info = await lstat(join(stableWs, e.path)).catch(() => null);
          const mode = e.executable ? core.WORKSPACE_DIR_MODE : core.WORKSPACE_FILE_MODE;
          return (
            info !== null && !info.isSymbolicLink() && info.isFile() && info.nlink === 1 && (info.mode & 0o777) === mode
          );
        }),
      ),
    ),
  ]);
  if (!dirsOk.every(Boolean) || !filesOk.every(Boolean)) return false;
  if ((wsInfo.mode & 0o777) !== core.WORKSPACE_DIR_MODE) await chmod(stableWs, core.WORKSPACE_DIR_MODE);
  const claudeInfo = await lstat(claudeDir).catch(() => null);
  if (claudeInfo && (claudeInfo.mode & 0o777) !== core.WORKSPACE_DIR_MODE) {
    await chmod(claudeDir, core.WORKSPACE_DIR_MODE);
  }
  return true;
}

export async function syncWorkspaceToSession(stableWs: string, f: core.WorkspaceFiles): Promise<string> {
  const { entries, fileMap, desiredDirs, treeHash } = expandStaticWorkspace(f);
  const cached = workspaceSyncCache.get(stableWs);
  const claudeDir = join(stableWs, '.claude');
  if (cached && cached.treeHash === treeHash) {
    if (await isWarmCacheValid(stableWs, entries, desiredDirs)) {
      workspaceSyncCache.delete(stableWs);
      workspaceSyncCache.set(stableWs, cached);
      await writeMcpJson(stableWs, f.mcpJson);
      return treeHash;
    }
    workspaceSyncCache.delete(stableWs);
  }

  try {
    await assertRealDir(stableWs, 'Session target must be a real directory');
    await chmod(stableWs, core.WORKSPACE_DIR_MODE);
    const claudeInfo = await lstat(claudeDir).catch(() => null);
    if (claudeInfo && (!claudeInfo.isDirectory() || claudeInfo.isSymbolicLink())) {
      throw new Error(`Session target .claude must be a real directory: ${claudeDir}`);
    }
    if (!claudeInfo) await mkdir(claudeDir, { recursive: true, mode: core.WORKSPACE_DIR_MODE });
    await chmod(claudeDir, core.WORKSPACE_DIR_MODE);

    const memDir = join(claudeDir, 'agent-memory');
    const memInfo = await lstat(memDir).catch(() => null);
    if (memInfo && (!memInfo.isDirectory() || memInfo.isSymbolicLink())) {
      throw new Error(`Session memory mount must be a real directory: ${memDir}`);
    }

    const limit = core.createConcurrencyLimit(WORKSPACE_IO_CONCURRENCY);
    const existingFiles = new Set<string>();
    const existingDirs = new Set<string>();
    const stalePaths = new Set<string>();
    const walk = async (dir: string, prefix: string): Promise<void> => {
      const dirents = await readdir(dir, { withFileTypes: true });
      const nested: Array<Promise<void>> = [];
      for (const d of dirents) {
        const rel = prefix ? `${prefix}/${d.name}` : d.name;
        if (rel === '.mcp.json' || rel === '.claude/agent-memory') continue;
        if (d.isSymbolicLink() || (!d.isDirectory() && !d.isFile())) {
          stalePaths.add(rel);
        } else if (d.isDirectory()) {
          if (!desiredDirs.has(rel)) stalePaths.add(rel);
          else {
            existingDirs.add(rel);
            nested.push(limit(() => walk(join(dir, d.name), rel)));
          }
        } else if (!fileMap.has(rel)) {
          stalePaths.add(rel);
        } else {
          existingFiles.add(rel);
        }
      }
      if (nested.length) await Promise.all(nested);
    };
    await walk(stableWs, '');

    if (stalePaths.size) {
      await Promise.all(
        [...stalePaths].map((rel) => limit(() => rm(join(stableWs, rel), { recursive: true, force: true }))),
      );
    }

    const dirsByDepth = new Map<number, string[]>();
    for (const rel of desiredDirs) {
      if (rel === '.claude' || existingDirs.has(rel)) continue;
      const depth = rel.split('/').length;
      const list = dirsByDepth.get(depth);
      if (list) list.push(rel);
      else dirsByDepth.set(depth, [rel]);
    }
    for (const depth of [...dirsByDepth.keys()].sort((a, b) => a - b)) {
      const layer = dirsByDepth.get(depth) ?? [];
      await Promise.all(
        layer.map((rel) =>
          limit(async () => {
            const d = join(stableWs, rel);
            await mkdir(d, { recursive: true, mode: core.WORKSPACE_DIR_MODE });
            await chmod(d, core.WORKSPACE_DIR_MODE);
          }),
        ),
      );
    }
    if (existingDirs.size) {
      await Promise.all(
        [...existingDirs]
          .filter((rel) => rel !== '.claude')
          .map((rel) => limit(() => chmod(join(stableWs, rel), core.WORKSPACE_DIR_MODE))),
      );
    }

    await Promise.all(
      entries.map((e) =>
        limit(async () => {
          const meta = fileMap.get(e.path);
          const prev = cached?.files.get(e.path);
          if (
            existingFiles.has(e.path) &&
            prev &&
            meta &&
            prev.hash === meta.hash &&
            prev.executable === e.executable
          ) {
            return;
          }
          const dst = join(stableWs, e.path);
          const mode = e.executable ? core.WORKSPACE_DIR_MODE : core.WORKSPACE_FILE_MODE;
          await atomicWriteWorkspaceFile(dst, e.content, mode);
        }),
      ),
    );
    await writeMcpJson(stableWs, f.mcpJson);

    if (workspaceSyncCache.size >= WORKSPACE_SYNC_CACHE_MAX) {
      const oldest = workspaceSyncCache.keys().next().value;
      if (oldest !== undefined) workspaceSyncCache.delete(oldest);
    }
    workspaceSyncCache.set(stableWs, { treeHash, files: fileMap });
    return treeHash;
  } catch (err) {
    workspaceSyncCache.delete(stableWs);
    throw err;
  }
}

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
  const dirsByDepth = new Map<number, string[]>();
  for (const dir of new Set(dirs.map((d) => resolve(d)))) {
    const depth = dir.split(sep).length;
    const layer = dirsByDepth.get(depth);
    if (layer) layer.push(dir);
    else dirsByDepth.set(depth, [dir]);
  }
  for (const depth of [...dirsByDepth.keys()].sort((a, b) => a - b)) {
    const layer = dirsByDepth.get(depth) ?? [];
    await Promise.all(
      layer.map(async (dir) => {
        await mkdir(dir, { recursive: true, mode: core.WORKSPACE_DIR_MODE });
        await assertRealDir(dir, 'Session path must be a real directory');
        await chmod(dir, core.WORKSPACE_DIR_MODE);
      }),
    );
  }
  return { ...paths, subAgentMemoryDirs };
}

export async function refreshSessionDirectory(source: string, target: string, preserveMemoryMount = false) {
  const limit = core.createConcurrencyLimit(WORKSPACE_IO_CONCURRENCY);
  const check = async (p: string): Promise<void> => {
    const info = await lstat(p);
    if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))) {
      throw new Error(`Session copy requires regular files without links: ${p}`);
    }
    if (info.isDirectory()) {
      const names = await readdir(p);
      await Promise.all(names.map((n) => limit(() => check(join(p, n)))));
    }
  };
  await check(source);
  await assertRealDir(target, 'Session target must be a real directory');
  const replace = async (from: string, to: string, skip?: string) => {
    const toNames = (await readdir(to)).filter((n) => n !== skip);
    await Promise.all(toNames.map((n) => limit(() => rm(join(to, n), { recursive: true, force: true }))));
    const fromNames = (await readdir(from)).filter((n) => n !== skip);
    await Promise.all(fromNames.map((n) => limit(() => cp(join(from, n), join(to, n), { recursive: true }))));
  };
  if (!preserveMemoryMount) return replace(source, target);

  const [srcC, dstC] = [join(source, '.claude'), join(target, '.claude')];
  const [srcInfo, dstInfo] = await Promise.all([lstat(srcC).catch(() => null), lstat(dstC).catch(() => null)]);
  if (srcInfo && !srcInfo.isDirectory()) throw new Error(`Session source .claude must be a directory: ${srcC}`);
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
    const dstNames = (await readdir(dstC)).filter((n) => n !== 'agent-memory');
    await Promise.all(dstNames.map((n) => limit(() => rm(join(dstC, n), { recursive: true, force: true }))));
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
  const agents = await readdir(workspacesDir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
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
  const secrets = server.secretsEncrypted ? await core.decryptSecrets(server.secretsEncrypted, secretKey) : {};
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

export interface PrepareRunWorkspaceInput {
  db: Database;
  apiUrl: string;
  secretKey: string;
  logger: Logger;
  runId: string;
  agent: AgentRow;
  def: S.AgentDefinition | null;
  children: Array<{ row: AgentRow; def: S.AgentDefinition | null }>;
  uiFormat: 'markdown' | 'openui';
  memoryPolicy: S.MemoryPolicy;
}

export async function prepareRunWorkspace(input: PrepareRunWorkspaceInput) {
  const { db, apiUrl, secretKey, logger, runId, agent: eff, def, children, uiFormat, memoryPolicy } = input;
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
  const runToken = crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true });
  const exp = new Date(Date.now() + eff.timeoutMs + 5 * 60_000);

  const genServers = serverRows.filter((s) => s.kind === 'generated');
  const liveGenIds = genServers.filter((s) => s.tools === undefined).map((s) => s.id);
  const liveSkillIds = [...new Set([...liveSkills.values()].flat().map((r) => r.id))];
  const loadBindings = () =>
    SV.listAgentPluginBindings(db, agentId).then((rs): S.Agent['pluginBindings'] =>
      rs.map(({ plugin, allowHooks, allowMcp }) => ({ pluginId: plugin.id, allowHooks, allowMcp })),
    );
  const [, liveTools, skillFiles, rules, styleRows, workflows, pluginBindings, rawHooks] = await Promise.all([
    R.setRunMcpToken(
      db,
      runId,
      core.hashMcpToken(runToken),
      exp,
      core.hashMcpToken(runId),
      serverRows.map((s) => s.id),
    ),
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
  const [runPlugins, servers, openuiTools] = await Promise.all([
    loadAgentPlugins(db, logger, eff, pluginBindings, def?.resources.plugins ?? null),
    Promise.all(
      serverRows.map(async (s) => ({
        name: s.name,
        kind: s.kind,
        entry: await toMcpEntry(s, apiUrl, secretKey, runId, runToken),
      })),
    ),
    uiFormat === 'openui'
      ? def
        ? Promise.resolve(C.listOpenUiToolsFromSnapshot(eff, def.resources.servers))
        : C.listOpenUiTools(db, eff.id)
      : Promise.resolve([]),
  ]);
  const parsedAgent = parseAgent({ ...eff, uiFormat, serverNames: parentServers });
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
  return {
    files,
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
