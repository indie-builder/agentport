import { fail, removeChannelInputs } from '@agentport/core';
import { repo } from '@agentport/db';
import type { ChannelMessage, ErrorCode } from '@agentport/shared';
import { actorOf, type RequestContext } from '../../http/context.js';
import { getQueue } from '../../queue/producer.js';
import { publishChannelMessageSafely } from './publish.js';
import { dispatchChannelWakes } from './wakes.js';

type ChannelResult = { kind: string };
type ErrorSpec<V> =
  | string
  | readonly [ErrorCode, string]
  | ((result: V) => string | readonly [ErrorCode, string]);
export type ChannelErrorTable<T extends ChannelResult> = {
  [K in Exclude<T['kind'], 'ok'>]: ErrorSpec<Extract<T, { kind: K }>>;
};

const DEFAULT_ERROR_CODE: Record<string, ErrorCode> = {
  not_found: 'NOT_FOUND',
  forbidden: 'FORBIDDEN',
  conflict: 'CONFLICT',
  invalid_mentions: 'INVALID_INPUT',
  too_many_wakes: 'INVALID_INPUT',
};

export function unwrapChannelResult<T extends ChannelResult>(
  result: T,
  errors: ChannelErrorTable<T>,
): Extract<T, { kind: 'ok' }> {
  if (result.kind === 'ok') return result as Extract<T, { kind: 'ok' }>;
  const spec = (errors as Record<string, ErrorSpec<T> | undefined>)[result.kind];
  const resolved = typeof spec === 'function' ? spec(result) : spec;
  if (resolved === undefined) return fail('INTERNAL_ERROR', '未知频道操作错误');
  const [code, message] =
    typeof resolved === 'string'
      ? [DEFAULT_ERROR_CODE[result.kind] ?? 'INTERNAL_ERROR', resolved]
      : resolved;
  return fail(code, message);
}

export async function auditChannel(
  context: RequestContext,
  event: {
    action: string;
    target: string;
    input?: unknown;
    subjectBusinessId?: string;
    dedupeKey?: string;
    status?: 'ok' | 'error';
  },
): Promise<void> {
  await repo.audit.writeAudit(context.db, context.log, {
    actor: actorOf(context),
    action: event.action,
    target: event.target,
    ...(event.input === undefined ? {} : { input: event.input }),
    ...(event.subjectBusinessId === undefined
      ? {}
      : { subjectBusinessId: event.subjectBusinessId }),
    ...(event.dedupeKey === undefined ? {} : { dedupeKey: event.dedupeKey }),
    status: event.status ?? 'ok',
    requestId: context.requestId,
  });
}

export async function discardChannelAttachments(
  context: RequestContext,
  channelId: string,
  messageId: string,
  label: string,
): Promise<void> {
  try {
    await removeChannelInputs({ root: context.config.WORKSPACES_DIR, channelId, messageId });
  } catch (err) {
    context.log.warn({ err, channelId, messageId }, label);
  }
}

export async function postChannelMessageSafe(
  context: RequestContext,
  options: {
    channelId: string;
    messageId: string;
    hasAttachments: boolean;
    cleanupLabel: string;
    post: () => Promise<Awaited<ReturnType<typeof repo.channels.postMessage>>>;
    errors: ChannelErrorTable<Awaited<ReturnType<typeof repo.channels.postMessage>>>;
  },
): Promise<{ duplicate: boolean; message: ChannelMessage }> {
  const cleanup = () =>
    options.hasAttachments
      ? discardChannelAttachments(
          context,
          options.channelId,
          options.messageId,
          options.cleanupLabel,
        )
      : Promise.resolve();
  let result: Awaited<ReturnType<typeof repo.channels.postMessage>>;
  try {
    result = await options.post();
  } catch (err) {
    await cleanup();
    throw err;
  }
  if (result.kind !== 'ok' || result.duplicate) await cleanup();
  const ok = unwrapChannelResult(result, options.errors);
  return { duplicate: ok.duplicate, message: repo.channels.toChannelMessage(ok.message) };
}

export async function publishAndWakeChannelMessage(
  context: RequestContext,
  channelId: string,
  message: ChannelMessage,
): Promise<void> {
  await publishChannelMessageSafely(context.log, channelId, message, { seq: message.seq });
  await dispatchChannelWakes({
    db: context.db,
    log: context.log,
    queue: getQueue(),
    workspacesDir: context.config.WORKSPACES_DIR,
    anthropicBaseUrl: context.config.ANTHROPIC_BASE_URL,
    channelMessageId: message.id,
  });
}
