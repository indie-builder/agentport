import { AppError, createConcurrencyLimit, readCappedText } from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import type { ApiTool } from '@agentport/shared';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { type CallToolResult, fromJsonSchema, McpServer } from '@modelcontextprotocol/server';

import { errText, textResult, watchRunActive } from '../mcp-kit.js';
import type { createApprovalEvaluator } from '../runs/approval-policy.js';

const [PER_SERVER_CONCURRENCY, PER_SERVER_MAX_PENDING] = [4, 8];
const [GLOBAL_CONCURRENCY, GLOBAL_MAX_PENDING, MAX_BODY] = [32, 64, 1_048_576];
const globalExecution = createConcurrencyLimit(GLOBAL_CONCURRENCY);
const serverLimiters = new Map<string, { limit: ReturnType<typeof createConcurrencyLimit>; inflight: number }>();
const queueFullError = () => new AppError('SERVICE_UNAVAILABLE', '工具执行队列已满，请稍后重试');

function runMcpExecution<T>(serverKey: string, task: () => Promise<T>): Promise<T> {
  if (globalExecution.pendingCount >= GLOBAL_MAX_PENDING) return Promise.reject(queueFullError());
  let entry = serverLimiters.get(serverKey);
  if (entry && entry.limit.pendingCount >= PER_SERVER_MAX_PENDING) return Promise.reject(queueFullError());
  if (!entry) {
    entry = { limit: createConcurrencyLimit(PER_SERVER_CONCURRENCY), inflight: 0 };
    serverLimiters.set(serverKey, entry);
  }
  entry.inflight += 1;
  const current = entry;
  return current
    .limit(() =>
      globalExecution.pendingCount >= GLOBAL_MAX_PENDING ? Promise.reject(queueFullError()) : globalExecution(task),
    )
    .finally(() => {
      current.inflight -= 1;
      if (current.inflight === 0 && serverLimiters.get(serverKey) === current) serverLimiters.delete(serverKey);
    });
}

type ApprovalEval = Pick<
  Awaited<ReturnType<ReturnType<typeof createApprovalEvaluator>>>,
  'effectiveMode' | 'baseline' | 'approved' | 'decisionHash' | 'matchedRuleIds'
> & { approval?: { deniedAt: Date | null } | null };

export interface CompiledGeneratedTool {
  tool: ApiTool;
  description: string;
  inputSchema: ReturnType<typeof fromJsonSchema<Record<string, unknown>>>;
  outputSchema?: ReturnType<typeof fromJsonSchema<Record<string, unknown>>>;
}

export interface GeneratedServerInput {
  serverId?: string | undefined;
  nodeEnv?: string | undefined;
  privateHostAllowlist: string;
  name: string;
  baseUrl: string;
  headers: Record<string, string>;
  tools: ApiTool[];
  compiledTools?: readonly CompiledGeneratedTool[] | undefined;
  evaluateApproval?: (tool: ApiTool, baseUrl: string) => Promise<ApprovalEval>;
  recheckApproval?: (tool: ApiTool, baseUrl: string) => Promise<CallToolResult | string | null>;
  isRunActive?: () => Promise<boolean>;
  subscribeRunCancel?: (onWake: () => void) => { ready: Promise<void>; close: () => void };
  onApprovalRequired?: (toolName: string, args: Record<string, unknown>, decision: ApprovalEval) => Promise<void>;
  onDenied?: (toolName: string, args: Record<string, unknown>, matchedRuleIds?: readonly string[]) => Promise<void>;
  checkOutbound?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{ blocked: boolean; args: Record<string, unknown> }>;
}
const cancelled = (n: string) => errText(`调用已取消：${n}。运行已结束或请求已断开；已发送的上游请求可能仍在处理。`);
const denied = (n: string) => errText(`禁止调用：${n}。该工具被策略禁止调用，请联系管理员。`);
const paramStr = (v: unknown) =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint'
    ? String(v)
    : (JSON.stringify(v) ?? '');

