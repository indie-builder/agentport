import type {
  DataDomainQueryApprovalList,
  DataDomainQueryApprovalListQuery,
  DataDomainQueryLogListQuery,
} from '@agentport/shared';
import { rpc } from '../orpc.js';
import { byBody, byId, byIdBody } from './shared.js';

export type {
  DataDomain,
  DataDomainEnrichmentProposal,
  DataDomainIdentity,
  DataDomainInput,
  DataDomainPatch,
  DataDomainQueryApproval,
  DataDomainQueryApprovalListQuery,
  DataDomainQueryLogListQuery,
  DataDomainVersion,
} from '@agentport/shared';

export type DataDomainQueryApprovalPage = DataDomainQueryApprovalList;

const d = rpc.dataDomains;

export default {
  dataDomainPage: (cursor?: string | null) => d.list({ query: cursor ? { cursor } : {} }),
  dataDomains: async (query?: { cursor?: string; limit?: number }) =>
    (await d.list({ query: query ?? {} })).items,
  dataDomain: byId(d.detail),
  createDataDomain: byBody(d.create),
  updateDataDomain: byIdBody(d.update),
  deleteDataDomain: byId(d.remove),
  dataDomainVersions: byId(d.versions),
  dataDomainVersion: (id: string, versionId: string) =>
    d.versionDetail({ params: { id, versionId } }),
  createDataDomainVersion: (id: string, projectFiles: Record<string, string>) =>
    d.createVersion({ params: { id }, body: { projectFiles } }),
  generateDataDomainMdl: byId(d.generateMdl),
  publishDataDomain: (id: string, versionId: string) =>
    d.publish({ params: { id }, body: { versionId } }),
  testDataDomainConnection: (datasource: string, connection: Record<string, string>) =>
    d.testConnection({ body: { datasource, connection } }),
  dataDomainIdentities: byId(d.identities),
  upsertDataDomainIdentity: (id: string, businessId: string, properties: Record<string, string>) =>
    d.upsertIdentity({ params: { id, businessId }, body: { properties } }),
  removeDataDomainIdentity: (id: string, businessId: string) =>
    d.removeIdentity({ params: { id, businessId } }),
  dataDomainQueryLogs: (id: string, query: DataDomainQueryLogListQuery) =>
    d.queryLogs({ params: { id }, query }),
  dataDomainQueryApprovals: (id: string, query: DataDomainQueryApprovalListQuery) =>
    d.approvals({ params: { id }, query }),
  decideDataDomainApproval: (
    id: string,
    approvalId: string,
    decision: 'approve' | 'reject',
    note: string,
  ) => d.decideApproval({ params: { id, approvalId }, body: { decision, note } }),
  enrichDataDomain: byIdBody(d.enrich),
  dataDomainEnrichmentProposals: byId(d.proposals),
  dataDomainEnrichmentProposal: (id: string, proposalId: string) =>
    d.proposalDetail({ params: { id, proposalId } }),
  decideDataDomainEnrichmentProposal: (
    id: string,
    proposalId: string,
    decision: 'approve' | 'reject',
  ) => d.decideProposal({ params: { id, proposalId }, body: { decision } }),
};
