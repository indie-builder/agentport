import { dataDomainsContract } from '@agentport/contract/data-domains';
import * as C from '@agentport/core';
import { repo, schema, type Transaction } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq } from 'drizzle-orm';

import { authorize, requireResource, resourceAccessFilter } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { requireFound, routerFor } from '../../http/orpc.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import {
  enqueueWithCompensation,
  getDataDomainBuildQueue,
  getDataDomainEnrichmentQueue,
} from '../../queue/producer.js';
import { assertConnectionSafety, callWren, wrenDryPlanSchema, wrenMdlSchema, wrenQuerySchema } from './wren-client.js';

const os = routerFor(dataDomainsContract);
const dm = repo.platform;
const auditDd = domainAudit('data_domain');
const netOpts = (c: RequestContext) => ({
  nodeEnv: c.config.NODE_ENV,
  allowlist: c.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
});
type DataDomainRow = NonNullable<Awaited<ReturnType<typeof dm.getDataDomain>>>;

async function toDomain(c: RequestContext, row: DataDomainRow) {
  const { connectionEncrypted, ownerBusinessId: _, ...rest } = row;
  const conn = await C.decryptSecrets(connectionEncrypted, c.config.APP_SECRET_KEY).catch(() => ({}));
  return { ...rest, maskedConnection: C.maskWrenConnection(conn) };
}

const syncServer = (tx: Transaction, row: DataDomainRow) =>
  repo.servers.upsertManagedServer(tx, {
    kind: 'data_domain',
    resourceId: row.id,
    slug: row.slug,
    ownerBusinessId: row.ownerBusinessId,
  });

const authDomain = async (c: RequestContext, id: string, perm: S.PermissionId, level: 'read' | 'manage' = 'read') =>
  requireResource(c, await dm.getDataDomain(c.db, id), perm, 'data_domain', level, C.NOT_FOUND_MESSAGES.dataDomain);

const readDomain = async <T>(c: RequestContext, id: string, fn: () => Promise<T>) => {
  await authDomain(c, id, 'data_domains.read');
  return fn();
};

async function checkedConn(c: RequestContext, row: Pick<DataDomainRow, 'datasource' | 'connectionEncrypted'>) {
  const conn = await C.decryptSecrets(row.connectionEncrypted, c.config.APP_SECRET_KEY);
  await assertConnectionSafety(row.datasource, conn, netOpts(c));
  return conn;
}

const wrenErr = (d: { error: string; code?: string | undefined; phase?: string | null | undefined }) => ({
  ok: false as const,
  error: d.error,
  ...(d.code === undefined ? {} : { code: d.code }),
  ...(d.phase ? { phase: d.phase } : {}),
});

async function loadVersion(c: RequestContext, id: string, versionId: string, msg = '版本不存在') {
  const v = await dm.getDataDomainVersion(c.db, versionId);
  if (!v || v.dataDomainId !== id) C.fail('NOT_FOUND', msg);
  return v;
}

async function prepareSql(
  c: RequestContext,
  id: string,
  versionId: string,
  perm: S.PermissionId,
  level: 'read' | 'manage',
  notReadyMsg: string,
  businessId?: string,
) {
  const domain = await authDomain(c, id, perm, level);
  if (businessId !== undefined)
    await requireResource(c, domain, 'data_domains.update', 'data_domain', 'manage', C.NOT_FOUND_MESSAGES.dataDomain);
  const ver = await loadVersion(c, id, versionId);
  if (ver.status !== 'ready' || !ver.mdlManifest?.trim()) C.fail('CONFLICT', notReadyMsg);
  const properties =
    businessId === undefined ? undefined : ((await dm.resolveDataDomainSessionProperties(c.db, id, businessId)) ?? {});
  return { domain, ver, mdlManifest: ver.mdlManifest, properties };
}

const loadProposal = async (c: RequestContext, id: string, proposalId: string) => {
  const p = await dm.getDataDomainEnrichmentProposal(c.db, proposalId);
  if (!p || p.dataDomainId !== id) C.fail('NOT_FOUND', '提案不存在');
  return p;
};

