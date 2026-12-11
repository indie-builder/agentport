import { eq } from 'drizzle-orm';

import { decryptSecrets, hashMcpToken } from '../../../packages/core/src/index.js';
import { agentRuns, conversations, newId, repo } from '../../../packages/db/src/index.js';
import { DATA_DOMAIN_ENRICHMENTS_QUEUE } from '../../../packages/shared/src/knowledge.js';
import { withQueue } from '../../../packages/worker/src/queue-worker.js';
import { db } from './database.js';

function requiredRedisUrl(): string {
  const url = process.env.E2E_REDIS_URL;
  if (!url) throw new Error('E2E_REDIS_URL must identify the isolated E2E Redis');
  return url;
}

export async function decryptConnection(dataDomainId: string, secretKey: string): Promise<Record<string, string>> {
  const row = await repo.platform.getDataDomain(db, dataDomainId);
  if (!row) throw new Error(`DataDomain not found: ${dataDomainId}`);
  return decryptSecrets(row.connectionEncrypted, secretKey);
}

export async function createActiveRunForMcp(input: {
  agentId: string;
  serverId: string;
  businessId: string;
  token: string;
}): Promise<{ runId: string; conversationId: string }> {
  const conversationId = newId('conversation');
  const runId = newId('run');
  await db.insert(conversations).values({
    id: conversationId,
    agentId: input.agentId,
    title: 'E2E Data Domain MCP Run',
    createdBy: input.businessId,
  });
  await db.insert(agentRuns).values({
    id: runId,
    conversationId,
    agentId: input.agentId,
    status: 'running',
    subjectKind: 'user',
    initiatedBy: input.businessId,
    startedAt: new Date(),
  });
  await repo.runs.setRunMcpToken(db, runId, hashMcpToken(input.token), new Date(Date.now() + 3_600_000), null, [
    input.serverId,
  ]);
  return { runId, conversationId };
}

export async function completeRun(runId: string): Promise<void> {
  await db.update(agentRuns).set({ status: 'succeeded', endedAt: new Date() }).where(eq(agentRuns.id, runId));
}

export async function pauseEnrichQueue(): Promise<void> {
  await withQueue(requiredRedisUrl(), DATA_DOMAIN_ENRICHMENTS_QUEUE, (q) => q.pause());
}

export async function resumeEnrichQueue(proposalId?: string): Promise<void> {
  await withQueue(requiredRedisUrl(), DATA_DOMAIN_ENRICHMENTS_QUEUE, async (q) => {
    if (proposalId) {
      const job = await q.getJob(proposalId);
      if (job) await job.remove().catch(() => undefined);
    }
    await q.resume();
  });
}

export async function claimEnrichmentConcurrently(
  proposalId: string,
): Promise<Array<{ id: string; status: string } | null>> {
  const [first, second] = await Promise.all([
    repo.platform.claimDataDomainEnrichmentProposal(db, proposalId),
    repo.platform.claimDataDomainEnrichmentProposal(db, proposalId),
  ]);
  return [
    first ? { id: first.id, status: first.status } : null,
    second ? { id: second.id, status: second.status } : null,
  ];
}

export async function failEnrichmentProposal(proposalId: string, error: string): Promise<void> {
  await repo.platform.failDataDomainEnrichmentProposal(db, proposalId, error, 'generating');
}
