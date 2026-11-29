import { AppError, readCappedText } from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import type { ApiTool } from '@agentport/shared';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import pLimit from 'p-limit';
import type { createApprovalEvaluator } from '../runs/approval-policy.js';

const execution = pLimit(4);
const MAX_PENDING = 8;

type EvalResult = Pick<
  Awaited<ReturnType<ReturnType<typeof createApprovalEvaluator>>>,
  'effectiveMode' | 'baseline' | 'approved' | 'decisionHash' | 'matchedRuleIds'
> & { approval?: { deniedAt: Date | null } | null };

export interface GeneratedServerInput {
  nodeEnv?: string | undefined;
  privateHostAllowlist: string;
  name: string;
  baseUrl: string;
  headers: Record<string, string>;
  tools: ApiTool[];
  evaluateApproval?: (tool: ApiTool, baseUrl: string) => Promise<EvalResult>;
  isRunActive?: () => Promise<boolean>;
  onApprovalRequired?: (
    toolName: string,
    args: Record<string, unknown>,
    decision: EvalResult,
  ) => Promise<void>;
  onDenied?: (
    toolName: string,
    args: Record<string, unknown>,
    matchedRuleIds?: readonly string[],
  ) => Promise<void>;
  checkOutbound?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{ blocked: boolean; args: Record<string, unknown> }>;
}

const toolErr = (text: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text }],
});
const cancelled = (name: string) =>
  toolErr(`调用已取消：${name}。运行已结束或请求已断开；已发送的上游请求可能仍在处理。`);
const denied = (name: string) => toolErr(`禁止调用：${name}。该工具被策略禁止调用，请联系管理员。`);

async function checkCancelled(
  signal: AbortSignal,
  name: string,
  isRunActive?: () => Promise<boolean>,
) {
  if (signal.aborted || (isRunActive && !(await isRunActive())) || signal.aborted)
    return cancelled(name);
  return null;
}

function fillPath(template: string, args: Record<string, unknown>) {
  const rest = { ...args };
  let bad: string | undefined;
  const path = template.replace(/\{([^{}]+)\}/g, (_m, key: string) => {
    const val = rest[key];
    delete rest[key];
    const s = val === undefined ? '' : String(val);
    // encodeURIComponent 不转义点号，`..` 会被 URL 归一化后跳出工具声明的路径段。
    if (s === '.' || s === '..') {
      bad ??= key;
      return '';
    }
    return encodeURIComponent(s);
  });
  return bad === undefined ? { ok: true as const, path, rest } : { ok: false as const, param: bad };
}

