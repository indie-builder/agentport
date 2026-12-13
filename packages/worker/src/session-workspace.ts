import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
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

const { WORKSPACE_DIR_MODE: DIR_MODE, WORKSPACE_FILE_MODE: FILE_MODE } = core;
const [IO_LIMIT, SYNC_CACHE_MAX] = [16, 256];
type SyncEntry = {
  treeHash: string;
  files: Map<string, { hash: string; executable: boolean }>;
  wsIno: number;
  wsMtimeMs: number;
  claudeIno: number;
  claudeMtimeMs: number;
};
const syncCache = new Map<string, SyncEntry>();
const renderedDefCache = new core.LRUCache<string, Omit<core.WorkspaceFiles, 'mcpJson'>>({ max: 64 });

const lstatSafe = (p: string) => lstat(p).catch(() => null);
const rmRf = (p: string) => rm(p, { recursive: true, force: true });
const isRealDir = (i: Stats | null): i is Stats => i !== null && !i.isSymbolicLink() && i.isDirectory();
const isRegFile = (i: Stats | null): i is Stats => i !== null && !i.isSymbolicLink() && i.isFile() && i.nlink === 1;
const mapPool = <T, R>(items: Iterable<T>, fn: (x: T) => Promise<R>, lim = core.createConcurrencyLimit(IO_LIMIT)) =>
  Promise.all([...items].map((x) => lim(() => fn(x))));

const assertRealDir = async (dir: string, label: string) => {
  if (!isRealDir(await lstat(dir))) throw new Error(`${label}: ${dir}`);
};
const assertOptDir = async (dir: string, label: string) => {
  const info = await lstatSafe(dir);
  if (info && !isRealDir(info)) throw new Error(`${label}: ${dir}`);
  return info;
};
const ensureDir = async (dir: string, checkReal = false) => {
  await mkdir(dir, { recursive: true, mode: DIR_MODE });
  if (checkReal) await assertRealDir(dir, 'Session path must be a real directory');
  await chmod(dir, DIR_MODE);
};

async function forEachDepthLayer(dirs: Iterable<string>, delim: string, fn: (dir: string) => Promise<void>) {
  const byDepth = new Map<number, string[]>();
  for (const d of dirs) {
    const depth = d.split(delim).length;
    const layer = byDepth.get(depth) ?? [];
    layer.push(d);
    byDepth.set(depth, layer);
  }
  for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) await Promise.all((byDepth.get(depth) ?? []).map(fn));
}

