import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import * as S from '@agentport/shared';
import type { HookCallback, HookPermissionDecision } from '@anthropic-ai/claude-agent-sdk';

export const PERSONAL_MEMORY_FILE = `${S.USER_CONTAINER_DIR}/${S.PERSONAL_MEMORY_FILENAME}`;
const MEM_TOOLS = new Set(['Read', 'Write', 'Edit']);
const FILE_TOOLS = new Set([...MEM_TOOLS, 'Glob', 'Grep', 'NotebookEdit']);
const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;
const SKILL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const FILE_DENY =
  'File tools are limited to native memory, this run’s outputs, and skill reference Markdown.';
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
const inside = (p: string) =>
  p.length > 0 && p !== '..' && !p.startsWith(`..${sep}`) && !isAbsolute(p);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export function createPersonalMemoryHook(
  file = PERSONAL_MEMORY_FILE,
  onError: (msg: string) => void = () => {},
): HookCallback {
  const fail = (reason: string) => {
    onError(reason);
    return { decision: 'block' as const, reason };
  };
  return async (input) => {
    if (input.hook_event_name !== 'UserPromptSubmit') return {};
    const info = await lstat(file).catch((e: NodeJS.ErrnoException) => e);
    if (info instanceof Error)
      return info.code === 'ENOENT' ? {} : fail(`个人记忆读取失败：${S.errorText(info)}`);
    if (info.isSymbolicLink() || !info.isFile()) return fail(`个人记忆必须是普通文件：${file}`);
    if (info.size > S.PERSONAL_MEMORY_MAX_BYTES) return fail(PERSONAL_LIMIT);
    const content = await Bun.file(file)
      .text()
      .catch((e: unknown) => e);
    if (typeof content !== 'string') return fail(`个人记忆读取失败：${S.errorText(content)}`);
    if ([...content].length > S.PERSONAL_MEMORY_MAX_CHARS) return fail(PERSONAL_LIMIT);
    if (!content.trim()) return {};
    const hookSpecificOutput = {
      hookEventName: 'UserPromptSubmit' as const,
      additionalContext: content,
    };
    return { hookSpecificOutput };
  };
}

async function verifyRealPath(base: string, local: string, isWrite: boolean, writable: boolean) {
  try {
    const root = await lstat(base);
    if (!root.isDirectory() || root.isSymbolicLink() || (await realpath(base)) !== base)
      return false;
    let cur = base;
    const parts = local.split(sep);
    for (const [i, part] of parts.entries()) {
      cur = join(cur, part);
      const entry = await lstat(cur).catch((e: NodeJS.ErrnoException) => e);
      if (entry instanceof Error) return entry.code === 'ENOENT' && isWrite && writable;
      if (entry.isSymbolicLink() || (await realpath(cur)) !== cur) return false;
      const ok = i === parts.length - 1 ? entry.isFile() && entry.nlink === 1 : entry.isDirectory();
      if (!ok) return false;
    }
    return true;
  } catch {
    return false;
  }
}

type BoundaryOpts = {
  memoryDir: string;
  subAgentSlugs?: ReadonlySet<string>;
  memoryWritable?: boolean;
} & Partial<
  Record<'skillsDir' | 'pluginsDir' | 'outputsDir' | 'inputsDir' | 'projectMemoryDir', string>
>;

