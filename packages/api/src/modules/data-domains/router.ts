import { dataDomainsContract } from '@agentport/contract/data-domains';
import {
  BUILD_ENQUEUE_FAILED_MESSAGE,
  decryptSecrets,
  encryptSecrets,
  fail,
  KNOWLEDGE_BASE_NOT_FOUND_MESSAGE,
  maskWrenConnection,
  mergeWrenConnection,
  NOT_FOUND_MESSAGES,
  validateWrenProjectFiles,
} from '@agentport/core';
import { repo, schema } from '@agentport/db';
import {
  DATA_DOMAIN_BUILDS_QUEUE,
  DATA_DOMAIN_ENRICHMENTS_QUEUE,
  dataDomainBuildEnqueueOptions,
  dataDomainConnectionTestResultSchema,
  type DataDomainDatasource,
  dataDomainEnrichmentEnqueueOptions,
  isActiveJobState,
  type PermissionId,
} from '@agentport/shared';
import { and, eq } from 'drizzle-orm';

import { authorize, requireResource, resourceAccessFilter } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, isoPage, requireCursorPage } from '../../http/pagination.js';
import { isoDates, omitIso } from '../../lib/iso.js';
import { getDataDomainBuildQueue, getDataDomainEnrichmentQueue } from '../../queue/producer.js';
import { assertConnectionSafety, callWren, wrenDryPlanSchema, wrenMdlSchema, wrenQuerySchema } from './wren-client.js';

const os = routerFor(dataDomainsContract);
const dm = repo.platform;
const auditDd = domainAudit('data_domain');

const netOpts = (ctx: RequestContext) => ({
  nodeEnv: ctx.config.NODE_ENV,
  allowlist: ctx.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
});

type DataDomainRow = NonNullable<Awaited<ReturnType<typeof dm.getDataDomain>>>;

async function toDomain(row: DataDomainRow, secretKey: string) {
  const conn = await decryptSecrets(row.connectionEncrypted, secretKey).catch(() => ({}));
  return {
    ...omitIso(row, ['connectionEncrypted', 'ownerBusinessId']),
    maskedConnection: maskWrenConnection(conn),
  };
}

const authDomain = async (ctx: RequestContext, id: string, perm: PermissionId, level: 'read' | 'manage' = 'read') =>
  requireResource(ctx, await dm.getDataDomain(ctx.db, id), perm, 'data_domain', level, NOT_FOUND_MESSAGES.dataDomain);

async function loadReadyVersion(id: string, versionId: string, notReadyMsg: string, ctx: RequestContext) {
  const ver = await dm.getDataDomainVersion(ctx.db, versionId);
  if (!ver || ver.dataDomainId !== id) fail('NOT_FOUND', '版本不存在');
  if (ver.status !== 'ready' || !ver.mdlManifest?.trim()) fail('CONFLICT', notReadyMsg);
  return { ver, mdlManifest: ver.mdlManifest };
}

async function enqueueBuild(ctx: RequestContext, dataDomainId: string, versionId: string) {
  const queue = getDataDomainBuildQueue();
  try {
    const existing = await queue.getJob(versionId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'completed' || state === 'failed') {
        await existing.remove().catch(() => undefined);
      }
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await queue.add('build', { dataDomainId, versionId }, dataDomainBuildEnqueueOptions(versionId));
      const after = await queue.getJob(versionId);
      const state = after ? await after.getState() : null;
      if (state !== null && isActiveJobState(state)) return;
      if (state === null || state === 'completed' || state === 'failed') {
        const cur = await dm.getDataDomainVersion(ctx.db, versionId);
        if (cur && cur.status !== 'queued') return;
        if (attempt === 0 && after) {
          await after.remove().catch(() => undefined);
          continue;
        }
      }
      throw new Error(`data domain build job ${versionId} not active after enqueue (state=${state ?? 'missing'})`);
    }
  } catch {
    await dm
      .failDataDomainVersionBuild(ctx.db, versionId, 'queued')
      .catch(() => ctx.log.warn({ dataDomainId, versionId }, 'data domain version failed-state compensation failed'));
    ctx.log.warn({ dataDomainId, versionId }, `data domain build enqueue failed (queue ${DATA_DOMAIN_BUILDS_QUEUE})`);
    fail('SERVICE_UNAVAILABLE', BUILD_ENQUEUE_FAILED_MESSAGE);
  }
}

