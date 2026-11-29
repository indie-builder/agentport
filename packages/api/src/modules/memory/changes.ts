import { fail, writePersonalMemoryProjection } from '@agentport/core';
import { type CursorPage, type Database, type DbHandle, newId, repo, schema } from '@agentport/db';
import {
  DEFAULT_MEMORY_POLICY,
  INDEX_FILE_NAME,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_FILE_TOO_LARGE_MESSAGE,
  MEMORY_ROLLBACK_STALE_MESSAGE,
  type MemoryChange,
  type MemoryContentSnapshot,
  type MemoryReviewTarget,
  memoryReviewAfter,
  PERSONAL_MEMORY_MAX_BYTES,
  PERSONAL_MEMORY_MAX_CHARS,
  PERSONAL_MEMORY_STALE_MESSAGE,
  type PersonalMemory,
  validateMemoryContent,
} from '@agentport/shared';
import type { SQL } from 'bun';
import { and, eq } from 'drizzle-orm';
import { mapCursorPage } from '../../http/route-helpers.js';
import {
  type AgentMemoryTarget,
  assertNoPendingReviewWrite,
  commitWithMemoryJournal,
  discardReviewWriteJournal,
  fileContent,
  type MemoryJournalEntry,
  type MemoryWriteLogger,
  recordMemoryChange,
  requireAgentSlug,
  resolveJournalsForWrite,
} from './journal.js';
import { listMemoryFiles, readMemoryFile } from './memory-files.js';

export { assertNoPendingReviewWrite, discardReviewWriteJournal, requireAgentSlug };

const STALE_AFTER_REVIEW_MESSAGE = '目标内容在审核后已被修改，请重新生成';
const PERSONAL_MEMORY_LIMIT_MESSAGE = `个人偏好最多 ${PERSONAL_MEMORY_MAX_CHARS} 个字符，请精简后保存`;

export interface MemoryTargetState {
  content: string | null;
  globs: string | null;
  index: MemoryContentSnapshot['index'];
  revision?: number;
}

export type WriteMemoryTargetInput = {
  workspacesDir: string;
  businessId: string;
  target: MemoryReviewTarget;
  before?: MemoryContentSnapshot;
  sourceReviewRunId?: string | null;
  reversesChangeId?: string | null;
  logger?: MemoryWriteLogger;
} & (
  | { after: MemoryContentSnapshot; manualContent?: never }
  | { after?: never; manualContent: string | null }
);

type TargetOf<K extends MemoryReviewTarget['kind']> = Extract<MemoryReviewTarget, { kind: K }>;
type TargetAdapter<K extends MemoryReviewTarget['kind'] = MemoryReviewTarget['kind']> = {
  read(
    db: Database,
    workspacesDir: string,
    target: TargetOf<K>,
    businessId: string,
  ): Promise<MemoryTargetState>;
  write(
    db: Database,
    input: WriteMemoryTargetInput,
    target: TargetOf<K>,
  ): Promise<repo.memoryChanges.MemoryChangeRow | null>;
};

const sameIndex = (a: MemoryContentSnapshot['index'], b: MemoryContentSnapshot['index']) =>
  !a || !b ? !a && !b : a.content === b.content;

const sameMemorySnapshot = (a: MemoryContentSnapshot, b: MemoryContentSnapshot) =>
  a.content === b.content && (a.globs ?? '') === (b.globs ?? '') && sameIndex(a.index, b.index);

export async function readPersonalMemory(
  db: Database,
  businessId: string,
): Promise<PersonalMemory> {
  const row = await repo.userPreferences.get(db, businessId);
  return row === null
    ? { content: '', revision: 0, updatedAt: null }
    : { content: row.content, revision: row.revision, updatedAt: row.updatedAt.toISOString() };
}