export function createFileBoundaryHook(opts: BoundaryOpts): HookCallback {
  const skillsDir = opts.skillsDir ?? `${S.WORKSPACE_CONTAINER_DIR}/.claude/skills`;
  const pluginsDir = opts.pluginsDir ?? `${S.WORKSPACE_CONTAINER_DIR}/.claude/plugins`;
  const outputsDir = opts.outputsDir ?? S.OUTPUTS_CONTAINER_DIR;
  const inputsDir = opts.inputsDir ?? S.INPUTS_CONTAINER_DIR;
  const projDir = opts.projectMemoryDir ?? S.SUBAGENT_MEMORY_CONTAINER_DIR;
  const slugs = opts.subAgentSlugs ?? new Set<string>();
  const memWrite = opts.memoryWritable ?? true;

  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse' || !FILE_TOOLS.has(input.tool_name)) return {};
    if (!MEM_TOOLS.has(input.tool_name)) return deny();
    const path = isObj(input.tool_input) ? input.tool_input.file_path : null;
    if (
      typeof path !== 'string' ||
      !isAbsolute(path) ||
      path.includes('\0') ||
      path.split(sep).some((p) => p === '..' || p === '.')
    )
      return deny();
    const [isRead, isMd] = [input.tool_name === 'Read', path.endsWith('.md')];
    let base: string;
    let writable = false;
    if (input.agent_id !== undefined) {
      const slug = input.agent_type ?? '';
      base = join(projDir, slug);
      if (!slugs.has(slug) || !isMd || !inside(relative(base, path))) return deny();
      if (!memWrite && !isRead)
        return deny('当前策略不允许运行期写入子智能体记忆，请把建议写进最终回复。');
      writable = memWrite;
    } else if (inside(relative(inputsDir, path))) {
      if (!isRead) return deny();
      base = inputsDir;
    } else if (inside(relative(opts.memoryDir, path))) {
      if (!isMd || (!memWrite && !isRead)) return deny();
      base = opts.memoryDir;
      writable = memWrite;
    } else if (inside(relative(outputsDir, path))) {
      [base, writable] = [outputsDir, true];
    } else {
      const [pSlug, seg, sName] = relative(pluginsDir, path).split(sep);
      const inPlugin =
        isRead &&
        isMd &&
        SLUG_RE.test(pSlug ?? '') &&
        seg === 'skills' &&
        SKILL_RE.test(sName ?? '');
      const [slug, kind, ...rest] = relative(skillsDir, path).split(sep);
      const inSkill =
        isRead && isMd && kind === 'references' && rest.length > 0 && SLUG_RE.test(slug ?? '');
      if (!inPlugin && !inSkill) return deny();
      base = inPlugin ? pluginsDir : skillsDir;
    }
    const local = relative(base, path);
    if (!inside(local)) return deny();
    return (await verifyRealPath(base, local, input.tool_name === 'Write', writable))
      ? allow()
      : deny();
  };
}

export function createSubAgentBoundaryHook(b: {
  servers: Set<string>;
  skills: Set<string>;
  pluginSkills?: Set<string>;
  subAgents: Map<string, { servers: Set<string>; skills: Set<string> }>;
}): HookCallback {
  const allServers = new Set([
    ...b.servers,
    ...[...b.subAgents.values()].flatMap((s) => [...s.servers]),
  ]);
  const plugins = new Set(
    [...(b.pluginSkills ?? [])]
      .filter((n) => n.includes(':'))
      .map((n) => n.slice(0, n.indexOf(':'))),
  );
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const sub = input.agent_id === undefined ? null : b.subAgents.get(input.agent_type ?? '');
    if (input.agent_id !== undefined && sub === undefined) return {};
    if (input.tool_name === 'Skill') {
      const raw = isObj(input.tool_input) ? input.tool_input.skill : null;
      const skill = typeof raw === 'string' ? raw.trim().replace(/^\//, '') : '';
      if (!skill) return {};
      const c = skill.indexOf(':');
      if (c > 0 && plugins.has(skill.slice(0, c)))
        return sub
          ? deny(`Skill ${skill} comes from a plugin, which is not bound to sub-agents.`)
          : allow();
      const ok = sub?.skills ?? b.skills;
      return ok.has(skill) || (c > 0 && ok.has(skill.slice(0, c)))
        ? allow()
        : deny(`Skill ${skill} is not bound to this agent.`);
    }
    if (!input.tool_name.startsWith('mcp__')) return {};
    let server: string | null = null;
    for (const n of allServers)
      if (input.tool_name.startsWith(`mcp__${n}__`) && (!server || n.length > server.length))
        server = n;
    if (!server) return {};
    return (sub?.servers ?? b.servers).has(server)
      ? allow()
      : deny(`MCP server ${server} is not bound to this agent.`);
  };
}

const abortableSleep = (ms: number, sig: AbortSignal) =>
  new Promise<void>((res) => {
    if (sig.aborted) return res();
    const done = () => res();
    sig.addEventListener('abort', done, { once: true });
    void Bun.sleep(ms).then(() => {
      sig.removeEventListener('abort', done);
      res();
    });
  });