function expandStaticWorkspace(f: core.WorkspaceFiles) {
  const mk = (path: string, content: string, executable = false) => ({ path, content, executable });
  const slugged = (dir: string, items: Array<{ slug: string; content: string }>, ext = 'md') =>
    items.map((x) => mk(`.claude/${dir}/${x.slug}.${ext}`, x.content));
  const entries = [
    mk('CLAUDE.md', f.claudeMd),
    mk('.claude/settings.json', f.settingsJson),
    ...slugged('agents', f.subAgents),
    ...f.skills.flatMap((s) => [
      mk(`.claude/skills/${s.slug}/SKILL.md`, s.content),
      ...s.files.map((x) => mk(`.claude/skills/${s.slug}/${x.path}`, x.content)),
    ]),
    ...slugged('workflows', f.workflows, 'js'),
    ...slugged('rules', f.rules),
    ...slugged('output-styles', f.outputStyles),
    ...f.hookFiles.map((h) => mk(`.claude/hooks/${h.path}`, h.content, Boolean(h.executable))),
    ...f.plugins.flatMap((p) =>
      p.files.map((x) => mk(`.claude/plugins/${p.slug}/${x.path}`, x.content, Boolean(x.executable))),
    ),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const desiredDirs = new Set(['.claude', '.claude/agents']);
  const fileMap = new Map<string, { hash: string; executable: boolean }>();
  const hasher = new Bun.CryptoHasher('sha256');
  for (const e of entries) {
    const hash = core.sha256Hex(e.content);
    fileMap.set(e.path, { hash, executable: e.executable });
    hasher.update(`${e.path}\0${e.executable ? '1' : '0'}\0${hash}\n`);
    const parts = e.path.split('/');
    for (let i = 1; i < parts.length; i += 1) desiredDirs.add(parts.slice(0, i).join('/'));
  }
  return { entries, fileMap, desiredDirs, treeHash: hasher.digest('hex') };
}

async function atomicWriteWorkspaceFile(dst: string, content: string, mode: number) {
  const tmp = join(dirname(dst), `.${basename(dst)}.${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode, flag: 'wx' });
    await chmod(tmp, mode);
    await rename(tmp, dst);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

const EMPTY_MCP_JSON = '{\n  "mcpServers": {}\n}\n';
async function syncMcpJson(rootDir: string, content: string) {
  const mcpPath = join(rootDir, '.mcp.json');
  const existing = await lstatSafe(mcpPath);
  if (content === EMPTY_MCP_JSON) {
    if (existing) await rm(mcpPath, { force: true });
    return;
  }
  if (existing && !isRegFile(existing))
    throw new Error(`Session .mcp.json must be a regular file without links: ${mcpPath}`);
  await atomicWriteWorkspaceFile(mcpPath, content, FILE_MODE);
}

export async function syncWorkspaceToSession(
  stableWs: string,
  f: core.WorkspaceFiles,
  opts?: { omitMcpJson?: boolean },
): Promise<string> {
  const mcpContent = opts?.omitMcpJson ? EMPTY_MCP_JSON : f.mcpJson;
  const { entries, fileMap, desiredDirs, treeHash } = expandStaticWorkspace(f);
  const claudeDir = join(stableWs, '.claude');
  const lim = core.createConcurrencyLimit(IO_LIMIT);
  const touchCache = (v: SyncEntry) => {
    syncCache.delete(stableWs);
    if (syncCache.size >= SYNC_CACHE_MAX) syncCache.delete(syncCache.keys().next().value ?? '');
    syncCache.set(stableWs, v);
  };
  let cached = syncCache.get(stableWs);
  if (cached?.treeHash === treeHash) {
    const [wsInfo, claudeInfo, memInfo] = await Promise.all([
      lstatSafe(stableWs),
      lstatSafe(claudeDir),
      lstatSafe(join(claudeDir, 'agent-memory')),
    ]);
    const dirUnchanged =
      isRealDir(wsInfo) &&
      isRealDir(claudeInfo) &&
      (!memInfo || isRealDir(memInfo)) &&
      wsInfo.ino === cached.wsIno &&
      wsInfo.mtimeMs === cached.wsMtimeMs &&
      claudeInfo.ino === cached.claudeIno &&
      claudeInfo.mtimeMs === cached.claudeMtimeMs;
    const warmOk =
      dirUnchanged ||
      (isRealDir(wsInfo) &&
        isRealDir(claudeInfo) &&
        (!memInfo || isRealDir(memInfo)) &&
        (
          await Promise.all([
            mapPool(desiredDirs, async (rel) => isRealDir(await lstatSafe(join(stableWs, rel))), lim),
            mapPool(
              entries,
              async (e) => {
                const info = await lstatSafe(join(stableWs, e.path));
                return isRegFile(info) && (info.mode & 0o777) === (e.executable ? DIR_MODE : FILE_MODE);
              },
              lim,
            ),
          ])
        ).every((r) => r.every(Boolean)));
    if (warmOk && isRealDir(wsInfo) && isRealDir(claudeInfo)) {
      if ((wsInfo.mode & 0o777) !== DIR_MODE) await chmod(stableWs, DIR_MODE);
      if ((claudeInfo.mode & 0o777) !== DIR_MODE) await chmod(claudeDir, DIR_MODE);
      await syncMcpJson(stableWs, mcpContent);
      const afterWs = await lstatSafe(stableWs);
      touchCache({
        ...cached,
        wsIno: afterWs?.ino ?? wsInfo.ino,
        wsMtimeMs: afterWs?.mtimeMs ?? wsInfo.mtimeMs,
        claudeIno: claudeInfo.ino,
        claudeMtimeMs: claudeInfo.mtimeMs,
      });
      return treeHash;
    }
    syncCache.delete(stableWs);
    cached = undefined;
  }

  try {
    await assertRealDir(stableWs, 'Session target must be a real directory');
    await chmod(stableWs, DIR_MODE);
    await assertOptDir(claudeDir, 'Session target .claude must be a real directory');
    await ensureDir(claudeDir);
    await assertOptDir(join(claudeDir, 'agent-memory'), 'Session memory mount must be a real directory');

    const [existingFiles, stalePaths] = [new Set<string>(), new Set<string>()];
    const walk = async (dir: string, prefix: string): Promise<void> => {
      const nested: Array<Promise<void>> = [];
      for (const d of await readdir(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${d.name}` : d.name;
        if (rel === '.mcp.json' || rel === '.claude/agent-memory') continue;
        if (d.isSymbolicLink() || (!d.isDirectory() && !d.isFile())) stalePaths.add(rel);
        else if (d.isDirectory()) {
          if (!desiredDirs.has(rel)) stalePaths.add(rel);
          else nested.push(lim(() => walk(join(dir, d.name), rel)));
        } else if (!fileMap.has(rel)) stalePaths.add(rel);
        else existingFiles.add(rel);
      }
      if (nested.length) await Promise.all(nested);
    };
    await walk(stableWs, '');

    if (stalePaths.size) await mapPool(stalePaths, (rel) => rmRf(join(stableWs, rel)), lim);
    const subDirs = [...desiredDirs].filter((rel) => rel !== '.claude');
    await forEachDepthLayer(subDirs, '/', (rel) => lim(() => ensureDir(join(stableWs, rel))));
    await mapPool(
      entries,
      async (e) => {
        const [meta, prev] = [fileMap.get(e.path), cached?.files.get(e.path)];
        if (existingFiles.has(e.path) && prev && meta && prev.hash === meta.hash && prev.executable === e.executable)
          return;
        await atomicWriteWorkspaceFile(join(stableWs, e.path), e.content, e.executable ? DIR_MODE : FILE_MODE);
      },
      lim,
    );
    await syncMcpJson(stableWs, mcpContent);
    const [afterWs, afterClaude] = await Promise.all([lstatSafe(stableWs), lstatSafe(claudeDir)]);
    if (isRealDir(afterWs) && isRealDir(afterClaude)) {
      touchCache({
        treeHash,
        files: fileMap,
        wsIno: afterWs.ino,
        wsMtimeMs: afterWs.mtimeMs,
        claudeIno: afterClaude.ino,
        claudeMtimeMs: afterClaude.mtimeMs,
      });
    }
    return treeHash;
  } catch (err) {
    syncCache.delete(stableWs);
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
  const [agent, session] = [join(root, slug), core.sessionSandboxDir(root, slug, conversationId)];
  const personalDir = businessId ? core.personalMemoryDir(root, businessId) : undefined;
  const paths = {
    workspaceDir: join(session, 'workspace'),
    outputsDir: join(session, 'outputs'),
    inputsDir: core.conversationInputsDir({ root, slug, conversationId }),
    memoryDir: join(agent, 'agent-memory'),
    sessionsDir: core.sdkSessionDir(root, slug, conversationId),
    ...(personalDir && { personalDir }),
  };
  const subAgentMemoryDirs = [...subAgentSlugs]
    .sort()
    .map((s) => ({ slug: s, memoryDir: join(root, s, 'agent-memory') }));
  const wsClaude = join(paths.workspaceDir, '.claude');
  const rawDirs = [
    agent,
    session,
    core.sessionSandboxesRoot(root, slug),
    join(agent, 'conversation-inputs'),
    core.sdkSessionsRoot(root, slug),
    ...Object.values(paths),
    ...(personalDir ? [join(root, '_users')] : []),
    ...subAgentMemoryDirs.flatMap(({ slug: s, memoryDir }) => [
      join(root, s),
      memoryDir,
      wsClaude,
      join(wsClaude, 'agent-memory'),
      join(wsClaude, 'agent-memory', s),
    ]),
  ];
  await forEachDepthLayer(new Set(rawDirs.map((d) => resolve(d))), sep, (dir) => ensureDir(dir, true));
  return { ...paths, subAgentMemoryDirs };
}

