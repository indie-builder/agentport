import { describe, expect, it } from 'bun:test';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as core from '@agentport/core';

import { ensureSessionWorkspace, refreshSessionDirectory, syncWorkspaceToSession } from '../src/session-workspace.js';

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'worker-ws-')));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeWorkspaceFiles(overrides: Partial<core.WorkspaceFiles> = {}): core.WorkspaceFiles {
  return {
    mcpJson:
      '{"mcpServers":{"srv":{"type":"http","url":"http://127.0.0.1/mcp","headers":{"authorization":"Bearer tok-1"}}}}\n',
    claudeMd: '# Agent\n\nSystem prompt\n',
    agentMd: '---\nname: "agent"\n---\n',
    settingsJson: '{"env":{}}\n',
    selectedOutputStyle: 'brief',
    subAgents: [{ slug: 'sub-a', content: '---\nname: "sub-a"\n---\n' }],
    skills: [
      {
        slug: 'sk-keep',
        content: '# Keep\n',
        files: [{ path: 'references/guide.md', content: 'keep ref' }],
      },
      { slug: 'sk-old', content: '# Old\n', files: [] },
    ],
    workflows: [{ slug: 'wf1', content: 'export default {};\n' }],
    rules: [{ slug: 'r1', content: 'rule v1\n' }],
    outputStyles: [{ slug: 'brief', content: 'style v1\n' }],
    hookFiles: [{ path: 'guard.sh', content: '#!/bin/sh\nexit 0\n', executable: true }],
    plugins: [
      {
        slug: 'plug-a',
        files: [{ path: 'plugin.json', content: '{"name":"plug-a"}', executable: false }],
      },
    ],
    ...overrides,
  };
}

