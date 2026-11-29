import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { captureOutputDraft, fail, RunFailure, setOutputDraftBlocked } from '@agentport/core';
import { type Database, idSuffix, repo } from '@agentport/db';
import {
  channelMessageCreatedEvent,
  errorText,
  hasErrorCode,
  isActiveRunStatus,
  wireFailureKind,
} from '@agentport/shared';
import type { Logger } from 'pino';
import {
  MESSAGES_NOT_SAVED_MARKER,
  type PersistedChannelMessage,
  type PersistedMessage,
  persistRunMessages,
} from '../messages.js';
import {
  finalizeRun,
  handOffPendingFinish,
  publishRunFinished,
  type RunFinishedEvent,
} from '../run-finish.js';
import {
  isRetryable,
  publishChannelEventSafely,
  type SandboxRunOutcome,
} from '../runner-client.js';
import { lastMessageIdOfRun, publishRunOutputsIfSettled } from './build-task.js';
import { requeueRunningRun } from './run-access.js';

const FORK_TRANSCRIPT_MAX_BYTES = 64 * 1024 * 1024;
const FORK_TRANSCRIPT_MAX_ENTRIES = 100_000;
const FORK_TRANSCRIPT_MAX_PROJECT_DIRS = 1_000;

const lstatOrNull = (path: string) =>
  lstat(path).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) return null;
    throw error;
  });

async function findSessionFile(sessionsRoot: string, sessionId: string): Promise<string | null> {
  const projects = join(sessionsRoot, 'projects');
  const projectsInfo = await lstatOrNull(projects);
  if (projectsInfo === null) return null;
  if (projectsInfo.isSymbolicLink() || !projectsInfo.isDirectory())
    fail('INVALID_INPUT', 'fork 转写目录不是普通目录');
  const reader = await opendir(projects);
  try {
    let seen = 0;
    for await (const entry of reader) {
      if (++seen > FORK_TRANSCRIPT_MAX_PROJECT_DIRS)
        fail('INVALID_INPUT', 'fork 转写项目目录超过上限');
      if (!entry.isDirectory()) continue;
      const projectDir = join(projects, entry.name);
      const projectInfo = await lstatOrNull(projectDir);
      if (projectInfo === null || projectInfo.isSymbolicLink() || !projectInfo.isDirectory())
        fail('INVALID_INPUT', 'fork 转写目录不是普通目录');
      const candidate = join(projectDir, `${sessionId}.jsonl`);
      const fileInfo = await lstatOrNull(candidate);
      if (
        fileInfo !== null &&
        !fileInfo.isSymbolicLink() &&
        fileInfo.isFile() &&
        fileInfo.nlink === 1
      )
        return candidate;
    }
  } finally {
    await reader.close().catch((error: unknown) => {
      if (!hasErrorCode(error, 'ERR_DIR_CLOSED')) throw error;
    });
  }
  return null;
}

async function readForkUuidMap(
  sessionsRoot: string,
  newSessionId: string,
  wanted: ReadonlySet<string>,
): Promise<Array<{ from: string; to: string }>> {
  const file = await findSessionFile(sessionsRoot, newSessionId);
  if (file === null) return [];
  const info = await lstat(file).catch(() => null);
  if (info === null || info.isSymbolicLink() || !info.isFile() || info.nlink !== 1)
    fail('INVALID_INPUT', 'fork 转写文件不是普通文件');
  if (info.size > FORK_TRANSCRIPT_MAX_BYTES) fail('INVALID_INPUT', 'fork 转写文件超过上限');
  const map: Array<{ from: string; to: string }> = [];
  const handleLine = (line: string) => {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof entry !== 'object' || entry === null) return;
    const { uuid, forkedFrom } = entry as { uuid?: unknown; forkedFrom?: unknown };
    if (typeof uuid !== 'string' || typeof forkedFrom !== 'object' || forkedFrom === null) return;
    const from = (forkedFrom as { messageUuid?: unknown }).messageUuid;
    if (typeof from === 'string' && wanted.has(from) && from !== uuid) map.push({ from, to: uuid });
    if (map.length > FORK_TRANSCRIPT_MAX_ENTRIES)
      fail('INVALID_INPUT', 'fork 转写映射条数超过上限');
  };
  const reader = Bun.file(file).stream().getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > FORK_TRANSCRIPT_MAX_BYTES) fail('INVALID_INPUT', 'fork 转写文件超过上限');
      pending += decoder.decode(value, { stream: true });
      let index = pending.indexOf('\n');
      while (index !== -1) {
        handleLine(pending.slice(0, index).replace(/\r$/, ''));
        pending = pending.slice(index + 1);
        index = pending.indexOf('\n');
      }
    }
    pending += decoder.decode();
    if (pending !== '') handleLine(pending.replace(/\r$/, ''));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return map;
}

const appendOutcomeError = (outcome: SandboxRunOutcome, message: string): SandboxRunOutcome => ({
  ...outcome,
  error: `${outcome.error ?? outcome.status}；${message}`,
});