async function copyTreeCow(
  src: string,
  dst: string,
  lim: ReturnType<typeof core.createConcurrencyLimit>,
): Promise<void> {
  const info = await lim(() => lstat(src));
  if (info.isDirectory()) {
    await lim(() => mkdir(dst, { recursive: true }));
    const names = await lim(() => readdir(src));
    await Promise.all(names.map((n) => copyTreeCow(join(src, n), join(dst, n), lim)));
    return;
  }
  await lim(() => core.copyFileCow(src, dst));
}

export async function refreshSessionDirectory(source: string, target: string, preserveMemoryMount = false) {
  const lim = core.createConcurrencyLimit(IO_LIMIT);
  if (!preserveMemoryMount) {
    const [srcInfo, dstInfo] = await Promise.all([lstat(source), lstat(target)]);
    if (!isRealDir(srcInfo)) throw new Error(`Session copy requires regular files without links: ${source}`);
    if (!isRealDir(dstInfo)) throw new Error(`Session target must be a real directory: ${target}`);
    const [srcNames, dstNames] = await Promise.all([readdir(source), readdir(target)]);
    if (!srcNames.length && !dstNames.length) return;
    const dirs: string[] = [];
    const files: Array<{ src: string; dst: string }> = [];
    const scan = async (sDir: string, dDir: string, names: string[]): Promise<void> => {
      await Promise.all(
        names.map(async (n) => {
          const [sPath, dPath] = [join(sDir, n), join(dDir, n)];
          const info = await lim(() => lstat(sPath));
          if (!isRealDir(info) && !isRegFile(info))
            throw new Error(`Session copy requires regular files without links: ${sPath}`);
          if (info.isDirectory()) {
            dirs.push(dPath);
            await scan(sPath, dPath, await lim(() => readdir(sPath)));
          } else files.push({ src: sPath, dst: dPath });
        }),
      );
    };
    await scan(source, target, srcNames);
    if (dstNames.length) await mapPool(dstNames, (n) => rmRf(join(target, n)), lim);
    if (dirs.length) await forEachDepthLayer(dirs, sep, (d) => lim(() => mkdir(d, { recursive: true })).then(() => {}));
    await mapPool(files, (f) => core.copyFileCow(f.src, f.dst), lim);
    return;
  }
  const check = async (p: string): Promise<void> => {
    const info = await lim(() => lstat(p));
    if (!isRealDir(info) && !isRegFile(info))
      throw new Error(`Session copy requires regular files without links: ${p}`);
    if (info.isDirectory()) {
      const names = await lim(() => readdir(p));
      await Promise.all(names.map((n) => check(join(p, n))));
    }
  };
  await check(source);
  await assertRealDir(target, 'Session target must be a real directory');
  const listExcept = async (dir: string, skip?: string) => (await lim(() => readdir(dir))).filter((n) => n !== skip);
  const rmExcept = async (dir: string, skip?: string) =>
    mapPool(await listExcept(dir, skip), (n) => rmRf(join(dir, n)), lim);
  const replace = async (from: string, to: string, skip?: string) => {
    await rmExcept(to, skip);
    await Promise.all((await listExcept(from, skip)).map((n) => copyTreeCow(join(from, n), join(to, n), lim)));
  };

  const [srcC, dstC] = [join(source, '.claude'), join(target, '.claude')];
  const [srcInfo, dstInfo] = await Promise.all([
    lstatSafe(srcC),
    assertOptDir(dstC, 'Session target .claude must be a real directory'),
  ]);
  if (srcInfo && !srcInfo.isDirectory()) throw new Error(`Session source .claude must be a directory: ${srcC}`);
  await replace(source, target, '.claude');
  if (!srcInfo && !dstInfo) return;
  await assertOptDir(join(dstC, 'agent-memory'), 'Session memory mount must be a real directory');
  await mkdir(dstC, { recursive: true, mode: DIR_MODE });
  await (srcInfo ? replace(srcC, dstC, 'agent-memory') : rmExcept(dstC, 'agent-memory'));
}