const enqueueBuild = (c: RequestContext, dataDomainId: string, versionId: string) =>
  enqueueWithCompensation({
    queue: getDataDomainBuildQueue(),
    jobName: 'build',
    jobId: versionId,
    payload: { dataDomainId, versionId },
    jobOptions: S.dataDomainBuildEnqueueOptions(versionId),
    verifyActive: true,
    isProgressedInDb: async () => {
      const cur = await dm.getDataDomainVersion(c.db, versionId);
      return cur !== null && cur.status !== 'queued';
    },
    compensate: () =>
      dm
        .failDataDomainVersionBuild(c.db, versionId, 'queued')
        .then(() => undefined)
        .catch(() => c.log.warn({ dataDomainId, versionId }, 'data domain version failed-state compensation failed')),
    onError: () =>
      c.log.warn({ dataDomainId, versionId }, `data domain build enqueue failed (queue ${S.DATA_DOMAIN_BUILDS_QUEUE})`),
    failureMessage: C.BUILD_ENQUEUE_FAILED_MESSAGE,
  });

async function runConnectionTest(
  c: RequestContext,
  datasource: S.DataDomainDatasource,
  connection: Record<string, string>,
  target: string,
  extraAudit: Record<string, unknown> = {},
) {
  await assertConnectionSafety(datasource, connection, netOpts(c));
  if (!c.config.WREN_RUNTIME_URL) C.fail('SERVICE_UNAVAILABLE', '连接测试服务未配置（WREN_RUNTIME_URL）');
  const res = await callWren(
    c.config.WREN_RUNTIME_URL,
    '/test-connection',
    '连接测试',
    15_000,
    { datasource, connection },
    S.dataDomainConnectionTestResultSchema,
  );
  const out =
    res.kind === 'unavailable'
      ? { ok: false, error: res.error }
      : res.data.error === undefined
        ? { ok: res.data.ok }
        : res.data;
  await auditDd(c, 'connection_tested', target, { ...extraAudit, datasource, ok: out.ok });
  return out;
}

function diffFiles(src: Record<string, string>, cand: Record<string, string> | null) {
  if (!cand) return [];
  const added = Object.keys(cand)
    .filter((k) => !(k in src))
    .map((path) => ({ path, status: 'added' as const }));
  const removed = Object.keys(src)
    .filter((k) => !(k in cand))
    .map((path) => ({ path, status: 'removed' as const }));
  const modified = Object.keys(cand)
    .filter((k) => k in src && cand[k] !== src[k])
    .map((path) => ({ path, status: 'modified' as const }));
  return [...added, ...removed, ...modified];
}

