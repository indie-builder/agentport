import { join } from 'node:path';
import {
  APPROVAL_RUN_ID_HEADER,
  httpServerSchema,
  MCP_APPROVAL_WAIT_MS,
  mcpEndpointPath,
  type SandboxTask,
  toolApprovalPath,
  toolApprovalResponseSchema,
} from '@agentport/shared';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { denyTool } from './pre-tool-hook.js';

const STATUS_LABEL = { denied: '已拒绝', expired: '已过期', cancelled: '已取消' } as const;

async function resolveTarget(
  workspaceDir: string,
  task: SandboxTask,
  server: string,
  tool: string,
) {
  const config: unknown = JSON.parse(await Bun.file(join(workspaceDir, '.mcp.json')).text());
  const servers =
    typeof config === 'object' && config !== null && 'mcpServers' in config
      ? config.mcpServers
      : null;
  if (typeof servers !== 'object' || servers === null) return '无法读取平台工具审批连接。';
  const entry: unknown = Reflect.get(servers, server);
  if (typeof entry !== 'object' || entry === null) return '平台工具审批连接缺失。';
  const conn = httpServerSchema.parse({ ...entry, name: server, kind: 'http' });
  const serverId = task.mcpServerIds[server];
  const headers = new Headers(conn.headers);
  const runId = headers.get(APPROVAL_RUN_ID_HEADER);
  const url = new URL(conn.url);
  if (serverId === undefined) return '平台工具审批凭证缺失。';
  const suffix = mcpEndpointPath(serverId);
  if (
    !url.pathname.endsWith(suffix) ||
    runId === null ||
    !headers.get('authorization')?.startsWith('Bearer ')
  ) {
    return '平台工具审批凭证缺失。';
  }
  headers.set('content-type', 'application/json');
  return {
    url: new URL(
      `${url.origin}${url.pathname.slice(0, -suffix.length)}${toolApprovalPath(serverId, runId, tool)}`,
    ),
    headers,
  };
}

function retryDelay(raw: string | null, backoff: number): number {
  const sec = raw === null ? Number.NaN : Number(raw);
  const at = raw === null ? Number.NaN : Date.parse(raw);
  return Math.max(
    2_000,
    Number.isFinite(sec) ? sec * 1_000 : Number.isFinite(at) ? at - Date.now() : backoff,
  );
}

export function createApprovalHook(
  task: SandboxTask,
  workspaceDir: string,
  runSignal: AbortSignal,
): HookCallback {
  const tools = new Map(task.mcpApprovalTools.map((t) => [`mcp__${t.server}__${t.tool}`, t]));
  return async (input, _toolUseId, options) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const tool = tools.get(input.tool_name);
    if (tool === undefined) return {};
    const signal = AbortSignal.any([
      options.signal,
      runSignal,
      AbortSignal.timeout(MCP_APPROVAL_WAIT_MS),
    ]);
    if (signal.aborted) return denyTool('运行已取消，工具调用未执行。');

    const target = await resolveTarget(workspaceDir, task, tool.server, tool.tool);
    if (typeof target === 'string') return denyTool(target);

    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      onAbort = () => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
    });

    let approvalId: string | null = null;
    let failures = 0;
    let backoff = 2_000;
    let expiresAt = Number.POSITIVE_INFINITY;
    try {
      while (!signal.aborted && Date.now() < expiresAt) {
        let delay = 2_000;
        let responded = false;
        try {
          target.url.search =
            approvalId === null ? '' : `?approvalId=${encodeURIComponent(approvalId)}`;
          const res = await fetch(target.url, {
            method: approvalId === null ? 'PUT' : 'GET',
            headers: target.headers,
            ...(approvalId === null && { body: JSON.stringify(input.tool_input) }),
            redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
          });
          responded = true;
          failures = 0;
          if ([401, 403, 404, 409].includes(res.status))
            return denyTool('工具审批授权已失效，调用未执行。');
          if (res.status === 429) delay = retryDelay(res.headers.get('retry-after'), backoff);
          else if (res.ok) {
            const state = toolApprovalResponseSchema.parse(await res.json());
            if (signal.aborted) break;
            if (approvalId !== null && state.approvalId !== approvalId)
              return denyTool('工具审批身份不一致，调用未执行。');
            if (state.status === 'approved')
              return Date.now() >= expiresAt ? denyTool('工具审批已过期，调用未执行。') : {};
            if (state.status !== 'pending')
              return denyTool(`工具审批${STATUS_LABEL[state.status]}，调用未执行。`);
            if (state.approvalId === null) return denyTool('工具审批未登记，调用未执行。');
            approvalId = state.approvalId;
            expiresAt =
              state.expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(state.expiresAt);
            backoff = 2_000;
          } else if (res.status >= 500) [delay, backoff] = [backoff, Math.min(backoff * 2, 5_000)];
          else return denyTool('工具审批请求失败，调用未执行。');
        } catch {
          if (!responded) failures += 1;
          [delay, backoff] = [backoff, Math.min(backoff * 2, 5_000)];
        }
        if (Date.now() >= expiresAt) return denyTool('工具审批已过期，调用未执行。');
        if (!signal.aborted && failures >= 3) return denyTool('工具审批服务不可达，调用未执行。');
        await Promise.race([
          Bun.sleep(Math.min(delay, Math.max(0, expiresAt - Date.now()))),
          aborted,
        ]);
      }
    } finally {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
    }
    return denyTool('工具审批等待已取消或超时，调用未执行。');
  };
}
