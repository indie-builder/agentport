import * as s from '@agentport/shared';
import { z } from 'zod';
import { contractProcedure, reqId, scope } from './base.js';
import { domainErrors } from './errors.js';

const root = scope({
  base: contractProcedure.errors(domainErrors('BUDGET_EXCEEDED')),
  prefix: '/data-domains',
});
const item = root.with({ prefix: '/{id}', params: s.idParams });
const readRoot = root.access('data_domains.read');
const read = item.access('data_domains.read');
const update = item.access('data_domains.update');
const build = item.access('data_domains.build');

export const dataDomainsContract = {
  list: readRoot.get('', s.dataDomainListSchema, { query: s.dataDomainListQuerySchema }),
  create: root.created('', 'data_domains.create', s.dataDomainSchema, {
    errors: ['CONFLICT'],
    body: s.dataDomainInputSchema,
  }),
  testConnection: root.post(
    '/test-connection',
    'data_domains.create',
    s.dataDomainConnectionTestResultSchema,
    {
      body: s.dataDomainConnectionTestInputSchema,
    },
  ),
  detail: read.get('', s.dataDomainSchema),
  update: update.patch('', s.dataDomainSchema, {
    errors: ['CONFLICT'],
    body: s.dataDomainPatchSchema,
  }),
  remove: item.delVoid('', 'data_domains.delete', { errors: ['CONFLICT'] }),
  versions: read.get('/versions', z.array(s.dataDomainVersionSchema)),
  versionDetail: read.get('/versions/{versionId}', s.dataDomainVersionDetailSchema, {
    params: s.idParams.extend({ versionId: reqId }),
  }),
  createVersion: build.accepted('/versions', s.dataDomainVersionSchema, {
    body: s.dataDomainVersionInputSchema,
  }),
  generateMdl: build.accepted('/generate-mdl', s.dataDomainVersionSchema),
  publish: item.put('/online-version', 'data_domains.publish', s.dataDomainSchema, {
    errors: ['CONFLICT'],
    body: s.dataDomainOnlineVersionInputSchema,
  }),
  identities: read.get('/identities', z.array(s.dataDomainIdentitySchema)),
  queryLogs: read.get('/query-logs', s.dataDomainQueryLogListSchema, {
    query: s.dataDomainQueryLogListQuerySchema,
  }),
  approvals: read.get('/approvals', s.dataDomainQueryApprovalListSchema, {
    query: s.dataDomainQueryApprovalListQuerySchema,
  }),
  decideApproval: update.post('/approvals/{approvalId}/decision', s.dataDomainQueryApprovalSchema, {
    errors: ['CONFLICT'],
    params: s.idParams.extend({ approvalId: reqId }),
    body: s.dataDomainApprovalDecisionSchema,
  }),
  upsertIdentity: update.put('/identities/{businessId}', s.dataDomainIdentitySchema, {
    params: s.idParams.extend({ businessId: s.businessIdSchema }),
    body: s.dataDomainIdentityInputSchema,
  }),
  removeIdentity: update.delVoid('/identities/{businessId}', {
    params: s.idParams.extend({ businessId: s.businessIdSchema }),
  }),
  enrich: build.accepted('/enrich', s.dataDomainEnrichmentProposalSchema, {
    body: s.dataDomainEnrichInputSchema,
  }),
  proposals: read.get('/proposals', z.array(s.dataDomainEnrichmentProposalSchema)),
  proposalDetail: read.get('/proposals/{proposalId}', s.dataDomainEnrichmentProposalDetailSchema, {
    params: s.idParams.extend({ proposalId: reqId }),
  }),
  decideProposal: build.post(
    '/proposals/{proposalId}/decision',
    s.dataDomainProposalDecisionResultSchema,
    {
      errors: ['CONFLICT'],
      params: s.idParams.extend({ proposalId: reqId }),
      body: s.dataDomainProposalDecisionSchema,
    },
  ),
};