describe('session workspace incremental sync and security', () => {
  it('ensures depth-layered session directories with 0700 permissions and rejects symlinks', async () => {
    await withTempDir(async (root) => {
      const paths = await ensureSessionWorkspace(root, 'agent-a', 'conv_1', 'biz_1', ['sub-b', 'sub-a']);
      expect((await stat(paths.workspaceDir)).mode & 0o777).toBe(core.WORKSPACE_DIR_MODE);
      expect((await stat(paths.outputsDir)).mode & 0o777).toBe(core.WORKSPACE_DIR_MODE);
      expect((await stat(join(paths.workspaceDir, '.claude', 'agent-memory', 'sub-a'))).mode & 0o777).toBe(
        core.WORKSPACE_DIR_MODE,
      );
      expect(paths.subAgentMemoryDirs.map((d) => d.slug)).toEqual(['sub-a', 'sub-b']);

      const outside = join(root, 'outside');
      await mkdir(outside, { recursive: true });
      await rm(paths.outputsDir, { recursive: true, force: true });
      await symlink(outside, paths.outputsDir);
      await expect(ensureSessionWorkspace(root, 'agent-a', 'conv_1')).rejects.toThrow(/real directory/);
    });
  });

  it('skips static rewrites on warm treeHash hit while updating .mcp.json and handling unbinds/edits', async () => {
    await withTempDir(async (root) => {
      const paths = await ensureSessionWorkspace(root, 'agent-b', 'conv_2', undefined, ['sub-a']);
      const memFile = join(paths.workspaceDir, '.claude', 'agent-memory', 'sub-a', 'note.md');
      await writeFile(memFile, 'remember this', 'utf8');

      const files1 = makeWorkspaceFiles();
      await syncWorkspaceToSession(paths.workspaceDir, files1);

      expect(await readFile(join(paths.workspaceDir, 'CLAUDE.md'), 'utf8')).toBe(files1.claudeMd);
      expect(await readFile(join(paths.workspaceDir, '.mcp.json'), 'utf8')).toBe(files1.mcpJson);
      expect(
        await readFile(join(paths.workspaceDir, '.claude', 'skills', 'sk-keep', 'references', 'guide.md'), 'utf8'),
      ).toBe('keep ref');
      expect((await stat(join(paths.workspaceDir, '.mcp.json'))).mode & 0o777).toBe(core.WORKSPACE_FILE_MODE);
      expect((await stat(join(paths.workspaceDir, '.claude', 'hooks', 'guard.sh'))).mode & 0o777).toBe(
        core.WORKSPACE_DIR_MODE,
      );

      const claudeStat1 = await stat(join(paths.workspaceDir, 'CLAUDE.md'));
      const keepStat1 = await stat(join(paths.workspaceDir, '.claude', 'skills', 'sk-keep', 'SKILL.md'));
      const plugStat1 = await stat(join(paths.workspaceDir, '.claude', 'plugins', 'plug-a', 'plugin.json'));

      const files2 = makeWorkspaceFiles({
        mcpJson:
          '{"mcpServers":{"srv":{"type":"http","url":"http://127.0.0.1/mcp","headers":{"authorization":"Bearer tok-2"}}}}\n',
      });
      await syncWorkspaceToSession(paths.workspaceDir, files2);

      expect(await readFile(join(paths.workspaceDir, '.mcp.json'), 'utf8')).toBe(files2.mcpJson);
      expect((await stat(join(paths.workspaceDir, '.mcp.json'))).mode & 0o777).toBe(core.WORKSPACE_FILE_MODE);
      expect((await stat(join(paths.workspaceDir, 'CLAUDE.md'))).ino).toBe(claudeStat1.ino);
      expect((await stat(join(paths.workspaceDir, '.claude', 'skills', 'sk-keep', 'SKILL.md'))).ino).toBe(
        keepStat1.ino,
      );
      expect((await stat(join(paths.workspaceDir, '.claude', 'plugins', 'plug-a', 'plugin.json'))).ino).toBe(
        plugStat1.ino,
      );
      expect(await readFile(memFile, 'utf8')).toBe('remember this');

      await rm(join(paths.workspaceDir, 'CLAUDE.md'));
      await syncWorkspaceToSession(paths.workspaceDir, files2);
      expect(await readFile(join(paths.workspaceDir, 'CLAUDE.md'), 'utf8')).toBe(files2.claudeMd);

      const keepStatBeforeEdit = await stat(join(paths.workspaceDir, '.claude', 'skills', 'sk-keep', 'SKILL.md'));
      const files3 = makeWorkspaceFiles({
        mcpJson: '{"mcpServers":{}}\n',
        subAgents: [],
        skills: [
          {
            slug: 'sk-keep',
            content: '# Keep\n',
            files: [{ path: 'references/guide.md', content: 'keep ref' }],
          },
          { slug: 'sk-new', content: '# New\n', files: [] },
        ],
        rules: [{ slug: 'r1', content: 'rule v2\n' }],
        hookFiles: [{ path: 'guard.sh', content: '#!/bin/sh\nexit 0\n', executable: false }],
        plugins: [],
      });
      await syncWorkspaceToSession(paths.workspaceDir, files3);

      await expect(lstat(join(paths.workspaceDir, '.claude', 'skills', 'sk-old'))).rejects.toThrow(/ENOENT/);
      await expect(lstat(join(paths.workspaceDir, '.claude', 'agents', 'sub-a.md'))).rejects.toThrow(/ENOENT/);
      await expect(lstat(join(paths.workspaceDir, '.claude', 'plugins'))).rejects.toThrow(/ENOENT/);
      expect((await lstat(join(paths.workspaceDir, '.claude', 'agents'))).isDirectory()).toBe(true);
      expect(await readFile(join(paths.workspaceDir, '.claude', 'skills', 'sk-new', 'SKILL.md'), 'utf8')).toBe(
        '# New\n',
      );
      expect(await readFile(join(paths.workspaceDir, '.claude', 'rules', 'r1.md'), 'utf8')).toBe('rule v2\n');
      expect((await stat(join(paths.workspaceDir, '.claude', 'hooks', 'guard.sh'))).mode & 0o777).toBe(
        core.WORKSPACE_FILE_MODE,
      );
      expect((await stat(join(paths.workspaceDir, '.claude', 'skills', 'sk-keep', 'SKILL.md'))).ino).toBe(
        keepStatBeforeEdit.ino,
      );
      expect(await readFile(memFile, 'utf8')).toBe('remember this');
    });
  });

  it('blocks symlinks on .claude, agent-memory, and .mcp.json and preserves memory in refreshSessionDirectory', async () => {
    await withTempDir(async (root) => {
      const target = join(root, 'target');
      const outside = join(root, 'outside');
      await mkdir(target, { recursive: true });
      await mkdir(outside, { recursive: true });
      const files = makeWorkspaceFiles({ plugins: [], hookFiles: [] });

      await symlink(outside, join(target, '.claude'));
      await expect(syncWorkspaceToSession(target, files)).rejects.toThrow(/real directory/);

      await rm(join(target, '.claude'));
      await mkdir(join(target, '.claude'), { recursive: true });
      await symlink(outside, join(target, '.claude', 'agent-memory'));
      await expect(syncWorkspaceToSession(target, files)).rejects.toThrow(/real directory/);

      await rm(join(target, '.claude', 'agent-memory'));
      await syncWorkspaceToSession(target, files);
      const outsideFile = join(root, 'outside.json');
      await writeFile(outsideFile, '{}');
      await rm(join(target, '.mcp.json'));
      await symlink(outsideFile, join(target, '.mcp.json'));
      await expect(syncWorkspaceToSession(target, files)).rejects.toThrow(/regular file/);

      await rm(join(target, '.mcp.json'));
      await mkdir(join(target, '.claude', 'agent-memory'), { recursive: true });
      await writeFile(join(target, '.claude', 'agent-memory', 'keep.md'), 'kept');
      const src = join(root, 'src');
      await mkdir(join(src, '.claude'), { recursive: true });
      await writeFile(join(src, '.claude', 'settings.json'), '{"ok":true}');
      await refreshSessionDirectory(src, target, true);
      expect(await readFile(join(target, '.claude', 'agent-memory', 'keep.md'), 'utf8')).toBe('kept');
      expect(await readFile(join(target, '.claude', 'settings.json'), 'utf8')).toBe('{"ok":true}');
    });
  });
});