async function createAndBuildVersion(ctx: RequestContext, id: string, files: Record<string, string>) {
  const v = await dm.createDataDomainVersion(ctx.db, id, files);
  if (!v) fail('NOT_FOUND', NOT_FOUND_MESSAGES.dataDomain);
  await enqueueBuild(ctx, v.dataDomainId, v.id);
  return isoDates(v);
}

const loadProposal = async (ctx: RequestContext, id: string, proposalId: string) => {
  const p = await dm.getDataDomainEnrichmentProposal(ctx.db, proposalId);
  if (!p || p.dataDomainId !== id) fail('NOT_FOUND', '提案不存在');
  return p;
};

async function runConnectionTest(
  ctx: RequestContext,
  datasource: DataDomainDatasource,
  connection: Record<string, string>,
  target: string,
  extraAudit: Record<string, unknown> = {},
) {
  await assertConnectionSafety(datasource, connection, netOpts(ctx));
  if (!ctx.config.WREN_RUNTIME_URL) fail('SERVICE_UNAVAILABLE', '连接测试服务未配置（WREN_RUNTIME_URL）');
  const res = await callWren(
    ctx.config.WREN_RUNTIME_URL,
    '/test-connection',
    '连接测试',
    15_000,
    { datasource, connection },
    dataDomainConnectionTestResultSchema,
  );
  const out =
    res.kind === 'unavailable'
      ? { ok: false, error: res.error }
      : res.data.error === undefined
        ? { ok: res.data.ok }
        : res.data;
  await auditDd(ctx, 'connection_tested', target, { ...extraAudit, datasource, ok: out.ok });
  return out;
}

