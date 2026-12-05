import { AppError, readCappedText } from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import type { ApiTool } from '@agentport/shared';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import pLimit from 'p-limit';
import type { createApprovalEvaluator } from '../runs/approval-policy.js';

const execution = pLimit(4);
const MAX_PENDING_EXECUTIONS = 8;
const runMcpExecution = <T>(task: () => Promise<T>): Promise<T> =>
  execution.pendingCount >= MAX_PENDING_EXECUTIONS
    ? Promise.reject(new AppError('SERVICE_UNAVAILABLE', '工具执行队列已满，请稍后重试'))
    : execution(task);

type ApprovalEvaluation = Pick<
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
  evaluateApproval?: (tool: ApiTool, baseUrl: string) => Promise<ApprovalEvaluation>;
  isRunActive?: () => Promise<boolean>;
  onApprovalRequired?: (
    toolName: string,
    args: Record<string, unknown>,
    decision: ApprovalEvaluation,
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

const errResult = (text: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text }],
});
const cancelledResult = (n: string) =>
  errResult(`调用已取消：${n}。运行已结束或请求已断开；已发送的上游请求可能仍在处理。`);
const policyDeniedResult = (n: string) =>
  errResult(`禁止调用：${n}。该工具被策略禁止调用，请联系管理员。`);

function fillPath(template: string, args: Record<string, unknown>) {
  const rest = { ...args };
  let invalid: string | undefined;
  const path = template.replace(/\{([^{}]+)\}/g, (_m, key: string) => {
    const val = rest[key];
    delete rest[key];
    const text = val === undefined ? '' : String(val);
    // encodeURIComponent 不转义点号，`..` 会被 URL 归一化后跳出工具声明的路径段。
    if (text === '.' || text === '..') {
      invalid ??= key;
      return '';
    }
    return encodeURIComponent(text);
  });
  return invalid === undefined
    ? { ok: true as const, path, rest }
    : { ok: false as const, param: invalid };
}

async function callUpstream(
  tool: ApiTool,
  input: GeneratedServerInput,
  args: Record<string, unknown>,
  signal: AbortSignal,
  recheckApproval: (() => Promise<CallToolResult | null>) | undefined,
): Promise<CallToolResult> {
  if (tool.paramsIn === 'body' && (tool.method === 'GET' || tool.method === 'DELETE'))
    return errResult(`${tool.method} 工具「${tool.name}」不能使用 body 参数；请改为 query`);
  const filled = fillPath(tool.pathTemplate, args);
  if (!filled.ok)
    return errResult(
      `${tool.method} 工具「${tool.name}」的参数 ${filled.param} 不能是 "." 或 ".."`,
    );
  const url = new URL(
    input.baseUrl.replace(/\/+$/, '') +
      (filled.path.startsWith('/') ? filled.path : `/${filled.path}`),
  );
  await assertServerEndpoint(url.toString(), {
    nodeEnv: input.nodeEnv,
    allowlist: input.privateHostAllowlist,
  });
  if (signal.aborted || (input.isRunActive && !(await input.isRunActive())))
    return cancelledResult(tool.name);

  const init: RequestInit = { method: tool.method, headers: { ...input.headers } };
  if (tool.paramsIn === 'query') {
    for (const [k, v] of Object.entries(filled.rest)) {
      if (v !== undefined && v !== null)
        url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
  } else if (tool.method !== 'GET' && tool.method !== 'DELETE') {
    init.body = JSON.stringify(filled.rest);
    init.headers = { ...init.headers, 'content-type': 'application/json' };
  }

  return runMcpExecution(async () => {
    if (signal.aborted || (input.isRunActive && !(await input.isRunActive())) || signal.aborted)
      return cancelledResult(tool.name);
    const blocked = await recheckApproval?.();
    if (blocked) return blocked;
    if ((recheckApproval && input.isRunActive && !(await input.isRunActive())) || signal.aborted)
      return cancelledResult(tool.name);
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
        : errResult(`upstream ${res.status}: ${text}`);
    } catch (err) {
      if (signal.aborted) return cancelledResult(tool.name);
      throw err;
    }
  });
}

export function buildGeneratedServer(input: GeneratedServerInput): McpServer {
  const server = new McpServer({ name: input.name, version: '1.0.0' });
  for (const tool of input.tools) {
    if (!tool.enabled) continue;
    const inputSchema = fromJsonSchema<Record<string, unknown>>(
      tool.inputSchema as Parameters<typeof fromJsonSchema>[0],
    );
    const outputSchema = tool.outputSchema
      ? fromJsonSchema<Record<string, unknown>>(
          tool.outputSchema as Parameters<typeof fromJsonSchema>[0],
        )
      : undefined;
    server.registerTool(
      tool.name,
      {
        description: tool.description || `${tool.method} ${tool.pathTemplate}`,
        inputSchema,
        ...(outputSchema ? { outputSchema } : {}),
      },
      async (args, ctx) => {
        const signal = ctx.mcpReq.signal;
        if (signal.aborted || (input.isRunActive && !(await input.isRunActive())))
          return cancelledResult(tool.name);
        const approvalGate = async (decision?: ApprovalEvaluation) => {
          const mode = decision?.effectiveMode ?? tool.approvalMode;
          if (mode === 'allow') return null;
          if (mode === 'deny') {
            await input.onDenied?.(tool.name, args, decision?.matchedRuleIds);
            return policyDeniedResult(tool.name);
          }
          if (decision?.approved) return null;
          if (
            signal.aborted ||
            (input.isRunActive && !(await input.isRunActive())) ||
            signal.aborted
          )
            return cancelledResult(tool.name);
          if (decision?.approval?.deniedAt != null)
            return errResult(`已拒绝：${tool.name}。用户拒绝了本次调用。`);
          if (decision !== undefined) await input.onApprovalRequired?.(tool.name, args, decision);
          return errResult(`需要批准：${tool.name}。请在运行详情页批准后重试。`);
        };
        const { evaluateApproval } = input;
        const decision = await evaluateApproval?.(tool, input.baseUrl);
        const blocked = await approvalGate(decision);
        if (blocked) return blocked;
        const checked = input.checkOutbound
          ? await input.checkOutbound(tool.name, args)
          : { blocked: false, args };
        if (checked.blocked) return policyDeniedResult(tool.name);
        const result = await callUpstream(
          tool,
          input,
          checked.args,
          signal,
          evaluateApproval &&
            (async () => {
              const current = await evaluateApproval(tool, input.baseUrl);
              if (current?.decisionHash !== decision?.decisionHash) {
                return current.effectiveMode === 'deny'
                  ? approvalGate(current)
                  : errResult('工具审批判定已变更，调用未执行。');
              }
              return approvalGate(current);
            }),
        );
        if (!tool.outputSchema || result.isError) return result;
        const text = result.content?.find((item) => item.type === 'text')?.text ?? '';
        try {
          // MCP SDK 要求声明 outputSchema 的工具必须返回 structuredContent，否则整次调用被判失败。
          return { ...result, structuredContent: JSON.parse(text) };
        } catch (err) {
          return errResult(
            `上游返回非 JSON，无法满足 outputSchema：${err instanceof Error ? err.message : '解析失败'}`,
          );
        }
      },
    );
  }
  return server;
}
