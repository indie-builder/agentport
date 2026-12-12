import { fail, messageText } from '@agentport/core';
import { isActiveRunStatus, type RunStatus } from '@agentport/shared';
import { eq, inArray, isNull, sql } from 'drizzle-orm';

import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import { consumeInstructionPolicyApproval } from './runs-policy.js';

const { agentRuns: ar, messages: msg, runInstructions: ri } = S;
const externalRunCols = {
  ...C.pickCols(ar, 'id', 'agentId', 'conversationId', 'status', 'trigger', 'errorKind', 'error', 'metadata'),
  ...C.pickCols(ar, 'costUsd', 'turns', 'inputTokens', 'outputTokens', 'createdAt', 'startedAt', 'endedAt'),
};

export const listExternalRuns = (
  db: DbHandle,
  opts: {
    ownerBusinessId: string;
    agentId?: string;
    conversationId?: string;
    status?: RunStatus;
    allowedAgentIds?: readonly string[] | null;
    cursor?: string;
    limit: number;
  },
) => {
  const allowed = opts.allowedAgentIds;
  return C.keysetPage(db, {
    table: ar,
    cursor: opts.cursor,
    limit: opts.limit,
    where: [
      eq(ar.initiatedBy, opts.ownerBusinessId),
      isNull(ar.channelId),
      C.optEq(ar.agentId, opts.agentId),
      C.optEq(ar.conversationId, opts.conversationId),
      C.optEq(ar.status, opts.status),
      allowed != null ? (allowed.length === 0 ? sql`false` : inArray(ar.agentId, [...allowed])) : undefined,
    ],
    load: ({ where, limit }) =>
      db
        .select(externalRunCols)
        .from(ar)
        .where(where)
        .orderBy(...C.orderPair(ar.createdAt, ar.id))
        .limit(limit),
  });
};

export async function getRunAssistantOutputText(db: DbHandle, runId: string): Promise<string | null> {
  const contents = await C.pluck(db, msg, msg.content, {
    where: [eq(msg.runId, runId), eq(msg.role, 'assistant')],
    orderBy: C.orderPair(msg.createdAt, msg.id, 'asc'),
  });
  const parts = contents.map(messageText).filter((t): t is string => t !== null && t.length > 0);
  return parts.length > 0 ? parts.join('\n\n') : null;
}

export async function listRunMessagesSummary(db: DbHandle, runId: string) {
  const rows = await db
    .select(C.pickCols(msg, 'id', 'role', 'content', 'createdAt'))
    .from(msg)
    .where(eq(msg.runId, runId))
    .orderBy(...C.orderPair(msg.createdAt, msg.id, 'asc'));
  return rows.map(({ content, ...r }) => ({ ...r, text: messageText(content) }));
}

export const createExternalRunInstruction = (
  db: Database,
  i: { runId: string; body: string; createdBy: string; consumePolicyApprovalId?: string; fallbackDestination?: string },
) =>
  db.transaction(async (tx) => {
    const run = await C.forUpd(tx, ar, eq(ar.id, i.runId));
    if (!run) return null;
    if (!isActiveRunStatus(run.status)) fail('CONFLICT', '运行已结束，不能追加指令');
    await consumeInstructionPolicyApproval(tx, run, {
      approvalId: i.consumePolicyApprovalId,
      fallbackDestination: i.fallbackDestination,
    });
    const row = { id: newId('runInstruction'), channelMessageId: null, ...C.pickCols(i, 'runId', 'body', 'createdBy') };
    return C.mustFirst(
      await tx
        .insert(ri)
        .values(row)
        .returning(C.pickCols(ri, 'id', 'runId', 'createdAt')),
    );
  });