export const dataDomainsRouter = os.router({
  list: os.list.handler(async ({ input: { query }, context: c }) => {
    const access = await resourceAccessFilter(c, 'data_domains.read', 'data_domain', 'read');
    const page = requireCursorPage(await dm.listDataDomainPage(c.db, { access, ...query }));
    return { items: await Promise.all(page.items.map((r) => toDomain(c, r))), nextCursor: page.nextCursor };
  }),
  create: os.create.handler(async ({ input: { body }, context: c }) => {
    const { connection, ...rest } = body;
    await authorize(c, 'data_domains.create');
    await assertConnectionSafety(rest.datasource, connection, netOpts(c));
    const owner = actorOf(c);
    const connectionEncrypted = await C.encryptSecrets(connection, c.config.APP_SECRET_KEY);
    const row = await c.db.transaction(async (tx) => {
      const created = await dm.createDataDomain(tx, {
        ...rest,
        connectionEncrypted,
        createdBy: owner,
        ownerBusinessId: owner,
      });
      await syncServer(tx, created);
      return created;
    });
    await auditDd(c, 'created', row.id, {
      slug: row.slug,
      datasource: row.datasource,
      queryApprovalMode: row.queryApprovalMode,
    });
    return toDomain(c, row);
  }),
  testConnection: os.testConnection.handler(async ({ input: { body }, context: c }) => {
    await authorize(c, 'data_domains.create');
    return runConnectionTest(c, body.datasource, body.connection, body.datasource);
  }),
  testSavedConnection: os.testSavedConnection.handler(async ({ input: { params }, context: c }) => {
    const row = await authDomain(c, params.id, 'data_domains.build', 'manage');
    const conn = await C.decryptSecrets(row.connectionEncrypted, c.config.APP_SECRET_KEY);
    return runConnectionTest(c, row.datasource, conn, row.id, { dataDomainId: row.id });
  }),
  detail: os.detail.handler(async ({ input: { params }, context: c }) =>
    toDomain(c, await authDomain(c, params.id, 'data_domains.read')),
  ),
  update: os.update.handler(async ({ input: { params, body }, context: c }) => {
    const { connection, ...fields } = body;
    await authDomain(c, params.id, 'data_domains.update', 'manage');
    const row = requireFound(
      await c.db.transaction(async (tx) => {
        const existing = await dm.getDataDomainForUpdate(tx, params.id);
        if (!existing) return null;
        const nextDs = fields.datasource ?? existing.datasource;
        const dsChanged = nextDs !== existing.datasource;
        if (dsChanged && connection === undefined) C.fail('INVALID_INPUT', '更换数据源类型时必须重新填写连接配置');
        let nextEncrypted: string | undefined;
        if (connection !== undefined) {
          const nextConn = dsChanged
            ? connection
            : C.mergeWrenConnection(
                await C.decryptSecrets(existing.connectionEncrypted, c.config.APP_SECRET_KEY),
                connection,
              );
          await assertConnectionSafety(nextDs, nextConn, netOpts(c));
          nextEncrypted = await C.encryptSecrets(nextConn, c.config.APP_SECRET_KEY);
        }
        const updated = await dm.updateDataDomain(tx, params.id, {
          ...fields,
          ...(dsChanged ? { onlineVersionId: null } : {}),
          ...(nextEncrypted === undefined ? {} : { connectionEncrypted: nextEncrypted }),
        });
        if (!updated) return null;
        await syncServer(tx, updated);
        return updated;
      }),
      'dataDomain',
    );
    await auditDd(c, 'updated', row.id, {
      slug: row.slug,
      datasource: row.datasource,
      connectionUpdated: connection !== undefined,
    });
    return toDomain(c, row);
  }),
  remove: os.remove.handler(async ({ input: { params }, context: c }) => {
    await authDomain(c, params.id, 'data_domains.delete', 'manage');
    const ok = await c.db.transaction(async (tx) => {
      if (!(await dm.deleteDataDomain(tx, params.id))) return false;
      await repo.servers.deleteManagedServer(tx, { kind: 'data_domain', resourceId: params.id });
      return true;
    });
    if (!ok) C.notFound('dataDomain');
    await auditDd(c, 'deleted', params.id);
  }),
  versions: os.versions.handler(({ input: { params }, context: c }) =>
    readDomain(c, params.id, () => dm.listDataDomainVersions(c.db, params.id)),
  ),
  versionDetail: os.versionDetail.handler(({ input: { params }, context: c }) =>
    readDomain(c, params.id, () => loadVersion(c, params.id, params.versionId)),
  ),
  createVersion: os.createVersion.handler(async ({ input: { params, body }, context: c }) => {
    const domain = await authDomain(c, params.id, 'data_domains.build', 'manage');
    const valid = C.validateWrenProjectFiles(body.projectFiles, { expectedDatasource: domain.datasource });
    if (!valid.ok) C.fail('INVALID_INPUT', valid.error);
    const v = requireFound(await dm.createDataDomainVersion(c.db, params.id, body.projectFiles), 'dataDomain');
    await enqueueBuild(c, v.dataDomainId, v.id);
    await auditDd(c, 'version.created', v.id, { dataDomainId: params.id });
    return v;
  }),
  generateMdl: os.generateMdl.handler(async ({ input: { params }, context: c }) => {
    const row = await authDomain(c, params.id, 'data_domains.build', 'manage');
    const connection = await checkedConn(c, row);
    const res = await callWren(
      c.config.WREN_RUNTIME_URL,
      '/generate-mdl',
      '结构反射',
      60_000,
      { datasource: row.datasource, connection },
      wrenMdlSchema,
    );
    if (res.kind === 'unavailable') C.fail('SERVICE_UNAVAILABLE', res.error);
    if (!res.data.ok) C.fail('INVALID_INPUT', res.data.error);
    const d = res.data;
    const v = requireFound(
      await dm.insertReadyDataDomainVersion(c.db, params.id, d.projectFiles, d.mdlManifest, d.log, d.logTruncated),
      'dataDomain',
    );
    await auditDd(c, 'mdl_generated', v.id, { dataDomainId: params.id, fileCount: Object.keys(d.projectFiles).length });
    return v;
  }),
  rebuildVersion: os.rebuildVersion.handler(async ({ input: { params }, context: c }) => {
    await authDomain(c, params.id, 'data_domains.build', 'manage');
    const requeued = await dm.requeueDataDomainVersionBuild(c.db, params.id, params.versionId);
    if (!requeued) {
      await loadVersion(c, params.id, params.versionId);
      C.fail('CONFLICT', '只有构建失败的版本才能重新构建');
    }
    await enqueueBuild(c, params.id, requeued.id);
    await auditDd(c, 'version.rebuild_requested', requeued.id, { dataDomainId: params.id });
    return requeued;
  }),
  dryPlan: os.dryPlan.handler(async ({ input: { params, body }, context: c }) => {
    const { domain, mdlManifest, properties } = await prepareSql(
      c,
      params.id,
      params.versionId,
      'data_domains.read',
      'read',
      '只有构建就绪的版本才能执行 SQL 校验',
      body.businessId,
    );
    const res = await callWren(
      c.config.WREN_RUNTIME_URL,
      '/dry-plan',
      'SQL 校验',
      15_000,
      {
        mdlManifest,
        datasource: domain.datasource,
        sql: body.sql,
        ...(properties === undefined ? {} : { properties }),
      },
      wrenDryPlanSchema,
    );
    if (res.kind === 'unavailable') C.fail('SERVICE_UNAVAILABLE', res.error);
    return res.data.ok ? res.data : wrenErr(res.data);
  }),
  previewQuery: os.previewQuery.handler(async ({ input: { params, body }, context: c }) => {
    const { domain, ver, mdlManifest, properties } = await prepareSql(
      c,
      params.id,
      params.versionId,
      'data_domains.build',
      'manage',
      '只有构建就绪的版本才能执行预览查询',
      body.businessId,
    );
    const connection = await checkedConn(c, domain);
    const started = Date.now();
    const res = await callWren(
      c.config.WREN_RUNTIME_URL,
      '/query',
      '预览查询',
      30_000,
      {
        mdlManifest,
        datasource: domain.datasource,
        connection,
        sql: body.sql,
        maxRows: body.maxRows,
        properties: properties ?? {},
      },
      wrenQuerySchema,
    );
    const durationMs = Date.now() - started;
    const writeLog = (status: 'ok' | 'error', rowCount: number | null, errorMessage: string) =>
      dm.writeDataDomainQueryLog(c.db, {
        dataDomainId: params.id,
        versionId: ver.id,
        serverId: 'preview',
        runId: `preview:${c.requestId}`,
        actorBusinessId: actorOf(c),
        sqlSummary: body.sql.slice(0, 500),
        rowCount,
        status,
        errorMessage,
        durationMs,
      });
    if (res.kind === 'unavailable') {
      await writeLog('error', null, res.error);
      C.fail('SERVICE_UNAVAILABLE', res.error);
    }
    const d = res.data;
    if (d.ok) {
      if (
        d.rowCount !== d.rows.length ||
        d.rows.length > body.maxRows ||
        d.rows.some((r) => r.length !== d.columns.length)
      ) {
        await writeLog('error', null, '预览查询响应结构异常');
        C.fail('SERVICE_UNAVAILABLE', '预览查询服务响应异常');
      }
      await writeLog('ok', d.rowCount, '');
      await auditDd(c, 'preview_queried', ver.id, { dataDomainId: params.id, status: 'ok', rowCount: d.rowCount });
      return d;
    }
    await writeLog('error', null, d.error);
    await auditDd(c, 'preview_queried', ver.id, { dataDomainId: params.id, status: 'error' });
    return wrenErr(d);
  }),
  publish: os.publish.handler(async ({ input: { params, body }, context: c }) => {
    await authDomain(c, params.id, 'data_domains.publish', 'manage');
    const published = requireFound(await dm.publishDataDomainVersion(c.db, params.id, body.versionId), 'dataDomain');
    await auditDd(c, 'published', published.id, { versionId: body.versionId });
    return toDomain(c, published);
  }),
  identities: os.identities.handler(({ input: { params }, context: c }) =>
    readDomain(c, params.id, () => dm.listDataDomainIdentities(c.db, params.id)),
  ),
  queryLogs: os.queryLogs.handler(({ input: { params, query: q }, context: c }) =>
    readDomain(c, params.id, async () =>
      requireCursorPage(
        await dm.listDataDomainQueryLogs(c.db, {
          dataDomainId: params.id,
          limit: q.limit,
          ...cursorOption(q.cursor),
          ...(q.status === undefined ? {} : { status: q.status }),
          ...(q.runId === undefined ? {} : { runId: q.runId }),
        }),
      ),
    ),
  ),
  approvals: os.approvals.handler(({ input: { params, query: q }, context: c }) =>
    readDomain(c, params.id, async () =>
      requireCursorPage(
        await dm.listDataDomainQueryApprovals(c.db, {
          dataDomainId: params.id,
          limit: q.limit,
          ...cursorOption(q.cursor),
          ...(q.status === undefined ? {} : { status: q.status }),
        }),
      ),
    ),
  ),
  decideApproval: os.decideApproval.handler(async ({ input: { params, body }, context: c }) => {
    await authDomain(c, params.id, 'data_domains.update', 'manage');
    const status = body.decision === 'approve' ? 'approved' : 'rejected';
    const updated = await dm.decideDataDomainQueryApproval(c.db, {
      dataDomainId: params.id,
      approvalId: params.approvalId,
      status,
      decidedByBusinessId: actorOf(c),
      note: body.note,
    });
    if (!updated) {
      const a = schema.dataDomainQueryApprovals;
      const [exists] = await c.db
        .select({ id: a.id })
        .from(a)
        .where(and(eq(a.id, params.approvalId), eq(a.dataDomainId, params.id)))
        .limit(1);
      C.fail(exists ? 'CONFLICT' : 'NOT_FOUND', exists ? '审批不存在或已处理' : '查询审批记录不存在');
    }
    await auditDd(c, 'query.approval_decided', updated.id, {
      dataDomainId: params.id,
      status,
      note: body.note.slice(0, 200),
    });
    return updated;
  }),
  upsertIdentity: os.upsertIdentity.handler(async ({ input: { params, body }, context: c }) => {
    await authDomain(c, params.id, 'data_domains.update', 'manage');
    if (!(await repo.access.hasBusinessHistory(c.db, params.businessId))) C.fail('INVALID_INPUT', '业务账号不存在');
    const saved = await dm.upsertDataDomainIdentity(c.db, params.id, params.businessId, body.properties);
    await auditDd(c, 'identity.upserted', `${params.id}:${params.businessId}`, {
      dataDomainId: params.id,
      businessId: params.businessId,
      propertyKeys: Object.keys(body.properties),
    });
    return saved;
  }),
  removeIdentity: os.removeIdentity.handler(async ({ input: { params }, context: c }) => {
    await authDomain(c, params.id, 'data_domains.update', 'manage');
    if (!(await dm.deleteDataDomainIdentity(c.db, params.id, params.businessId))) C.fail('NOT_FOUND', '身份策略不存在');
    await auditDd(c, 'identity.removed', `${params.id}:${params.businessId}`, {
      dataDomainId: params.id,
      businessId: params.businessId,
    });
  }),
  enrich: os.enrich.handler(async ({ input: { params, body }, context: c }) => {
    await authDomain(c, params.id, 'data_domains.build', 'manage');
    const src = await loadVersion(c, params.id, body.sourceVersionId, '源版本不存在');
    if (src.status !== 'ready') C.fail('CONFLICT', '只能基于已就绪的版本生成 enrich 提案');
    const knowledgeBaseIds = [...new Set(body.knowledgeBaseIds)];
    for (const kbId of knowledgeBaseIds)
      await requireResource(
        c,
        await repo.knowledge.getBase(c.db, kbId),
        'knowledge.read',
        'knowledge_base',
        'read',
        C.KNOWLEDGE_BASE_NOT_FOUND_MESSAGE,
      );
    const proposal = requireFound(
      await dm.createDataDomainEnrichmentProposal(c.db, {
        dataDomainId: params.id,
        sourceVersionId: src.id,
        instruction: body.instruction,
        createdBy: actorOf(c),
        knowledgeBaseIds,
      }),
      'dataDomain',
    );
    await enqueueWithCompensation({
      queue: getDataDomainEnrichmentQueue(),
      jobName: 'enrich',
      jobId: proposal.id,
      payload: { dataDomainId: params.id, proposalId: proposal.id },
      jobOptions: S.dataDomainEnrichmentEnqueueOptions(proposal.id),
      compensate: () =>
        dm
          .failDataDomainEnrichmentProposal(c.db, proposal.id, '生成任务入队失败', 'queued')
          .then(() => undefined)
          .catch(() =>
            c.log.warn(
              { dataDomainId: params.id, proposalId: proposal.id },
              'data domain enrichment proposal failed-state compensation failed',
            ),
          ),
      onError: () =>
        c.log.warn(
          { dataDomainId: params.id, proposalId: proposal.id },
          `data domain enrichment enqueue failed (queue ${S.DATA_DOMAIN_ENRICHMENTS_QUEUE})`,
        ),
      failureMessage: '生成任务入队失败，请稍后重试',
    });
    await auditDd(c, 'enrichment.requested', proposal.id, {
      dataDomainId: params.id,
      sourceVersionId: src.id,
      knowledgeBaseIds,
    });
    return proposal;
  }),
  proposals: os.proposals.handler(({ input: { params }, context: c }) =>
    readDomain(c, params.id, () => dm.listDataDomainEnrichmentProposals(c.db, params.id)),
  ),
  proposalDetail: os.proposalDetail.handler(({ input: { params }, context: c }) =>
    readDomain(c, params.id, async () => {
      const p = await loadProposal(c, params.id, params.proposalId);
      const src = (await dm.getDataDomainVersion(c.db, p.sourceVersionId))?.projectFiles ?? {};
      return { ...p, projectFiles: p.projectFiles ?? {}, changedFiles: diffFiles(src, p.projectFiles) };
    }),
  ),
  decideProposal: os.decideProposal.handler(async ({ input: { params, body }, context: c }) => {
    const domain = await authDomain(c, params.id, 'data_domains.build', 'manage');
    const p = await loadProposal(c, params.id, params.proposalId);
    if (p.status !== 'ready') C.fail('CONFLICT', '提案当前状态不可决策');
    const decideBase = { id: p.id, dataDomainId: params.id, decidedBy: actorOf(c) };
    if (body.decision === 'reject') {
      const updated = await dm.decideDataDomainEnrichmentProposal(c.db, { ...decideBase, status: 'rejected' });
      if (!updated) C.fail('CONFLICT', '提案状态已变化，请刷新重试');
      await auditDd(c, 'enrichment.decided', updated.id, { dataDomainId: params.id, decision: 'reject' });
      return { proposal: updated, version: null };
    }
    const files = p.projectFiles ?? {};
    const valid = C.validateWrenProjectFiles(files, { expectedDatasource: domain.datasource });
    if (!valid.ok) C.fail('INVALID_INPUT', valid.error);
    const applied = await c.db.transaction(async (tx) => {
      if (!(await dm.lockDataDomainShare(tx, params.id))) return 'domain_missing' as const;
      const decided = await dm.decideDataDomainEnrichmentProposal(tx, { ...decideBase, status: 'approved' });
      return decided ? { decided, version: await dm.insertDataDomainVersion(tx, params.id, files) } : null;
    });
    if (applied === 'domain_missing') C.notFound('dataDomain');
    if (!applied) C.fail('CONFLICT', '提案状态已变化，请刷新重试');
    await enqueueBuild(c, params.id, applied.version.id);
    await auditDd(c, 'enrichment.decided', applied.decided.id, {
      dataDomainId: params.id,
      decision: 'approve',
      versionId: applied.version.id,
    });
    return { proposal: applied.decided, version: applied.version };
  }),
});
