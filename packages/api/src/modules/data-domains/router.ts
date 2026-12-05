import { dataDomainsContract } from '@agentport/contract/data-domains';
import {
  BUILD_ENQUEUE_FAILED_MESSAGE,
  decryptSecrets,
  encryptSecrets,
  fail,
  NOT_FOUND_MESSAGES,
  validateWrenProjectFiles,
} from '@agentport/core';
import { repo } from '@agentport/db';
import {
  DATA_DOMAIN_BUILDS_QUEUE,
  DATA_DOMAIN_ENRICHMENTS_QUEUE,
  dataDomainBuildEnqueueOptions,
  dataDomainConnectionTestResultSchema,
  dataDomainEnrichmentEnqueueOptions,
  type PermissionId,
} from '@agentport/shared';
import { Effect } from 'effect';
import { z } from 'zod';
import { authorize, requireResource, resourceAccessFilter } from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, isoPage, mapPage } from '../../http/pagination.js';
import { isoDates, omitIso } from '../../lib/iso.js';
import { getDataDomainBuildQueue, getDataDomainEnrichmentQueue } from '../../queue/producer.js';

const os = routerFor(dataDomainsContract);
const dm = repo.platform;
const toDomain = (r: NonNullable<Awaited<ReturnType<typeof dm.getDataDomain>>>) =>
  omitIso(r, ['connectionEncrypted', 'ownerBusinessId']);
const authDomain = async (
  ctx: RequestContext,
  id: string,
  perm: PermissionId,
  level: 'read' | 'manage' = 'read',
) =>
  requireResource(
    ctx,
    await dm.getDataDomain(ctx.db, id),
    perm,
    'data_domain',
    level,
    NOT_FOUND_MESSAGES.dataDomain,
  );

const mdlSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    projectFiles: z.record(z.string(), z.string()),
    mdlManifest: z.string(),
    log: z.string(),
    logTruncated: z.boolean(),
  }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

async function callWren<S extends z.ZodType>(
  baseUrl: string,
  path: string,
  label: string,
  timeoutMs: number,
  body: { datasource: string; connection: Record<string, string> },
  schema: S,
): Promise<{ ok: true; data: z.infer<S> } | { ok: false; error: string }> {
  if (!baseUrl) fail('SERVICE_UNAVAILABLE', `${label}服务未配置（WREN_RUNTIME_URL）`);
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const ac = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (a) => Effect.sync(() => a.abort()),
      );
      return yield* Effect.tryPromise({
        try: async () =>
          (await (
            await fetch(url, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
              signal: ac.signal,
            })
          ).json()) as unknown,
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }).pipe(Effect.timeout(timeoutMs));
    }).pipe(Effect.scoped),
  );
  if (exit._tag !== 'Success') return { ok: false, error: `${label}服务不可用，请稍后重试` };
  const p = schema.safeParse(exit.value);
  return p.success ? { ok: true, data: p.data } : { ok: false, error: `${label}服务响应异常` };
}

async function enqueueBuild(ctx: RequestContext, dataDomainId: string, versionId: string) {
  try {
    await getDataDomainBuildQueue().add(
      'build',
      { dataDomainId, versionId },
      dataDomainBuildEnqueueOptions(versionId),
    );
  } catch {
    await dm
      .failDataDomainVersionBuild(ctx.db, versionId, 'queued')
      .catch(() =>
        ctx.log.warn(
          { dataDomainId, versionId },
          'data domain version failed-state compensation failed',
        ),
      );
    ctx.log.warn(
      { dataDomainId, versionId },
      `data domain build enqueue failed (queue ${DATA_DOMAIN_BUILDS_QUEUE})`,
    );
    fail('SERVICE_UNAVAILABLE', BUILD_ENQUEUE_FAILED_MESSAGE);
  }
}

