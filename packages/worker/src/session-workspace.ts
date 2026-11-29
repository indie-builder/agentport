import { chmod, cp, lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import {
  conversationInputsDir,
  personalMemoryDir,
  sdkSessionDir,
  sdkSessionsRoot,
  sessionSandboxDir,
  sessionSandboxesRoot,
  WORKSPACE_DIR_MODE,
  WORKSPACE_FILE_MODE,
  type WorkspaceFiles,
} from '@agentport/core';
import { type Database, idPrefixes, schema } from '@agentport/db';
import { ACTIVE_RUN_STATUSES } from '@agentport/shared';
import { inArray } from 'drizzle-orm';
import type { Logger } from 'pino';

export const runWorkspaceDir = (workspacesDir: string, slug: string, runId: string) =>
  join(workspacesDir, slug, runId);

export const toHostWorkspacePath = (
  input: { workspacesDir: string; hostWorkspacesDir: string },
  dir: string,
) => join(input.hostWorkspacesDir, relative(input.workspacesDir, dir));

export async function ensureSessionWorkspace(input: {
  workspacesDir: string;
  slug: string;
  conversationId: string;
  businessId?: string;
  subAgentSlugs?: string[];
}): Promise<{
  workspaceDir: string;
  outputsDir: string;
  inputsDir: string;
  memoryDir: string;
  sessionsDir: string;
  personalDir?: string;
  subAgentMemoryDirs: Array<{ slug: string; memoryDir: string }>;
}> {
  const agent = join(input.workspacesDir, input.slug);
  const session = sessionSandboxDir(input.workspacesDir, input.slug, input.conversationId);
  const personalDir =
    input.businessId === undefined
      ? undefined
      : personalMemoryDir(input.workspacesDir, input.businessId);
  const paths = {
    workspaceDir: join(session, 'workspace'),
    outputsDir: join(session, 'outputs'),
    inputsDir: conversationInputsDir({
      root: input.workspacesDir,
      slug: input.slug,
      conversationId: input.conversationId,
    }),
    memoryDir: join(agent, 'agent-memory'),
    sessionsDir: sdkSessionDir(input.workspacesDir, input.slug, input.conversationId),
    ...(personalDir === undefined ? {} : { personalDir }),
  };
  const subAgentMemoryDirs = [...(input.subAgentSlugs ?? [])]
    .sort()
    .map((slug) => ({ slug, memoryDir: join(input.workspacesDir, slug, 'agent-memory') }));
  const dirs = [
    agent,
    sessionSandboxesRoot(input.workspacesDir, input.slug),
    session,
    join(agent, 'conversation-inputs'),
    sdkSessionsRoot(input.workspacesDir, input.slug),
    paths.workspaceDir,
    paths.outputsDir,
    paths.inputsDir,
    paths.memoryDir,
    paths.sessionsDir,
    ...(personalDir === undefined ? [] : [join(input.workspacesDir, '_users'), personalDir]),
    ...subAgentMemoryDirs.flatMap(({ slug, memoryDir }) => [
      join(input.workspacesDir, slug),
      memoryDir,
      join(paths.workspaceDir, '.claude'),
      join(paths.workspaceDir, '.claude', 'agent-memory'),
      join(paths.workspaceDir, '.claude', 'agent-memory', slug),
    ]),
  ];
  for (const dir of dirs) {
    await mkdir(dir, { recursive: true, mode: WORKSPACE_DIR_MODE });
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`Session path must be a real directory: ${dir}`);
    }
    await chmod(dir, WORKSPACE_DIR_MODE);
  }
  return { ...paths, subAgentMemoryDirs };
}

async function writeRulesDirectory(
  rulesDir: string,
  rules: ReadonlyArray<{ slug: string; content: string }>,
): Promise<void> {
  await rm(rulesDir, { recursive: true, force: true });
  if (rules.length === 0) return;
  await mkdir(rulesDir, { mode: WORKSPACE_DIR_MODE, recursive: true });
  for (const rule of rules) {
    await writeFile(join(rulesDir, `${rule.slug}.md`), rule.content, {
      encoding: 'utf8',
      mode: WORKSPACE_FILE_MODE,
    });
  }
}

async function writeNestedWorkspaceFiles(
  rootDir: string,
  files: ReadonlyArray<{ path: string; content: string; executable?: boolean }>,
): Promise<void> {
  for (const file of files) {
    const filePath = join(rootDir, file.path);
    await mkdir(join(filePath, '..'), { mode: WORKSPACE_DIR_MODE, recursive: true });
    await writeFile(filePath, file.content, {
      encoding: 'utf8',
      mode: file.executable ? WORKSPACE_DIR_MODE : WORKSPACE_FILE_MODE,
    });
  }
}

async function writeOptionalNamedFiles(
  dir: string,
  items: ReadonlyArray<{ slug: string; content: string }>,
  ext: string,
): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  if (items.length === 0) return;
  await mkdir(dir, { mode: WORKSPACE_DIR_MODE, recursive: true });
  for (const item of items) {
    await writeFile(join(dir, `${item.slug}${ext}`), item.content, {
      encoding: 'utf8',
      mode: WORKSPACE_FILE_MODE,
    });
  }
}

