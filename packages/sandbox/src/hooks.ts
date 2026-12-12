import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

import * as S from '@agentport/shared';
import type { HookCallback, HookPermissionDecision } from '@anthropic-ai/claude-agent-sdk';

const PERSONAL_FILE = `${S.USER_CONTAINER_DIR}/${S.PERSONAL_MEMORY_FILENAME}`;
const SKILLS_DIR = `${S.WORKSPACE_CONTAINER_DIR}/.claude/skills`;
const PLUGINS_DIR = `${S.WORKSPACE_CONTAINER_DIR}/.claude/plugins`;
const MEM_TOOLS = new Set(['Read', 'Write', 'Edit']);
const FILE_TOOLS = new Set([...MEM_TOOLS, 'Glob', 'Grep', 'NotebookEdit']);
const [SLUG_RE, SKILL_RE] = [/^[a-z0-9][a-z0-9_-]*$/, /^[A-Za-z0-9][A-Za-z0-9_-]*$/];
const FILE_DENY = 'File tools are limited to native memory, this run’s outputs, and skill reference Markdown.';
const PERSONAL_LIMIT = `个人偏好最多 ${S.PERSONAL_MEMORY_MAX_CHARS} 个字符，本轮未启动`;

const decide = (permissionDecision: HookPermissionDecision, reason?: string) => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse' as const,
    permissionDecision,
    ...(reason === undefined ? {} : { permissionDecisionReason: reason }),
  },
});
const deny = (r = FILE_DENY) => decide('deny', r);
const allow = () => decide('allow');
const inside = (p: string) => p.length > 0 && p !== '..' && !p.startsWith(`..${sep}`) && !isAbsolute(p);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function personalMemoryHook(onError: (msg: string) => void): HookCallback {
  const fail = (reason: string) => (onError(reason), { decision: 'block' as const, reason });
  return async (input) => {
    if (input.hook_event_name !== 'UserPromptSubmit') return {};
    const info = await lstat(PERSONAL_FILE).catch((e: NodeJS.ErrnoException) => e);
    if (info instanceof Error) return info.code === 'ENOENT' ? {} : fail(`个人记忆读取失败：${S.errorText(info)}`);
    if (info.isSymbolicLink() || !info.isFile()) return fail(`个人记忆必须是普通文件：${PERSONAL_FILE}`);
    if (info.size > S.PERSONAL_MEMORY_MAX_BYTES) return fail(PERSONAL_LIMIT);
    const content = await Bun.file(PERSONAL_FILE)
      .text()
      .catch((e: unknown) => e);
    if (typeof content !== 'string') return fail(`个人记忆读取失败：${S.errorText(content)}`);
    if (Array.from(content).length > S.PERSONAL_MEMORY_MAX_CHARS) return fail(PERSONAL_LIMIT);
    if (!content.trim()) return {};
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit' as const, additionalContext: content } };
  };
}

