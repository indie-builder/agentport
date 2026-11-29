import type {
  DataDomainQueryApprovalListQuery,
  DataDomainQueryApprovalPage,
  DataDomainQueryLogListQuery,
  DataDomainVersion,
} from '../api.js';
import { api } from '../api.js';
import { flatQ, mut, pairMut, useCursor, useQ } from './client.js';

export const dataDomainKeys = {
  all: ['data-domains'] as const,
  list: ['data-domains', 'list'] as const,
  detail: (id: string) => ['data-domains', id] as const,
  versions: (id: string) => ['data-domains', id, 'versions'] as const,
  version: (id: string, versionId: string) => ['data-domains', id, 'versions', versionId] as const,
  enrichmentProposals: (id: string) => ['data-domains', id, 'enrichment-proposals'] as const,
  enrichmentProposal: (id: string, proposalId: string) =>
    ['data-domains', id, 'enrichment-proposals', proposalId] as const,
  identities: (id: string) => ['data-domains', id, 'identities'] as const,
  queryLogs: (id: string, query: DataDomainQueryLogListQuery) =>
    ['data-domains', id, 'query-logs', query] as const,
  approvals: (id: string, query: DataDomainQueryApprovalListQuery) =>
    ['data-domains', id, 'approvals', query] as const,
  approvalsAll: (id: string) => ['data-domains', id, 'approvals'] as const,
};

const k = dataDomainKeys;

export function dataDomainBuildShouldPoll(
  versions: Array<Pick<DataDomainVersion, 'status'>> | undefined,
): boolean {
  return (
    versions?.some((version) => version.status === 'queued' || version.status === 'building') ??
    false
  );
}

const dataDomainApprovalsShouldPoll = (
  query: DataDomainQueryApprovalListQuery,
  pages: DataDomainQueryApprovalPage[] | undefined,
) =>
  query.status === 'pending' ||
  (pages?.some((page) => page.items.some((item) => item.status === 'pending')) ?? false);

export const useDataDomains = () => flatQ(k.list, (c) => api.dataDomainPage(c))();
export const useDataDomain = (id: string) => useQ(k.detail(id), () => api.dataDomain(id));
export const useDataDomainVersions = (id: string) =>
  useQ(k.versions(id), () => api.dataDomainVersions(id), {
    refetchInterval: (q) => (dataDomainBuildShouldPoll(q.state.data) ? 2_000 : false),
  });
export const useDataDomainVersion = (id: string, versionId: string) =>
  useQ(k.version(id, versionId), () => api.dataDomainVersion(id, versionId), {
    enabled: Boolean(versionId),
    refetchInterval: (q) =>
      dataDomainBuildShouldPoll(q.state.data ? [q.state.data] : undefined) ? 2_000 : false,
  });
export const useDataDomainEnrichmentProposals = (id: string) =>
  useQ(k.enrichmentProposals(id), () => api.dataDomainEnrichmentProposals(id), {
    refetchInterval: (q) => (q.state.data?.some((p) => p.status === 'generating') ? 2_000 : false),
  });
export const useDataDomainEnrichmentProposal = (id: string, proposalId: string, enabled: boolean) =>
  useQ(
    k.enrichmentProposal(id, proposalId),
    () => api.dataDomainEnrichmentProposal(id, proposalId),
    {
      enabled: Boolean(proposalId) && enabled,
    },
  );
export const useDataDomainIdentities = (id: string) =>
  useQ(k.identities(id), () => api.dataDomainIdentities(id));
export const useDataDomainQueryLogs = (id: string, query: DataDomainQueryLogListQuery) =>
  useCursor(k.queryLogs(id, query), (c) =>
    api.dataDomainQueryLogs(id, { ...query, ...(c === undefined ? {} : { cursor: c }) }),
  );
export const useDataDomainQueryApprovals = (id: string, query: DataDomainQueryApprovalListQuery) =>
  useCursor(
    k.approvals(id, query),
    (c) =>
      api.dataDomainQueryApprovals(id, { ...query, ...(c === undefined ? {} : { cursor: c }) }),
    {
      refetchInterval: ({ state }) =>
        dataDomainApprovalsShouldPoll(query, state.data?.pages) ? 8_000 : false,
    },
  );

export const useCreateDataDomain = mut(api.createDataDomain, [k.all]);
export const useUpdateDataDomain = pairMut('id', 'patch', api.updateDataDomain, [k.all]);
export const useDeleteDataDomain = mut(api.deleteDataDomain, [k.all]);
export const useCreateDataDomainVersion = pairMut(
  'id',
  'projectFiles',
  api.createDataDomainVersion,
  [k.all],
);
export const useGenerateDataDomainMdl = mut(api.generateDataDomainMdl, [k.all]);
export const usePublishDataDomain = pairMut('id', 'versionId', api.publishDataDomain, [k.all]);
export const useTestDataDomainConnection = pairMut(
  'datasource',
  'connection',
  api.testDataDomainConnection,
);
export const useEnrichDataDomain = pairMut('id', 'input', api.enrichDataDomain, [k.all]);
export const useDecideDataDomainEnrichmentProposal = mut(
  (v: { id: string; proposalId: string; decision: 'approve' | 'reject' }) =>
    api.decideDataDomainEnrichmentProposal(v.id, v.proposalId, v.decision),
  [k.all],
);
export const useUpsertDataDomainIdentity = mut(
  (v: { id: string; businessId: string; properties: Record<string, string> }) =>
    api.upsertDataDomainIdentity(v.id, v.businessId, v.properties),
  (_, v) => [k.identities(v.id)],
);
export const useRemoveDataDomainIdentity = pairMut(
  'id',
  'businessId',
  api.removeDataDomainIdentity,
  (_, v) => [k.identities(v.id)],
);
export const useDecideDataDomainApproval = mut(
  (v: { id: string; approvalId: string; decision: 'approve' | 'reject'; note: string }) =>
    api.decideDataDomainApproval(v.id, v.approvalId, v.decision, v.note),
  (_, v) => [k.approvalsAll(v.id)],
);
