import { AppError } from '@agentport/core';
import {
  ACTIVE_RUN_STATUSES,
  DEFAULT_RUNTIME_DOCKERFILE,
  DEFAULT_RUNTIME_ENVIRONMENT_NAME,
  type ResourceAccessFilter,
  RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT,
  type RuntimeEnvironmentInput,
  type RuntimeEnvironmentPatch,
} from '@agentport/shared';
import { and, asc, desc, eq, inArray, isNotNull, ne, notExists, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as s from '../schema.js';
import { resourceScopeWhere } from './access.js';
import * as c from './crud.js';
import { lockDefaultRuntimeEnvironment } from './locks.js';
import { keysetQueryPage } from './pagination.js';
import { isPgCode } from './pg-errors.js';

export type RuntimeEnvironmentRow = typeof s.runtimeEnvironments.$inferSelect;
type VersionRow = typeof s.runtimeEnvironmentVersions.$inferSelect;

export interface StaleOnlineRuntimeEnvironment {
  environmentId: string;
  environmentName: string;
  onlineVersionId: string;
  onlineBaseImageId: string;
}

export const toRuntimeEnvironment = (r: RuntimeEnvironmentRow) => ({
  id: r.id,
  name: r.name,
  dockerfile: r.dockerfile,
  isDefault: r.isDefault,
  onlineVersionId: r.onlineVersionId,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

const toVersion = (r: VersionRow) => ({
  ...r,
  startedAt: r.startedAt?.toISOString() ?? null,
  finishedAt: r.finishedAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(),
});

const mapEnv = (row: RuntimeEnvironmentRow | null) =>
  row === null ? null : toRuntimeEnvironment(row);
const mapVersion = (row: VersionRow | null) => (row === null ? null : toVersion(row));
const rethrowName: (err: unknown) => never = (err) =>
  c.rethrowUnique(err, '运行环境名称已被占用，请换一个');

export async function listRuntimeEnvironmentPage(
  db: Database,
  options: {
    access?: ResourceAccessFilter | undefined;
    cursor?: string | undefined;
    limit: number;
  },
) {
  const page = await keysetQueryPage(db, {
    table: s.runtimeEnvironments,
    cursor: options.cursor,
    limit: options.limit,
    direction: 'asc',
    sortKeys: [
      { expr: s.runtimeEnvironments.isDefault, direction: 'desc' },
      { expr: s.runtimeEnvironments.createdAt, direction: 'asc' },
    ],
    where: [
      options.access &&
        resourceScopeWhere(
          options.access,
          s.runtimeEnvironments.id,
          s.runtimeEnvironments.ownerBusinessId,
        ),
    ],
  });
  return page && { items: page.items.map(toRuntimeEnvironment), nextCursor: page.nextCursor };
}

export const getRuntimeEnvironmentRow = (db: DbHandle, id: string) =>
  c.getById(db, s.runtimeEnvironments, id);
export const getRuntimeEnvironment = async (db: Database, id: string) =>
  mapEnv(await getRuntimeEnvironmentRow(db, id));
export const getRuntimeEnvironmentByName = async (db: Database, name: string) =>
  mapEnv(await c.getOneWhere(db, s.runtimeEnvironments, eq(s.runtimeEnvironments.name, name)));
export const getDefaultRuntimeEnvironment = async (db: Database) =>
  mapEnv(await c.getOneWhere(db, s.runtimeEnvironments, eq(s.runtimeEnvironments.isDefault, true)));

export async function createRuntimeEnvironment(
  db: Database,
  input: RuntimeEnvironmentInput,
  ownerBusinessId: string,
) {
  try {
    return toRuntimeEnvironment(
      await c.insertNew(db, s.runtimeEnvironments, 'runtimeEnvironment', {
        name: input.name,
        dockerfile: input.dockerfile,
        ownerBusinessId,
      }),
    );
  } catch (err) {
    rethrowName(err);
  }
}

export async function updateRuntimeEnvironment(
  db: Database,
  id: string,
  patch: RuntimeEnvironmentPatch,
) {
  try {
    return mapEnv(await c.updateById(db, s.runtimeEnvironments, id, c.touchPatch(patch)));
  } catch (err) {
    rethrowName(err);
  }
}

async function hasFixedEnvironmentReferences(db: DbHandle, id: string) {
  const result = await db.execute<{ blocked: boolean }>(sql`
    select exists (
      select 1 from agents p join agent_versions v on v.agent_id = p.id and v.version = p.published_version
      where v.definition->'resources'->'runtimeEnvironment'->>'id' = ${id}
      union all
      select 1 from agent_runs r left join agent_versions av on av.agent_id = r.agent_id and av.version = r.agent_version
      where r.status in (${sql.join(
        ACTIVE_RUN_STATUSES.map((st) => sql`${st}`),
        sql`, `,
      )})
        and (r.runtime_environment_id = ${id} or coalesce(r.definition_snapshot, av.definition)->'resources'->'runtimeEnvironment'->>'id' = ${id})
      union all
      select 1 from eval_runs e where e.status = 'running' and e.definition_snapshot->'resources'->'runtimeEnvironment'->>'id' = ${id}
    ) as "blocked"
  `);
  return result[0]?.blocked === true;
}

export async function deleteRuntimeEnvironment(db: Database, id: string) {
  try {
    return await db.transaction(async (tx) => {
      const row = await c.lockById(tx, s.runtimeEnvironments, id);
      if (!row) return false;
      if (row.isDefault) throw new AppError('CONFLICT', '默认运行环境不能删除');
      if (await c.existsWhere(tx, s.agents, eq(s.agents.runtimeEnvironmentId, id)))
        throw new AppError('CONFLICT', '运行环境仍被智能体绑定，请先解除绑定');
      if (await hasFixedEnvironmentReferences(tx, id))
        throw new AppError(
          'CONFLICT',
          '运行环境仍被已发布定义或运行中的任务引用，请先切换并重新发布相关专家',
        );
      if (
        await c.existsWhere(
          tx,
          s.runtimeEnvironmentVersions,
          and(
            eq(s.runtimeEnvironmentVersions.environmentId, id),
            inArray(s.runtimeEnvironmentVersions.status, ['queued', 'building']),
          ),
        )
      ) {
        throw new AppError('CONFLICT', '运行环境仍有排队或构建中的版本，请等待构建结束');
      }
      await c.updateById(tx, s.runtimeEnvironments, id, { onlineVersionId: null });
      await c.deleteWhere(
        tx,
        s.runtimeEnvironmentVersions,
        eq(s.runtimeEnvironmentVersions.environmentId, id),
      );
      await c.deleteById(tx, s.runtimeEnvironments, id);
      return true;
    });
  } catch (err) {
    if (isPgCode(err, '23503'))
      throw new AppError('CONFLICT', '运行环境正被智能体绑定，请先解除绑定');
    throw err;
  }
}

export const ensureDefaultRuntimeEnvironment = (
  db: Database,
  input: { imageTag: string; imageId: string },
) =>
  db.transaction(async (tx) => {
    await lockDefaultRuntimeEnvironment(tx);
    const existing = await c.getOneWhere(
      tx,
      s.runtimeEnvironments,
      eq(s.runtimeEnvironments.isDefault, true),
    );
    if (existing) return toRuntimeEnvironment(existing);
    const environmentId = newId('runtimeEnvironment');
    const versionId = newId('runtimeEnvironmentVersion');
    const now = new Date();
    await tx.insert(s.runtimeEnvironments).values({
      id: environmentId,
      name: DEFAULT_RUNTIME_ENVIRONMENT_NAME,
      dockerfile: DEFAULT_RUNTIME_DOCKERFILE,
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(s.runtimeEnvironmentVersions).values({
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
    const updated = await c.updateById(tx, s.runtimeEnvironments, environmentId, {
      onlineVersionId: versionId,
    });
    if (!updated) throw new Error('default runtime environment update returned no row');
    return toRuntimeEnvironment(updated);
  });

export async function listRuntimeEnvironmentVersions(db: Database, environmentId: string) {
  const rows = await c.listWhere(
    db,
    s.runtimeEnvironmentVersions,
    eq(s.runtimeEnvironmentVersions.environmentId, environmentId),
    desc(s.runtimeEnvironmentVersions.createdAt),
    desc(s.runtimeEnvironmentVersions.id),
  );
  return rows.map((row) => {
    const { dockerfile: _d, buildLog: _b, ...summary } = toVersion(row);
    return summary;
  });
}

export const getRuntimeEnvironmentVersion = async (
  db: Database,
  environmentId: string,
  versionId: string,
) =>
  mapVersion(
    await c.getOneWhere(
      db,
      s.runtimeEnvironmentVersions,
      and(
        eq(s.runtimeEnvironmentVersions.id, versionId),
        eq(s.runtimeEnvironmentVersions.environmentId, environmentId),
      ),
    ),
  );

export async function listPendingRuntimeEnvironmentBuilds(db: Database) {
  const { id, status, createdAt, startedAt } = s.runtimeEnvironmentVersions;
  const rows = await db
    .select({ id, status, createdAt, startedAt })
    .from(s.runtimeEnvironmentVersions)
    .where(inArray(status, ['queued', 'building']))
    .orderBy(asc(createdAt), asc(id));
  return rows.flatMap((row) =>
    row.status === 'queued' || row.status === 'building' ? [{ ...row, status: row.status }] : [],
  );
}

export const enqueueRuntimeEnvironmentBuild = (
  db: Database,
  environmentId: string,
  baseImageId: string,
) =>
  db.transaction(async (tx) => {
    const env = await c.lockById(tx, s.runtimeEnvironments, environmentId, 'share');
    return env
      ? toVersion(
          await c.insertNew(tx, s.runtimeEnvironmentVersions, 'runtimeEnvironmentVersion', {
            environmentId,
            dockerfile: env.dockerfile,
            baseImageId,
          }),
        )
      : null;
  });

export const claimRuntimeEnvironmentBuild = async (db: Database, versionId: string) =>
  mapVersion(
    await c.claimQueuedBuild(db, s.runtimeEnvironmentVersions, versionId, {
      status: 'building',
      startedAt: new Date(),
      finishedAt: null,
      error: null,
    }),
  );

export const appendRuntimeEnvironmentBuildLog = (db: Database, versionId: string, chunk: string) =>
  c.appendBuildLog(db, {
    table: s.runtimeEnvironmentVersions,
    versionId,
    tailColumn: s.runtimeEnvironmentVersions.buildLog,
    truncatedColumn: s.runtimeEnvironmentVersions.logTruncated,
    chunk,
    limitBytes: RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT,
    set: ({ tail, truncated }) => ({ buildLog: tail, logTruncated: truncated }),
  });

export const completeRuntimeEnvironmentBuild = async (
  db: Database,
  versionId: string,
  image: { imageTag: string; imageId: string; baseImageId: string },
) =>
  mapVersion(
    await c.transitionBuildStatus(db, s.runtimeEnvironmentVersions, {
      versionId,
      fromStatus: 'building',
      set: { status: 'ready', ...image, error: null, finishedAt: new Date() },
    }),
  );

export const failRuntimeEnvironmentBuild = async (db: Database, versionId: string, error: string) =>
  mapVersion(
    await c.transitionBuildStatus(db, s.runtimeEnvironmentVersions, {
      versionId,
      fromStatus: ['queued', 'building'],
      set: { status: 'failed', error, finishedAt: new Date() },
    }),
  );

export const publishRuntimeEnvironmentVersion = async (
  db: Database,
  environmentId: string,
  versionId: string,
) =>
  mapEnv(
    await c.publishOnlineVersion(db, {
      parentTable: s.runtimeEnvironments,
      versionTable: s.runtimeEnvironmentVersions,
      parentId: environmentId,
      versionId,
      versionParentColumn: s.runtimeEnvironmentVersions.environmentId,
      notFoundMessage: '该版本不属于当前运行环境',
    }),
  );

export async function resolveOnlineRuntimeEnvironment(
  db: Database,
  environmentId: string | null,
  versionId?: string | null,
) {
  if (versionId === null) return null;
  const [row] = await db
    .select({
      environmentId: s.runtimeEnvironments.id,
      environmentName: s.runtimeEnvironments.name,
      versionId: s.runtimeEnvironmentVersions.id,
      imageId: s.runtimeEnvironmentVersions.imageId,
    })
    .from(s.runtimeEnvironments)
    .innerJoin(
      s.runtimeEnvironmentVersions,
      and(
        eq(
          s.runtimeEnvironmentVersions.id,
          versionId === undefined ? s.runtimeEnvironments.onlineVersionId : versionId,
        ),
        eq(s.runtimeEnvironmentVersions.environmentId, s.runtimeEnvironments.id),
      ),
    )
    .where(
      and(
        environmentId === null
          ? eq(s.runtimeEnvironments.isDefault, true)
          : eq(s.runtimeEnvironments.id, environmentId),
        eq(s.runtimeEnvironmentVersions.status, 'ready'),
        isNotNull(s.runtimeEnvironmentVersions.imageId),
        ne(s.runtimeEnvironmentVersions.imageId, ''),
      ),
    )
    .limit(1);
  return !row || row.imageId === null ? null : { ...row, imageId: row.imageId };
}

export function listStaleOnlineRuntimeEnvironments(
  db: Database,
  currentBaseImageId: string,
  sandboxImage: string,
): Promise<StaleOnlineRuntimeEnvironment[]> {
  const online = alias(s.runtimeEnvironmentVersions, 'online_version');
  const attempted = alias(s.runtimeEnvironmentVersions, 'attempted_version');
  const baseCandidates =
    currentBaseImageId === sandboxImage ? [currentBaseImageId] : [currentBaseImageId, sandboxImage];
  const blockingAttempt = db
    .select({ id: attempted.id })
    .from(attempted)
    .where(
      and(
        eq(attempted.environmentId, s.runtimeEnvironments.id),
        or(
          and(
            inArray(attempted.baseImageId, baseCandidates),
            inArray(attempted.status, ['queued', 'building']),
          ),
          and(
            eq(attempted.baseImageId, currentBaseImageId),
            eq(attempted.status, 'failed'),
            eq(attempted.dockerfile, s.runtimeEnvironments.dockerfile),
          ),
        ),
      ),
    );
  return db
    .select({
      environmentId: s.runtimeEnvironments.id,
      environmentName: s.runtimeEnvironments.name,
      onlineVersionId: online.id,
      onlineBaseImageId: online.baseImageId,
    })
    .from(s.runtimeEnvironments)
    .innerJoin(
      online,
      and(
        eq(online.id, s.runtimeEnvironments.onlineVersionId),
        eq(online.environmentId, s.runtimeEnvironments.id),
      ),
    )
    .where(
      and(
        eq(online.status, 'ready'),
        ne(online.baseImageId, currentBaseImageId),
        notExists(blockingAttempt),
      ),
    )
    .orderBy(asc(s.runtimeEnvironments.createdAt), asc(s.runtimeEnvironments.id));
}

export const publishRuntimeEnvironmentVersionIfOnlineMatches = (
  db: Database,
  environmentId: string,
  versionId: string,
  expectedOnlineVersionId: string,
) =>
  c.publishOnlineVersionIfMatches(db, {
    parentTable: s.runtimeEnvironments,
    versionTable: s.runtimeEnvironmentVersions,
    parentId: environmentId,
    versionId,
    versionParentColumn: s.runtimeEnvironmentVersions.environmentId,
    expectedOnlineVersionId,
  });