async function verifyRealPath(base: string, local: string, isWrite: boolean, writable: boolean) {
  try {
    const root = await lstat(base);
    if (!root.isDirectory() || root.isSymbolicLink() || (await realpath(base)) !== base) return false;
    let cur = base;
    const parts = local.split(sep);
    for (const [i, part] of parts.entries()) {
      cur = join(cur, part);
      const entry = await lstat(cur).catch((e: NodeJS.ErrnoException) => e);
      if (entry instanceof Error) return entry.code === 'ENOENT' && isWrite && writable;
      if (entry.isSymbolicLink() || (await realpath(cur)) !== cur) return false;
      if (!(i === parts.length - 1 ? entry.isFile() && entry.nlink === 1 : entry.isDirectory())) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function fileBoundaryHook(slugs: ReadonlySet<string>, memWrite: boolean): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse' || !FILE_TOOLS.has(input.tool_name)) return {};
    if (!MEM_TOOLS.has(input.tool_name)) return deny();
    const path = isObj(input.tool_input) ? input.tool_input.file_path : null;
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return deny();
    if (path.split(sep).some((p) => p === '..' || p === '.')) return deny();
    const [isRead, isMd] = [input.tool_name === 'Read', path.endsWith('.md')];
    let [base, writable] = ['', false];
    if (input.agent_id !== undefined) {
      const slug = input.agent_type ?? '';
      base = join(S.SUBAGENT_MEMORY_CONTAINER_DIR, slug);
      if (!slugs.has(slug) || !isMd || !inside(relative(base, path))) return deny();
      if (!memWrite && !isRead) return deny('当前策略不允许运行期写入子智能体记忆，请把建议写进最终回复。');
      writable = memWrite;
    } else if (inside(relative(S.INPUTS_CONTAINER_DIR, path))) {
      if (!isRead) return deny();
      base = S.INPUTS_CONTAINER_DIR;
    } else if (inside(relative(S.MEMORY_CONTAINER_DIR, path))) {
      if (!isMd || (!memWrite && !isRead)) return deny();
      [base, writable] = [S.MEMORY_CONTAINER_DIR, memWrite];
    } else if (inside(relative(S.OUTPUTS_CONTAINER_DIR, path))) {
      [base, writable] = [S.OUTPUTS_CONTAINER_DIR, true];
    } else {
      const [pSlug, seg, sName] = relative(PLUGINS_DIR, path).split(sep);
      const inPlugin = isRead && isMd && SLUG_RE.test(pSlug ?? '') && seg === 'skills' && SKILL_RE.test(sName ?? '');
      const [slug, kind, ...rest] = relative(SKILLS_DIR, path).split(sep);
      const inSkill = isRead && isMd && kind === 'references' && rest.length > 0 && SLUG_RE.test(slug ?? '');
      if (!inPlugin && !inSkill) return deny();
      base = inPlugin ? PLUGINS_DIR : SKILLS_DIR;
    }
    const local = relative(base, path);
    if (!inside(local)) return deny();
    return (await verifyRealPath(base, local, input.tool_name === 'Write', writable)) ? allow() : deny();
  };
}

function subAgentBoundaryHook(task: S.SandboxTask, pluginServers: string[], pluginSkills: string[]): HookCallback {
  const servers = new Set([...task.mcpServers, ...pluginServers]);
  const skills = new Set(task.skills);
  const subAgents = new Map(
    task.subAgents.map((s) => [s.slug, { servers: new Set(s.servers), skills: new Set(s.skills) }]),
  );
  const allServers = new Set([...servers, ...task.subAgents.flatMap((s) => s.servers)]);
  const plugins = new Set(pluginSkills.flatMap((n) => (n.includes(':') ? [n.slice(0, n.indexOf(':'))] : [])));
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const isSub = input.agent_id !== undefined;
    const sub = isSub ? subAgents.get(input.agent_type ?? '') : null;
    if (isSub && sub === undefined) {
      if (input.tool_name === 'Skill') return deny('Unregistered sub-agents cannot invoke skills.');
      if (input.tool_name.startsWith('mcp__'))
        return deny(`MCP tool ${input.tool_name} is not allowed for unregistered sub-agents.`);
      return {};
    }
    if (input.tool_name === 'Skill') {
      const raw = isObj(input.tool_input) ? input.tool_input.skill : null;
      const skill = typeof raw === 'string' ? raw.trim().replace(/^\//, '') : '';
      if (!skill) return isSub ? deny('Skill name is required for sub-agents.') : {};
      const c = skill.indexOf(':');
      if (c > 0 && plugins.has(skill.slice(0, c)))
        return sub ? deny(`Skill ${skill} comes from a plugin, which is not bound to sub-agents.`) : allow();
      const ok = sub?.skills ?? skills;
      return ok.has(skill) || (c > 0 && ok.has(skill.slice(0, c)))
        ? allow()
        : deny(`Skill ${skill} is not bound to this agent.`);
    }
    if (!input.tool_name.startsWith('mcp__')) return {};
    let server: string | null = null;
    for (const n of allServers)
      if (input.tool_name.startsWith(`mcp__${n}__`) && (!server || n.length > server.length)) server = n;
    if (!server) return isSub ? deny(`MCP tool ${input.tool_name} is not bound to this agent.`) : {};
    return (sub?.servers ?? servers).has(server) ? allow() : deny(`MCP server ${server} is not bound to this agent.`);
  };
}

export type SandboxHookOptions = {
  mcpConfigPath?: string;
  approvalBackoffMs?: number;
};

function approvalHook(
  task: S.SandboxTask,
  runSignal: AbortSignal,
  getDynamicMcpServers?: () => S.DynamicMcpServers | undefined,
  options?: SandboxHookOptions,
): HookCallback {
  type ApprovalServerTarget = {
    origin: string;
    pathPrefix: string;
    headers: Array<[string, string]>;
    runId: string;
    serverId: string;
  };
  const mcpPath = options?.mcpConfigPath ?? join(S.WORKSPACE_CONTAINER_DIR, '.mcp.json');
  const approvalBackoffMs = options?.approvalBackoffMs ?? 2_000;
  const approvalMaxBackoffMs =
    options?.approvalBackoffMs !== undefined ? Math.max(approvalBackoffMs * 2.5, approvalBackoffMs) : 5_000;
  const tools = new Map(task.mcpApprovalTools.map((t) => [`mcp__${t.server}__${t.tool}`, t]));
  const fail = (msg: string) => deny(`工具审批${msg}，调用未执行。`);
  let cachedMtime: number | null = null;
  let cachedServers: Record<string, unknown> | null = null;
  let cachedDynamic: S.DynamicMcpServers | undefined;
  const serverTargets = new Map<string, ApprovalServerTarget>();

  const loadTarget = async (
    serverName: string,
  ): Promise<{ ok: true; target: ApprovalServerTarget } | { ok: false; reason: string }> => {
    const dyn = getDynamicMcpServers?.();
    let source: Record<string, unknown>;
    if (dyn !== undefined) {
      if (dyn !== cachedDynamic) {
        cachedDynamic = dyn;
        serverTargets.clear();
      }
      source = dyn;
    } else {
      if (cachedDynamic !== undefined) {
        cachedDynamic = undefined;
        serverTargets.clear();
      }
      const st = await Bun.file(mcpPath)
        .stat()
        .catch(() => null);
      const mtime = st ? st.mtimeMs : null;
      if (cachedServers === null || mtime === null || mtime !== cachedMtime) {
        if (mtime === null) {
          cachedServers = null;
          cachedMtime = null;
          serverTargets.clear();
          return { ok: false, reason: '无法读取平台工具审批连接。' };
        }
        const raw = await Bun.file(mcpPath)
          .text()
          .catch(() => null);
        let cfg: unknown = null;
        if (raw !== null) {
          try {
            cfg = JSON.parse(raw);
          } catch {
            cfg = null;
          }
        }
        if (!isObj(cfg) || !isObj(cfg.mcpServers)) {
          cachedServers = null;
          cachedMtime = null;
          serverTargets.clear();
          return { ok: false, reason: '无法读取平台工具审批连接。' };
        }
        cachedServers = cfg.mcpServers;
        cachedMtime = mtime;
        serverTargets.clear();
      }
      source = cachedServers;
    }
    let target = serverTargets.get(serverName);
    if (!target) {
      const entry: unknown = Reflect.get(source, serverName);
      if (!isObj(entry)) return { ok: false, reason: '平台工具审批连接缺失。' };
      const connParsed = S.httpServerSchema.safeParse({ ...entry, name: serverName, kind: 'http' });
      if (!connParsed.success) return { ok: false, reason: '平台工具审批连接配置无效。' };
      const conn = connParsed.data;
      const serverId = task.mcpServerIds[serverName];
      const parsedHeaders = new Headers(conn.headers);
      const runId = parsedHeaders.get(S.APPROVAL_RUN_ID_HEADER);
      const parsedUrl = new URL(conn.url);
      const suffix = serverId === undefined ? '' : S.mcpEndpointPath(serverId);
      const authed = Boolean(runId && parsedHeaders.get('authorization')?.startsWith('Bearer '));
      if (serverId === undefined || !parsedUrl.pathname.endsWith(suffix) || !authed || !runId)
        return { ok: false, reason: '平台工具审批凭证缺失。' };
      parsedHeaders.set('content-type', 'application/json');
      target = {
        origin: parsedUrl.origin,
        pathPrefix: parsedUrl.pathname.slice(0, -suffix.length),
        headers: [...parsedHeaders.entries()],
        runId,
        serverId,
      };
      serverTargets.set(serverName, target);
    }
    return { ok: true, target };
  };

  return async (input, _id, options) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const tool = tools.get(input.tool_name);
    if (!tool) return {};
    const sig = AbortSignal.any([options.signal, runSignal, AbortSignal.timeout(S.MCP_APPROVAL_WAIT_MS)]);
    if (sig.aborted) return deny('运行已取消，工具调用未执行。');
    const resolved = await loadTarget(tool.server);
    if (!resolved.ok) return deny(resolved.reason);
    const { target } = resolved;
    const url = new URL(target.origin);
    url.pathname = `${target.pathPrefix}${S.toolApprovalPath(target.serverId, target.runId, tool.tool)}`;
    url.search = url.hash = '';
    const headers = new Headers(target.headers);

    let approvalId: string | null = null;
    let failures = 0;
    let backoff = approvalBackoffMs;
    let expiresAt = Number.POSITIVE_INFINITY;
    while (!sig.aborted && Date.now() < expiresAt) {
      let delay = approvalBackoffMs;
      const bump = () => {
        delay = backoff;
        backoff = Math.min(backoff * 2, approvalMaxBackoffMs);
      };
      const reqStarted = Date.now();
      const waitMs = approvalId
        ? Math.min(S.APPROVAL_LONG_POLL_MAX_MS, Math.max(0, Math.floor(expiresAt - reqStarted)))
        : 0;
      const reqTimeoutMs = approvalId ? Math.max(5_000, waitMs + 10_000) : 5_000;
      try {
        url.search = approvalId ? `?approvalId=${encodeURIComponent(approvalId)}&waitMs=${waitMs}` : '';
        const res = await fetch(url, {
          method: approvalId ? 'GET' : 'PUT',
          headers,
          ...(approvalId ? {} : { body: JSON.stringify(input.tool_input) }),
          redirect: 'error',
          signal: AbortSignal.any([sig, AbortSignal.timeout(reqTimeoutMs)]),
        });
        if ([401, 403, 404, 409].includes(res.status)) return fail('授权已失效');
        if (res.status === 429) {
          delay = S.parseRetryAfterMs(res.headers.get('retry-after'), { minMs: approvalBackoffMs }) ?? backoff;
        } else if (res.ok) {
          const st = S.toolApprovalResponseSchema.parse(await res.json());
          failures = 0;
          if (sig.aborted) break;
          if (approvalId && st.approvalId !== approvalId) return fail('身份不一致');
          if (st.status === 'approved') return Date.now() >= expiresAt ? fail('已过期') : {};
          if (st.status !== 'pending')
            return fail(st.status === 'denied' ? '已拒绝' : st.status === 'expired' ? '已过期' : '已取消');
          if (!st.approvalId) return fail('未登记');
          const wasInitialPut = approvalId === null;
          approvalId = st.approvalId;
          expiresAt = st.expiresAt ? Date.parse(st.expiresAt) : Number.POSITIVE_INFINITY;
          backoff = approvalBackoffMs;
          delay = wasInitialPut || Date.now() - reqStarted >= 1_000 ? 0 : backoff;
        } else if (res.status >= 500) {
          failures += 1;
          bump();
        } else {
          return fail('请求失败');
        }
      } catch {
        if (sig.aborted) break;
        failures += 1;
        bump();
      }
      if (Date.now() >= expiresAt) return fail('已过期');
      if (!sig.aborted && failures >= 3) return fail('服务不可达');
      if (delay > 0) await S.sleepAborted(Math.min(delay, Math.max(0, expiresAt - Date.now())), sig).catch(() => {});
    }
    return fail('等待已取消或超时');
  };
}

export function buildSandboxHooks(
  task: S.SandboxTask,
  pluginServers: string[],
  pluginSkills: string[],
  memWrite: boolean,
  signal: AbortSignal,
  log: (m: string) => void,
  getDynamicMcpServers?: () => S.DynamicMcpServers | undefined,
  options?: SandboxHookOptions,
) {
  const pre: HookCallback[] = [
    fileBoundaryHook(new Set(task.subAgents.map((s) => s.slug)), memWrite),
    subAgentBoundaryHook(task, pluginServers, pluginSkills),
  ];
  const approval = {
    matcher: 'mcp__.*',
    timeout: S.MCP_APPROVAL_HOOK_TIMEOUT_SECONDS,
    onFailure: 'block' as const,
    hooks: [approvalHook(task, signal, getDynamicMcpServers, options)],
  };
  const prompt = task.memoryPolicy.injectPersonalMemory
    ? { UserPromptSubmit: [{ onFailure: 'block' as const, hooks: [personalMemoryHook(log)] }] }
    : {};
  return { PreToolUse: [{ onFailure: 'block' as const, hooks: pre }, approval], ...prompt };
}