async function writePersonalMemoryLocked(input: {
  db: Database;
  workspacesDir: string;
  businessId: string;
  content: string;
  expectedRevision: number;
  expectedContent?: string;
  sourceReviewRunId?: string;
  reversesChangeId?: string;
  logger?: MemoryWriteLogger;
}): Promise<(PersonalMemory & { changeId: string }) | null> {
  if (
    [...input.content].length > PERSONAL_MEMORY_MAX_CHARS ||
    Buffer.byteLength(input.content, 'utf8') > PERSONAL_MEMORY_MAX_BYTES
  ) {
    fail('PAYLOAD_TOO_LARGE', PERSONAL_MEMORY_LIMIT_MESSAGE);
  }
  const before = await repo.userPreferences.get(input.db, input.businessId);
  if (input.expectedContent !== undefined && (before?.content ?? '') !== input.expectedContent) {
    fail('CONFLICT', '目标内容在审核后已被修改，请刷新后重试');
  }
  const saved = await input.db.transaction(async (tx) => {
    const row = await repo.userPreferences.upsertWithRevision(
      tx,
      input.businessId,
      input.content,
      input.expectedRevision,
    );
    if (row === null) return null;
    const change = await recordMemoryChange(tx, {
      businessId: input.businessId,
      target: { kind: 'personal' },
      before: { content: before?.content ?? '', globs: null, index: null },
      after: { content: input.content, globs: null, index: null },
      sourceReviewRunId: input.sourceReviewRunId ?? null,
      reversesChangeId: input.reversesChangeId ?? null,
    });
    return {
      content: row.content,
      revision: row.revision,
      updatedAt: row.updatedAt,
      changeId: change.id,
    };
  });
  if (saved === null) return null;
  try {
    await writePersonalMemoryProjection(input.workspacesDir, input.businessId, input.content);
  } catch (error) {
    input.logger?.warn(
      { err: error },
      'personal memory projection failed; database content will be projected before the next run',
    );
  }
  return {
    content: saved.content,
    revision: saved.revision,
    updatedAt: saved.updatedAt.toISOString(),
    changeId: saved.changeId,
  };
}

export function writePersonalMemory(input: {
  db: Database;
  client: SQL;
  workspacesDir: string;
  businessId: string;
  content: string;
  expectedRevision: number;
  logger?: MemoryWriteLogger;
}) {
  return repo.locks.withAdvisoryLock(
    input.client,
    repo.locks.memoryTargetLockKey({ kind: 'personal' }, input.businessId),
    () => writePersonalMemoryLocked(input),
  );
}

export async function listPersonalMemoryVersions(
  db: Database,
  businessId: string,
  options: { cursor?: string; limit: number },
): Promise<CursorPage<MemoryChange>> {
  return mapCursorPage(
    await repo.memoryChanges.listPersonalByUser(db, businessId, options),
    repo.memoryChanges.toMemoryChange,
  );
}

export async function countMemoryTopics(workspacesDir: string, slug: string): Promise<number> {
  return (await listMemoryFiles(workspacesDir, slug)).files.filter(
    (f) => f.name !== INDEX_FILE_NAME,
  ).length;
}

async function recordManualSameContent(
  db: Database,
  businessId: string,
  target: AgentMemoryTarget,
  current: MemoryContentSnapshot,
): Promise<repo.memoryChanges.MemoryChangeRow | null> {
  const [latest] = await repo.memoryChanges.listFiltered(db, {
    agentId: target.agentId,
    kind: 'agent_memory',
    name: target.name,
    includeIndexChanges: target.name === INDEX_FILE_NAME,
    limit: 1,
  });
  const latestTarget = latest?.target;
  const latestIndexContent =
    latestTarget?.kind === 'agent_memory' && latestTarget.name === INDEX_FILE_NAME
      ? (latest?.after.content ?? null)
      : (latest?.after.index?.content ?? null);
  const same =
    latest !== undefined &&
    (target.name === INDEX_FILE_NAME
      ? latestIndexContent === current.content
      : sameMemorySnapshot(latest.after, current));
  if (same) return null;
  return repo.memoryChanges.insert(db, {
    businessId,
    agentId: target.agentId,
    target,
    before: current,
    after: current,
  });
}

function changedFiles(
  target: AgentMemoryTarget,
  before: MemoryContentSnapshot,
  after: MemoryContentSnapshot,
): string[] {
  const names: string[] = [];
  if ((before.content ?? null) !== (after.content ?? null)) names.push(target.name);
  if (target.name !== INDEX_FILE_NAME && !sameIndex(before.index, after.index))
    names.push(INDEX_FILE_NAME);
  return names;
}

function assertCandidateLimits(
  target: AgentMemoryTarget,
  after: MemoryContentSnapshot,
  changed: string[],
): void {
  if (after.content !== null && Buffer.byteLength(after.content, 'utf8') > MEMORY_FILE_MAX_BYTES) {
    fail('PAYLOAD_TOO_LARGE', MEMORY_FILE_TOO_LARGE_MESSAGE);
  }
  for (const [check, content] of [
    [target.name === INDEX_FILE_NAME, after.content],
    [changed.includes(INDEX_FILE_NAME), after.index?.content ?? null],
  ] as const) {
    if (!check || content === null) continue;
    const problem = validateMemoryContent(INDEX_FILE_NAME, content);
    if (problem) fail('INVALID_INPUT', problem);
  }
}

async function assertNoActiveRun(db: Database, agentId: string): Promise<void> {
  const [target] = await db
    .select({ enabled: schema.agents.enabled, parentId: schema.agents.parentId })
    .from(schema.agents)
    .where(eq(schema.agents.id, agentId))
    .limit(1);
  const occupied =
    target?.enabled && target.parentId !== null ? [agentId, target.parentId] : [agentId];
  if (await repo.agents.hasActiveRunUsingAgents(db, occupied)) {
    fail('CONFLICT', '该专家或其发起中的父专家仍有运行未结束，请等待完成或取消后再修改记忆');
  }
}