function fillPath(template: string, args: Record<string, unknown>) {
  const rest = { ...args };
  let invalid: string | undefined;
  const path = template.replace(/\{([^{}]+)\}/g, (_m, key: string) => {
    const val = rest[key];
    delete rest[key];
    const text = val === undefined ? '' : paramStr(val);
    // encodeURIComponent 不转义点号，`..` 会被 URL 归一化后跳出工具声明的路径段。
    if (text === '.' || text === '..') return ((invalid ??= key), '');
    return encodeURIComponent(text);
  });
  return invalid === undefined ? { ok: true as const, path, rest } : { ok: false as const, param: invalid };
}
async function callUpstream(
  tool: ApiTool,
  inp: GeneratedServerInput,
  args: Record<string, unknown>,
  sig: AbortSignal,
  isCancelled: () => Promise<boolean>,
  recheck: (() => Promise<CallToolResult | null>) | undefined,
): Promise<CallToolResult> {
  if (tool.paramsIn === 'body' && (tool.method === 'GET' || tool.method === 'DELETE'))
    return errText(`${tool.method} 工具「${tool.name}」不能使用 body 参数；请改为 query`);
  const filled = fillPath(tool.pathTemplate, args);
  if (!filled.ok) return errText(`${tool.method} 工具「${tool.name}」的参数 ${filled.param} 不能是 "." 或 ".."`);
  const url = new URL(
    inp.baseUrl.replace(/\/+$/, '') + (filled.path.startsWith('/') ? filled.path : `/${filled.path}`),
  );
  await assertServerEndpoint(url.toString(), { nodeEnv: inp.nodeEnv, allowlist: inp.privateHostAllowlist });
  if (await isCancelled()) return cancelled(tool.name);
  const headers: Record<string, string> = { ...inp.headers };
  const init: RequestInit = { method: tool.method, headers };
  if (tool.paramsIn === 'query') {
    for (const [k, v] of Object.entries(filled.rest)) if (v != null) url.searchParams.set(k, paramStr(v));
  } else if (tool.method !== 'GET' && tool.method !== 'DELETE') {
    init.body = JSON.stringify(filled.rest);
    headers['content-type'] = 'application/json';
  }
  return runMcpExecution(inp.serverId ?? inp.baseUrl, async () => {
    if (await isCancelled()) return cancelled(tool.name);
    const blocked = await recheck?.();
    if (blocked) return blocked;
    if (await isCancelled()) return cancelled(tool.name);
    const watch = watchRunActive(sig, inp.isRunActive, inp.subscribeRunCancel);
    const aborted = () => sig.aborted || watch.signal.aborted;
    try {
      const fetchSig = AbortSignal.any([sig, watch.signal, AbortSignal.timeout(30_000)]);
      const res = await fetch(url, { ...init, redirect: 'error', signal: fetchSig });
      if (aborted()) return cancelled(tool.name);
      let truncated = false;
      const cap = { truncate: true, onTruncated: () => (truncated = true) };
      let text = await readCappedText(res, MAX_BODY, 'generated tool response', cap);
      if (truncated) text = `${text}\n…[truncated at ${MAX_BODY} chars]`;
      if (aborted()) return cancelled(tool.name);
      return res.ok ? textResult(text) : errText(`upstream ${res.status}: ${text}`);
    } catch (err) {
      if (aborted()) return cancelled(tool.name);
      throw err;
    } finally {
      watch.stop();
    }
  });
}
async function runToolCall(tool: ApiTool, inp: GeneratedServerInput, args: Record<string, unknown>, sig: AbortSignal) {
  const isCancelled = async () =>
    sig.aborted || (inp.isRunActive !== undefined && !(await inp.isRunActive())) || sig.aborted;
  if (await isCancelled()) return cancelled(tool.name);
  const gate = async (dec?: ApprovalEval) => {
    const mode = dec?.effectiveMode ?? tool.approvalMode;
    if (mode === 'allow') return null;
    if (mode === 'deny') {
      await inp.onDenied?.(tool.name, args, dec?.matchedRuleIds);
      return denied(tool.name);
    }
    if (dec?.approved) return null;
    if (await isCancelled()) return cancelled(tool.name);
    if (dec?.approval?.deniedAt != null) return errText(`已拒绝：${tool.name}。用户拒绝了本次调用。`);
    if (dec !== undefined) await inp.onApprovalRequired?.(tool.name, args, dec);
    return errText(`需要批准：${tool.name}。请在运行详情页批准后重试。`);
  };
  const { evaluateApproval } = inp;
  const dec = await evaluateApproval?.(tool, inp.baseUrl);
  const blocked = await gate(dec);
  if (blocked) return blocked;
  const checked = inp.checkOutbound ? await inp.checkOutbound(tool.name, args) : { blocked: false, args };
  if (checked.blocked) return denied(tool.name);
  const recheck =
    evaluateApproval || inp.recheckApproval
      ? async (): Promise<CallToolResult | null> => {
          if (evaluateApproval) {
            const cur = await evaluateApproval(tool, inp.baseUrl);
            if (cur?.decisionHash !== dec?.decisionHash)
              return cur.effectiveMode === 'deny' ? gate(cur) : errText('工具审批判定已变更，调用未执行。');
            const g = await gate(cur);
            if (g) return g;
          }
          if (!inp.recheckApproval) return null;
          const custom = await inp.recheckApproval(tool, inp.baseUrl);
          return typeof custom === 'string' ? errText(custom) : custom;
        }
      : undefined;
  const result = await callUpstream(tool, inp, checked.args, sig, isCancelled, recheck);
  if (!tool.outputSchema || result.isError) return result;
  const text = result.content?.find((item) => item.type === 'text')?.text ?? '';
  try {
    // MCP SDK 要求声明 outputSchema 的工具必须返回 structuredContent，否则整次调用被判失败。
    return { ...result, structuredContent: JSON.parse(text) };
  } catch (err) {
    return errText(`上游返回非 JSON，无法满足 outputSchema：${err instanceof Error ? err.message : '解析失败'}`);
  }
}
export function compileGeneratedTools(tools: readonly ApiTool[]): CompiledGeneratedTool[] {
  const toSchema = (s: Record<string, unknown>) =>
    fromJsonSchema<Record<string, unknown>>(s as Parameters<typeof fromJsonSchema>[0]);
  const compiled: CompiledGeneratedTool[] = [];
  for (const tool of tools) {
    if (!tool.enabled) continue;
    compiled.push({
      tool,
      description: tool.description || `${tool.method} ${tool.pathTemplate}`,
      inputSchema: toSchema(tool.inputSchema),
      ...(tool.outputSchema && { outputSchema: toSchema(tool.outputSchema) }),
    });
  }
  return compiled;
}

export function buildGeneratedServer(input: GeneratedServerInput): McpServer {
  const server = new McpServer({ name: input.name, version: '1.0.0' });
  const compiled = input.compiledTools ?? compileGeneratedTools(input.tools);
  for (const entry of compiled) {
    const cfg = {
      description: entry.description,
      inputSchema: entry.inputSchema,
      ...(entry.outputSchema && { outputSchema: entry.outputSchema }),
    };
    server.registerTool(entry.tool.name, cfg, (args, ctx) => runToolCall(entry.tool, input, args, ctx.mcpReq.signal));
  }
  return server;
}
export async function invokeGeneratedInMemory(
  input: GeneratedServerInput,
  clientName: string,
  toolName: string,
  args: Record<string, unknown>,
  timeout = 35_000,
) {
  const built = buildGeneratedServer(input);
  const [cs, ss] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: clientName, version: '0.1.0' });
  try {
    await built.connect(ss);
    await client.connect(cs);
    return await client.callTool({ name: toolName, arguments: args }, { timeout });
  } finally {
    await client.close().catch(() => undefined);
    await built.close().catch(() => undefined);
  }
}