export async function settleRunExecution(input: {
  db: Database;
  runLog: Logger;
  runId: string;
  agentId: string;
  conversationId: string;
  channelId: string | null;
  replacesRunId: string | undefined;
  workspacesDir: string;
  hostWorkspacesDir: string;
  agentSlug: string;
  stableOutputsDir: string | undefined;
  stableOutputsPrepared: boolean;
  outputsHostPath: string | null;
  sessionsDir: string | null;
  userMessageId: string | null;
  runUiFormat: 'markdown' | 'openui';
  runLatencyMs: number | null;
  attemptsMade: number;
  maxAttempts: number;
  outcome: SandboxRunOutcome;
}): Promise<void> {
  let { outcome } = input;
  const { db, runLog, runId } = input;

  let outputSettlementError: string | undefined;
  if (input.outputsHostPath !== null) {
    try {
      if (
        outcome.settlement.state === 'stopped' &&
        input.stableOutputsDir !== undefined &&
        input.stableOutputsPrepared
      ) {
        await captureOutputDraft({
          root: input.workspacesDir,
          slug: input.agentSlug,
          conversationId: input.conversationId,
          runId,
          sourceDir: input.stableOutputsDir,
        });
      }
      await setOutputDraftBlocked(
        {
          root: input.workspacesDir,
          slug: input.agentSlug,
          conversationId: input.conversationId,
          runId,
        },
        outcome.settlement.state === 'stopped' ? null : outcome.settlement.error,
      );
    } catch (err) {
      outputSettlementError = errorText(err);
      runLog.error({ err }, 'failed to record output sandbox settlement');
    }
  }

  const retryable = isRetryable(outcome);
  const willRetry = retryable && input.attemptsMade + 1 < input.maxAttempts;
  const modelExecuted =
    outcome.status === 'succeeded' ||
    (outcome.inputTokens ?? 0) > 0 ||
    (outcome.outputTokens ?? 0) > 0 ||
    outcome.events.some((e) => e.type === 'tool_start' || e.type === 'tool_result');
  const sdkSessionId =
    willRetry || (input.channelId !== null && !modelExecuted) ? undefined : outcome.sessionId;
  const forked = outcome.events.find((e) => e.type === 'session_forked');

  let persistedMessages: PersistedMessage[] = [];
  let projectedChannelMessage: PersistedChannelMessage | undefined;
  let messagesWritten = false;
  let messageSaveError: string | undefined;
  const regenerateReplaced =
    input.replacesRunId !== undefined && !willRetry && outcome.status === 'succeeded';
  const skippedRegeneratePersist = input.replacesRunId !== undefined && !regenerateReplaced;

  if (!skippedRegeneratePersist) {
    try {
      const uuidMap =
        !willRetry &&
        (input.channelId === null || modelExecuted) &&
        forked?.type === 'session_forked' &&
        input.sessionsDir !== null
          ? await readForkUuidMap(
              input.sessionsDir,
              forked.sessionId,
              new Set(await repo.chat.listConversationMessageUuids(db, input.conversationId)),
            )
          : undefined;
      const persisted = await persistRunMessages(db, {
        agentId: input.agentId,
        conversationId: input.conversationId,
        runId,
        events: outcome.events,
        ...(sdkSessionId === undefined ? {} : { sdkSessionId }),
        ...(uuidMap === undefined ? {} : { uuidMap }),
        ...(input.replacesRunId === undefined ? {} : { replacesRunId: input.replacesRunId }),
        uiFormat: input.runUiFormat,
        projectChannelReply: !willRetry,
        logger: runLog,
        ...(input.channelId !== null && modelExecuted ? { modelExecuted: true } : {}),
      });
      messagesWritten = persisted.written;
      persistedMessages = persisted.messages;
      projectedChannelMessage = persisted.channelMessage;
      if (!persisted.written) messageSaveError = '消息保存被拒绝，运行或会话已由外部终止';
    } catch (err) {
      messageSaveError = errorText(err);
      runLog.error({ err }, 'failed to persist run messages');
    }
  }

  if (projectedChannelMessage !== undefined) {
    await repo.audit.writeAudit(db, runLog, {
      actor: input.agentId,
      actorKind: 'agent',
      action: 'channel.message.posted',
      target: projectedChannelMessage.id,
      input: {
        channelId: projectedChannelMessage.channelId,
        runId,
        seq: projectedChannelMessage.seq,
      },
      status: 'ok',
      dedupeKey: `aud_chmsg_${idSuffix(projectedChannelMessage.id)}`,
    });
    await publishChannelEventSafely(
      projectedChannelMessage.channelId,
      channelMessageCreatedEvent(
        projectedChannelMessage.channelId,
        repo.channels.toChannelMessage(projectedChannelMessage),
      ),
      runLog,
      { runId },
    );
  }

  if (!messagesWritten && !willRetry && !skippedRegeneratePersist) {
    outcome = {
      ...outcome,
      error: `${outcome.error ?? outcome.status}${MESSAGES_NOT_SAVED_MARKER}${messageSaveError ?? '消息保存被拒绝'}`,
    };
  }
  if (outputSettlementError !== undefined && !willRetry) {
    outcome = appendOutcomeError(
      outcome,
      `产出停稳状态保存失败，产出未发布：${outputSettlementError}`,
    );
  }
  if (
    input.outputsHostPath !== null &&
    input.userMessageId !== null &&
    messagesWritten &&
    outputSettlementError === undefined
  ) {
    try {
      const published = await publishRunOutputsIfSettled(
        {
          workspacesDir: input.workspacesDir,
          hostWorkspacesDir: input.hostWorkspacesDir,
          slug: input.agentSlug,
          conversationId: input.conversationId,
          runId,
        },
        {
          status: outcome.status,
          userMessageId: input.userMessageId,
          afterMessageId: () => lastMessageIdOfRun(db, runId),
          messagesWritten,
          retrying: willRetry,
          ...(outcome.cleanupError === undefined ? {} : { cleanupError: outcome.cleanupError }),
        },
      );
      if (published.problem !== undefined) {
        runLog.warn({ problem: published.problem }, 'run outputs not published');
        if (!willRetry) outcome = appendOutcomeError(outcome, published.problem);
      }
    } catch (err) {
      runLog.error({ err }, 'failed to publish run outputs');
      if (!willRetry) outcome = appendOutcomeError(outcome, `产出发布失败：${errorText(err)}`);
    }
  }

  if (willRetry && (await requeueRunningRun(db, runId, { resetInstructions: true }))) {
    runLog.warn({ attempt: input.attemptsMade + 1 }, 'retrying sandbox failure');
    throw new Error(`retryable sandbox failure: ${outcome.error ?? 'unknown'}`);
  }

  const finishedEvent = (o: SandboxRunOutcome): RunFinishedEvent => ({
    type: 'run_finished',
    status: o.status,
    ...(persistedMessages.length === 0 ? {} : { messageIds: persistedMessages }),
    ...(o.costUsd === undefined ? {} : { costUsd: o.costUsd }),
    ...(o.turns === undefined ? {} : { turns: o.turns }),
    ...(o.inputTokens == null ? {} : { inputTokens: o.inputTokens }),
    ...(o.outputTokens == null ? {} : { outputTokens: o.outputTokens }),
    ...(o.error === undefined ? {} : { error: o.error }),
    ...(o.failure ? { failureKind: wireFailureKind(o.failure.reason) } : {}),
  });
  const finishValues = {
    ...(outcome.sandboxId ? { sandboxId: outcome.sandboxId } : {}),
    latencyMs: input.runLatencyMs ?? null,
    costUsd: outcome.costUsd === undefined ? null : String(outcome.costUsd),
    turns: outcome.turns ?? null,
    sessionId: outcome.sessionId ?? null,
    inputTokens: outcome.inputTokens ?? null,
    outputTokens: outcome.outputTokens ?? null,
    error: outcome.error ?? null,
    errorKind: outcome.failure?.reason ?? null,
  };

  if (outcome.settlement.state === 'unconfirmed') {
    await handOffPendingFinish({
      db,
      logger: runLog,
      runId,
      event: finishedEvent(outcome),
      values: finishValues,
    });
    runLog.warn(
      { sandboxId: outcome.sandboxId },
      'run stop unconfirmed; terminal state deferred to reconcile',
    );
    return;
  }

  const buildAudit = (status: SandboxRunOutcome['status']) => ({
    action: 'agent.run.finished',
    status: (status === 'succeeded' ? 'ok' : 'error') as 'ok' | 'error',
    dedupeKey: `aud_${idSuffix(runId)}`,
    ...(input.runLatencyMs === null ? {} : { durationMs: input.runLatencyMs }),
  });

  const won = await finalizeRun({
    db,
    logger: runLog,
    runId,
    event: finishedEvent(outcome),
    values: finishValues,
    audit: buildAudit(outcome.status),
  });
  if (!won) {
    const current = await repo.chat.getRun(db, runId);
    if (!current || isActiveRunStatus(current.status)) {
      runLog.warn({ status: current?.status }, 'run disappeared or is no longer terminal');
      return;
    }
    outcome = {
      settlement: outcome.settlement,
      status: current.status,
      sandboxId: current.sandboxId ?? '',
      events: outcome.events,
      ...(current.costUsd === null ? {} : { costUsd: Number(current.costUsd) }),
      ...(current.turns === null ? {} : { turns: current.turns }),
      ...(current.error === null ? {} : { error: current.error }),
      ...(current.errorKind === null
        ? {}
        : { failure: new RunFailure(current.errorKind, current.error ?? current.status) }),
    };
    await publishRunFinished({
      db,
      logger: runLog,
      runId,
      event: finishedEvent(outcome),
      audit: buildAudit(outcome.status),
    });
  }
  runLog.info(
    { status: outcome.status, costUsd: outcome.costUsd, latencyMs: input.runLatencyMs },
    'agent run finished',
  );
  if (retryable && won) throw new Error(`retryable sandbox failure: ${outcome.error ?? 'unknown'}`);
}