export async function sweepStaleWorkspaces(db: Database, workspacesDir: string, logger: Logger) {
  const AR = schema.agentRuns;
  const rows = await db
    .select({ id: AR.id, conversationId: AR.conversationId })
    .from(AR)
    .where(inArray(AR.status, [...S.ACTIVE_RUN_STATUSES]));
  const [liveIds, liveConvIds, prefix] = [
    new Set(rows.map((r) => r.id)),
    new Set(rows.map((r) => r.conversationId)),
    `${idPrefixes.run}_`,
  ];
  const readDirSafe = (dir: string) =>
    readdir(dir, { withFileTypes: true }).catch((e: unknown) => (S.hasErrorCode(e, 'ENOENT') ? [] : Promise.reject(e)));
  const agents = await readDirSafe(workspacesDir);
  let [removed, mcpRemoved] = [0, 0];
  for (const agent of agents) {
    if (!agent.isDirectory()) continue;
    for (const run of await readDirSafe(resolve(workspacesDir, agent.name))) {
      if (!run.isDirectory() || !run.name.startsWith(prefix) || liveIds.has(run.name)) continue;
      await rmRf(runWorkspaceDir(workspacesDir, agent.name, run.name));
      removed += 1;
    }
    for (const conv of await readDirSafe(core.sessionSandboxesRoot(workspacesDir, agent.name))) {
      if (!conv.isDirectory() || liveConvIds.has(conv.name)) continue;
      const mcpPath = join(core.sessionSandboxDir(workspacesDir, agent.name, conv.name), 'workspace', '.mcp.json');
      if (!(await lstatSafe(mcpPath))) continue;
      await rm(mcpPath, { force: true });
      mcpRemoved += 1;
    }
  }
  logger.info({ removed, mcpRemoved }, 'stale workspaces removed');
}

