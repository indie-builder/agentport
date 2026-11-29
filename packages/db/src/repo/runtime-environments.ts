import { AppError } from '@agentport/core';
import {
  ACTIVE_RUN_STATUSES,
  DEFAULT_RUNTIME_DOCKERFILE,
  DEFAULT_RUNTIME_ENVIRONMENT_NAME,
  type ResolvedRuntimeEnvironment,
  type ResourceAccessFilter,
  RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT,
  type RuntimeEnvironment,
  type RuntimeEnvironmentInput,
  type RuntimeEnvironmentPatch,
  type RuntimeEnvironmentVersion,
  type RuntimeEnvironmentVersionSummary,
} from '@agentport/shared';
import { and, asc, desc, eq, inArray, isNotNull, ne, notExists, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import { agents, runtimeEnvironments, runtimeEnvironmentVersions } from '../schema.js';
import { resourceScopeWhere } from './access.js';
import { existsWhere, firstOrNull, firstOrThrow, getById, getOneWhere, insertOne } from './crud.js';
import { lockDefaultRuntimeEnvironment } from './locks.js';
import { type CursorPage, keysetQueryPage } from './pagination.js';
import { isPgCode } from './pg-errors.js';
import { definedPatch } from './query-helpers.js';
import {
  appendBuildLog,
  claimQueuedBuild,
  publishOnlineVersion,
  publishOnlineVersionIfMatches,
  transitionBuildStatus,
} from './versioned-build.js';

export type RuntimeEnvironmentRow = typeof runtimeEnvironments.$inferSelect;
export type RuntimeEnvironmentVersionRow = typeof runtimeEnvironmentVersions.$inferSelect;

export function toRuntimeEnvironment(row: RuntimeEnvironmentRow): RuntimeEnvironment {
  return {
    id: row.id,
    name: row.name,
    dockerfile: row.dockerfile,
    isDefault: row.isDefault,
    onlineVersionId: row.onlineVersionId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toRuntimeEnvironmentVersion(row: RuntimeEnvironmentVersionRow): RuntimeEnvironmentVersion {
  return {
    id: row.id,
    environmentId: row.environmentId,
    dockerfile: row.dockerfile,
    baseImageId: row.baseImageId,
    status: row.status,
    imageTag: row.imageTag,
    imageId: row.imageId,
    buildLog: row.buildLog,
    logTruncated: row.logTruncated,
    error: row.error,
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function toRuntimeEnvironmentVersionSummary(
  row: RuntimeEnvironmentVersionRow,
): RuntimeEnvironmentVersionSummary {
  const {
    dockerfile: _dockerfile,
    buildLog: _buildLog,
    ...summary
  } = toRuntimeEnvironmentVersion(row);
  return summary;
}

function mapEnv(row: RuntimeEnvironmentRow | null): RuntimeEnvironment | null {
  return row === null ? null : toRuntimeEnvironment(row);
}

function mapVersion(row: RuntimeEnvironmentVersionRow | null): RuntimeEnvironmentVersion | null {
  return row === null ? null : toRuntimeEnvironmentVersion(row);
}

function rethrowNameConflict(err: unknown): never {
  if (isPgCode(err, '23505')) {
    throw new AppError('CONFLICT', '运行环境名称已被占用，请换一个');
  }
  throw err;
}

export async function listRuntimeEnvironmentPage(
  db: Database,
  options: {
    access?: ResourceAccessFilter | undefined;
    cursor?: string | undefined;
    limit: number;
  },
): Promise<CursorPage<RuntimeEnvironment> | null> {
  const page = await keysetQueryPage(db, {
    table: runtimeEnvironments,
    cursor: options.cursor,
    limit: options.limit,
    direction: 'asc',
    sortKeys: [
      { expr: runtimeEnvironments.isDefault, direction: 'desc' },
      { expr: runtimeEnvironments.createdAt, direction: 'asc' },
    ],
    where: [
      options.access === undefined
        ? undefined
        : resourceScopeWhere(
            options.access,
            runtimeEnvironments.id,
            runtimeEnvironments.ownerBusinessId,
          ),
    ],
  });
  return page === null
    ? null
    : { items: page.items.map(toRuntimeEnvironment), nextCursor: page.nextCursor };
}

export function getRuntimeEnvironmentRow(
  db: DbHandle,
  id: string,
): Promise<RuntimeEnvironmentRow | null> {
  return getById(db, runtimeEnvironments, id);
}

export async function getRuntimeEnvironment(
  db: Database,
  id: string,
): Promise<RuntimeEnvironment | null> {
  return mapEnv(await getRuntimeEnvironmentRow(db, id));
}

export async function getRuntimeEnvironmentByName(
  db: Database,
  name: string,
): Promise<RuntimeEnvironment | null> {
  return mapEnv(await getOneWhere(db, runtimeEnvironments, eq(runtimeEnvironments.name, name)));
}

export async function getDefaultRuntimeEnvironment(
  db: Database,
): Promise<RuntimeEnvironment | null> {
  return mapEnv(
    await getOneWhere(db, runtimeEnvironments, eq(runtimeEnvironments.isDefault, true)),
  );
}

export async function createRuntimeEnvironment(
  db: Database,
  input: RuntimeEnvironmentInput,
  ownerBusinessId: string,
): Promise<RuntimeEnvironment> {
  try {
    const rows = await db
      .insert(runtimeEnvironments)
      .values({
        id: newId('runtimeEnvironment'),
        name: input.name,
        dockerfile: input.dockerfile,
        ownerBusinessId,
      })
      .returning();
    return toRuntimeEnvironment(insertOne(rows, 'runtime environment'));
  } catch (err) {
    rethrowNameConflict(err);
  }
}

export async function updateRuntimeEnvironment(
  db: Database,
  id: string,
  patch: RuntimeEnvironmentPatch,
): Promise<RuntimeEnvironment | null> {
  try {
    const rows = await db
      .update(runtimeEnvironments)
      .set({ ...definedPatch(patch), updatedAt: new Date() })
      .where(eq(runtimeEnvironments.id, id))
      .returning();
    return mapEnv(firstOrNull(rows));
  } catch (err) {
    rethrowNameConflict(err);
  }
}

async function hasFixedEnvironmentReferences(db: DbHandle, id: string): Promise<boolean> {
  const result = await db.execute<{ blocked: boolean }>(sql`
    select exists (
      select 1
      from agents p
      join agent_versions v on v.agent_id = p.id and v.version = p.published_version
      where v.definition->'resources'->'runtimeEnvironment'->>'id' = ${id}
      union all
      select 1
      from agent_runs r
      left join agent_versions av
        on av.agent_id = r.agent_id and av.version = r.agent_version
      where r.status in (${sql.join(
        ACTIVE_RUN_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})
        and (
          r.runtime_environment_id = ${id}
          or coalesce(r.definition_snapshot, av.definition)->'resources'->'runtimeEnvironment'->>'id' = ${id}
        )
      union all
      select 1
      from eval_runs e
      where e.status = 'running'
        and e.definition_snapshot->'resources'->'runtimeEnvironment'->>'id' = ${id}
    ) as "blocked"
  `);
  return result[0]?.blocked === true;
}

export async function deleteRuntimeEnvironment(db: Database, id: string): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(runtimeEnvironments)
        .where(eq(runtimeEnvironments.id, id))
        .limit(1)
        .for('update');
      if (!row) return false;
      if (row.isDefault) {
        throw new AppError('CONFLICT', '默认运行环境不能删除');
      }
      if (await existsWhere(tx, agents, eq(agents.runtimeEnvironmentId, id))) {
        throw new AppError('CONFLICT', '运行环境仍被智能体绑定，请先解除绑定');
      }
      if (await hasFixedEnvironmentReferences(tx, id)) {
        throw new AppError(
          'CONFLICT',
          '运行环境仍被已发布定义或运行中的任务引用，请先切换并重新发布相关专家',
        );
      }
      if (
        await existsWhere(
          tx,
          runtimeEnvironmentVersions,
          and(
            eq(runtimeEnvironmentVersions.environmentId, id),
            inArray(runtimeEnvironmentVersions.status, ['queued', 'building']),
          ),
        )
      ) {
        throw new AppError('CONFLICT', '运行环境仍有排队或构建中的版本，请等待构建结束');
      }
      await tx
        .update(runtimeEnvironments)
        .set({ onlineVersionId: null })
        .where(eq(runtimeEnvironments.id, id));
      await tx
        .delete(runtimeEnvironmentVersions)
        .where(eq(runtimeEnvironmentVersions.environmentId, id));
      await tx.delete(runtimeEnvironments).where(eq(runtimeEnvironments.id, id));
      return true;
    });
  } catch (err) {
    if (isPgCode(err, '23503')) {
      throw new AppError('CONFLICT', '运行环境正被智能体绑定，请先解除绑定');
    }
    throw err;
  }
}

export async function ensureDefaultRuntimeEnvironment(
  db: Database,
  input: { imageTag: string; imageId: string },
): Promise<RuntimeEnvironment> {
  return db.transaction(async (tx) => {
    await lockDefaultRuntimeEnvironment(tx);
    const existing = await getOneWhere(
      tx,
      runtimeEnvironments,
      eq(runtimeEnvironments.isDefault, true),
    );
    if (existing) return toRuntimeEnvironment(existing);

    const environmentId = newId('runtimeEnvironment');
    const versionId = newId('runtimeEnvironmentVersion');
    const now = new Date();
    await tx.insert(runtimeEnvironments).values({
      id: environmentId,
      name: DEFAULT_RUNTIME_ENVIRONMENT_NAME,
      dockerfile: DEFAULT_RUNTIME_DOCKERFILE,
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(runtimeEnvironmentVersions).values({
      id: versionId,
      environmentId,
      dockerfile: DEFAULT_RUNTIME_DOCKERFILE,
      baseImageId: input.imageId,
      status: 'ready',
      imageTag: input.imageTag,
      imageId: input.imageId,
      buildLog: '',
      startedAt: now,
      finishedAt: now,
      createdAt: now,
    });
    const rows = await tx
      .update(runtimeEnvironments)
      .set({ onlineVersionId: versionId })
      .where(eq(runtimeEnvironments.id, environmentId))
      .returning();
    return toRuntimeEnvironment(firstOrThrow(rows, 'default runtime environment update'));
  });
}

export async function listRuntimeEnvironmentVersions(
  db: Database,
  environmentId: string,
): Promise<RuntimeEnvironmentVersionSummary[]> {
  const rows = await db
    .select()
    .from(runtimeEnvironmentVersions)
    .where(eq(runtimeEnvironmentVersions.environmentId, environmentId))
    .orderBy(desc(runtimeEnvironmentVersions.createdAt), desc(runtimeEnvironmentVersions.id));
  return rows.map(toRuntimeEnvironmentVersionSummary);
}

export async function getRuntimeEnvironmentVersion(
  db: Database,
  environmentId: string,
  versionId: string,
): Promise<RuntimeEnvironmentVersion | null> {
  return mapVersion(
    await getOneWhere(
      db,
      runtimeEnvironmentVersions,
      and(
        eq(runtimeEnvironmentVersions.id, versionId),
        eq(runtimeEnvironmentVersions.environmentId, environmentId),
      ),
    ),
  );
}

export interface PendingRuntimeEnvironmentBuild {
  id: string;
  status: 'queued' | 'building';
  createdAt: Date;
  startedAt: Date | null;
}

export async function listPendingRuntimeEnvironmentBuilds(
  db: Database,
): Promise<PendingRuntimeEnvironmentBuild[]> {
  const rows = await db
    .select({
      id: runtimeEnvironmentVersions.id,
      status: runtimeEnvironmentVersions.status,
      createdAt: runtimeEnvironmentVersions.createdAt,
      startedAt: runtimeEnvironmentVersions.startedAt,
    })
    .from(runtimeEnvironmentVersions)
    .where(inArray(runtimeEnvironmentVersions.status, ['queued', 'building']))
    .orderBy(asc(runtimeEnvironmentVersions.createdAt), asc(runtimeEnvironmentVersions.id));
  return rows.flatMap((row): PendingRuntimeEnvironmentBuild[] =>
    row.status === 'queued' || row.status === 'building'
      ? [{ id: row.id, status: row.status, createdAt: row.createdAt, startedAt: row.startedAt }]
      : [],
  );
}

export async function enqueueRuntimeEnvironmentBuild(
  db: Database,
  environmentId: string,
  baseImageId: string,
): Promise<RuntimeEnvironmentVersion | null> {
  return db.transaction(async (tx) => {
    const [environment] = await tx
      .select()
      .from(runtimeEnvironments)
      .where(eq(runtimeEnvironments.id, environmentId))
      .limit(1)
      .for('share');
    if (!environment) return null;
    const rows = await tx
      .insert(runtimeEnvironmentVersions)
      .values({
        id: newId('runtimeEnvironmentVersion'),
        environmentId,
        dockerfile: environment.dockerfile,
        baseImageId,
      })
      .returning();
    return mapVersion(firstOrNull(rows));
  });
}

export async function claimRuntimeEnvironmentBuild(
  db: Database,
  versionId: string,
): Promise<RuntimeEnvironmentVersion | null> {
  return mapVersion(
    await claimQueuedBuild(db, runtimeEnvironmentVersions, versionId, {
      status: 'building',
      startedAt: new Date(),
      finishedAt: null,
      error: null,
    }),
  );
}

export function appendRuntimeEnvironmentBuildLog(
  db: Database,
  versionId: string,
  chunk: string,
): Promise<void> {
  return appendBuildLog(db, {
    table: runtimeEnvironmentVersions,
    versionId,
    tailColumn: runtimeEnvironmentVersions.buildLog,
    truncatedColumn: runtimeEnvironmentVersions.logTruncated,
    chunk,
    limitBytes: RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT,
    set: ({ tail, truncated }) => ({ buildLog: tail, logTruncated: truncated }),
  });
}

export async function completeRuntimeEnvironmentBuild(
  db: Database,
  versionId: string,
  image: { imageTag: string; imageId: string; baseImageId: string },
): Promise<RuntimeEnvironmentVersion | null> {
  return mapVersion(
    await transitionBuildStatus(db, runtimeEnvironmentVersions, {
      versionId,
      fromStatus: 'building',
      set: {
        status: 'ready',
        imageTag: image.imageTag,
        imageId: image.imageId,
        baseImageId: image.baseImageId,
        error: null,
        finishedAt: new Date(),
      },
    }),
  );
}

export async function failRuntimeEnvironmentBuild(
  db: Database,
  versionId: string,
  error: string,
): Promise<RuntimeEnvironmentVersion | null> {
  return mapVersion(
    await transitionBuildStatus(db, runtimeEnvironmentVersions, {
      versionId,
      fromStatus: ['queued', 'building'],
      set: { status: 'failed', error, finishedAt: new Date() },
    }),
  );
}

export async function publishRuntimeEnvironmentVersion(
  db: Database,
  environmentId: string,
  versionId: string,
): Promise<RuntimeEnvironment | null> {
  return mapEnv(
    await publishOnlineVersion(db, {
      parentTable: runtimeEnvironments,
      versionTable: runtimeEnvironmentVersions,
      parentId: environmentId,
      versionId,
      versionParentColumn: runtimeEnvironmentVersions.environmentId,
      notFoundMessage: '该版本不属于当前运行环境',
    }),
  );
}

export async function resolveOnlineRuntimeEnvironment(
  db: Database,
  environmentId: string | null,
  versionId?: string | null,
): Promise<ResolvedRuntimeEnvironment | null> {
  if (versionId === null) return null;
  const [row] = await db
    .select({
      environmentId: runtimeEnvironments.id,
      environmentName: runtimeEnvironments.name,
      versionId: runtimeEnvironmentVersions.id,
      imageId: runtimeEnvironmentVersions.imageId,
    })
    .from(runtimeEnvironments)
    .innerJoin(
      runtimeEnvironmentVersions,
      and(
        versionId === undefined
          ? eq(runtimeEnvironmentVersions.id, runtimeEnvironments.onlineVersionId)
          : eq(runtimeEnvironmentVersions.id, versionId),
        eq(runtimeEnvironmentVersions.environmentId, runtimeEnvironments.id),
      ),
    )
    .where(
      and(
        environmentId === null
          ? eq(runtimeEnvironments.isDefault, true)
          : eq(runtimeEnvironments.id, environmentId),
        eq(runtimeEnvironmentVersions.status, 'ready'),
        isNotNull(runtimeEnvironmentVersions.imageId),
        ne(runtimeEnvironmentVersions.imageId, ''),
      ),
    )
    .limit(1);
  if (!row || row.imageId === null) return null;
  return { ...row, imageId: row.imageId };
}

export interface StaleOnlineRuntimeEnvironment {
  environmentId: string;
  environmentName: string;
  onlineVersionId: string;
  onlineBaseImageId: string;
}

export async function listStaleOnlineRuntimeEnvironments(
  db: Database,
  currentBaseImageId: string,
  sandboxImage: string,
): Promise<StaleOnlineRuntimeEnvironment[]> {
  const online = alias(runtimeEnvironmentVersions, 'online_version');
  const attempted = alias(runtimeEnvironmentVersions, 'attempted_version');
  const baseCandidates =
    currentBaseImageId === sandboxImage ? [currentBaseImageId] : [currentBaseImageId, sandboxImage];
  const blockingAttempt = db
    .select({ id: attempted.id })
    .from(attempted)
    .where(
      and(
        eq(attempted.environmentId, runtimeEnvironments.id),
        or(
          and(
            inArray(attempted.baseImageId, baseCandidates),
            inArray(attempted.status, ['queued', 'building']),
          ),
          and(
            eq(attempted.baseImageId, currentBaseImageId),
            eq(attempted.status, 'failed'),
            eq(attempted.dockerfile, runtimeEnvironments.dockerfile),
          ),
        ),
      ),
    );
  return db
    .select({
      environmentId: runtimeEnvironments.id,
      environmentName: runtimeEnvironments.name,
      onlineVersionId: online.id,
      onlineBaseImageId: online.baseImageId,
    })
    .from(runtimeEnvironments)
    .innerJoin(
      online,
      and(
        eq(online.id, runtimeEnvironments.onlineVersionId),
        eq(online.environmentId, runtimeEnvironments.id),
      ),
    )
    .where(
      and(
        eq(online.status, 'ready'),
        ne(online.baseImageId, currentBaseImageId),
        notExists(blockingAttempt),
      ),
    )
    .orderBy(asc(runtimeEnvironments.createdAt), asc(runtimeEnvironments.id));
}

export function publishRuntimeEnvironmentVersionIfOnlineMatches(
  db: Database,
  environmentId: string,
  versionId: string,
  expectedOnlineVersionId: string,
): Promise<boolean> {
  return publishOnlineVersionIfMatches(db, {
    parentTable: runtimeEnvironments,
    versionTable: runtimeEnvironmentVersions,
    parentId: environmentId,
    versionId,
    versionParentColumn: runtimeEnvironmentVersions.environmentId,
    expectedOnlineVersionId,
  });
}
