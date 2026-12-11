import { dataDomainsContract } from '@agentport/contract/data-domains';
import * as C from '@agentport/core';
import { repo, schema, type Transaction } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq } from 'drizzle-orm';
import type { z } from 'zod';

import { authorize, requireResource, resourceAccessFilter } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { requireFound, routerFor } from '../../http/orpc.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import {
  enqueueWithCompensation,
  getDataDomainBuildQueue,
  getDataDomainEnrichmentQueue,
} from '../../queue/producer.js';
import { assertConnectionSafety, callWren, wrenDryPlanSchema, wrenMdlSchema, wrenQuerySchema } from './wren-client.js';

const [os, dm, auditDd] = [routerFor(dataDomainsContract), repo.platform, domainAudit('data_domain')];
const netOpts = (c: Ctx) => ({ nodeEnv: c.config.NODE_ENV, allowlist: c.config.GENERATED_PRIVATE_HOST_ALLOWLIST });
type DataDomainRow = NonNullable<Awaited<ReturnType<typeof dm.getDataDomain>>>;
const syncServer = (tx: Transaction, r: DataDomainRow) =>
  repo.servers.upsertManagedServer(tx, {
    kind: 'data_domain',
    resourceId: r.id,
    slug: r.slug,
    ownerBusinessId: r.ownerBusinessId,
  });
const authDomain = async (c: Ctx, id: string, p: S.PermissionId, lv: 'read' | 'manage' = 'read') =>
  requireResource(c, await dm.getDataDomain(c.db, id), p, 'data_domain', lv, C.NOT_FOUND_MESSAGES.dataDomain);
