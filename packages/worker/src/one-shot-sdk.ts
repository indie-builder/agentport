import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import {
  type Options,
  query,
  type SDKMessage,
  type SDKResultMessage,
  type SDKResultSuccess,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import { sdkEnv } from './config.js';
import { resolveTmpDir } from './tmp.js';

export type OneShotQueryFn = (p: { prompt: string; options: Options }) => AsyncGenerator<SDKMessage, void>;
type QueryOverrides = Pick<
  Options,
  'model' | 'env' | 'mcpServers' | 'allowedTools' | 'maxTurns' | 'maxBudgetUsd' | 'abortController' | 'outputFormat'
>;

export const hermeticQueryOptions = ({
  cwd,
  anthropicBaseUrl,
  ...overrides
}: { cwd: string; anthropicBaseUrl: string | undefined } & QueryOverrides): Options => ({
  cwd,
  env: sdkEnv(cwd, anthropicBaseUrl),
  tools: [],
  mcpServers: {},
  strictMcpConfig: true,
  settingSources: [],
  settings: { autoMemoryEnabled: false },
  settingsDelivery: 'initialize',
  permissionMode: 'dontAsk',
  persistSession: false,
  ...overrides,
});

export type OneShotSdkOutcome =
  { status: 'aborted' | 'no_result' | 'success' } | { status: 'failure'; message: string };

export const ONE_SHOT_NO_RESULT_MESSAGE = 'SDK 没有返回结果';

let oneShotLimit = 1;
let oneShotActive = 0;
const oneShotWaiters: Array<() => void> = [];

function drainOneShotWaiters(): void {
  while (oneShotActive < oneShotLimit && oneShotWaiters.length > 0) {
    const next = oneShotWaiters.shift();
    if (!next) break;
    oneShotActive += 1;
    next();
  }
}

export function configureOneShotConcurrency(limit: number): void {
  oneShotLimit = Math.max(1, Math.floor(limit));
  drainOneShotWaiters();
}

async function acquireOneShotSlot(signal: AbortSignal): Promise<(() => void) | null> {
  if (signal.aborted) return null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    oneShotActive = Math.max(0, oneShotActive - 1);
    drainOneShotWaiters();
  };
  if (oneShotActive < oneShotLimit) {
    oneShotActive += 1;
    return release;
  }
  const acquired = await new Promise<boolean>((resolve) => {
    const onGrant = () => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    };
    const onAbort = () => {
      const idx = oneShotWaiters.indexOf(onGrant);
      if (idx !== -1) oneShotWaiters.splice(idx, 1);
      resolve(false);
    };
    oneShotWaiters.push(onGrant);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  if (!acquired) return null;
  if (signal.aborted) {
    release();
    return null;
  }
  return release;
}

export function requireOneShotSuccess(
  outcome: OneShotSdkOutcome,
  onAborted: () => Error = () => new Error('aborted'),
): void {
  if (outcome.status === 'aborted') throw onAborted();
  if (outcome.status === 'no_result') throw new Error(ONE_SHOT_NO_RESULT_MESSAGE);
  if (outcome.status === 'failure') throw new Error(outcome.message);
}

export async function runOneShotSdkQuery(o: {
  signal: AbortSignal;
  cwd: string;
  create: (controller: AbortController) => AsyncGenerator<SDKMessage, void>;
  onResultFrame?: (message: SDKResultMessage) => void;
  onSuccessFrame?: (message: SDKResultSuccess) => void;
}): Promise<OneShotSdkOutcome> {
  const release = await acquireOneShotSlot(o.signal);
  if (!release) {
    await rm(o.cwd, { recursive: true, force: true }).catch(() => undefined);
    return { status: 'aborted' };
  }
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  o.signal.addEventListener('abort', onAbort, { once: true });
  if (o.signal.aborted) ctrl.abort();
  let messages: AsyncGenerator<SDKMessage, void> | undefined;
  try {
    messages = o.create(ctrl);
    let [failure, sawResult] = [null as string | null, false];
    for await (const msg of messages) {
      if (msg.type !== 'result') continue;
      sawResult = true;
      o.onResultFrame?.(msg);
      if (msg.subtype !== 'success') failure = [msg.subtype, ...msg.errors].filter(Boolean).join(': ');
      else if (msg.is_error) failure = `success: ${msg.result}`;
      else o.onSuccessFrame?.(msg);
    }
    if (o.signal.aborted || ctrl.signal.aborted) return { status: 'aborted' };
    if (!sawResult) return { status: 'no_result' };
    return failure !== null ? { status: 'failure', message: failure } : { status: 'success' };
  } catch (err) {
    if (o.signal.aborted || ctrl.signal.aborted) return { status: 'aborted' };
    throw err;
  } finally {
    o.signal.removeEventListener('abort', onAbort);
    // 先停 CLI 再删目录；Query.return() 才会 await cleanup，避免删目录后重建 projects/*.jsonl。
    ctrl.abort();
    await messages?.return(undefined).catch(() => undefined);
    release();
    await rm(o.cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

type StructuredFail = 'timeout' | 'aborted' | 'no_result' | 'failure' | 'no_output' | 'invalid_output';

export async function runStructuredSdkQuery<T>(o: {
  tmpPrefix: string;
  signal: AbortSignal;
  timeoutMs?: number;
  prompt: string;
  model: string;
  anthropicBaseUrl: string | undefined;
  schema: z.ZodType<T>;
  maxTurns: number;
  maxBudgetUsd: number;
  envOverrides?: Record<string, string>;
  queryFn?: OneShotQueryFn;
  onResultFrame?: (m: SDKResultMessage) => void;
}): Promise<{ ok: true; data: T } | { ok: false; kind: StructuredFail; message: string }> {
  const cwd = await mkdtemp(join(resolveTmpDir(), o.tmpPrefix));
  const timeout = o.timeoutMs === undefined ? undefined : new AbortController();
  const timer = timeout ? setTimeout(() => timeout.abort(), o.timeoutMs) : undefined;
  timer?.unref();
  let structured: unknown;
  try {
    const out = await runOneShotSdkQuery({
      signal: timeout ? AbortSignal.any([o.signal, timeout.signal]) : o.signal,
      cwd,
      create: (abortController) =>
        (o.queryFn ?? query)({
          prompt: o.prompt,
          options: hermeticQueryOptions({
            model: o.model,
            cwd,
            anthropicBaseUrl: o.anthropicBaseUrl,
            abortController,
            maxTurns: o.maxTurns,
            maxBudgetUsd: o.maxBudgetUsd,
            ...(o.envOverrides ? { env: { ...sdkEnv(cwd, o.anthropicBaseUrl), ...o.envOverrides } } : {}),
            outputFormat: { type: 'json_schema', schema: z.toJSONSchema(o.schema, { target: 'draft-7' }) },
          }),
        }),
      ...(o.onResultFrame ? { onResultFrame: o.onResultFrame } : {}),
      onSuccessFrame: (m) => {
        structured = m.structured_output;
      },
    });
    const fail = (kind: StructuredFail, message: string) => ({ ok: false as const, kind, message });
    if (out.status === 'aborted') {
      const k = timeout?.signal.aborted && !o.signal.aborted ? 'timeout' : 'aborted';
      return fail(k, k);
    }
    if (out.status === 'no_result') return fail('no_result', ONE_SHOT_NO_RESULT_MESSAGE);
    if (out.status === 'failure') return fail('failure', out.message);
    if (structured == null) return fail('no_output', '模型没有返回结构化结果');
    const p = o.schema.safeParse(structured);
    return p.success
      ? { ok: true, data: p.data }
      : fail('invalid_output', `模型返回的提案不符合结构: ${p.error.message}`);
  } finally {
    clearTimeout(timer);
  }
}