export const dataDomainsRouter = os.router({
  list: os.list.handler(async ({ input, context: ctx }) => {
    const access = await resourceAccessFilter(ctx, 'data_domains.read', 'data_domain', 'read');
    const page = requireCursorPage(await dm.listDataDomainPage(ctx.db, { access, ...input.query }));
    return {
      items: await Promise.all(page.items.map((r) => toDomain(r, ctx.config.APP_SECRET_KEY))),
      nextCursor: page.nextCursor,
    };
  }),
  create: os.create.handler(
    async ({
      input: {
        body: { connection, ...rest },
      },
      context: ctx,
    }) => {
      await authorize(ctx, 'data_domains.create');
      await assertConnectionSafety(rest.datasource, connection, netOpts(ctx));
      const owner = actorOf(ctx);
      const connectionEncrypted = await encryptSecrets(connection, ctx.config.APP_SECRET_KEY);
      const row = await ctx.db.transaction(async (tx) => {
        const created = await dm.createDataDomain(tx, {
          ...rest,
          connectionEncrypted,
          createdBy: owner,
          ownerBusinessId: owner,
        });
        await repo.servers.upsertManagedServer(tx, {
          kind: 'data_domain',
          resourceId: created.id,
          slug: created.slug,
          ownerBusinessId: created.ownerBusinessId,
        });
        return created;
      });
      await auditDd(ctx, 'created', row.id, {
        slug: row.slug,
        datasource: row.datasource,
        queryApprovalMode: row.queryApprovalMode,
      });
      return toDomain(row, ctx.config.APP_SECRET_KEY);
    },
  ),
  testConnection: os.testConnection.handler(async ({ input, context: ctx }) => {
    await authorize(ctx, 'data_domains.create');
    return runConnectionTest(ctx, input.body.datasource, input.body.connection, input.body.datasource);
  }),
  testSavedConnection: os.testSavedConnection.handler(async ({ input, context: ctx }) => {
    const row = await authDomain(ctx, input.params.id, 'data_domains.build', 'manage');
    const connection = await decryptSecrets(row.connectionEncrypted, ctx.config.APP_SECRET_KEY);
    return runConnectionTest(ctx, row.datasource, connection, row.id, { dataDomainId: row.id });
  }),
  detail: os.detail.handler(async ({ input, context: ctx }) =>
    toDomain(await authDomain(ctx, input.params.id, 'data_domains.read'), ctx.config.APP_SECRET_KEY),
  ),
  update: os.update.handler(
    async ({
      input: {
        params: { id },
        body: { connection, ...fields },
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.update', 'manage');
      const row = await ctx.db.transaction(async (tx) => {
        const existing = await dm.getDataDomainForUpdate(tx, id);
        if (!existing) return null;
        const nextDatasource = fields.datasource ?? existing.datasource;
        const datasourceChanged = nextDatasource !== existing.datasource;
        if (datasourceChanged && connection === undefined) {
          fail('INVALID_INPUT', '更换数据源类型时必须重新填写连接配置');
        }
        let nextEncrypted: string | undefined;
        if (connection !== undefined) {
          const nextConn = datasourceChanged
            ? connection
            : mergeWrenConnection(
                await decryptSecrets(existing.connectionEncrypted, ctx.config.APP_SECRET_KEY),
                connection,
              );
          await assertConnectionSafety(nextDatasource, nextConn, netOpts(ctx));
          nextEncrypted = await encryptSecrets(nextConn, ctx.config.APP_SECRET_KEY);
        }
        const updated = await dm.updateDataDomain(tx, id, {
          ...fields,
          ...(datasourceChanged ? { onlineVersionId: null } : {}),
          ...(nextEncrypted === undefined ? {} : { connectionEncrypted: nextEncrypted }),
        });
        if (!updated) return null;
        await repo.servers.upsertManagedServer(tx, {
          kind: 'data_domain',
          resourceId: updated.id,
          slug: updated.slug,
          ownerBusinessId: updated.ownerBusinessId,
        });
        return updated;
      });
      if (!row) fail('NOT_FOUND', NOT_FOUND_MESSAGES.dataDomain);
      await auditDd(ctx, 'updated', row.id, {
        slug: row.slug,
        datasource: row.datasource,
        connectionUpdated: connection !== undefined,
      });
      return toDomain(row, ctx.config.APP_SECRET_KEY);
    },
  ),
  remove: os.remove.handler(
    async ({
      input: {
        params: { id },
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.delete', 'manage');
      const ok = await ctx.db.transaction(async (tx) => {
        if (!(await dm.deleteDataDomain(tx, id))) return false;
        await repo.servers.deleteManagedServer(tx, { kind: 'data_domain', resourceId: id });
        return true;
      });
      if (!ok) fail('NOT_FOUND', NOT_FOUND_MESSAGES.dataDomain);
      await auditDd(ctx, 'deleted', id);
      return undefined;
    },
  ),
  versions: os.versions.handler(
    async ({
      input: {
        params: { id },
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.read');
      return (await dm.listDataDomainVersions(ctx.db, id)).map((r) => isoDates(r));
    },
  ),
  versionDetail: os.versionDetail.handler(
    async ({
      input: {
        params: { id, versionId },
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.read');
      const v = await dm.getDataDomainVersion(ctx.db, versionId);
      if (!v || v.dataDomainId !== id) fail('NOT_FOUND', '版本不存在');
      return isoDates(v);
    },
  ),
  createVersion: os.createVersion.handler(
    async ({
      input: {
        params: { id },
        body,
      },
      context: ctx,
    }) => {
      const domain = await authDomain(ctx, id, 'data_domains.build', 'manage');
      const valid = validateWrenProjectFiles(body.projectFiles, { expectedDatasource: domain.datasource });
      if (!valid.ok) fail('INVALID_INPUT', valid.error);
      const version = await createAndBuildVersion(ctx, id, body.projectFiles);
      await auditDd(ctx, 'version.created', version.id, { dataDomainId: id });
      return version;
    },
  ),
  generateMdl: os.generateMdl.handler(
    async ({
      input: {
        params: { id },
      },
      context: ctx,
    }) => {
      const row = await authDomain(ctx, id, 'data_domains.build', 'manage');
      const connection = await decryptSecrets(row.connectionEncrypted, ctx.config.APP_SECRET_KEY);
      await assertConnectionSafety(row.datasource, connection, netOpts(ctx));
      const res = await callWren(
        ctx.config.WREN_RUNTIME_URL,
        '/generate-mdl',
        '结构反射',
        60_000,
        { datasource: row.datasource, connection },
        wrenMdlSchema,
      );
      if (res.kind === 'unavailable') fail('SERVICE_UNAVAILABLE', res.error);
      if (!res.data.ok) fail('INVALID_INPUT', res.data.error);
      const version = await dm.insertReadyDataDomainVersion(
        ctx.db,
        id,
        res.data.projectFiles,
        res.data.mdlManifest,
        res.data.log,
        res.data.logTruncated,
      );
      if (!version) fail('NOT_FOUND', NOT_FOUND_MESSAGES.dataDomain);
      await auditDd(ctx, 'mdl_generated', version.id, {
        dataDomainId: id,
        fileCount: Object.keys(res.data.projectFiles).length,
      });
      return isoDates(version);
    },
  ),
  rebuildVersion: os.rebuildVersion.handler(
    async ({
      input: {
        params: { id, versionId },
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.build', 'manage');
      const requeued = await dm.requeueDataDomainVersionBuild(ctx.db, id, versionId);
      if (!requeued) {
        const cur = await dm.getDataDomainVersion(ctx.db, versionId);
        if (!cur || cur.dataDomainId !== id) fail('NOT_FOUND', '版本不存在');
        fail('CONFLICT', '只有构建失败的版本才能重新构建');
      }
      await enqueueBuild(ctx, id, requeued.id);
      await auditDd(ctx, 'version.rebuild_requested', requeued.id, { dataDomainId: id });
      return isoDates(requeued);
    },
  ),
  dryPlan: os.dryPlan.handler(
    async ({
      input: {
        params: { id, versionId },
        body,
      },
      context: ctx,
    }) => {
      const domain = await authDomain(ctx, id, 'data_domains.read');
      if (body.businessId !== undefined) await authDomain(ctx, id, 'data_domains.update', 'manage');
      const { mdlManifest } = await loadReadyVersion(id, versionId, '只有构建就绪的版本才能执行 SQL 校验', ctx);
      const properties =
        body.businessId === undefined
          ? undefined
          : ((await dm.resolveDataDomainSessionProperties(ctx.db, id, body.businessId)) ?? {});
      const res = await callWren(
        ctx.config.WREN_RUNTIME_URL,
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
      if (res.kind === 'unavailable') fail('SERVICE_UNAVAILABLE', res.error);
      if (res.data.ok) return res.data;
      return {
        ok: false as const,
        error: res.data.error,
        ...(res.data.code === undefined ? {} : { code: res.data.code }),
        ...(res.data.phase ? { phase: res.data.phase } : {}),
      };
    },
  ),
  previewQuery: os.previewQuery.handler(
    async ({
      input: {
        params: { id, versionId },
        body,
      },
      context: ctx,
    }) => {
      const domain = await authDomain(ctx, id, 'data_domains.build', 'manage');
      if (body.businessId !== undefined) {
        await requireResource(
          ctx,
          domain,
          'data_domains.update',
          'data_domain',
          'manage',
          NOT_FOUND_MESSAGES.dataDomain,
        );
      }
      const { ver, mdlManifest } = await loadReadyVersion(id, versionId, '只有构建就绪的版本才能执行预览查询', ctx);
      const connection = await decryptSecrets(domain.connectionEncrypted, ctx.config.APP_SECRET_KEY);
      await assertConnectionSafety(domain.datasource, connection, netOpts(ctx));
      const properties =
        body.businessId === undefined
          ? {}
          : ((await dm.resolveDataDomainSessionProperties(ctx.db, id, body.businessId)) ?? {});
      const started = Date.now();
      const res = await callWren(
        ctx.config.WREN_RUNTIME_URL,
        '/query',
        '预览查询',
        30_000,
        {
          mdlManifest,
          datasource: domain.datasource,
          connection,
          sql: body.sql,
          maxRows: body.maxRows,
          properties,
        },
        wrenQuerySchema,
      );
      const durationMs = Date.now() - started;
      const writePreviewLog = (status: 'ok' | 'error', rowCount: number | null, errorMessage: string) =>
        dm.writeDataDomainQueryLog(ctx.db, {
          dataDomainId: id,
          versionId: ver.id,
          serverId: 'preview',
          runId: `preview:${ctx.requestId}`,
          actorBusinessId: actorOf(ctx),
          sqlSummary: body.sql.slice(0, 500),
          rowCount,
          status,
          errorMessage,
          durationMs,
        });
      if (res.kind === 'unavailable') {
        await writePreviewLog('error', null, res.error);
        fail('SERVICE_UNAVAILABLE', res.error);
      }
      const d = res.data;
      if (d.ok) {
        const { columns, rows, rowCount } = d;
        if (rowCount !== rows.length || rows.length > body.maxRows || rows.some((r) => r.length !== columns.length)) {
          await writePreviewLog('error', null, '预览查询响应结构异常');
          fail('SERVICE_UNAVAILABLE', '预览查询服务响应异常');
        }
        await writePreviewLog('ok', rowCount, '');
        await auditDd(ctx, 'preview_queried', ver.id, { dataDomainId: id, status: 'ok', rowCount });
        return d;
      }
      await writePreviewLog('error', null, d.error);
      await auditDd(ctx, 'preview_queried', ver.id, { dataDomainId: id, status: 'error' });
      return {
        ok: false as const,
        error: d.error,
        ...(d.code === undefined ? {} : { code: d.code }),
        ...(d.phase ? { phase: d.phase } : {}),
      };
    },
  ),
  publish: os.publish.handler(
    async ({
      input: {
        params: { id },
        body,
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.publish', 'manage');
      const published = await dm.publishDataDomainVersion(ctx.db, id, body.versionId);
      if (!published) fail('NOT_FOUND', NOT_FOUND_MESSAGES.dataDomain);
      await auditDd(ctx, 'published', published.id, { versionId: body.versionId });
      return toDomain(published, ctx.config.APP_SECRET_KEY);
    },
  ),
  identities: os.identities.handler(
    async ({
      input: {
        params: { id },
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.read');
      return (await dm.listDataDomainIdentities(ctx.db, id)).map((r) => isoDates(r));
    },
  ),
  queryLogs: os.queryLogs.handler(
    async ({
      input: {
        params: { id },
        query: { cursor, limit, status, runId },
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.read');
      return isoPage(
        await dm.listDataDomainQueryLogs(ctx.db, {
          dataDomainId: id,
          limit,
          ...cursorOption(cursor),
          ...(status === undefined ? {} : { status }),
          ...(runId === undefined ? {} : { runId }),
        }),
      );
    },
  ),
  approvals: os.approvals.handler(
    async ({
      input: {
        params: { id },
        query: { cursor, limit, status },
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.read');
      return isoPage(
        await dm.listDataDomainQueryApprovals(ctx.db, {
          dataDomainId: id,
          limit,
          ...cursorOption(cursor),
          ...(status === undefined ? {} : { status }),
        }),
      );
    },
  ),
  decideApproval: os.decideApproval.handler(
    async ({
      input: {
        params: { id, approvalId },
        body,
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.update', 'manage');
      const status = body.decision === 'approve' ? 'approved' : 'rejected';
      const updated = await dm.decideDataDomainQueryApproval(ctx.db, {
        dataDomainId: id,
        approvalId,
        status,
        decidedByBusinessId: actorOf(ctx),
        note: body.note,
      });
      if (!updated) {
        const [exists] = await ctx.db
          .select({ id: schema.dataDomainQueryApprovals.id })
          .from(schema.dataDomainQueryApprovals)
          .where(
            and(
              eq(schema.dataDomainQueryApprovals.id, approvalId),
              eq(schema.dataDomainQueryApprovals.dataDomainId, id),
            ),
          )
          .limit(1);
        if (!exists) fail('NOT_FOUND', '查询审批记录不存在');
        fail('CONFLICT', '审批不存在或已处理');
      }
      await repo.audit.writeAudit(ctx.db, ctx.log, {
        actor: actorOf(ctx),
        actorKind: 'user',
        action: 'data_domain.query.approval_decided',
        target: updated.id,
        status: 'ok',
        durationMs: 0,
        requestId: ctx.requestId,
        input: { dataDomainId: id, status, note: body.note.slice(0, 200) },
      });
      return isoDates(updated);
    },
  ),
  upsertIdentity: os.upsertIdentity.handler(
    async ({
      input: {
        params: { id, businessId },
        body,
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.update', 'manage');
      if (!(await repo.access.hasBusinessHistory(ctx.db, businessId))) {
        fail('INVALID_INPUT', '业务账号不存在');
      }
      const saved = await dm.upsertDataDomainIdentity(ctx.db, id, businessId, body.properties);
      await auditDd(ctx, 'identity.upserted', `${id}:${businessId}`, {
        dataDomainId: id,
        businessId,
        propertyKeys: Object.keys(body.properties),
      });
      return isoDates(saved);
    },
  ),
  removeIdentity: os.removeIdentity.handler(
    async ({
      input: {
        params: { id, businessId },
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.update', 'manage');
      if (!(await dm.deleteDataDomainIdentity(ctx.db, id, businessId))) fail('NOT_FOUND', '身份策略不存在');
      await auditDd(ctx, 'identity.removed', `${id}:${businessId}`, { dataDomainId: id, businessId });
      return undefined;
    },
  ),
  enrich: os.enrich.handler(
    async ({
      input: {
        params: { id },
        body,
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.build', 'manage');
      const src = await dm.getDataDomainVersion(ctx.db, body.sourceVersionId);
      if (!src || src.dataDomainId !== id) fail('NOT_FOUND', '源版本不存在');
      if (src.status !== 'ready') fail('CONFLICT', '只能基于已就绪的版本生成 enrich 提案');
      const knowledgeBaseIds = [...new Set(body.knowledgeBaseIds)];
      for (const kbId of knowledgeBaseIds) {
        await requireResource(
          ctx,
          await repo.knowledge.getBase(ctx.db, kbId),
          'knowledge.read',
          'knowledge_base',
          'read',
          KNOWLEDGE_BASE_NOT_FOUND_MESSAGE,
        );
      }
      const proposal = await dm.createDataDomainEnrichmentProposal(ctx.db, {
        dataDomainId: id,
        sourceVersionId: src.id,
        instruction: body.instruction,
        createdBy: actorOf(ctx),
        knowledgeBaseIds,
      });
      if (!proposal) fail('NOT_FOUND', NOT_FOUND_MESSAGES.dataDomain);
      try {
        await getDataDomainEnrichmentQueue().add(
          'enrich',
          { dataDomainId: id, proposalId: proposal.id },
          dataDomainEnrichmentEnqueueOptions(proposal.id),
        );
      } catch {
        await dm
          .failDataDomainEnrichmentProposal(ctx.db, proposal.id, '生成任务入队失败', 'queued')
          .catch(() =>
            ctx.log.warn(
              { dataDomainId: id, proposalId: proposal.id },
              'data domain enrichment proposal failed-state compensation failed',
            ),
          );
        ctx.log.warn(
          { dataDomainId: id, proposalId: proposal.id },
          `data domain enrichment enqueue failed (queue ${DATA_DOMAIN_ENRICHMENTS_QUEUE})`,
        );
        fail('SERVICE_UNAVAILABLE', '生成任务入队失败，请稍后重试');
      }
      await auditDd(ctx, 'enrichment.requested', proposal.id, {
        dataDomainId: id,
        sourceVersionId: src.id,
        knowledgeBaseIds,
      });
      return isoDates(proposal);
    },
  ),
  proposals: os.proposals.handler(
    async ({
      input: {
        params: { id },
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.read');
      return (await dm.listDataDomainEnrichmentProposals(ctx.db, id)).map((r) => isoDates(r));
    },
  ),
  proposalDetail: os.proposalDetail.handler(
    async ({
      input: {
        params: { id, proposalId },
      },
      context: ctx,
    }) => {
      await authDomain(ctx, id, 'data_domains.read');
      const p = await loadProposal(ctx, id, proposalId);
      const src = (await dm.getDataDomainVersion(ctx.db, p.sourceVersionId))?.projectFiles ?? {};
      const cand = p.projectFiles;
      const changedFiles = !cand
        ? []
        : [
            ...Object.keys(cand)
              .filter((k) => !(k in src))
              .map((path) => ({ path, status: 'added' as const })),
            ...Object.keys(src)
              .filter((k) => !(k in cand))
              .map((path) => ({ path, status: 'removed' as const })),
            ...Object.keys(cand)
              .filter((k) => k in src && cand[k] !== src[k])
              .map((path) => ({ path, status: 'modified' as const })),
          ];
      return { ...isoDates(p), projectFiles: cand ?? {}, changedFiles };
    },
  ),
  decideProposal: os.decideProposal.handler(
    async ({
      input: {
        params: { id, proposalId },
        body,
      },
      context: ctx,
    }) => {
      const domain = await authDomain(ctx, id, 'data_domains.build', 'manage');
      const p = await loadProposal(ctx, id, proposalId);
      if (p.status !== 'ready') fail('CONFLICT', '提案当前状态不可决策');
      const decidedBy = actorOf(ctx);
      if (body.decision === 'reject') {
        const updated = await dm.decideDataDomainEnrichmentProposal(ctx.db, {
          id: p.id,
          dataDomainId: id,
          status: 'rejected',
          decidedBy,
        });
        if (!updated) fail('CONFLICT', '提案状态已变化，请刷新重试');
        await auditDd(ctx, 'enrichment.decided', updated.id, { dataDomainId: id, decision: 'reject' });
        return { proposal: isoDates(updated), version: null };
      }
      const files = p.projectFiles ?? {};
      const valid = validateWrenProjectFiles(files, { expectedDatasource: domain.datasource });
      if (!valid.ok) fail('INVALID_INPUT', valid.error);
      const applied = await ctx.db.transaction(async (tx) => {
        if (!(await dm.lockDataDomainShare(tx, id))) return 'domain_missing' as const;
        const decided = await dm.decideDataDomainEnrichmentProposal(tx, {
          id: p.id,
          dataDomainId: id,
          status: 'approved',
          decidedBy,
        });
        return decided ? { decided, version: await dm.insertDataDomainVersion(tx, id, files) } : null;
      });
      if (applied === 'domain_missing') fail('NOT_FOUND', NOT_FOUND_MESSAGES.dataDomain);
      if (!applied) fail('CONFLICT', '提案状态已变化，请刷新重试');
      await enqueueBuild(ctx, id, applied.version.id);
      await auditDd(ctx, 'enrichment.decided', applied.decided.id, {
        dataDomainId: id,
        decision: 'approve',
        versionId: applied.version.id,
      });
      return { proposal: isoDates(applied.decided), version: isoDates(applied.version) };
    },
  ),
});
