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
import { implement } from '@orpc/server';
import { Effect } from 'effect';
import { z } from 'zod';
import { auditOk, authorize, resourceAccessFilter } from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { cursorOption } from '../../http/pagination.js';
import { loadAuthorizedResource, mapCursorPage, serializeDates } from '../../http/route-helpers.js';
import { getDataDomainBuildQueue, getDataDomainEnrichmentQueue } from '../../queue/producer.js';

const os = implement(dataDomainsContract).$context<RequestContext>();
const domains = repo.dataDomains;
type DataDomainRow = NonNullable<Awaited<ReturnType<typeof domains.getDataDomain>>>;
type VersionRow = NonNullable<Awaited<ReturnType<typeof domains.getDataDomainVersion>>>;
type ProposalRow = NonNullable<Awaited<ReturnType<typeof domains.getDataDomainEnrichmentProposal>>>;

const PROPOSAL_STALE_MESSAGE = '提案状态已变化，请刷新重试';
const toDataDomain = ({ connectionEncrypted: _, ownerBusinessId: __, ...r }: DataDomainRow) =>
  serializeDates(r);
const toVersion = ({
  projectFiles: _,
  mdlManifest: __,
  logTail: ___,
  logTruncated: ____,
  ...r
}: VersionRow) => serializeDates(r);
const toVersionDetail = ({ projectFiles: _, mdlManifest: __, ...r }: VersionRow) =>
  serializeDates(r);
const toProposal = ({ projectFiles: _, ...r }: ProposalRow) => serializeDates(r);

const generatedMdlPayloadSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    projectFiles: z.record(z.string(), z.string()),
    mdlManifest: z.string(),
    log: z.string(),
    logTruncated: z.boolean(),
  }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

async function enqueueBuild(c: RequestContext, dataDomainId: string, versionId: string) {
  try {
    await getDataDomainBuildQueue().add(
      'build',
      { dataDomainId, versionId },
      dataDomainBuildEnqueueOptions(versionId),
    );
  } catch {
    await domains
      .failDataDomainVersionBuild(c.db, versionId, 'queued')
      .catch(() =>
        c.log.warn(
          { dataDomainId, versionId },
          'data domain version failed-state compensation failed',
        ),
      );
    c.log.warn(
      { dataDomainId, versionId },
      `data domain build enqueue failed (queue ${DATA_DOMAIN_BUILDS_QUEUE})`,
    );
    fail('SERVICE_UNAVAILABLE', BUILD_ENQUEUE_FAILED_MESSAGE);
  }
}

async function callWrenRuntime<T extends z.ZodTypeAny>(
  wrenRuntimeUrl: string,
  path: string,
  msgs: readonly [string, string, string],
  timeoutMs: number,
  schema: T,
  datasource: string,
  connection: Record<string, string>,
): Promise<z.infer<T> | { ok: false; error: string }> {
  if (!wrenRuntimeUrl) fail('SERVICE_UNAVAILABLE', msgs[0]);
  const url = `${wrenRuntimeUrl.replace(/\/+$/, '')}${path}`;
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const controller = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (a) => Effect.sync(() => a.abort()),
      );
      return yield* Effect.tryPromise({
        try: async () =>
          (
            await fetch(url, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ datasource, connection }),
              signal: controller.signal,
            })
          ).json() as Promise<unknown>,
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }).pipe(Effect.timeout(timeoutMs));
    }).pipe(Effect.scoped),
  );
  if (exit._tag !== 'Success') return { ok: false, error: msgs[1] };
  const parsed = schema.safeParse(exit.value);
  return parsed.success ? parsed.data : { ok: false, error: msgs[2] };
}

const loadDomain = (
  context: RequestContext,
  id: string,
  permissionId: PermissionId,
  level: 'read' | 'manage' = 'read',
) =>
  loadAuthorizedResource({
    context,
    load: () => domains.getDataDomain(context.db, id),
    permissionId,
    kind: 'data_domain',
    level,
    resource: 'dataDomain',
  });