export async function materializeWorkspace(rootDir: string, files: WorkspaceFiles): Promise<void> {
  const claudeDir = join(rootDir, '.claude');
  const agentsDir = join(claudeDir, 'agents');
  const skillsDir = join(claudeDir, 'skills');
  await rm(agentsDir, { recursive: true, force: true });
  await mkdir(agentsDir, { mode: WORKSPACE_DIR_MODE, recursive: true });
  await writeFile(join(rootDir, '.mcp.json'), files.mcpJson, {
    encoding: 'utf8',
    mode: WORKSPACE_FILE_MODE,
  });
  await Bun.write(join(rootDir, 'CLAUDE.md'), files.claudeMd);
  for (const subAgent of files.subAgents) {
    await writeFile(join(agentsDir, `${subAgent.slug}.md`), subAgent.content, {
      encoding: 'utf8',
      mode: WORKSPACE_FILE_MODE,
    });
  }
  await rm(skillsDir, { recursive: true, force: true });
  for (const skill of files.skills) {
    const target = join(skillsDir, skill.slug);
    await mkdir(target, { mode: WORKSPACE_DIR_MODE, recursive: true });
    await writeFile(join(target, 'SKILL.md'), skill.content, {
      encoding: 'utf8',
      mode: WORKSPACE_FILE_MODE,
    });
    await writeNestedWorkspaceFiles(target, skill.files);
  }
  await writeOptionalNamedFiles(join(claudeDir, 'workflows'), files.workflows, '.js');
  await writeRulesDirectory(join(claudeDir, 'rules'), files.rules);
  await writeOptionalNamedFiles(join(claudeDir, 'output-styles'), files.outputStyles, '.md');
  const hooksDir = join(claudeDir, 'hooks');
  await rm(hooksDir, { recursive: true, force: true });
  if (files.hookFiles.length > 0) {
    await mkdir(hooksDir, { mode: WORKSPACE_DIR_MODE, recursive: true });
    await writeNestedWorkspaceFiles(hooksDir, files.hookFiles);
  }
  const pluginsDir = join(claudeDir, 'plugins');
  await rm(pluginsDir, { recursive: true, force: true });
  if (files.plugins.length > 0) {
    await mkdir(pluginsDir, { mode: WORKSPACE_DIR_MODE, recursive: true });
    for (const plugin of files.plugins) {
      await writeNestedWorkspaceFiles(join(pluginsDir, plugin.slug), plugin.files);
    }
    await chmod(pluginsDir, WORKSPACE_DIR_MODE);
  }
  await writeFile(join(claudeDir, 'settings.json'), files.settingsJson, {
    encoding: 'utf8',
    mode: WORKSPACE_FILE_MODE,
  });
  await chmod(rootDir, WORKSPACE_DIR_MODE);
  await chmod(claudeDir, WORKSPACE_DIR_MODE);
  await chmod(join(rootDir, '.mcp.json'), WORKSPACE_FILE_MODE);
}

async function assertRealDir(path: string, message: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  if (info === null) return false;
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${message}: ${path}`);
  return true;
}

export async function refreshSessionDirectory(
  source: string,
  target: string,
  options: { preserveMemoryMount?: boolean } = {},
): Promise<void> {
  const check = async (path: string): Promise<void> => {
    const info = await lstat(path);
    if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))) {
      throw new Error(`Session copy requires regular files without links: ${path}`);
    }
    if (info.isDirectory()) for (const name of await readdir(path)) await check(join(path, name));
  };
  await check(source);
  if (!(await assertRealDir(target, 'Session target must be a real directory'))) {
    throw new Error(`Session target must be a real directory: ${target}`);
  }
  const replace = async (from: string, to: string, skip?: string): Promise<void> => {
    for (const name of await readdir(to)) {
      if (name !== skip) await rm(join(to, name), { recursive: true, force: true });
    }
    for (const name of await readdir(from)) {
      if (name !== skip) await cp(join(from, name), join(to, name), { recursive: true });
    }
  };
  if (options.preserveMemoryMount !== true) {
    await replace(source, target);
    return;
  }
  const sourceClaude = join(source, '.claude');
  const sourceClaudeInfo = await lstat(sourceClaude).catch(() => null);
  if (sourceClaudeInfo !== null && !sourceClaudeInfo.isDirectory()) {
    throw new Error(`Session source .claude must be a directory: ${sourceClaude}`);
  }
  const targetClaude = join(target, '.claude');
  const hasTargetClaude = await assertRealDir(
    targetClaude,
    'Session target .claude must be a real directory',
  );
  await replace(source, target, '.claude');
  if (sourceClaudeInfo === null && !hasTargetClaude) return;
  await assertRealDir(
    join(targetClaude, 'agent-memory'),
    'Session memory mount must be a real directory',
  );
  await mkdir(targetClaude, { recursive: true, mode: WORKSPACE_DIR_MODE });
  if (sourceClaudeInfo === null) {
    for (const name of await readdir(targetClaude)) {
      if (name !== 'agent-memory')
        await rm(join(targetClaude, name), { recursive: true, force: true });
    }
    return;
  }
  await replace(sourceClaude, targetClaude, 'agent-memory');
}

export async function sweepStaleWorkspaces(
  db: Database,
  workspacesDir: string,
  logger: Logger,
): Promise<number> {
  const liveRuns = await db
    .select({ id: schema.agentRuns.id })
    .from(schema.agentRuns)
    .where(inArray(schema.agentRuns.status, [...ACTIVE_RUN_STATUSES]));
  const liveIds = new Set(liveRuns.map((run) => run.id));
  let removed = 0;
  const agents = await readdir(workspacesDir, { withFileTypes: true }).catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    },
  );
  for (const agent of agents) {
    if (!agent.isDirectory()) continue;
    for (const run of await readdir(resolve(workspacesDir, agent.name), { withFileTypes: true })) {
      if (!run.isDirectory() || !run.name.startsWith(`${idPrefixes.run}_`) || liveIds.has(run.name))
        continue;
      await rm(runWorkspaceDir(workspacesDir, agent.name, run.name), {
        recursive: true,
        force: true,
      });
      removed += 1;
    }
  }
  logger.info({ removed }, 'stale workspaces removed');
  return removed;
}
