import { AppError, decryptSecrets, encryptSecrets } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import type { KnowledgeSourceInput, KnowledgeSourceStatus } from '@agentport/shared';
import { knowledgeSourceInputSchema } from '@agentport/shared';
import { and, eq } from 'drizzle-orm';
import { isPgCode } from '../../../http/errors.js';
import { type PageQuery, pageOptions } from '../../../http/pagination.js';
import { mapCursorPage } from '../../../http/route-helpers.js';
import { INVALID_CRON_MESSAGE, isSchedulableCron } from '../../../lib/cron.js';
import { createJob, enqueueKnowledgeJobAfterCommit } from '../service.js';
import { enqueueSourceSync, type KnowledgeDeps, notFound } from './shared.js';
import { configIssues, SOURCE_SPECS } from './source-specs.js';

type KnowledgeSourceRow = typeof schema.knowledgeSources.$inferSelect;
type RangeRow = typeof schema.knowledgeSourceRanges.$inferSelect;
type SyncRunRow = typeof schema.knowledgeSyncRuns.$inferSelect;

const SENSITIVE_KEY = /(token|secret|password|apikey|credential)/i;

const toSource = (row: KnowledgeSourceRow, ranges: RangeRow[]) => ({
  id: row.id,
  baseId: row.baseId,
  type: row.type,
  name: row.name,
  config: Object.fromEntries(Object.entries(row.config).filter(([k]) => !SENSITIVE_KEY.test(k))),
  hasSecret: row.secretsEncrypted !== null,
  status: row.status,
  syncCron: row.syncCron,
  lastSyncAt: row.lastSyncAt?.toISOString() ?? null,
  lastSyncStatus: row.lastSyncStatus,
  lastError: row.lastError,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  ranges: ranges.map(({ id, kind, externalId, ref, paths, enabled }) => ({
    id,
    kind,
    externalId,
    ref,
    paths,
    enabled,
  })),
});

const toRun = (row: SyncRunRow) => ({
  id: row.id,
  sourceId: row.sourceId,
  status: row.status,
  startedAt: row.startedAt?.toISOString() ?? null,
  endedAt: row.endedAt?.toISOString() ?? null,
  cursorBefore: row.cursorBefore,
  cursorAfter: row.cursorAfter,
  stats: row.stats,
  error: row.error,
  createdAt: row.createdAt.toISOString(),
});

const assertCron = (cron: string | null | undefined) => {
  if (cron !== undefined && cron !== null && !isSchedulableCron(cron, 'UTC')) {
    throw new AppError('INVALID_INPUT', INVALID_CRON_MESSAGE, { path: '/syncCron' });
  }
};
const encryptIfAny = async (deps: KnowledgeDeps, secrets: Record<string, string> | undefined) =>
  secrets === undefined
    ? undefined
    : Object.keys(secrets).length > 0
      ? encryptSecrets(secrets, deps.config.APP_SECRET_KEY)
      : null;
const decryptOrNull = async (deps: KnowledgeDeps, encrypted: string | null) => {
  if (!encrypted) return null;
  try {
    return await decryptSecrets(encrypted, deps.config.APP_SECRET_KEY);
  } catch {
    return null;
  }
};

export async function listSources(deps: KnowledgeDeps, id: string, query: PageQuery) {
  if (!(await repo.knowledge.getBase(deps.db, id))) notFound('知识库');
  const page = await repo.knowledge.listSources(deps.db, id, pageOptions(query));
  const rangesBySource = await repo.knowledge.listRangesBySourceIds(
    deps.db,
    page?.items.map((r) => r.id) ?? [],
  );
  return mapCursorPage(page, (row) => toSource(row, rangesBySource.get(row.id) ?? []));
}

export async function createSource(deps: KnowledgeDeps, id: string, input: KnowledgeSourceInput) {
  if (!(await repo.knowledge.getBase(deps.db, id))) notFound('知识库');
  assertCron(input.syncCron);
  const issues = configIssues(input.type, input.config, input.secrets, input.ranges);
  if (issues.length > 0) throw new AppError('INVALID_INPUT', issues.join('；'));
  const { source, ranges } = await repo.knowledge.createSource(deps.db, {
    baseId: id,
    type: input.type,
    name: input.name,
    config: input.config,
    secretsEncrypted: (await encryptIfAny(deps, input.secrets)) ?? null,
    syncCron: input.syncCron,
    ranges: input.ranges,
  });
  return toSource(source, ranges);
}