const readDomain = async <T>(c: Ctx, id: string, fn: () => Promise<T>) => (
  await authDomain(c, id, 'data_domains.read'),
  fn()
);
const toDomain = async (c: Ctx, { connectionEncrypted, ownerBusinessId: _, ...rest }: DataDomainRow) => ({
  ...rest,
  maskedConnection: C.maskWrenConnection(
    await C.decryptSecrets(connectionEncrypted, c.config.APP_SECRET_KEY).catch(() => ({})),
  ),
});
const checkedConn = async (c: Ctx, r: Pick<DataDomainRow, 'datasource' | 'connectionEncrypted'>) => {
  const conn = await C.decryptSecrets(r.connectionEncrypted, c.config.APP_SECRET_KEY);
  await assertConnectionSafety(r.datasource, conn, netOpts(c));
  return conn;
};
const wrenErr = (d: { error: string; code?: string | undefined; phase?: string | null | undefined }) => ({
  ok: false as const,
  error: d.error,
  ...(d.code !== undefined && { code: d.code }),
  ...(d.phase && { phase: d.phase }),
});
const callW = <T extends z.ZodType>(
  c: Ctx,
  path: string,
  label: string,
  ms: number,
  body: Record<string, unknown>,
  s: T,
) => callWren(c.config.WREN_RUNTIME_URL, path, label, ms, body, s);
async function loadVer(c: Ctx, id: string, vid: string, msg = '版本不存在') {
  const v = await dm.getDataDomainVersion(c.db, vid);
  return v && v.dataDomainId === id ? v : C.fail('NOT_FOUND', msg);
}
async function loadProp(c: Ctx, id: string, pid: string) {
  const p = await dm.getDataDomainEnrichmentProposal(c.db, pid);
  return p && p.dataDomainId === id ? p : C.fail('NOT_FOUND', '提案不存在');
}
async function prepareSql(
  c: Ctx,
  id: string,
  vid: string,
  p: S.PermissionId,
  lv: 'read' | 'manage',
  msg: string,
  bid?: string,
) {
  const domain = await authDomain(c, id, p, lv);
  if (bid !== undefined)
    await requireResource(c, domain, 'data_domains.update', 'data_domain', 'manage', C.NOT_FOUND_MESSAGES.dataDomain);
  const ver = await loadVer(c, id, vid);
  if (ver.status !== 'ready' || !ver.mdlManifest?.trim()) C.fail('CONFLICT', msg);
  const properties =
    bid === undefined ? undefined : ((await dm.resolveDataDomainSessionProperties(c.db, id, bid)) ?? {});
  return { domain, ver, mdlManifest: ver.mdlManifest, properties };
}
function enqueueDd(c: Ctx, kind: 'build' | 'enrich', dataDomainId: string, id: string) {
  const onError = () =>
    c.log.warn(
      { dataDomainId, id },
      `data domain ${kind} enqueue failed (queue ${kind === 'build' ? S.DATA_DOMAIN_BUILDS_QUEUE : S.DATA_DOMAIN_ENRICHMENTS_QUEUE})`,
    );
  const compErr = () => c.log.warn({ dataDomainId, id }, `data domain ${kind} failed-state compensation failed`);
  if (kind === 'build')
    return enqueueWithCompensation({
      queue: getDataDomainBuildQueue(),
      jobName: 'build',
      jobId: id,
      payload: { dataDomainId, versionId: id },
      jobOptions: S.dataDomainBuildEnqueueOptions(id),
      verifyActive: true,
      isProgressedInDb: async () => (await dm.getDataDomainVersion(c.db, id))?.status !== 'queued',
      compensate: () => dm.failDataDomainVersionBuild(c.db, id, 'queued').then(() => undefined, compErr),
      onError,
      failureMessage: C.BUILD_ENQUEUE_FAILED_MESSAGE,
    });
  return enqueueWithCompensation({
    queue: getDataDomainEnrichmentQueue(),
    jobName: 'enrich',
    jobId: id,
    payload: { dataDomainId, proposalId: id },
    jobOptions: S.dataDomainEnrichmentEnqueueOptions(id),
    compensate: () =>
      dm.failDataDomainEnrichmentProposal(c.db, id, '生成任务入队失败', 'queued').then(() => undefined, compErr),
    onError,
    failureMessage: '生成任务入队失败，请稍后重试',
  });
}
async function runConnTest(
  c: Ctx,
  datasource: S.DataDomainDatasource,
  connection: Record<string, string>,
  target: string,
  ex: Record<string, unknown> = {},
) {
  await assertConnectionSafety(datasource, connection, netOpts(c));
  if (!c.config.WREN_RUNTIME_URL) C.fail('SERVICE_UNAVAILABLE', '连接测试服务未配置（WREN_RUNTIME_URL）');
  const res = await callW(
    c,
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
  await auditDd(c, 'connection_tested', target, { ...ex, datasource, ok: out.ok });
  return out;
}
function diffFiles(
  src: Record<string, string>,
  cand: Record<string, string> | null,
): Array<{ path: string; status: 'added' | 'removed' | 'modified' }> {
  if (!cand) return [];
  return [...new Set([...Object.keys(cand), ...Object.keys(src)])].flatMap((path) => {
    const status = !(path in src)
      ? 'added'
      : !(path in cand)
        ? 'removed'
        : cand[path] !== src[path]
          ? 'modified'
          : null;
    return status ? [{ path, status }] : [];
  });
}

export const dataDomainsRouter = os.router({
  list: os.list.handler(async ({ input: { query }, context: c }) => {
    const access = await resourceAccessFilter(c, 'data_domains.read', 'data_domain', 'read');
    const page = requireCursorPage(await dm.listDataDomainPage(c.db, { access, ...query }));
    return { items: await Promise.all(page.items.map((r) => toDomain(c, r))), nextCursor: page.nextCursor };
  }),
  create: os.create.handler(
    async ({
      input: {
        body: { connection, ...rest },
      },
      context: c,
    }) => {
      await authorize(c, 'data_domains.create');
      await assertConnectionSafety(rest.datasource, connection, netOpts(c));
      const [owner, connectionEncrypted] = [actorOf(c), await C.encryptSecrets(connection, c.config.APP_SECRET_KEY)];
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
    },
  ),
  testConnection: os.testConnection.handler(async ({ input: { body: b }, context: c }) => {
    await authorize(c, 'data_domains.create');
    return runConnTest(c, b.datasource, b.connection, b.datasource);
  }),
  testSavedConnection: os.testSavedConnection.handler(async ({ input: { params: p }, context: c }) => {
    const r = await authDomain(c, p.id, 'data_domains.build', 'manage');
    return runConnTest(c, r.datasource, await C.decryptSecrets(r.connectionEncrypted, c.config.APP_SECRET_KEY), r.id, {
      dataDomainId: r.id,
    });
  }),
  detail: os.detail.handler(async ({ input: { params }, context: c }) =>
    toDomain(c, await authDomain(c, params.id, 'data_domains.read')),
  ),
  update: os.update.handler(
    async ({
      input: {
        params: p,
        body: { connection, ...fields },
      },
      context: c,
    }) => {
      await authDomain(c, p.id, 'data_domains.update', 'manage');
      const row = requireFound(
        await c.db.transaction(async (tx) => {
          const ex = await dm.getDataDomainForUpdate(tx, p.id);
          if (!ex) return null;
          const nextDs = fields.datasource ?? ex.datasource;
          const dsChanged = nextDs !== ex.datasource;
          if (dsChanged && connection === undefined) C.fail('INVALID_INPUT', '更换数据源类型时必须重新填写连接配置');
          let nextEnc: string | undefined;
          if (connection !== undefined) {
            const nextConn = dsChanged
              ? connection
              : C.mergeWrenConnection(
                  await C.decryptSecrets(ex.connectionEncrypted, c.config.APP_SECRET_KEY),
                  connection,
                );
            await assertConnectionSafety(nextDs, nextConn, netOpts(c));
            nextEnc = await C.encryptSecrets(nextConn, c.config.APP_SECRET_KEY);
          }
          const upd = await dm.updateDataDomain(tx, p.id, {
            ...fields,
            ...(dsChanged && { onlineVersionId: null }),
            ...(nextEnc !== undefined && { connectionEncrypted: nextEnc }),
          });
          if (upd) await syncServer(tx, upd);
          return upd;
        }),
        'dataDomain',
      );
      await auditDd(c, 'updated', row.id, {
        slug: row.slug,
        datasource: row.datasource,
        connectionUpdated: connection !== undefined,
      });
      return toDomain(c, row);
    },
  ),
  remove: os.remove.handler(async ({ input: { params: p }, context: c }) => {
    await authDomain(c, p.id, 'data_domains.delete', 'manage');
    const ok = await c.db.transaction(async (tx) => {
      if (!(await dm.deleteDataDomain(tx, p.id))) return false;
      await repo.servers.deleteManagedServer(tx, { kind: 'data_domain', resourceId: p.id });
      return true;
    });
    if (!ok) C.notFound('dataDomain');
    await auditDd(c, 'deleted', p.id);
  }),
  versions: os.versions.handler(({ input: { params: p }, context: c }) =>
    readDomain(c, p.id, () => dm.listDataDomainVersions(c.db, p.id)),
  ),
  versionDetail: os.versionDetail.handler(({ input: { params: p }, context: c }) =>
    readDomain(c, p.id, () => loadVer(c, p.id, p.versionId)),
  ),
  createVersion: os.createVersion.handler(async ({ input: { params: p, body: b }, context: c }) => {
    const dom = await authDomain(c, p.id, 'data_domains.build', 'manage');
    const valid = C.validateWrenProjectFiles(b.projectFiles, { expectedDatasource: dom.datasource });
    if (!valid.ok) C.fail('INVALID_INPUT', valid.error);
    const v = requireFound(await dm.createDataDomainVersion(c.db, p.id, b.projectFiles), 'dataDomain');
    await enqueueDd(c, 'build', v.dataDomainId, v.id);
    await auditDd(c, 'version.created', v.id, { dataDomainId: p.id });
    return v;
  }),
  generateMdl: os.generateMdl.handler(async ({ input: { params: p }, context: c }) => {
    const r = await authDomain(c, p.id, 'data_domains.build', 'manage');
    const res = await callW(
      c,
      '/generate-mdl',
      '结构反射',
      60_000,
      { datasource: r.datasource, connection: await checkedConn(c, r) },
      wrenMdlSchema,
    );
    if (res.kind === 'unavailable') C.fail('SERVICE_UNAVAILABLE', res.error);
    if (!res.data.ok) C.fail('INVALID_INPUT', res.data.error);
    const d = res.data;
    const v = requireFound(
      await dm.insertReadyDataDomainVersion(c.db, p.id, d.projectFiles, d.mdlManifest, d.log, d.logTruncated),
      'dataDomain',
    );
    await auditDd(c, 'mdl_generated', v.id, { dataDomainId: p.id, fileCount: Object.keys(d.projectFiles).length });
    return v;
  }),
  rebuildVersion: os.rebuildVersion.handler(async ({ input: { params: p }, context: c }) => {
    await authDomain(c, p.id, 'data_domains.build', 'manage');
    const req = await dm.requeueDataDomainVersionBuild(c.db, p.id, p.versionId);
    if (!req) {
      await loadVer(c, p.id, p.versionId);
      C.fail('CONFLICT', '只有构建失败的版本才能重新构建');
    }
    await enqueueDd(c, 'build', p.id, req.id);
    await auditDd(c, 'version.rebuild_requested', req.id, { dataDomainId: p.id });
    return req;
  }),
  dryPlan: os.dryPlan.handler(async ({ input: { params: p, body: b }, context: c }) => {
    const { domain, mdlManifest, properties } = await prepareSql(
      c,
      p.id,
      p.versionId,
      'data_domains.read',
      'read',
      '只有构建就绪的版本才能执行 SQL 校验',
      b.businessId,
    );
    const body = {
      mdlManifest,
      datasource: domain.datasource,
      sql: b.sql,
      ...(properties !== undefined && { properties }),
    };
    const res = await callW(c, '/dry-plan', 'SQL 校验', 15_000, body, wrenDryPlanSchema);
    if (res.kind === 'unavailable') C.fail('SERVICE_UNAVAILABLE', res.error);
    return res.data.ok ? res.data : wrenErr(res.data);
  }),
  previewQuery: os.previewQuery.handler(async ({ input: { params: p, body: b }, context: c }) => {
    const { domain, ver, mdlManifest, properties } = await prepareSql(
      c,
      p.id,
      p.versionId,
      'data_domains.build',
      'manage',
      '只有构建就绪的版本才能执行预览查询',
      b.businessId,
    );
    const [connection, t0] = [await checkedConn(c, domain), Date.now()];
    const qBody = {
      mdlManifest,
      datasource: domain.datasource,
      connection,
      sql: b.sql,
      maxRows: b.maxRows,
      properties: properties ?? {},
    };
    const res = await callW(c, '/query', '预览查询', 30_000, qBody, wrenQuerySchema);
    const logQ = (status: 'ok' | 'error', rowCount: number | null, errorMessage: string) =>
      dm.writeDataDomainQueryLog(c.db, {
        dataDomainId: p.id,
        versionId: ver.id,
        serverId: 'preview',
        runId: `preview:${c.requestId}`,
        actorBusinessId: actorOf(c),
        sqlSummary: b.sql.slice(0, 500),
        rowCount,
        status,
        errorMessage,
        durationMs: Date.now() - t0,
      });
    if (res.kind === 'unavailable') {
      await logQ('error', null, res.error);
      C.fail('SERVICE_UNAVAILABLE', res.error);
    }
    const d = res.data;
    if (d.ok) {
      if (
        d.rowCount !== d.rows.length ||
        d.rows.length > b.maxRows ||
        d.rows.some((r) => r.length !== d.columns.length)
      ) {
        await logQ('error', null, '预览查询响应结构异常');
        C.fail('SERVICE_UNAVAILABLE', '预览查询服务响应异常');
      }
      await logQ('ok', d.rowCount, '');
      await auditDd(c, 'preview_queried', ver.id, { dataDomainId: p.id, status: 'ok', rowCount: d.rowCount });
      return d;
    }
    await logQ('error', null, d.error);
    await auditDd(c, 'preview_queried', ver.id, { dataDomainId: p.id, status: 'error' });
    return wrenErr(d);
  }),
  publish: os.publish.handler(async ({ input: { params: p, body: b }, context: c }) => {
    await authDomain(c, p.id, 'data_domains.publish', 'manage');
    const pub = requireFound(await dm.publishDataDomainVersion(c.db, p.id, b.versionId), 'dataDomain');
    await auditDd(c, 'published', pub.id, { versionId: b.versionId });
    return toDomain(c, pub);
  }),
  identities: os.identities.handler(({ input: { params: p }, context: c }) =>
    readDomain(c, p.id, () => dm.listDataDomainIdentities(c.db, p.id)),
  ),
  queryLogs: os.queryLogs.handler(({ input: { params: p, query: q }, context: c }) =>
    readDomain(c, p.id, async () =>
      requireCursorPage(
        await dm.listDataDomainQueryLogs(c.db, {
          dataDomainId: p.id,
          limit: q.limit,
          ...cursorOption(q.cursor),
          ...(q.status !== undefined && { status: q.status }),
          ...(q.runId !== undefined && { runId: q.runId }),
        }),
      ),
    ),
  ),
  approvals: os.approvals.handler(({ input: { params: p, query: q }, context: c }) =>
    readDomain(c, p.id, async () =>
      requireCursorPage(
        await dm.listDataDomainQueryApprovals(c.db, {
          dataDomainId: p.id,
          limit: q.limit,
          ...cursorOption(q.cursor),
          ...(q.status !== undefined && { status: q.status }),
        }),
      ),
    ),
  ),
  decideApproval: os.decideApproval.handler(async ({ input: { params: p, body: b }, context: c }) => {
    await authDomain(c, p.id, 'data_domains.update', 'manage');
    const status = b.decision === 'approve' ? 'approved' : 'rejected';
    const upd = await dm.decideDataDomainQueryApproval(c.db, {
      dataDomainId: p.id,
      approvalId: p.approvalId,
      status,
      decidedByBusinessId: actorOf(c),
      note: b.note,
    });
    if (!upd) {
      const a = schema.dataDomainQueryApprovals;
      const [ex] = await c.db
        .select({ id: a.id })
        .from(a)
        .where(and(eq(a.id, p.approvalId), eq(a.dataDomainId, p.id)))
        .limit(1);
      C.fail(ex ? 'CONFLICT' : 'NOT_FOUND', ex ? '审批不存在或已处理' : '查询审批记录不存在');
    }
    await auditDd(c, 'query.approval_decided', upd.id, { dataDomainId: p.id, status, note: b.note.slice(0, 200) });
    return upd;
  }),
  upsertIdentity: os.upsertIdentity.handler(async ({ input: { params: p, body: b }, context: c }) => {
    await authDomain(c, p.id, 'data_domains.update', 'manage');
    if (!(await repo.access.hasBusinessHistory(c.db, p.businessId))) C.fail('INVALID_INPUT', '业务账号不存在');
    const saved = await dm.upsertDataDomainIdentity(c.db, p.id, p.businessId, b.properties);
    await auditDd(c, 'identity.upserted', `${p.id}:${p.businessId}`, {
      dataDomainId: p.id,
      businessId: p.businessId,
      propertyKeys: Object.keys(b.properties),
    });
    return saved;
  }),
  removeIdentity: os.removeIdentity.handler(async ({ input: { params: p }, context: c }) => {
    await authDomain(c, p.id, 'data_domains.update', 'manage');
    if (!(await dm.deleteDataDomainIdentity(c.db, p.id, p.businessId))) C.fail('NOT_FOUND', '身份策略不存在');
    await auditDd(c, 'identity.removed', `${p.id}:${p.businessId}`, { dataDomainId: p.id, businessId: p.businessId });
  }),
  enrich: os.enrich.handler(async ({ input: { params: p, body: b }, context: c }) => {
    await authDomain(c, p.id, 'data_domains.build', 'manage');
    const src = await loadVer(c, p.id, b.sourceVersionId, '源版本不存在');
    if (src.status !== 'ready') C.fail('CONFLICT', '只能基于已就绪的版本生成 enrich 提案');
    const knowledgeBaseIds = [...new Set(b.knowledgeBaseIds)];
    for (const kbId of knowledgeBaseIds)
      await requireResource(
        c,
        await repo.knowledge.getBase(c.db, kbId),
        'knowledge.read',
        'knowledge_base',
        'read',
        C.KNOWLEDGE_BASE_NOT_FOUND_MESSAGE,
      );
    const prop = requireFound(
      await dm.createDataDomainEnrichmentProposal(c.db, {
        dataDomainId: p.id,
        sourceVersionId: src.id,
        instruction: b.instruction,
        createdBy: actorOf(c),
        knowledgeBaseIds,
      }),
      'dataDomain',
    );
    await enqueueDd(c, 'enrich', p.id, prop.id);
    await auditDd(c, 'enrichment.requested', prop.id, {
      dataDomainId: p.id,
      sourceVersionId: src.id,
      knowledgeBaseIds,
    });
    return prop;
  }),
  proposals: os.proposals.handler(({ input: { params: p }, context: c }) =>
    readDomain(c, p.id, () => dm.listDataDomainEnrichmentProposals(c.db, p.id)),
  ),
  proposalDetail: os.proposalDetail.handler(({ input: { params: p }, context: c }) =>
    readDomain(c, p.id, async () => {
      const prop = await loadProp(c, p.id, p.proposalId);
      const src = (await dm.getDataDomainVersion(c.db, prop.sourceVersionId))?.projectFiles ?? {};
      return { ...prop, projectFiles: prop.projectFiles ?? {}, changedFiles: diffFiles(src, prop.projectFiles) };
    }),
  ),
  decideProposal: os.decideProposal.handler(async ({ input: { params: p, body: b }, context: c }) => {
    const dom = await authDomain(c, p.id, 'data_domains.build', 'manage');
    const prop = await loadProp(c, p.id, p.proposalId);
    if (prop.status !== 'ready') C.fail('CONFLICT', '提案当前状态不可决策');
    const base = { id: prop.id, dataDomainId: p.id, decidedBy: actorOf(c) };
    if (b.decision === 'reject') {
      const upd =
        (await dm.decideDataDomainEnrichmentProposal(c.db, { ...base, status: 'rejected' })) ??
        C.fail('CONFLICT', '提案状态已变化，请刷新重试');
      await auditDd(c, 'enrichment.decided', upd.id, { dataDomainId: p.id, decision: 'reject' });
      return { proposal: upd, version: null };
    }
    const files = prop.projectFiles ?? {};
    const valid = C.validateWrenProjectFiles(files, { expectedDatasource: dom.datasource });
    if (!valid.ok) C.fail('INVALID_INPUT', valid.error);
    const applied = await c.db.transaction(async (tx) => {
      if (!(await dm.lockDataDomainShare(tx, p.id))) return 'missing' as const;
      const decided = await dm.decideDataDomainEnrichmentProposal(tx, { ...base, status: 'approved' });
      return decided ? { decided, version: await dm.insertDataDomainVersion(tx, p.id, files) } : null;
    });
    if (applied === 'missing') C.notFound('dataDomain');
    if (!applied) C.fail('CONFLICT', '提案状态已变化，请刷新重试');
    await enqueueDd(c, 'build', p.id, applied.version.id);
    await auditDd(c, 'enrichment.decided', applied.decided.id, {
      dataDomainId: p.id,
      decision: 'approve',
      versionId: applied.version.id,
    });
    return { proposal: applied.decided, version: applied.version };
  }),
});