const insertChange = (
  db: DbHandle,
  input: WriteMemoryTargetInput,
  agentId: string | null,
  before: MemoryContentSnapshot,
  after: MemoryContentSnapshot,
  changeId?: string,
) =>
  recordMemoryChange(db, {
    ...(changeId === undefined ? {} : { id: changeId }),
    businessId: input.businessId,
    agentId,
    target: input.target,
    before,
    after,
    sourceReviewRunId: input.sourceReviewRunId ?? null,
    reversesChangeId: input.reversesChangeId ?? null,
  });

const operationOf = (input: WriteMemoryTargetInput): MemoryJournalEntry['operation'] =>
  input.sourceReviewRunId ? 'review' : input.reversesChangeId ? 'rollback' : 'manual';

async function prepareAgentWrite(
  db: Database,
  input: WriteMemoryTargetInput,
  target: TargetOf<'agent_memory' | 'agent_rule'>,
) {
  await assertNoActiveRun(db, target.agentId);
  const slug = await requireAgentSlug(db, target.agentId);
  const recovered = await resolveJournalsForWrite(
    db,
    input.workspacesDir,
    slug,
    operationOf(input),
    input.sourceReviewRunId ?? input.reversesChangeId ?? undefined,
    input.logger,
  );
  if (recovered) return { recovered };
  const current = memorySnapshot(
    await readMemoryTarget(db, input.workspacesDir, target, input.businessId),
    target,
  );
  const after: MemoryContentSnapshot =
    input.manualContent === undefined
      ? input.after
      : input.manualContent === null
        ? { content: null, globs: null, index: current.index }
        : memoryReviewAfter(target, current, input.manualContent);
  return { slug, current, after };
}

const TARGET_ADAPTERS: { [K in MemoryReviewTarget['kind']]: TargetAdapter<K> } = {
  personal: {
    async read(db, _workspacesDir, _target, businessId) {
      const memory = await readPersonalMemory(db, businessId);
      return { content: memory.content, globs: null, index: null, revision: memory.revision };
    },
    async write(db, input) {
      if (input.manualContent !== undefined) fail('INVALID_INPUT', '个人记忆不支持手工正文意图');
      if (input.after.content === null) fail('INVALID_INPUT', '个人记忆不能写入空内容');
      const current = await readPersonalMemory(db, input.businessId);
      const saved = await writePersonalMemoryLocked({
        db,
        workspacesDir: input.workspacesDir,
        businessId: input.businessId,
        content: input.after.content,
        expectedRevision: current.revision,
        ...(input.before === undefined ? {} : { expectedContent: input.before.content ?? '' }),
        ...(input.sourceReviewRunId ? { sourceReviewRunId: input.sourceReviewRunId } : {}),
        ...(input.reversesChangeId ? { reversesChangeId: input.reversesChangeId } : {}),
        ...(input.logger ? { logger: input.logger } : {}),
      });
      if (saved === null) fail('CONFLICT', PERSONAL_MEMORY_STALE_MESSAGE);
      const change = await repo.memoryChanges.find(db, saved.changeId);
      if (!change) throw new Error('personal memory change disappeared after save');
      return change;
    },
  },
  agent_memory: {
    async read(db, workspacesDir, target) {
      const slug = await requireAgentSlug(db, target.agentId);
      const file = await readMemoryFile(workspacesDir, slug, target.name);
      const index =
        target.name === INDEX_FILE_NAME
          ? null
          : {
              content:
                (await readMemoryFile(workspacesDir, slug, INDEX_FILE_NAME))?.content ?? null,
            };
      return { content: file?.content ?? null, globs: null, index };
    },
    async write(db, input, target) {
      const prep = await prepareAgentWrite(db, input, target);
      if (prep.recovered) return prep.recovered;
      const { slug, current, after } = prep;
      const changed = changedFiles(target, input.before ?? current, after);
      if (target.name !== INDEX_FILE_NAME && current.content === null && after.content !== null) {
        await assertTopicCapacity(db, input.workspacesDir, slug, target.agentId);
      }
      if (input.manualContent !== undefined) {
        assertCandidateLimits(target, after, input.manualContent === null ? [] : [INDEX_FILE_NAME]);
      }
      if (input.before !== undefined) {
        if (input.reversesChangeId !== undefined) {
          for (const name of changed) {
            if (fileContent(target, input.before, name) !== fileContent(target, current, name)) {
              fail('CONFLICT', MEMORY_ROLLBACK_STALE_MESSAGE);
            }
          }
        } else if (!sameMemorySnapshot(current, input.before)) {
          fail('CONFLICT_STALE', STALE_AFTER_REVIEW_MESSAGE);
        }
      }
      if (changed.length === 0) {
        if (input.before === undefined)
          return recordManualSameContent(db, input.businessId, target, current);
        if (input.sourceReviewRunId) fail('CONFLICT', '该提案不需要改动记忆文件');
        const before = input.before;
        return db.transaction((tx) => insertChange(tx, input, target.agentId, before, after));
      }
      assertCandidateLimits(target, after, changed);
      const operation = operationOf(input);
      const operationId =
        input.sourceReviewRunId ?? input.reversesChangeId ?? newId('memoryChange');
      const ordered = [...new Set([target.name, INDEX_FILE_NAME])].filter((name) =>
        changed.includes(name),
      );
      return commitWithMemoryJournal({
        workspacesDir: input.workspacesDir,
        slug,
        operation,
        operationId,
        businessId: input.businessId,
        target,
        ordered,
        after,
        ...(input.logger ? { logger: input.logger } : {}),
        commit: () =>
          db.transaction((tx) =>
            insertChange(
              tx,
              input,
              target.agentId,
              input.before ?? current,
              after,
              operation === 'manual' ? operationId : undefined,
            ),
          ),
      });
    },
  },
  agent_rule: {
    async read(db, _workspacesDir, target) {
      await requireAgentSlug(db, target.agentId);
      const [rule] = await db
        .select({ content: schema.agentRules.content, globs: schema.agentRules.globs })
        .from(schema.agentRules)
        .where(
          and(
            eq(schema.agentRules.agentId, target.agentId),
            eq(schema.agentRules.slug, target.slug),
          ),
        )
        .limit(1);
      return { content: rule?.content ?? null, globs: rule?.globs ?? '', index: null };
    },
    async write(db, input, target) {
      const prep = await prepareAgentWrite(db, input, target);
      if (prep.recovered) return prep.recovered;
      const { current, after } = prep;
      if (input.before !== undefined && !sameMemorySnapshot(current, input.before)) {
        fail('CONFLICT_STALE', STALE_AFTER_REVIEW_MESSAGE);
      }
      if (sameMemorySnapshot(current, after)) {
        if (input.before === undefined) return null;
        const before = input.before;
        return db.transaction((tx) => insertChange(tx, input, target.agentId, before, after));
      }
      return repo.agentVersions.retryOnVersionConflict(() =>
        db.transaction(async (tx) => {
          if (after.content === null) await repo.rules.deleteRule(tx, target.agentId, target.slug);
          else {
            await repo.rules.upsertRule(tx, target.agentId, {
              slug: target.slug,
              content: after.content,
              globs: after.globs ?? '',
            });
          }
          await repo.agentDefinitions.recordDraftVersionTx(tx, target.agentId, null);
          return insertChange(tx, input, target.agentId, current, after);
        }),
      );
    },
  },
};