async function createAndBuildVersion(
  context: RequestContext,
  dataDomainId: string,
  projectFiles: Record<string, string>,
) {
  const version = await domains.createDataDomainVersion(context.db, dataDomainId, projectFiles);
  if (!version) fail('NOT_FOUND', NOT_FOUND_MESSAGES.dataDomain);
  await enqueueBuild(context, version.dataDomainId, version.id);
  return toVersion(version);
}

async function requireProposal(context: RequestContext, dataDomainId: string, proposalId: string) {
  const proposal = await domains.getDataDomainEnrichmentProposal(context.db, proposalId);
  if (!proposal || proposal.dataDomainId !== dataDomainId) fail('NOT_FOUND', '提案不存在');
  return proposal;
}

export const dataDomainsRouter = os.router({
  list: os.list.handler(async ({ input, context }) => {
    const access = await resourceAccessFilter(context, 'data_domains.read', 'data_domain', 'read');
    return mapCursorPage(
      await domains.listDataDomainPage(context.db, {
        access,
        limit: input.query.limit,
        cursor: input.query.cursor,
      }),
      toDataDomain,
    );
  }),
  create: os.create.handler(async ({ input, context }) => {
    await authorize(context, 'data_domains.create');
    const { connection, ...rest } = input.body;
    const ownerBusinessId = actorOf(context);
    const row = await context.db.transaction(async (tx) => {
      const created = await domains.createDataDomain(tx, {
        ...rest,
        connectionEncrypted: await encryptSecrets(connection, context.config.APP_SECRET_KEY),
        createdBy: ownerBusinessId,
        ownerBusinessId,
      });
      await repo.servers.upsertManagedServer(tx, {
        kind: 'data_domain',
        resourceId: created.id,
        slug: created.slug,
        ownerBusinessId: created.ownerBusinessId,
      });
      return created;
    });
    return toDataDomain(row);
  }),
  testConnection: os.testConnection.handler(async ({ input, context }) => {
    await authorize(context, 'data_domains.create');
    const r = await callWrenRuntime(
      context.config.WREN_RUNTIME_URL,
      '/test-connection',
      [
        '连接测试服务未配置（WREN_RUNTIME_URL）',
        '连接测试服务不可用，请稍后重试',
        '连接测试服务响应异常',
      ],
      15_000,
      dataDomainConnectionTestResultSchema,
      input.body.datasource,
      input.body.connection,
    );
    return r.error === undefined ? { ok: r.ok } : { ok: r.ok, error: r.error };
  }),
  detail: os.detail.handler(async ({ input, context }) =>
    toDataDomain(await loadDomain(context, input.params.id, 'data_domains.read')),
  ),
  update: os.update.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.update', 'manage');
    const { connection, name, slug, description, datasource, queryApprovalMode } = input.body;
    const row = await context.db.transaction(async (tx) => {
      const updated = await domains.updateDataDomain(tx, input.params.id, {
        ...(name === undefined ? {} : { name }),
        ...(slug === undefined ? {} : { slug }),
        ...(description === undefined ? {} : { description }),
        ...(datasource === undefined ? {} : { datasource }),
        ...(queryApprovalMode === undefined ? {} : { queryApprovalMode }),
        ...(connection === undefined
          ? {}
          : {
              connectionEncrypted: await encryptSecrets(connection, context.config.APP_SECRET_KEY),
            }),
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
    return toDataDomain(row);
  }),
  remove: os.remove.handler(async ({ input, context }) => {
    const existing = await loadDomain(context, input.params.id, 'data_domains.delete', 'manage');
    const ok = await context.db.transaction(async (tx) => {
      if (!(await domains.deleteDataDomain(tx, input.params.id))) return false;
      await repo.servers.deleteManagedServer(tx, { kind: 'data_domain', resourceId: existing.id });
      return true;
    });
    if (!ok) fail('NOT_FOUND', NOT_FOUND_MESSAGES.dataDomain);
    return undefined;
  }),
  versions: os.versions.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.read');
    return (await domains.listDataDomainVersions(context.db, input.params.id)).map(toVersion);
  }),
  versionDetail: os.versionDetail.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.read');
    const version = await domains.getDataDomainVersion(context.db, input.params.versionId);
    if (!version || version.dataDomainId !== input.params.id) fail('NOT_FOUND', '版本不存在');
    return toVersionDetail(version);
  }),
  createVersion: os.createVersion.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.build', 'manage');
    const project = validateWrenProjectFiles(input.body.projectFiles);
    if (!project.ok) fail('INVALID_INPUT', project.error);
    return createAndBuildVersion(context, input.params.id, input.body.projectFiles);
  }),
  generateMdl: os.generateMdl.handler(async ({ input, context }) => {
    const row = await loadDomain(context, input.params.id, 'data_domains.build', 'manage');
    const connection = await decryptSecrets(row.connectionEncrypted, context.config.APP_SECRET_KEY);
    const result = await callWrenRuntime(
      context.config.WREN_RUNTIME_URL,
      '/generate-mdl',
      [
        '结构反射服务未配置（WREN_RUNTIME_URL）',
        '结构反射服务不可用，请稍后重试',
        '结构反射服务响应异常',
      ],
      60_000,
      generatedMdlPayloadSchema,
      row.datasource,
      connection,
    );
    if (!result.ok) fail('INVALID_INPUT', result.error);
    return createAndBuildVersion(context, input.params.id, result.projectFiles);
  }),
  publish: os.publish.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.publish', 'manage');
    const published = await domains.publishDataDomainVersion(
      context.db,
      input.params.id,
      input.body.versionId,
    );
    if (!published) fail('NOT_FOUND', NOT_FOUND_MESSAGES.dataDomain);
    return toDataDomain(published);
  }),
  identities: os.identities.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.read');
    return (await domains.listDataDomainIdentities(context.db, input.params.id)).map(
      serializeDates,
    );
  }),
  queryLogs: os.queryLogs.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.read');
    const { cursor, limit, status, runId } = input.query;
    return mapCursorPage(
      await domains.listDataDomainQueryLogs(context.db, {
        dataDomainId: input.params.id,
        limit,
        ...cursorOption(cursor),
        ...(status === undefined ? {} : { status }),
        ...(runId === undefined ? {} : { runId }),
      }),
      serializeDates,
    );
  }),
  approvals: os.approvals.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.read');
    const { cursor, limit, status } = input.query;
    return mapCursorPage(
      await domains.listDataDomainQueryApprovals(context.db, {
        dataDomainId: input.params.id,
        limit,
        ...cursorOption(cursor),
        ...(status === undefined ? {} : { status }),
      }),
      serializeDates,
    );
  }),
  decideApproval: os.decideApproval.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.update', 'manage');
    const status = input.body.decision === 'approve' ? 'approved' : 'rejected';
    const updated = await domains.decideDataDomainQueryApproval(context.db, {
      dataDomainId: input.params.id,
      approvalId: input.params.approvalId,
      status,
      decidedByBusinessId: actorOf(context),
      note: input.body.note,
    });
    if (!updated) fail('CONFLICT', '审批不存在或已处理');
    await auditOk(context, 'data_domain.query.approval_decided', updated.id, {
      dataDomainId: input.params.id,
      status,
      note: input.body.note.slice(0, 200),
    });
    return serializeDates(updated);
  }),
  upsertIdentity: os.upsertIdentity.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.update', 'manage');
    return serializeDates(
      await domains.upsertDataDomainIdentity(
        context.db,
        input.params.id,
        input.params.businessId,
        input.body.properties,
      ),
    );
  }),
  removeIdentity: os.removeIdentity.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.update', 'manage');
    if (
      !(await domains.deleteDataDomainIdentity(
        context.db,
        input.params.id,
        input.params.businessId,
      ))
    )
      fail('NOT_FOUND', '身份策略不存在');
    return undefined;
  }),
  enrich: os.enrich.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.build', 'manage');
    const source = await domains.getDataDomainVersion(context.db, input.body.sourceVersionId);
    if (!source || source.dataDomainId !== input.params.id) fail('NOT_FOUND', '源版本不存在');
    if (source.status !== 'ready') fail('INVALID_INPUT', '只能基于已就绪的版本生成 enrich 提案');
    const proposal = await domains.createDataDomainEnrichmentProposal(context.db, {
      dataDomainId: input.params.id,
      sourceVersionId: source.id,
      instruction: input.body.instruction,
      createdBy: actorOf(context),
    });
    if (!proposal) fail('NOT_FOUND', NOT_FOUND_MESSAGES.dataDomain);
    try {
      await getDataDomainEnrichmentQueue().add(
        'enrich',
        { dataDomainId: input.params.id, proposalId: proposal.id },
        dataDomainEnrichmentEnqueueOptions(proposal.id),
      );
    } catch {
      await domains
        .failDataDomainEnrichmentProposal(context.db, proposal.id, '生成任务入队失败')
        .catch(() =>
          context.log.warn(
            { dataDomainId: input.params.id, proposalId: proposal.id },
            'data domain enrichment proposal failed-state compensation failed',
          ),
        );
      context.log.warn(
        { dataDomainId: input.params.id, proposalId: proposal.id },
        `data domain enrichment enqueue failed (queue ${DATA_DOMAIN_ENRICHMENTS_QUEUE})`,
      );
      fail('SERVICE_UNAVAILABLE', '生成任务入队失败，请稍后重试');
    }
    return toProposal(proposal);
  }),
  proposals: os.proposals.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.read');
    return (await domains.listDataDomainEnrichmentProposals(context.db, input.params.id)).map(
      toProposal,
    );
  }),
  proposalDetail: os.proposalDetail.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.read');
    const proposal = await requireProposal(context, input.params.id, input.params.proposalId);
    const sourceFiles =
      (await domains.getDataDomainVersion(context.db, proposal.sourceVersionId))?.projectFiles ??
      {};
    const candidateFiles = proposal.projectFiles;
    const changedFiles =
      candidateFiles === null
        ? []
        : [
            ...Object.keys(candidateFiles)
              .filter((p) => !(p in sourceFiles))
              .map((path) => ({ path, status: 'added' as const })),
            ...Object.keys(sourceFiles)
              .filter((p) => !(p in candidateFiles))
              .map((path) => ({ path, status: 'removed' as const })),
            ...Object.keys(candidateFiles)
              .filter((p) => p in sourceFiles && candidateFiles[p] !== sourceFiles[p])
              .map((path) => ({ path, status: 'modified' as const })),
          ];
    return { ...toProposal(proposal), projectFiles: candidateFiles ?? {}, changedFiles };
  }),
  decideProposal: os.decideProposal.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.build', 'manage');
    const proposal = await requireProposal(context, input.params.id, input.params.proposalId);
    if (proposal.status !== 'ready') fail('CONFLICT', '提案当前状态不可决策');
    const decidedBy = actorOf(context);
    if (input.body.decision === 'reject') {
      const updated = await domains.decideDataDomainEnrichmentProposal(context.db, {
        id: proposal.id,
        dataDomainId: input.params.id,
        status: 'rejected',
        decidedBy,
      });
      if (!updated) fail('CONFLICT', PROPOSAL_STALE_MESSAGE);
      return { proposal: toProposal(updated), version: null };
    }
    const files = proposal.projectFiles ?? {};
    const valid = validateWrenProjectFiles(files);
    if (!valid.ok) fail('INVALID_INPUT', valid.error);
    const applied = await context.db.transaction(async (tx) => {
      const decided = await domains.decideDataDomainEnrichmentProposal(tx, {
        id: proposal.id,
        dataDomainId: input.params.id,
        status: 'approved',
        decidedBy,
      });
      if (!decided) return null;
      return {
        decided,
        version: await domains.insertDataDomainVersion(tx, input.params.id, files),
      };
    });
    if (applied === null) fail('CONFLICT', PROPOSAL_STALE_MESSAGE);
    await enqueueBuild(context, input.params.id, applied.version.id);
    return { proposal: toProposal(applied.decided), version: toVersion(applied.version) };
  }),
});