async function callUpstream(
  tool: ApiTool,
  input: GeneratedServerInput,
  args: Record<string, unknown>,
  signal: AbortSignal,
  recheckApproval?: () => Promise<CallToolResult | null>,
): Promise<CallToolResult> {
  if (tool.paramsIn === 'body' && (tool.method === 'GET' || tool.method === 'DELETE'))
    return toolErr(`${tool.method} 工具「${tool.name}」不能使用 body 参数；请改为 query`);
  const filled = fillPath(tool.pathTemplate, args);
  if (!filled.ok)
    return toolErr(`${tool.method} 工具「${tool.name}」的参数 ${filled.param} 不能是 "." 或 ".."`);
  const { path, rest } = filled;
  const url = new URL(
    input.baseUrl.replace(/\/+$/, '') + (path.startsWith('/') ? path : `/${path}`),
  );
  await assertServerEndpoint(url.toString(), {
    nodeEnv: input.nodeEnv,
    allowlist: input.privateHostAllowlist,
  });
  const early = await checkCancelled(signal, tool.name, input.isRunActive);
  if (early) return early;

  const init: RequestInit = { method: tool.method, headers: { ...input.headers } };
  if (tool.paramsIn === 'query') {
    for (const [k, v] of Object.entries(rest))
      if (v != null) url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  } else if (tool.method !== 'GET' && tool.method !== 'DELETE') {
    init.body = JSON.stringify(rest);
    init.headers = { ...init.headers, 'content-type': 'application/json' };
  }

  if (execution.pendingCount >= MAX_PENDING)
    return Promise.reject(new AppError('SERVICE_UNAVAILABLE', '工具执行队列已满，请稍后重试'));
  return execution(async () => {
    const cancel = await checkCancelled(signal, tool.name, input.isRunActive);
    if (cancel) return cancel;
    const blocked = await recheckApproval?.();
    if (blocked) return blocked;
    if (recheckApproval) {
      const recheck = await checkCancelled(signal, tool.name, input.isRunActive);
      if (recheck) return recheck;
    }
    try {
      const res = await fetch(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
      const MAX_BODY = 1_048_576;
      let truncated = false;
      let text = await readCappedText(res, MAX_BODY, 'generated tool response', {
        truncate: true,
        onTruncated: () => {
          truncated = true;
        },
      });
      if (truncated) text = `${text}\n…[truncated at ${MAX_BODY} chars]`;
      return res.ok
        ? { content: [{ type: 'text', text }] }
        : toolErr(`upstream ${res.status}: ${text}`);
    } catch (err) {
      if (signal.aborted) return cancelled(tool.name);
      throw err;
    }
  });
}

export function buildGeneratedServer(input: GeneratedServerInput): McpServer {
  const server = new McpServer({ name: input.name, version: '1.0.0' });
  type JsonArg = Parameters<typeof fromJsonSchema>[0];
  for (const tool of input.tools) {
    if (!tool.enabled) continue;
    const inputSchema = fromJsonSchema<Record<string, unknown>>(tool.inputSchema as JsonArg);
    const out = tool.outputSchema
      ? { outputSchema: fromJsonSchema<Record<string, unknown>>(tool.outputSchema as JsonArg) }
      : {};
    const meta = {
      description: tool.description || `${tool.method} ${tool.pathTemplate}`,
      inputSchema,
      ...out,
    };
    server.registerTool(tool.name, meta, async (args, ctx) => {
      const signal = ctx.mcpReq.signal;
      const early = await checkCancelled(signal, tool.name, input.isRunActive);
      if (early) return early;
      const gate = async (decision?: EvalResult) => {
        const mode = decision?.effectiveMode ?? tool.approvalMode;
        if (mode === 'allow') return null;
        if (mode === 'deny') {
          await input.onDenied?.(tool.name, args, decision?.matchedRuleIds);
          return denied(tool.name);
        }
        if (decision?.approved) return null;
        const cancel = await checkCancelled(signal, tool.name, input.isRunActive);
        if (cancel) return cancel;
        if (decision?.approval?.deniedAt != null)
          return toolErr(`已拒绝：${tool.name}。用户拒绝了本次调用。`);
        if (decision !== undefined) await input.onApprovalRequired?.(tool.name, args, decision);
        return toolErr(`需要批准：${tool.name}。请在运行详情页批准后重试。`);
      };
      const evalFn = input.evaluateApproval;
      const decision = await evalFn?.(tool, input.baseUrl);
      const blocked = await gate(decision);
      if (blocked) return blocked;
      const checked = input.checkOutbound
        ? await input.checkOutbound(tool.name, args)
        : { blocked: false, args };
      if (checked.blocked) return denied(tool.name);
      const recheck = evalFn
        ? async () => {
            const cur = await evalFn(tool, input.baseUrl);
            if (cur?.decisionHash !== decision?.decisionHash)
              return cur.effectiveMode === 'deny'
                ? gate(cur)
                : toolErr('工具审批判定已变更，调用未执行。');
            return gate(cur);
          }
        : undefined;
      const result = await callUpstream(tool, input, checked.args, signal, recheck);
      if (!tool.outputSchema || result.isError) return result;
      const text = result.content?.find((i) => i.type === 'text')?.text ?? '';
      try {
        // MCP SDK 要求声明 outputSchema 的工具必须返回 structuredContent，否则整次调用被判失败。
        return { ...result, structuredContent: JSON.parse(text) };
      } catch (err) {
        const msg = err instanceof Error ? err.message : '解析失败';
        return toolErr(`上游返回非 JSON，无法满足 outputSchema：${msg}`);
      }
    });
  }
  return server;
}