export async function updateSource(
  deps: KnowledgeDeps,
  sourceId: string,
  body: {
    name?: string | undefined;
    config?: Record<string, unknown> | undefined;
    secrets?: Record<string, string> | undefined;
    status?: Exclude<KnowledgeSourceStatus, 'auth_error'> | undefined;
    syncCron?: string | null | undefined;
    ranges?: KnowledgeSourceInput['ranges'] | undefined;
  },
) {
  const source = await repo.knowledge.getSource(deps.db, sourceId);
  if (!source) notFound('来源');
  const ranges = await repo.knowledge.listRanges(deps.db, source.id);
  assertCron(body.syncCron);
  if (body.config !== undefined) {
    const norm = (v: unknown) => (typeof v === 'string' ? v.trim() : (v ?? null));
    const issues = (SOURCE_SPECS[source.type]?.identityFields ?? [])
      .filter((f) => norm(source.config[f]) !== norm(body.config?.[f]))
      .map((f) => `连接身份字段 config.${f} 创建后不可修改，请新建来源`);
    if (issues.length > 0) throw new AppError('INVALID_INPUT', issues.join('；'));
  }

  let parsed: KnowledgeSourceInput | null = null;
  if (body.config !== undefined || body.secrets !== undefined || body.ranges !== undefined) {
    const check = knowledgeSourceInputSchema.safeParse({
      type: source.type,
      name: body.name ?? source.name,
      syncCron: body.syncCron === undefined ? source.syncCron : body.syncCron,
      config: body.config ?? source.config,
      secrets: body.secrets ?? (await decryptOrNull(deps, source.secretsEncrypted)) ?? {},
      ranges: body.ranges ?? ranges,
    });
    if (!check.success) {
      const issue = check.error.issues[0];
      throw new AppError(
        'INVALID_INPUT',
        issue?.message ?? '配置不合法',
        issue?.path.length ? { path: issue.path.join('.') } : undefined,
      );
    }
    const issues = configIssues(
      source.type,
      check.data.config,
      check.data.secrets,
      check.data.ranges,
    );
    if (issues.length > 0) throw new AppError('INVALID_INPUT', issues.join('；'));
    parsed = check.data;
  }

  const encrypted = await encryptIfAny(
    deps,
    parsed !== null && body.secrets !== undefined
      ? (parsed.secrets as Record<string, string>)
      : undefined,
  );
  try {
    const result = await repo.knowledge.replaceSourceScope(deps.db, source.id, {
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(parsed !== null && body.config !== undefined ? { config: parsed.config } : {}),
      ...(encrypted === undefined ? {} : { secretsEncrypted: encrypted }),
      ...(body.status === undefined ? {} : { status: body.status }),
      ...(body.syncCron === undefined ? {} : { syncCron: body.syncCron }),
      ...(parsed !== null && body.ranges !== undefined ? { ranges: parsed.ranges } : {}),
    });
    return {
      ...toSource(result.source, result.ranges),
      disabledDocumentIds: result.disabledDocumentIds,
    };
  } catch (err) {
    if (isPgCode(err, '23505')) throw new AppError('CONFLICT', '存在重复的来源范围');
    throw err;
  }
}

export async function deleteSource(
  deps: KnowledgeDeps,
  sourceId: string,
  documents: 'keep' | 'delete',
) {
  const result = await repo.knowledge.deleteSource(deps.db, sourceId, documents);
  if (!result) notFound('来源');
  return result;
}

export async function testSource(deps: KnowledgeDeps, sourceId: string) {
  const source = await repo.knowledge.getSource(deps.db, sourceId);
  if (!source) notFound('来源');
  const ranges = await repo.knowledge.listRanges(deps.db, source.id);
  const issues: string[] = [];
  let secrets: Record<string, string> | null = null;
  if (source.secretsEncrypted) {
    secrets = await decryptOrNull(deps, source.secretsEncrypted);
    if (!secrets) issues.push('已保存的凭证无法解密，请重新填写');
  }
  issues.push(...configIssues(source.type, source.config, secrets, ranges));
  if (issues.length > 0) throw new AppError('INVALID_INPUT', issues.join('；'));
  const job = await createJob(deps.db, {
    baseId: source.baseId,
    documentId: null,
    sourceId: source.id,
    payload: { type: 'source_probe', sourceId: source.id },
  });
  await enqueueKnowledgeJobAfterCommit(deps.log, job);
  return { jobId: job.id };
}

export async function syncSource(deps: KnowledgeDeps, sourceId: string) {
  const created = await enqueueSourceSync(deps, sourceId);
  return { jobId: created.job.id, syncRunId: created.run.id };
}

export async function listSourceRuns(deps: KnowledgeDeps, sourceId: string, query: PageQuery) {
  if (!(await repo.knowledge.getSource(deps.db, sourceId))) notFound('来源');
  return mapCursorPage(
    await repo.knowledge.listSyncRuns(deps.db, sourceId, pageOptions(query)),
    toRun,
  );
}

export async function listSourceRunItems(
  deps: KnowledgeDeps,
  sourceId: string,
  syncRunId: string,
  query: PageQuery & { status?: 'failed' | 'skipped' | undefined },
) {
  const source = await repo.knowledge.getSource(deps.db, sourceId);
  if (!source) notFound('来源');
  const [run] = await deps.db
    .select({ id: schema.knowledgeSyncRuns.id })
    .from(schema.knowledgeSyncRuns)
    .where(
      and(
        eq(schema.knowledgeSyncRuns.id, syncRunId),
        eq(schema.knowledgeSyncRuns.sourceId, source.id),
      ),
    )
    .limit(1);
  if (!run) throw new AppError('NOT_FOUND', '同步记录不存在或不属于该来源');
  return mapCursorPage(
    await repo.knowledge.listSyncItems(deps.db, run.id, {
      ...pageOptions(query),
      ...(query.status === undefined ? {} : { status: query.status }),
    }),
    (item) => ({ ...item, createdAt: item.createdAt.toISOString() }),
  );
}
