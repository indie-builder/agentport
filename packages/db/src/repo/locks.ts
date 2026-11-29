import { AppError, fail } from '@agentport/core';
import { ACTIVE_RUN_STATUSES, TERMINAL_RUN_STATUSES } from '@agentport/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sql';
import type { Database, DatabaseClient, Transaction } from '../client.js';
import * as s from '../schema.js';

const AGENT_BINDINGS_LOCK_KEY = 'agentport.subagent-bindings';
const CONTROL_QUERY_TIMEOUT_MS = 5_000;

const lockXact = (tx: Transaction, key: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`).then(() => undefined);

export const lockAgentBindings = (tx: Transaction) => lockXact(tx, AGENT_BINDINGS_LOCK_KEY);
export const lockAuditChain = (tx: Transaction) => lockXact(tx, 'agentport.audit-chain');
export const lockBootstrap = (tx: Transaction) => lockXact(tx, 'agentport:bootstrap');
export const lockDefaultRuntimeEnvironment = (tx: Transaction) =>
  lockXact(tx, 'agentport.runtime-environment-default');
export const lockKnowledgeSyncSource = (tx: Transaction, sourceId: string) =>
  lockXact(tx, `agentport.knowledge-sync:${sourceId}`);
export const lockPolicyApproval = (
  tx: Transaction,
  requestedBy: string,
  payloadHash: string,
  destination: string,
) =>
  lockXact(
    tx,
    `agentport.policy-approval:${JSON.stringify([requestedBy, payloadHash, destination])}`,
  );

const memoryTargetLockKey = (
  target: { kind: 'personal' } | { kind: 'agent_memory' | 'agent_rule'; agentId: string },
  userId: string,
) => (target.kind === 'personal' ? `user:${userId}` : `agent:${target.agentId}`);

export async function lockRunResources(tx: Transaction, agentId: string, subAgentIds?: string[]) {
  await lockAgentBindings(tx);
  const children = await tx
    .select({ id: s.agents.id })
    .from(s.agents)
    .where(
      and(
        subAgentIds === undefined
          ? eq(s.agents.parentId, agentId)
          : inArray(s.agents.id, subAgentIds),
        eq(s.agents.enabled, true),
      ),
    )
    .orderBy(asc(s.agents.id));
  for (const id of [...new Set([agentId, ...children.map((r) => r.id)])].sort())
    await lockXact(tx, `agent:${id}`);
}

const serviceError = (message: string, cause?: unknown) =>
  new AppError('SERVICE_UNAVAILABLE', message, { cause, retryable: true });

async function withAdvisoryLock<T>(
  databaseClient: DatabaseClient,
  key: string,
  fn: (db: Database) => Promise<T>,
  holdTimeoutOrOptions?:
    | number
    | {
        holdTimeoutMs?: number | undefined;
        timeoutMessage?: string | undefined;
        controlTimeoutMs?: number | undefined;
      },
): Promise<T> {
  const options =
    typeof holdTimeoutOrOptions === 'number'
      ? { holdTimeoutMs: holdTimeoutOrOptions }
      : (holdTimeoutOrOptions ?? {});
  const timeoutMessage = options.timeoutMessage ?? '删除操作超过持锁时间上限，操作未完成';
  const controlTimeoutMs = options.controlTimeoutMs ?? CONTROL_QUERY_TIMEOUT_MS;
  const controlTimeout = options.controlTimeoutMs === undefined ? '5s' : `${controlTimeoutMs}ms`;
  const client = await databaseClient.reserve().catch((err: unknown) => {
    throw serviceError('无法取得数据库锁，操作未执行', err);
  });

  let released = false;
  let closing: Promise<void> | undefined;
  let broken: Error | undefined;
  let statementTimeout: string | undefined;
  let lockTimeout: string | undefined;
  let lockHeld = false;
  let callbackStarted = false;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let holdDeadline: Promise<never> | undefined;

  const releaseOnce = (destroy: boolean) => {
    if (released) return;
    released = true;
    if (destroy) {
      closing = client.close({ timeout: 0 });
      void closing.catch(() => undefined);
    } else {
      client.release();
    }
  };

  const destroyControl = (message: string, cause?: unknown) => {
    broken ??= cause instanceof Error ? cause : new Error(String(cause));
    releaseOnce(true);
    return serviceError(message, cause);
  };

  const control = <R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: string[],
  ): Promise<R[]> => {
    if (released) return Promise.reject(serviceError('数据库连接已销毁，操作未执行'));
    return new Promise<R[]>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            destroyControl(
              `数据库锁控制查询超过客户端 ${controlTimeout} 截止，连接已销毁`,
              new Error('control query client deadline exceeded'),
            ),
          ),
        controlTimeoutMs,
      );
      timer.unref?.();
      client.unsafe<R[]>(text, values).then(
        (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        (err) => {
          clearTimeout(timer);
          reject(destroyControl('数据库锁控制查询失败，连接已销毁', err));
        },
      );
    });
  };

  const readSetting = async (name: string) =>
    (await control<{ value: string }>('select current_setting($1) as value', [name]))[0]?.value ??
    '0';
  const setSetting = (name: string, value: string) =>
    control('select set_config($1, $2, false)', [name, value]);

  if (options.holdTimeoutMs !== undefined) {
    holdDeadline = new Promise<never>((_, reject) => {
      holdTimer = setTimeout(
        () => reject(destroyControl(timeoutMessage, new Error('hold deadline exceeded'))),
        options.holdTimeoutMs,
      );
      holdTimer.unref?.();
    });
  }
  const bounded = <V>(promise: Promise<V>) =>
    holdDeadline === undefined ? promise : Promise.race([promise, holdDeadline]);

  let result: T | undefined;
  let primaryError: unknown;
  let cleanupError: unknown;

  try {
    statementTimeout = await readSetting('statement_timeout');
    lockTimeout = await readSetting('lock_timeout');
    await setSetting('statement_timeout', controlTimeout);
    await setSetting('lock_timeout', controlTimeout);
    await control('select pg_advisory_lock(hashtext($1))', [key]);
    lockHeld = true;
    await bounded(setSetting('statement_timeout', statementTimeout));
    if (broken !== undefined) throw serviceError('数据库连接在取锁后断开，操作未执行', broken);

    callbackStarted = true;
    const callback = Promise.resolve(fn(drizzle(client, { schema: s.schema })));
    void callback.catch(() => undefined);
    result = await bounded(callback);
    if (broken !== undefined) throw serviceError('数据库连接在操作期间断开，操作未完成', broken);
  } catch (err) {
    primaryError =
      !callbackStarted && !(err instanceof AppError)
        ? serviceError('无法取得数据库锁，操作未执行', err)
        : err;
  }

  if (!released) {
    try {
      if (broken !== undefined) throw serviceError('数据库连接已失效，取消解锁并销毁连接', broken);
      if (!lockHeld) throw serviceError('无法取得数据库锁，操作未执行');
      await bounded(setSetting('statement_timeout', controlTimeout));
      const unlock = await bounded(
        control<{ unlocked: boolean }>('select pg_advisory_unlock(hashtext($1)) as unlocked', [
          key,
        ]),
      );
      if (unlock[0]?.unlocked !== true) throw serviceError('数据库会话锁未按预期释放');
      await bounded(setSetting('statement_timeout', statementTimeout ?? '0'));
      await bounded(setSetting('lock_timeout', lockTimeout ?? '0'));
      if (broken !== undefined)
        throw serviceError('数据库连接在解锁后失效，操作结果按服务失败处理', broken);
    } catch (err) {
      cleanupError = err;
    }
  }

  if (holdTimer !== undefined) clearTimeout(holdTimer);
  releaseOnce(cleanupError !== undefined);
  if (closing !== undefined) {
    try {
      await closing;
    } catch (err) {
      cleanupError ??= err;
    }
  }

  if (primaryError !== undefined) {
    const thrown =
      broken !== undefined && !(primaryError instanceof AppError)
        ? serviceError('数据库连接在操作期间断开，操作未完成', primaryError)
        : primaryError;
    if (cleanupError !== undefined && thrown instanceof Error) {
      Object.defineProperty(thrown, 'cleanupError', {
        value: cleanupError,
        enumerable: false,
        configurable: true,
      });
    }
    throw thrown;
  }
  if (cleanupError !== undefined) {
    throw cleanupError instanceof AppError
      ? cleanupError
      : serviceError('数据库连接清理失败，操作可能未完成', cleanupError);
  }
  return result as T;
}

export const locks = {
  AGENT_BINDINGS_LOCK_KEY,
  lockAgentBindings,
  lockAuditChain,
  lockBootstrap,
  lockDefaultRuntimeEnvironment,
  lockKnowledgeSyncSource,
  lockPolicyApproval,
  memoryTargetLockKey,
  lockRunResources,
  withAdvisoryLock,
};

const ACTIVE_STATUSES = sql.join(
  ACTIVE_RUN_STATUSES.map((st) => sql`${st}`),
  sql`, `,
);
const TERMINAL_STATUSES = sql.join(
  TERMINAL_RUN_STATUSES.map((st) => sql`${st}`),
  sql`, `,
);
const hasAttachmentsSql = sql`coalesce(case when jsonb_typeof(${s.messages.content}->'attachments') = 'array' then jsonb_array_length(${s.messages.content}->'attachments') else 0 end, 0) > 0`;

function positive(value: number, name: string) {
  if (!Number.isInteger(value) || value < 1)
    fail('INVALID_INPUT', `${name} must be a positive integer, got ${value}`);
  return value;
}

export const maintenance = {
  async pruneAgentVersions(db: Database, keepPerAgent: number) {
    const keep = positive(keepPerAgent, 'keepPerAgent');
    const subAgentRef = sql`jsonb_build_array(jsonb_build_object('id', ${s.agentVersions.agentId}, 'publishedVersion', ${s.agentVersions.version}))`;
    const result = await db.execute(sql`
      delete from ${s.agentVersions}
      where ${s.agentVersions.id} in (
        select id from (
          select ${s.agentVersions.id} as id, row_number() over (partition by ${s.agentVersions.agentId} order by ${s.agentVersions.version} desc) as rn
          from ${s.agentVersions}
        ) ranked where rn > ${keep}
      )
        and not exists (select 1 from agents a where a.id = ${s.agentVersions.agentId} and a.published_version = ${s.agentVersions.version})
        and not exists (select 1 from ${s.agentRuns} r where r.agent_id = ${s.agentVersions.agentId} and r.agent_version = ${s.agentVersions.version} and r.status in (${ACTIVE_STATUSES}))
        and not exists (select 1 from ${s.agentVersions} parent join ${s.agents} a on a.id = parent.agent_id and a.published_version = parent.version where parent.definition->'resources'->'subAgents' @> ${subAgentRef})
        and not exists (select 1 from ${s.agentRuns} r where r.status in (${ACTIVE_STATUSES}) and r.definition_snapshot->'resources'->'subAgents' @> ${subAgentRef})
        and not exists (select 1 from ${s.agentRuns} r join ${s.agentVersions} parent on parent.agent_id = r.agent_id and parent.version = r.agent_version where r.status in (${ACTIVE_STATUSES}) and parent.definition->'resources'->'subAgents' @> ${subAgentRef})
        and not exists (select 1 from ${s.evalRuns} e where e.status = 'running' and e.definition_snapshot->'resources'->'subAgents' @> ${subAgentRef})
    `);
    return (result as typeof result & { count: number }).count;
  },

  async pruneRuns(
    db: Database,
    olderThanDays: number,
    options: { retainedMessageIds?: string[] } = {},
  ) {
    const days = positive(olderThanDays, 'olderThanDays');
    const retained = options.retainedMessageIds ?? [];
    const retainedMessages = sql`${s.messages.id} = any(${sql.param(db.$client.array(retained, 'TEXT'))}::text[])`;
    const result = await db.execute(sql`
      with doomed as (
        select ${s.agentRuns.id} as id from ${s.agentRuns}
        where ${s.agentRuns.status} in (${TERMINAL_STATUSES})
          and (${s.agentRuns.startedAt} is null or ${s.agentRuns.startedAt} < date_trunc('month', now(), 'UTC') or (${s.agentRuns.providerId} is null and ${s.agentRuns.servedProviderId} is null))
          and coalesce(${s.agentRuns.endedAt}, ${s.agentRuns.startedAt}) < now() - make_interval(days => ${days})
      ),
      detached as (
        update ${s.messages} set run_id = null
        where ${s.messages.runId} in (select id from doomed)
          and (${retainedMessages} or (${s.messages.role} = 'user' and jsonb_typeof(${s.messages.content}->'attachments') = 'array' and jsonb_array_length(${s.messages.content}->'attachments') > 0))
        returning 1
      ),
      deleted as (
        -- 数据修改 CTE 共享同一快照：detached 的更新对这里不可见，必须用同一保留条件排除。
        delete from ${s.messages}
        where ${s.messages.runId} in (select id from doomed) and not ${retainedMessages} and not (${s.messages.role} = 'user' and ${hasAttachmentsSql})
        returning 1
      ),
      pruned as (delete from ${s.agentRuns} where ${s.agentRuns.id} in (select id from doomed) returning 1)
      select (select count(*)::int from deleted) as messages, (select count(*)::int from pruned) as runs
    `);
    const row = result[0];
    return { runs: Number(row?.runs ?? 0), messages: Number(row?.messages ?? 0) };
  },

  async pruneOrphanMessages(
    db: Database,
    olderThanDays: number,
    options: { retainedMessageIds?: string[] } = {},
  ) {
    const days = positive(olderThanDays, 'olderThanDays');
    const retained = options.retainedMessageIds ?? [];
    const result = await db.execute(sql`
      delete from ${s.messages}
      where ${s.messages.runId} is null
        and ${s.messages.createdAt} < now() - make_interval(days => ${days})
        and not (${s.messages.id} = any(${sql.param(db.$client.array(retained, 'TEXT'))}::text[]))
        and not ${hasAttachmentsSql}
        and not exists (select 1 from conversations c where c.id = ${s.messages.conversationId} and c.branch_of_message_id is not null)
    `);
    return (result as typeof result & { count: number }).count;
  },

  pruneChannelMessages(db: Database, olderThanDays: number) {
    const days = positive(olderThanDays, 'olderThanDays');
    return db
      .delete(s.channelMessages)
      .where(sql`${s.channelMessages.createdAt} < now() - make_interval(days => ${days})`)
      .returning({ id: s.channelMessages.id, channelId: s.channelMessages.channelId });
  },
};
