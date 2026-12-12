import { decryptSecrets } from '@agentport/core';
import type { repo } from '@agentport/db';
import type { ApiTool, Server } from '@agentport/shared';
import * as Mcp from '@modelcontextprotocol/server';

import { isoDates, omitIso } from '../lib/iso.js';
import { toolError } from '../lib/mcp.js';

export { toolError };
export const textResult = (text: string): Mcp.CallToolResult => ({ content: [{ type: 'text', text }] });
export const errText = (text: string): Mcp.CallToolResult => ({ isError: true, content: [{ type: 'text', text }] });
export const jsonContent = (value: unknown): Mcp.CallToolResult => textResult(JSON.stringify(value));

export class ToolCallError extends Error {
  constructor(
    readonly code: string,
    msg: string,
    readonly resource?: string,
  ) {
    super(msg);
  }
}
export async function guardTool(fn: () => Promise<Mcp.CallToolResult>): Promise<Mcp.CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof ToolCallError)) throw err;
    const res = toolError(err.code, err.message);
    return err.resource === undefined ? res : { ...res, structuredContent: { resource: err.resource } };
  }
}
export const mcpServerHandler = (
  name: string,
  configure: (s: Mcp.McpServer) => void | Promise<void>,
  onerror?: (err: unknown) => void,
): Mcp.McpHttpHandler =>
  Mcp.createMcpHandler(async () => {
    const s = new Mcp.McpServer({ name, version: '1.0.0' });
    await configure(s);
    return s;
  }, onerror && { onerror });
export const registerMcpTool = <S extends Mcp.StandardSchemaWithJSON>(
  server: Mcp.McpServer,
  name: string,
  description: string,
  inputSchema: S,
  cb: Mcp.ToolCallback<S>,
  extra?: { title?: string; annotations?: Mcp.ToolAnnotations },
) => server.registerTool<Mcp.StandardSchemaWithJSON, S>(name, { description, inputSchema, ...extra }, cb);

async function raceAbort<T>(sig: AbortSignal, fn: () => Promise<T>, reason = () => sig.reason as unknown): Promise<T> {
  if (sig.aborted) throw reason();
  const { promise, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(reason());
  sig.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([Promise.resolve().then(fn), promise]);
  } finally {
    sig.removeEventListener('abort', onAbort);
  }
}
export async function runTimed(
  signals: readonly (AbortSignal | undefined)[],
  ms: number,
  code: string,
  msg: string,
  fn: (sig: AbortSignal) => Promise<Mcp.CallToolResult>,
): Promise<Mcp.CallToolResult> {
  const sig = AbortSignal.any([...signals.filter((s): s is AbortSignal => !!s), AbortSignal.timeout(ms)]);
  try {
    return await raceAbort(sig, () => fn(sig));
  } catch {
    return toolError(code, msg);
  }
}
export const withTimeout = <T>(p: Promise<T>, ms: number, label: string) =>
  raceAbort(
    AbortSignal.timeout(ms),
    () => p,
    () => new Error(`${label} timed out after ${ms}ms`),
  );
export const sleepAbort = (ms: number, sig?: AbortSignal) =>
  sig ? raceAbort(sig, () => Bun.sleep(ms)) : Bun.sleep(ms);
export function watchRunActive(
  reqSig: AbortSignal,
  isRunActive?: () => Promise<boolean>,
  subscribeCancel?: (onWake: () => void) => { ready: Promise<void>; close: () => void },
  fallbackIntervalMs = 5_000,
) {
  const ac = new AbortController();
  if (!isRunActive || reqSig.aborted) return { signal: ac.signal, stop: () => {} };
  let [stopped, busy, pending] = [false, false, false];
  let timer: ReturnType<typeof setInterval> | undefined;
  let wake: { ready: Promise<void>; close: () => void } | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    reqSig.removeEventListener('abort', stop);
    wake?.close();
  };
  const check = () => {
    if (stopped || ac.signal.aborted || reqSig.aborted) return;
    if (busy) {
      pending = true;
      return;
    }
    busy = true;
    void isRunActive()
      .then(
        (ok) => {
          if (!ok) {
            ac.abort();
            stop();
          }
        },
        () => {
          ac.abort();
          stop();
        },
      )
      .finally(() => {
        busy = false;
        if (pending && !stopped && !ac.signal.aborted && !reqSig.aborted) {
          pending = false;
          check();
        }
      });
  };
  reqSig.addEventListener('abort', stop, { once: true });
  if (subscribeCancel) {
    wake = subscribeCancel(check);
    void wake.ready.then(check, () => undefined);
  }
  if (fallbackIntervalMs > 0) {
    timer = setInterval(check, fallbackIntervalMs);
    timer.unref?.();
  }
  return { signal: ac.signal, stop };
}
export type WrenErrPayload = { ok: false; error: string; code?: string | undefined; phase?: string | null | undefined };
export function unwrapWrenResult<T extends { ok: true }>(
  res: { kind: 'ok'; data: T | WrenErrPayload } | { kind: 'unavailable'; error: string },
  code: string,
  formatErr?: (err: WrenErrPayload) => { code: string; message: string; errorSummary: string },
): { ok: true; data: T } | { ok: false; err: Mcp.CallToolResult; errorMessage: string } {
  if (res.kind === 'unavailable') return { ok: false, err: toolError(code, res.error), errorMessage: res.error };
  if (!res.data.ok) {
    const f = formatErr?.(res.data) ?? { code, message: res.data.error, errorSummary: res.data.error };
    return { ok: false, err: toolError(f.code, f.message), errorMessage: f.errorSummary };
  }
  return { ok: true, data: res.data };
}
const str = (v: unknown) => (typeof v === 'string' ? v : '');
export const toApiTool = (row: repo.servers.ApiToolRow): ApiTool =>
  isoDates(row, { method: row.method as ApiTool['method'] });
export async function toApiServer(row: repo.servers.ServerRow, key: string): Promise<Server> {
  const sec = row.secretsEncrypted ? await decryptSecrets(row.secretsEncrypted, key) : {};
  const c = row.config;
  const base = omitIso(row, ['kind', 'config', 'secretsEncrypted', 'ownerBusinessId'] as const);
  if (row.kind === 'knowledge')
    return { ...base, kind: 'knowledge', config: { knowledgeBaseId: str(c.knowledgeBaseId) } };
  if (row.kind === 'data_domain')
    return { ...base, kind: 'data_domain', config: { dataDomainId: str(c.dataDomainId) } };
  if (row.kind === 'stdio') {
    const args = Array.isArray(c.args) ? c.args.filter((x): x is string => typeof x === 'string') : [];
    return { ...base, kind: 'stdio', command: str(c.command), args, env: sec };
  }
  const url = typeof c.url === 'string' ? c.url : str(c.baseUrl);
  return row.kind === 'http'
    ? { ...base, kind: 'http', url, headers: sec }
    : { ...base, kind: 'generated', baseUrl: url, headers: sec };
}