export function createApprovalHook(
  task: S.SandboxTask,
  workspaceDir: string,
  runSignal: AbortSignal,
): HookCallback {
  const tools = new Map(task.mcpApprovalTools.map((t) => [`mcp__${t.server}__${t.tool}`, t]));
  const fail = (msg: string) => deny(`工具审批${msg}，调用未执行。`);
  return async (input, _id, options) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const tool = tools.get(input.tool_name);
    if (!tool) return {};
    const sig = AbortSignal.any([
      options.signal,
      runSignal,
      AbortSignal.timeout(S.MCP_APPROVAL_WAIT_MS),
    ]);
    if (sig.aborted) return deny('运行已取消，工具调用未执行。');
    const cfg: unknown = JSON.parse(await Bun.file(join(workspaceDir, '.mcp.json')).text());
    if (!isObj(cfg) || !isObj(cfg.mcpServers)) return deny('无法读取平台工具审批连接。');
    const entry: unknown = Reflect.get(cfg.mcpServers, tool.server);
    if (!isObj(entry)) return deny('平台工具审批连接缺失。');
    const conn = S.httpServerSchema.parse({ ...entry, name: tool.server, kind: 'http' });
    const serverId = task.mcpServerIds[tool.server];
    const headers = new Headers(conn.headers);
    const runId = headers.get(S.APPROVAL_RUN_ID_HEADER);
    const url = new URL(conn.url);
    const suffix = serverId === undefined ? '' : S.mcpEndpointPath(serverId);
    const hasAuth = Boolean(runId && headers.get('authorization')?.startsWith('Bearer '));
    if (serverId === undefined || !url.pathname.endsWith(suffix) || !hasAuth || !runId)
      return deny('平台工具审批凭证缺失。');
    url.pathname = `${url.pathname.slice(0, -suffix.length)}${S.toolApprovalPath(serverId, runId, tool.tool)}`;
    url.search = url.hash = '';
    headers.set('content-type', 'application/json');

    let approvalId: string | null = null;
    let [failures, backoff, expiresAt] = [0, 2_000, Number.POSITIVE_INFINITY];
    while (!sig.aborted && Date.now() < expiresAt) {
      let [delay, responded] = [2_000, false];
      const bump = () => ([delay, backoff] = [backoff, Math.min(backoff * 2, 5_000)]);
      try {
        url.search = '';
        if (approvalId) url.searchParams.set('approvalId', approvalId);
        const body = approvalId ? {} : { body: JSON.stringify(input.tool_input) };
        const res = await fetch(url, {
          method: approvalId ? 'GET' : 'PUT',
          headers,
          ...body,
          redirect: 'error',
          signal: AbortSignal.any([sig, AbortSignal.timeout(5_000)]),
        });
        [responded, failures] = [true, 0];
        if ([401, 403, 404, 409].includes(res.status)) return fail('授权已失效');
        if (res.status === 429) {
          const ra = res.headers.get('retry-after') ?? '';
          const [sec, at] = [Number(ra), Date.parse(ra)];
          const ms =
            ra && Number.isFinite(sec)
              ? sec * 1_000
              : Number.isFinite(at)
                ? at - Date.now()
                : backoff;
          delay = Math.max(2_000, ms);
        } else if (res.ok) {
          const st = S.toolApprovalResponseSchema.parse(await res.json());
          if (sig.aborted) break;
          if (approvalId && st.approvalId !== approvalId) return fail('身份不一致');
          if (st.status === 'approved') return Date.now() >= expiresAt ? fail('已过期') : {};
          if (st.status !== 'pending')
            return fail(
              st.status === 'denied' ? '已拒绝' : st.status === 'expired' ? '已过期' : '已取消',
            );
          if (!st.approvalId) return fail('未登记');
          approvalId = st.approvalId;
          expiresAt = st.expiresAt ? Date.parse(st.expiresAt) : Number.POSITIVE_INFINITY;
          backoff = 2_000;
        } else if (res.status >= 500) bump();
        else return fail('请求失败');
      } catch {
        if (!responded) failures += 1;
        bump();
      }
      if (Date.now() >= expiresAt) return fail('已过期');
      if (!sig.aborted && failures >= 3) return fail('服务不可达');
      await abortableSleep(Math.min(delay, Math.max(0, expiresAt - Date.now())), sig);
    }
    return fail('等待已取消或超时');
  };
}