export const readMemoryTarget = (
  db: Database,
  workspacesDir: string,
  target: MemoryReviewTarget,
  businessId: string,
): Promise<MemoryTargetState> =>
  TARGET_ADAPTERS[target.kind].read(db, workspacesDir, target as never, businessId);

export const memorySnapshot = (
  state: MemoryTargetState,
  target: MemoryReviewTarget,
): MemoryContentSnapshot => ({
  content: state.content,
  globs: target.kind === 'agent_rule' ? state.globs : null,
  index: state.index,
});

export const withMemoryTargetLock = <T>(
  client: SQL,
  target: MemoryReviewTarget,
  businessId: string,
  fn: () => Promise<T>,
): Promise<T> =>
  repo.locks.withAdvisoryLock(client, repo.locks.memoryTargetLockKey(target, businessId), fn);

export async function assertTopicCapacity(
  db: Database,
  workspacesDir: string,
  slug: string,
  agentId: string,
): Promise<void> {
  const policy = (await repo.agents.getAgentMemoryPolicy(db, agentId)) ?? DEFAULT_MEMORY_POLICY;
  const topics = await countMemoryTopics(workspacesDir, slug);
  if (topics >= policy.topicLimit) {
    fail('CONFLICT', `主题数量已达上限 ${policy.topicLimit}，请先合并或删除现有主题`);
  }
}

export const writeMemoryTargetLocked = (
  db: Database,
  input: WriteMemoryTargetInput,
): Promise<repo.memoryChanges.MemoryChangeRow | null> =>
  TARGET_ADAPTERS[input.target.kind].write(db, input, input.target as never);

export const writeMemoryTarget = (
  db: Database,
  input: WriteMemoryTargetInput & { client: SQL },
): Promise<repo.memoryChanges.MemoryChangeRow | null> =>
  withMemoryTargetLock(input.client, input.target, input.businessId, () =>
    writeMemoryTargetLocked(db, input),
  );
