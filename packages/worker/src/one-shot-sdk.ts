import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { errorText } from '@agentport/shared';
import {
  type Options,
  query,
  type SDKMessage,
  type SDKResultMessage,
  type SDKResultSuccess,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { resolveTmpDir } from './tmp.js';
import { sdkEnv } from './upstream.js';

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

export function hermeticQueryOptions({
  cwd,
  anthropicBaseUrl,
  ...overrides
}: { cwd: string; anthropicBaseUrl: string | undefined } & HermeticQueryOverrides): Options {
  return {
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
  };
}

export type OneShotSdkOutcome =
  | { status: 'aborted' }
  | { status: 'no_result' }
  | { status: 'failure'; message: string }
  | { status: 'success' };

export const ONE_SHOT_NO_RESULT_MESSAGE = 'SDK 没有返回结果';
const ONE_SHOT_NO_STRUCTURED_OUTPUT_MESSAGE = '模型没有返回结构化结果';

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
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  opts.signal.addEventListener('abort', onAbort, { once: true });
  if (opts.signal.aborted) controller.abort();
  let messages: AsyncGenerator<SDKMessage, void> | undefined;

  try {
    messages = opts.create(controller);
    let failure: string | null = null;
    let sawResult = false;
    for await (const message of messages) {
      if (message.type !== 'result') continue;
      sawResult = true;
      opts.onResultFrame?.(message);
      if (message.subtype !== 'success') {
        failure = [message.subtype, ...message.errors].filter(Boolean).join(': ');
      } else if (message.is_error) {
        failure = `success: ${message.result}`;
      } else {
        opts.onSuccessFrame?.(message);
      }
    }
    if (opts.signal.aborted || controller.signal.aborted) return { status: 'aborted' };
    if (!sawResult) return { status: 'no_result' };
    if (failure !== null) return { status: 'failure', message: failure };
    return { status: 'success' };
  } catch (err) {
    if (opts.signal.aborted || controller.signal.aborted) return { status: 'aborted' };
    throw err;
  } finally {
    opts.signal.removeEventListener('abort', onAbort);
    // 先停 CLI 再删目录：只 abort 时 CLI 退出较慢，会在删除后重建 projects/*.jsonl。
    // 官方 Query.return() 才会 await cleanup（关 transport、等子进程退出）；close() 是同步不等。
    controller.abort();
    await messages?.return(undefined).catch(() => undefined);
    await rm(opts.cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface OneShotSpend {
  costUsd: string | null;
  turns: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

function spendOf(result: SDKResultMessage): OneShotSpend {
  const usage = (result as { usage?: { input_tokens?: unknown; output_tokens?: unknown } }).usage;
  const cost = (result as { total_cost_usd?: unknown }).total_cost_usd;
  const turns = (result as { num_turns?: unknown }).num_turns;
  return {
    costUsd: typeof cost === 'number' ? String(cost) : null,
    turns: typeof turns === 'number' ? turns : null,
    inputTokens: typeof usage?.input_tokens === 'number' ? usage.input_tokens : null,
    outputTokens: typeof usage?.output_tokens === 'number' ? usage.output_tokens : null,
  };
}

export type OneShotQueryFn = (params: {
  prompt: string;
  options: Options;
}) => AsyncGenerator<SDKMessage, void>;

export type TimedOneShotResult<T> =
  | { ok: true; data: T; text: string; spend: OneShotSpend | null }
  | {
      ok: false;
      reason:
        | 'aborted'
        | 'timeout'
        | 'no_result'
        | 'failure'
        | 'no_structured_output'
        | 'invalid_schema'
        | 'error';
      message: string;
      spend: OneShotSpend | null;
    };

export async function runTimedStructuredOneShot<T = string>(opts: {
  prompt: string;
  model: string;
  anthropicBaseUrl: string | undefined;
  maxTurns: number;
  maxBudgetUsd: number;
  schema?: z.ZodType<T>;
  cwd?: string;
  tempPrefix?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  envOverrides?: Record<string, string>;
  queryFn?: OneShotQueryFn;
}): Promise<TimedOneShotResult<T>> {
  const timeout = new AbortController();
  let timedOut = false;
  const timer =
    opts.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          timeout.abort();
        }, opts.timeoutMs);
  timer?.unref();
  const signal =
    opts.signal === undefined ? timeout.signal : AbortSignal.any([opts.signal, timeout.signal]);

  let spend: OneShotSpend | null = null;
  let success: SDKResultSuccess | undefined;
  try {
    const cwd =
      opts.cwd ?? (await mkdtemp(join(resolveTmpDir(), opts.tempPrefix ?? 'pace-one-shot-')));
    if (opts.cwd !== undefined) await mkdir(cwd, { recursive: true, mode: 0o700 });
    const outcome = await runOneShotSdkQuery({
      signal,
      cwd,
      create: (controller) =>
        (opts.queryFn ?? query)({
          prompt: opts.prompt,
          options: hermeticQueryOptions({
            model: opts.model,
            maxTurns: opts.maxTurns,
            maxBudgetUsd: opts.maxBudgetUsd,
            cwd,
            anthropicBaseUrl: opts.anthropicBaseUrl,
            abortController: controller,
            ...(opts.envOverrides === undefined
              ? {}
              : { env: { ...sdkEnv(cwd, opts.anthropicBaseUrl), ...opts.envOverrides } }),
            ...(opts.schema === undefined
              ? {}
              : {
                  outputFormat: {
                    type: 'json_schema',
                    schema: z.toJSONSchema(opts.schema, { target: 'draft-7' }),
                  },
                }),
          }),
        }),
      onResultFrame: (message) => {
        spend = spendOf(message);
      },
      onSuccessFrame: (message) => {
        success = message;
      },
    });
    if (outcome.status === 'aborted') {
      return {
        ok: false,
        reason: timedOut ? 'timeout' : 'aborted',
        message: timedOut ? '请求超时' : 'aborted',
        spend,
      };
    }
    if (outcome.status === 'no_result') {
      return { ok: false, reason: 'no_result', message: ONE_SHOT_NO_RESULT_MESSAGE, spend };
    }
    if (outcome.status === 'failure') {
      return { ok: false, reason: 'failure', message: outcome.message, spend };
    }
    if (success === undefined) {
      return { ok: false, reason: 'no_result', message: ONE_SHOT_NO_RESULT_MESSAGE, spend };
    }
    const text = success.result.trim();
    if (opts.schema === undefined) {
      return {
        ok: true,
        data: text as T,
        text,
        spend,
      };
    }
    if (success.structured_output === undefined || success.structured_output === null) {
      return {
        ok: false,
        reason: 'no_structured_output',
        message: ONE_SHOT_NO_STRUCTURED_OUTPUT_MESSAGE,
        spend,
      };
    }
    const parsed = opts.schema.safeParse(success.structured_output);
    if (!parsed.success) {
      return {
        ok: false,
        reason: 'invalid_schema',
        message: `模型返回的提案不符合结构: ${parsed.error.message}`,
        spend,
      };
    }
    return { ok: true, data: parsed.data, text: success.result.trim(), spend };
  } catch (err) {
    return { ok: false, reason: 'error', message: errorText(err), spend };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