async function createAndBuildVersion(
  ctx: RequestContext,
  id: string,
  files: Record<string, string>,
) {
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

export const dataDomainsRouter = os.router({
  list: os.list.handler(async ({ input, context: ctx }) => {
    const access = await resourceAccessFilter(ctx, 'data_domains.read', 'data_domain', 'read');
    return mapPage(await dm.listDataDomainPage(ctx.db, { access, ...input.query }), toDomain);
  }),
  create: os.create.handler(
    async ({
      input: {
        body: { connection, ...rest },
      },
      context: ctx,
    }) => {
      await authorize(ctx, 'data_domains.create');
      const owner = actorOf(ctx);
      const row = await ctx.db.transaction(async (tx) => {
        const created = await dm.createDataDomain(tx, {
          ...rest,
          connectionEncrypted: await encryptSecrets(connection, ctx.config.APP_SECRET_KEY),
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
      return toDomain(row);
    },
  ),
  testConnection: os.testConnection.handler(async ({ input, context: ctx }) => {
    await authorize(ctx, 'data_domains.create');
    const res = await callWren(
      ctx.config.WREN_RUNTIME_URL,
      '/test-connection',
      '连接测试',
      15_000,
      input.body,
      dataDomainConnectionTestResultSchema,
    );
    if (!res.ok) return res;
    return res.data.error === undefined ? { ok: res.data.ok } : res.data;
  }),
  detail: os.detail.handler(async ({ input, context: ctx }) =>
    toDomain(await authDomain(ctx, input.params.id, 'data_domains.read')),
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
        const updated = await dm.updateDataDomain(tx, id, {
          ...fields,
          ...(connection === undefined
            ? {}
            : { connectionEncrypted: await encryptSecrets(connection, ctx.config.APP_SECRET_KEY) }),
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
      return toDomain(row);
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
      await authDomain(ctx, id, 'data_domains.build', 'manage');
      const valid = validateWrenProjectFiles(body.projectFiles);
      if (!valid.ok) fail('INVALID_INPUT', valid.error);
      return createAndBuildVersion(ctx, id, body.projectFiles);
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
      const res = await callWren(
        ctx.config.WREN_RUNTIME_URL,
        '/generate-mdl',
        '结构反射',
        60_000,
        { datasource: row.datasource, connection },
        mdlSchema,
      );
      if (!res.ok) fail('INVALID_INPUT', res.error);
      if (!res.data.ok) fail('INVALID_INPUT', res.data.error);
      return createAndBuildVersion(ctx, id, res.data.projectFiles);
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
      return toDomain(published);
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
      if (!updated) fail('CONFLICT', '审批不存在或已处理');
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
      return isoDates(await dm.upsertDataDomainIdentity(ctx.db, id, businessId, body.properties));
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
      if (!(await dm.deleteDataDomainIdentity(ctx.db, id, businessId)))
        fail('NOT_FOUND', '身份策略不存在');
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
      if (src.status !== 'ready') fail('INVALID_INPUT', '只能基于已就绪的版本生成 enrich 提案');
      const proposal = await dm.createDataDomainEnrichmentProposal(ctx.db, {
        dataDomainId: id,
        sourceVersionId: src.id,
        instruction: body.instruction,
        createdBy: actorOf(ctx),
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
          .failDataDomainEnrichmentProposal(ctx.db, proposal.id, '生成任务入队失败')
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
      await authDomain(ctx, id, 'data_domains.build', 'manage');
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
        return { proposal: isoDates(updated), version: null };
      }
      const files = p.projectFiles ?? {};
      const valid = validateWrenProjectFiles(files);
      if (!valid.ok) fail('INVALID_INPUT', valid.error);
      const applied = await ctx.db.transaction(async (tx) => {
        const decided = await dm.decideDataDomainEnrichmentProposal(tx, {
          id: p.id,
          dataDomainId: id,
          status: 'approved',
          decidedBy,
        });
        return decided
          ? { decided, version: await dm.insertDataDomainVersion(tx, id, files) }
          : null;
      });
      if (!applied) fail('CONFLICT', '提案状态已变化，请刷新重试');
      await enqueueBuild(ctx, id, applied.version.id);
      return { proposal: isoDates(applied.decided), version: isoDates(applied.version) };
    },
  ),
});
