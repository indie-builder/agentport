import { fail, NOT_FOUND_MESSAGES, validateWrenProjectFiles } from '@agentport/core';
import { repo } from '@agentport/db';
import { actorOf, type RequestContext } from '../../http/context.js';
import { serializeDates } from '../../http/route-helpers.js';
import { enqueueDataDomainBuild, enqueueDataDomainEnrichment } from './use-cases.js';

const domains = repo.dataDomains;

type DataDomainVersionRow = NonNullable<Awaited<ReturnType<typeof domains.getDataDomainVersion>>>;
type EnrichmentProposalRow = NonNullable<
  Awaited<ReturnType<typeof domains.getDataDomainEnrichmentProposal>>
>;

const PROPOSAL_NOT_FOUND_MESSAGE = '提案不存在';
const PROPOSAL_STALE_MESSAGE = '提案状态已变化，请刷新重试';

export const toVersion = ({
  projectFiles: _,
  mdlManifest: __,
  logTail: ___,
  logTruncated: ____,
  ...rest
}: DataDomainVersionRow) => serializeDates(rest);

const toEnrichmentProposal = ({ projectFiles: _, ...rest }: EnrichmentProposalRow) =>
  serializeDates(rest);

export async function createEnrichmentProposal(
  context: RequestContext,
  dataDomainId: string,
  body: { sourceVersionId: string; instruction: string },
) {
  const source = await domains.getDataDomainVersion(context.db, body.sourceVersionId);
  if (!source || source.dataDomainId !== dataDomainId) fail('NOT_FOUND', '源版本不存在');
  if (source.status !== 'ready') fail('INVALID_INPUT', '只能基于已就绪的版本生成 enrich 提案');
  const proposal = await domains.createDataDomainEnrichmentProposal(context.db, {
    dataDomainId,
    sourceVersionId: source.id,
    instruction: body.instruction,
    createdBy: actorOf(context),
  });
  if (!proposal) fail('NOT_FOUND', NOT_FOUND_MESSAGES.dataDomain);
  const queued = await enqueueDataDomainEnrichment(
    context.db,
    context.log,
    dataDomainId,
    proposal.id,
  );
  if (!queued) fail('SERVICE_UNAVAILABLE', '生成任务入队失败，请稍后重试');
  return toEnrichmentProposal(proposal);
}

export async function listEnrichmentProposals(context: RequestContext, dataDomainId: string) {
  return (await domains.listDataDomainEnrichmentProposals(context.db, dataDomainId)).map(
    toEnrichmentProposal,
  );
}

export async function getEnrichmentProposalDetail(
  context: RequestContext,
  dataDomainId: string,
  proposalId: string,
) {
  const proposal = await domains.getDataDomainEnrichmentProposal(context.db, proposalId);
  if (!proposal || proposal.dataDomainId !== dataDomainId) {
    fail('NOT_FOUND', PROPOSAL_NOT_FOUND_MESSAGE);
  }
  const source = await domains.getDataDomainVersion(context.db, proposal.sourceVersionId);
  const sourceFiles = source?.projectFiles ?? {};
  const candidateFiles = proposal.projectFiles;
  const changedFiles =
    candidateFiles === null
      ? []
      : [
          ...Object.keys(candidateFiles)
            .filter((path) => !(path in sourceFiles))
            .map((path) => ({ path, status: 'added' as const })),
          ...Object.keys(sourceFiles)
            .filter((path) => !(path in candidateFiles))
            .map((path) => ({ path, status: 'removed' as const })),
          ...Object.keys(candidateFiles)
            .filter((path) => path in sourceFiles && candidateFiles[path] !== sourceFiles[path])
            .map((path) => ({ path, status: 'modified' as const })),
        ];
  return {
    ...toEnrichmentProposal(proposal),
    projectFiles: candidateFiles ?? {},
    changedFiles,
  };
}

export async function decideEnrichmentProposal(
  context: RequestContext,
  dataDomainId: string,
  proposalId: string,
  decision: 'approve' | 'reject',
) {
  const proposal = await domains.getDataDomainEnrichmentProposal(context.db, proposalId);
  if (!proposal || proposal.dataDomainId !== dataDomainId) {
    fail('NOT_FOUND', PROPOSAL_NOT_FOUND_MESSAGE);
  }
  if (proposal.status !== 'ready') fail('CONFLICT', '提案当前状态不可决策');
  const decidedBy = actorOf(context);

  if (decision === 'reject') {
    const updated = await domains.decideDataDomainEnrichmentProposal(context.db, {
      id: proposal.id,
      dataDomainId,
      status: 'rejected',
      decidedBy,
    });
    if (!updated) fail('CONFLICT', PROPOSAL_STALE_MESSAGE);
    return { proposal: toEnrichmentProposal(updated), version: null };
  }

  const files = proposal.projectFiles ?? {};
  const valid = validateWrenProjectFiles(files);
  if (!valid.ok) fail('INVALID_INPUT', valid.error);
  const applied = await context.db.transaction(async (tx) => {
    const decided = await domains.decideDataDomainEnrichmentProposal(tx, {
      id: proposal.id,
      dataDomainId,
      status: 'approved',
      decidedBy,
    });
    if (!decided) return null;
    const version = await domains.insertDataDomainVersion(tx, dataDomainId, files);
    return { decided, version };
  });
  if (applied === null) fail('CONFLICT', PROPOSAL_STALE_MESSAGE);
  await enqueueDataDomainBuild(context.db, context.log, dataDomainId, applied.version.id);
  return {
    proposal: toEnrichmentProposal(applied.decided),
    version: toVersion(applied.version),
  };
}
