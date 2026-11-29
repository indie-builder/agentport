import { dataDomainsContract } from '@agentport/contract/data-domains';
import {
  decryptSecrets,
  encryptSecrets,
  fail,
  NOT_FOUND_MESSAGES,
  validateWrenProjectFiles,
} from '@agentport/core';
import { repo } from '@agentport/db';
import type { PermissionId } from '@agentport/shared';
import { implement } from '@orpc/server';
import { authorize, resourceAccessFilter } from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { cursorOption } from '../../http/pagination.js';
import { loadAuthorizedResource, mapCursorPage, serializeDates } from '../../http/route-helpers.js';
import {
  createEnrichmentProposal,
  decideEnrichmentProposal,
  getEnrichmentProposalDetail,
  listEnrichmentProposals,
  toVersion,
} from './enrichment.js';
import {
  enqueueDataDomainBuild,
  generateDataDomainMdl,
  testDataDomainConnection,
} from './use-cases.js';

const os = implement(dataDomainsContract).$context<RequestContext>();
const domains = repo.dataDomains;

type DataDomainRow = NonNullable<Awaited<ReturnType<typeof domains.getDataDomain>>>;
type DataDomainVersionRow = NonNullable<Awaited<ReturnType<typeof domains.getDataDomainVersion>>>;

const toDataDomain = ({ connectionEncrypted: _, ownerBusinessId: __, ...rest }: DataDomainRow) =>
  serializeDates(rest);

const toVersionDetail = ({ projectFiles: _, mdlManifest: __, ...rest }: DataDomainVersionRow) =>
  serializeDates(rest);

function loadDomain(
  context: RequestContext,
  id: string,
  permissionId: PermissionId,
  level: 'read' | 'manage' = 'read',
): Promise<DataDomainRow> {
  return loadAuthorizedResource({
    context,
    load: () => domains.getDataDomain(context.db, id),
    permissionId,
    kind: 'data_domain',
    level,
    resource: 'dataDomain',
  });
}

async function createAndBuildVersion(
  context: RequestContext,
  dataDomainId: string,
  projectFiles: Record<string, string>,
) {
  const version = await domains.createDataDomainVersion(context.db, dataDomainId, projectFiles);
  if (!version) fail('NOT_FOUND', NOT_FOUND_MESSAGES.dataDomain);
  await enqueueDataDomainBuild(context.db, context.log, version.dataDomainId, version.id);
  return toVersion(version);
}

export const dataDomainsRouter = os.router({
  list: os.list.handler(async ({ input, context }) => {
    const access = await resourceAccessFilter(context, 'data_domains.read', 'data_domain', 'read');
    const { cursor, limit } = input.query;
    return mapCursorPage(
      await domains.listDataDomainPage(context.db, { access, limit, cursor }),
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
    return testDataDomainConnection(
      context.config.WREN_RUNTIME_URL,
      input.body.datasource,
      input.body.connection,
    );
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
      await repo.servers.deleteManagedServer(tx, {
        kind: 'data_domain',
        resourceId: existing.id,
      });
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
    const result = await generateDataDomainMdl(
      context.config.WREN_RUNTIME_URL,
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
    await repo.audit.writeAudit(context.db, context.log, {
      actor: actorOf(context),
      actorKind: 'user',
      action: 'data_domain.query.approval_decided',
      target: updated.id,
      status: 'ok',
      durationMs: 0,
      requestId: context.requestId,
      input: { dataDomainId: input.params.id, status, note: input.body.note.slice(0, 200) },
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
    const ok = await domains.deleteDataDomainIdentity(
      context.db,
      input.params.id,
      input.params.businessId,
    );
    if (!ok) fail('NOT_FOUND', '身份策略不存在');
    return undefined;
  }),

  enrich: os.enrich.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.build', 'manage');
    return createEnrichmentProposal(context, input.params.id, input.body);
  }),

  proposals: os.proposals.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.read');
    return listEnrichmentProposals(context, input.params.id);
  }),

  proposalDetail: os.proposalDetail.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.read');
    return getEnrichmentProposalDetail(context, input.params.id, input.params.proposalId);
  }),

  decideProposal: os.decideProposal.handler(async ({ input, context }) => {
    await loadDomain(context, input.params.id, 'data_domains.build', 'manage');
    return decideEnrichmentProposal(
      context,
      input.params.id,
      input.params.proposalId,
      input.body.decision,
    );
  }),
});
