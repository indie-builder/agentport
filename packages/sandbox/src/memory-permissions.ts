import type { Stats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  errorText,
  INPUTS_CONTAINER_DIR,
  OUTPUTS_CONTAINER_DIR,
  PERSONAL_MEMORY_FILENAME,
  PERSONAL_MEMORY_MAX_BYTES,
  PERSONAL_MEMORY_MAX_CHARS,
  SUBAGENT_MEMORY_CONTAINER_DIR,
  USER_CONTAINER_DIR,
  WORKSPACE_CONTAINER_DIR,
} from '@agentport/shared';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { allowTool, denyTool } from './pre-tool-hook.js';

const MEMORY_TOOLS = new Set(['Read', 'Write', 'Edit']);
const OTHER_FILE_TOOLS = new Set(['Glob', 'Grep', 'NotebookEdit']);
export const PERSONAL_MEMORY_FILE = `${USER_CONTAINER_DIR}/${PERSONAL_MEMORY_FILENAME}`;
const LIMIT_MSG = `个人偏好最多 ${PERSONAL_MEMORY_MAX_CHARS} 个字符，本轮未启动`;
const DENY_MSG =
  'File tools are limited to native memory, this run’s outputs, and skill reference Markdown.';

export function createPersonalMemoryHook(
  file = PERSONAL_MEMORY_FILE,
  onError: (message: string) => void = () => {},
): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'UserPromptSubmit') return {};
    const fail = (reason: string) => {
      onError(reason);
      return { decision: 'block' as const, reason };
    };
    try {
      const info = await lstat(file);
      if (info.isSymbolicLink() || !info.isFile()) return fail(`个人记忆必须是普通文件：${file}`);
      if (info.size > PERSONAL_MEMORY_MAX_BYTES) return fail(LIMIT_MSG);
      const content = await Bun.file(file).text();
      if ([...content].length > PERSONAL_MEMORY_MAX_CHARS) return fail(LIMIT_MSG);
      return content.trim().length === 0
        ? {}
        : { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: content } };
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? {}
        : fail(`个人记忆读取失败：${errorText(error)}`);
    }
  };
}

const inside = (local: string): boolean =>
  local.length > 0 && local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local);

const isPluginSkill = (local: string): boolean => {
  const [slug, seg, skill] = local.split(sep);
  return (
    /^[a-z0-9][a-z0-9_-]*$/.test(slug ?? '') &&
    seg === 'skills' &&
    /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(skill ?? '')
  );
};

const isSkillRef = (local: string): boolean => {
  const [slug, kind, ...rest] = local.split(sep);
  return kind === 'references' && rest.length > 0 && /^[a-z0-9][a-z0-9_-]*$/.test(slug ?? '');
};

async function verifyNoSymlinkPath(
  base: string,
  local: string,
  allowCreate: boolean,
): Promise<boolean> {
  const parts = local.split(sep);
  let current = base;
  for (const [index, part] of ['', ...parts].entries()) {
    if (index > 0) current = join(current, part);
    let entry: Stats;
    try {
      entry = await lstat(current);
    } catch (error) {
      return index > 0 && (error as NodeJS.ErrnoException).code === 'ENOENT' && allowCreate;
    }
    if (entry.isSymbolicLink() || (await realpath(current)) !== current) return false;
    if (index === parts.length ? !entry.isFile() || entry.nlink !== 1 : !entry.isDirectory())
      return false;
  }
  return true;
}

export function createFileBoundaryHook(opts: {
  memoryDir: string;
  skillsDir?: string;
  pluginsDir?: string;
  outputsDir?: string;
  inputsDir?: string;
  projectMemoryDir?: string;
  subAgentSlugs?: ReadonlySet<string>;
  memoryWritable?: boolean;
}): HookCallback {
  const skillsDir = opts.skillsDir ?? `${WORKSPACE_CONTAINER_DIR}/.claude/skills`;
  const pluginsDir = opts.pluginsDir ?? `${WORKSPACE_CONTAINER_DIR}/.claude/plugins`;
  const outputsDir = opts.outputsDir ?? OUTPUTS_CONTAINER_DIR;
  const inputsDir = opts.inputsDir ?? INPUTS_CONTAINER_DIR;
  const projectMemoryDir = opts.projectMemoryDir ?? SUBAGENT_MEMORY_CONTAINER_DIR;
  const knownSubAgents = opts.subAgentSlugs ?? new Set<string>();
  const writableMemory = opts.memoryWritable ?? true;

  const resolveBoundaryTarget = (
    path: string,
    toolName: string,
    agentId?: string,
    agentType?: string,
  ) => {
    const isRead = toolName === 'Read';
    const hasMd = path.endsWith('.md');
    if (agentId !== undefined) {
      const slug = agentType ?? '';
      const base = join(projectMemoryDir, slug);
      const local = relative(base, path);
      if (!knownSubAgents.has(slug) || !hasMd || !inside(local)) return { ok: false as const };
      if (!writableMemory && !isRead) {
        return {
          ok: false as const,
          reason: '当前策略不允许运行期写入子智能体记忆，请把建议写进最终回复。',
        };
      }
      return { ok: true as const, base, local, writable: writableMemory };
    }
    const rules: Array<[string, boolean, (local: string) => boolean]> = [
      [inputsDir, false, () => isRead],
      [opts.memoryDir, writableMemory, () => hasMd && (writableMemory || isRead)],
      [outputsDir, true, () => true],
      [pluginsDir, false, (local) => isRead && hasMd && isPluginSkill(local)],
      [skillsDir, false, (local) => isRead && hasMd && isSkillRef(local)],
    ];
    for (const [base, writable, allow] of rules) {
      const local = relative(base, path);
      if (inside(local))
        return allow(local) ? { ok: true as const, base, local, writable } : { ok: false as const };
    }
    return { ok: false as const };
  };

  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    if (!MEMORY_TOOLS.has(input.tool_name))
      return OTHER_FILE_TOOLS.has(input.tool_name) ? denyTool(DENY_MSG) : {};
    const args = input.tool_input;
    const path =
      typeof args === 'object' && args !== null && 'file_path' in args ? args.file_path : undefined;
    if (
      typeof path !== 'string' ||
      !isAbsolute(path) ||
      path.includes('\0') ||
      path.split(sep).some((p) => p === '..' || p === '.')
    ) {
      return denyTool(DENY_MSG);
    }
    const target = resolveBoundaryTarget(path, input.tool_name, input.agent_id, input.agent_type);
    if (!target.ok) return denyTool(target.reason ?? DENY_MSG);
    try {
      return (await verifyNoSymlinkPath(
        target.base,
        target.local,
        input.tool_name === 'Write' && target.writable,
      ))
        ? allowTool()
        : denyTool(DENY_MSG);
    } catch {
      return denyTool(DENY_MSG);
    }
  };
}