type AgentRow = typeof schema.agents.$inferSelect;
type AgentDefEntry = [string, S.AgentDefinition | null];
const parseAgent = <T extends AgentRow>(row: T) => ({
  ...row,
  permissionMode: S.permissionModeSchema.parse(row.permissionMode),
  uiFormat: S.uiFormatSchema.parse(row.uiFormat),
  effort: S.effortSchema.nullable().parse(row.effort),
});
const pickSnapSkill = ({
  license,
  compatibility,
  metadata,
  ...s
}: S.AgentDefinition['resources']['skills'][number]): core.WorkspaceSkill => ({
  ...s,
  ...(license !== undefined && { license }),
  ...(compatibility !== undefined && { compatibility }),
  ...(metadata !== undefined && { metadata }),
});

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
  onTokensWritten?: () => void;
}

export async function prepareRunWorkspace(input: PrepareRunWorkspaceInput) {
  const { db, apiUrl, secretKey, logger, runId, agent: eff, def, children, uiFormat, memoryPolicy } = input;
  const { agents: A, servers: SV, runs: R, chat: C } = repo;
  const [agentId, effChildren] = [eff.id, children.map((c) => c.row)];
  const defs: AgentDefEntry[] = [[agentId, def], ...children.map((c): AgentDefEntry => [c.row.id, c.def])];
  const liveIds = defs.filter(([, d]) => !d).map(([id]) => id);
  const [liveServers, liveSkills] = await Promise.all([
    A.getBoundServersByAgentIds(db, liveIds),
    A.getBoundSkillsByAgentIds(db, liveIds),
  ]);
  const bindings = new Map(
    defs.map(([id, d]): [string, S.AgentDefinitionServer[]] => [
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
    SV.listAgentPluginBindings(db, agentId).then((rs) =>
      rs.map(({ plugin, allowHooks, allowMcp }) => ({ pluginId: plugin.id, allowHooks, allowMcp })),
    );
  const writeMcpToken = () => {
    if (!serverRows.length) return Promise.resolve();
    input.onTokensWritten?.();
    return R.setRunMcpToken(
      db,
      runId,
      core.hashMcpToken(runToken),
      exp,
      undefined,
      serverRows.map((s) => s.id),
    );
  };
  const [, liveTools, skillFiles, rules, styleRows, workflows, pluginBindings, hookFiles] = await Promise.all([
    writeMcpToken(),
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
    ...liveTools.flatMap(({ serverId, toolName: tool }) => {
      const server = genNameById.get(serverId);
      return server ? [{ server, tool }] : [];
    }),
  ];
  const skillsByAgent = new Map(
    defs.map(([id, d]): [string, core.WorkspaceSkill[]] => [
      id,
      d
        ? d.resources.skills.map(pickSnapSkill)
        : (liveSkills.get(id) ?? []).map((r) => ({ ...SV.toSkillDefinition(r), files: skillFiles.get(r.id) ?? [] })),
    ]),
  );

  const loadPlugins = async (): Promise<core.WorkspacePlugin[]> => {
    if (eff.parentId !== null)
      return (logger.warn({ agentId }, 'sub-agent cannot bind plugins; ignoring bindings'), []);
    if (!pluginBindings.length) return [];
    const [ids, snap, P] = [pluginBindings.map((b) => b.pluginId), def?.resources.plugins ?? null, pluginsTable];
    const q = db.select({ id: P.id, slug: P.slug, runtimeName: P.runtimeName }).from(P);
    const [rows, filesById] =
      snap === null
        ? await Promise.all([q.where(inArray(P.id, ids)), SV.getPluginFilesByPluginIds(db, ids)])
        : [snap, new Map(snap.map((p) => [p.id, p.files]))];
    const byId = new Map(rows.map((p) => [p.id, p]));
    return pluginBindings.flatMap(({ pluginId, allowHooks, allowMcp }) => {
      const p = byId.get(pluginId);
      if (!p) return [];
      const files = filesById.get(p.id) ?? [];
      const rendered = core.renderPlugin({ slug: p.slug, runtimeName: p.runtimeName, allowHooks, allowMcp, files });
      if (rendered.files.length) return [rendered];
      logger.warn({ agentId, slug: p.slug }, 'plugin has nothing authorized; skipped');
      return [];
    });
  };
  const toMcpEntry = async (s: S.AgentDefinitionServer): Promise<S.McpJsonArtifactEntry> => {
    const ctx = { apiUrl, serverId: s.id, runId, runToken };
    if (s.kind === 'knowledge' || s.kind === 'data_domain') return S.knowledgeMcpEntry(ctx);
    const secrets = s.secretsEncrypted ? await core.decryptSecrets(s.secretsEncrypted, secretKey) : {};
    const inp = S.serverInputSchema.parse({ ...s.config, name: s.name, kind: s.kind });
    if (inp.kind === 'generated') return S.generatedMcpEntry(ctx, inp.headers);
    const auth = { ...(inp.kind === 'stdio' ? inp.env : inp.headers), ...secrets };
    return S.previewMcpEntry({ kind: inp.kind, config: inp }, auth);
  };

  const [parentServers, skillsWithFiles] = [serverNames.get(agentId) ?? [], skillsByAgent.get(agentId) ?? []];
  const [runPlugins, servers, openuiTools] = await Promise.all([
    loadPlugins(),
    Promise.all(serverRows.map(async (s) => ({ id: s.id, name: s.name, kind: s.kind, entry: await toMcpEntry(s) }))),
    uiFormat !== 'openui'
      ? []
      : def
        ? C.listOpenUiToolsFromSnapshot(eff, def.resources.servers)
        : C.listOpenUiTools(db, agentId),
  ]);
  const subAgents = effChildren.map((r) =>
    parseAgent({ ...r, skills: skillsByAgent.get(r.id) ?? [], serverNames: serverNames.get(r.id) ?? [] }),
  );
  const immutableDefKey =
    def !== null && children.every((c) => c.def !== null)
      ? core.sha256Hex(JSON.stringify({ def, childDefs: children.map((c) => c.def), uiFormat, memoryPolicy }))
      : null;
  const cachedStatic = immutableDefKey ? renderedDefCache.get(immutableDefKey) : undefined;
  const files: core.WorkspaceFiles = cachedStatic
    ? {
        ...cachedStatic,
        mcpJson: `${JSON.stringify({ mcpServers: Object.fromEntries(servers.map((s) => [s.name, s.entry])) }, null, 2)}\n`,
      }
    : core.renderWorkspace(
        toWorkspaceInput({
          agent: parseAgent({ ...eff, uiFormat, serverNames: parentServers }),
          servers,
          skills: skillsWithFiles,
          subAgents,
          rules,
          ...core.toOutputStyleSelection(styleRows),
          workflows,
          ...(eff.hooksEnabled && eff.hooksConfig && { hooks: eff.hooksConfig }),
          hookFiles,
          openuiTools,
          plugins: runPlugins,
          memoryPolicy,
        }),
      );
  if (immutableDefKey && !cachedStatic) {
    const { mcpJson: _mcpJson, ...staticFiles } = files;
    renderedDefCache.set(immutableDefKey, staticFiles);
  }
  return {
    files,
    servers,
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

type WorkspaceServerKind = S.AgentDefinitionServer['kind'];
const PER_RUN_MCP_HEADER_KEYS = new Set(['authorization', S.APPROVAL_RUN_ID_HEADER]);
const isPlatformPerRunKind = (kind: WorkspaceServerKind) =>
  kind === 'knowledge' || kind === 'data_domain' || kind === 'generated';

export type DynamicMcpResolution =
  | { eligible: false }
  | {
      eligible: true;
      dynamicMcpServers: S.DynamicMcpServers | undefined;
      topology: Array<{
        id: string;
        name: string;
        kind: WorkspaceServerKind;
        url: string;
        headers: Array<[string, string]>;
      }>;
    };

export function resolveDynamicMcp(input: {
  servers: Array<{ id: string; name: string; kind: WorkspaceServerKind; entry: S.McpJsonArtifactEntry }>;
  hasPluginMcp: boolean;
  hasSubAgentMcp: boolean;
  replacesRunId?: string | undefined;
  forkFrom?: string | undefined;
}): DynamicMcpResolution {
  const { servers, hasPluginMcp, hasSubAgentMcp, replacesRunId, forkFrom } = input;
  if (replacesRunId !== undefined || forkFrom !== undefined || hasPluginMcp || hasSubAgentMcp)
    return { eligible: false };
  const httpServers: Array<{
    id: string;
    name: string;
    kind: WorkspaceServerKind;
    url: string;
    headers: Record<string, string>;
  }> = [];
  for (const s of servers) {
    if (s.entry.type !== 'http') return { eligible: false };
    httpServers.push({ id: s.id, name: s.name, kind: s.kind, url: s.entry.url, headers: s.entry.headers });
  }
  if (httpServers.length === 0) return { eligible: true, dynamicMcpServers: undefined, topology: [] };
  const sorted = [...httpServers].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const dynamicMcpServers: S.DynamicMcpServers = Object.fromEntries(
    sorted.map((s) => [s.name, { type: 'http' as const, url: s.url, headers: s.headers }]),
  );
  const topology = sorted.map((s) => {
    const stripPerRun = isPlatformPerRunKind(s.kind);
    const headers = Object.entries(s.headers)
      .filter(([k]) => !stripPerRun || !PER_RUN_MCP_HEADER_KEYS.has(k.toLowerCase()))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return { id: s.id, name: s.name, kind: s.kind, url: s.url, headers };
  });
  return { eligible: true, dynamicMcpServers, topology };
}
