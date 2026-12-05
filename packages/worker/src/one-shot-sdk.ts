import { rm } from 'node:fs/promises';
import type {
  Options,
  SDKMessage,
  SDKResultMessage,
  SDKResultSuccess,
} from '@anthropic-ai/claude-agent-sdk';
import { sdkEnv } from './config.js';

type HermeticQueryOverrides = Pick<
  Options,
  | 'model'
  | 'env'
  | 'mcpServers'
  | 'allowedTools'
  | 'maxTurns'
  | 'maxBudgetUsd'
  | 'abortController'
  | 'outputFormat'
>;

export const hermeticQueryOptions = ({
  cwd,
  anthropicBaseUrl,
  ...overrides
}: { cwd: string; anthropicBaseUrl: string | undefined } & HermeticQueryOverrides): Options => ({
  cwd,
  env: sdkEnv(cwd, anthropicBaseUrl),
  tools: [],
  mcpServers: {},
  strictMcpConfig: true,
  settingSources: [],
  settings: { autoMemoryEnabled: false },
  permissionMode: 'dontAsk',
  persistSession: false,
  ...overrides,
});

export type OneShotSdkOutcome =
  | { status: 'aborted' }
  | { status: 'no_result' }
  | { status: 'failure'; message: string }
  | { status: 'success' };

export const ONE_SHOT_NO_RESULT_MESSAGE = 'SDK 没有返回结果';
export const ONE_SHOT_NO_STRUCTURED_OUTPUT_MESSAGE = '模型没有返回结构化结果';

export function requireOneShotSuccess(
  outcome: OneShotSdkOutcome,
  onAborted: () => Error = () => new Error('aborted'),
): void {
  if (outcome.status === 'aborted') throw onAborted();
  if (outcome.status === 'no_result') throw new Error(ONE_SHOT_NO_RESULT_MESSAGE);
  if (outcome.status === 'failure') throw new Error(outcome.message);
}

export async function runOneShotSdkQuery(opts: {
  signal: AbortSignal;
  cwd: string;
  create: (controller: AbortController) => AsyncGenerator<SDKMessage, void>;
  onResultFrame?: (message: SDKResultMessage) => void;
  onSuccessFrame?: (message: SDKResultSuccess) => void;
}): Promise<OneShotSdkOutcome> {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  opts.signal.addEventListener('abort', onAbort, { once: true });
  if (opts.signal.aborted) ctrl.abort();
  let messages: AsyncGenerator<SDKMessage, void> | undefined;

  try {
    messages = opts.create(ctrl);
    let failure: string | null = null;
    let sawResult = false;
    for await (const msg of messages) {
      if (msg.type !== 'result') continue;
      sawResult = true;
      opts.onResultFrame?.(msg);
      if (msg.subtype !== 'success')
        failure = [msg.subtype, ...msg.errors].filter(Boolean).join(': ');
      else if (msg.is_error) failure = `success: ${msg.result}`;
      else opts.onSuccessFrame?.(msg);
    }
    if (opts.signal.aborted || ctrl.signal.aborted) return { status: 'aborted' };
    if (!sawResult) return { status: 'no_result' };
    return failure !== null ? { status: 'failure', message: failure } : { status: 'success' };
  } catch (err) {
    if (opts.signal.aborted || ctrl.signal.aborted) return { status: 'aborted' };
    throw err;
  } finally {
    opts.signal.removeEventListener('abort', onAbort);
    // 先停 CLI 再删目录；Query.return() 才会 await cleanup，避免删目录后重建 projects/*.jsonl。
    ctrl.abort();
    await messages?.return(undefined).catch(() => undefined);
    await rm(opts.cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}
