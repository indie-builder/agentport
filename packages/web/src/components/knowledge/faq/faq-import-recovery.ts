import { knowledgeFaqImportMetadataSchema } from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type {
  KnowledgeFaqDetail,
  KnowledgeFaqImportResponse,
  KnowledgeFaqSummary,
} from '../../../lib/api.js';
import { errorMessage } from '../../../lib/api.js';
import {
  isTerminalKnowledgeJob,
  knowledgeKeys,
  summarizeFaqDrafts,
  summarizeFaqJobs,
  useDrainPages,
  useKnowledgeFaqDrafts,
  useKnowledgeFaqImportJobs,
  useKnowledgeFaqs,
  usePublishKnowledgeFaqBatch,
  useRetryKnowledgeJob,
} from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';
import { readString } from './faq-shared.js';

export interface RecoveredMember {
  documentId: string;
  title: string;
  versionId: string;
  expectedVersionId: string | null;
  jobId: string | null;
}

export interface RecoveredBatch {
  batchId: string;
  mode: 'append' | 'replace';
  members: RecoveredMember[];
  newestAt: string;
}

type FaqDraftVersion = NonNullable<KnowledgeFaqDetail['draftVersion']>;

function recoverBatches(
  drafts: Array<{ documentId: string; draft: FaqDraftVersion | null }>,
  items: ReadonlyMap<string, KnowledgeFaqSummary>,
): RecoveredBatch[] {
  const groups = new Map<string, RecoveredBatch>();
  for (const { documentId, draft } of drafts) {
    const item = items.get(documentId);
    if (!item || !draft) continue;
    const parsed = knowledgeFaqImportMetadataSchema.safeParse(draft.metadata.faqImport);
    if (!parsed.success) continue;
    const group = groups.get(parsed.data.batchId) ?? {
      batchId: parsed.data.batchId,
      mode: parsed.data.mode,
      members: [],
      newestAt: '',
    };
    group.members.push({
      documentId,
      title: item.title,
      versionId: draft.id,
      expectedVersionId: parsed.data.expectedVersionId,
      jobId: readString(draft.metadata, 'faqImportJobId'),
    });
    if (draft.createdAt > group.newestAt) group.newestAt = draft.createdAt;
    groups.set(group.batchId, group);
  }
  return [...groups.values()].sort((a, b) =>
    a.newestAt < b.newestAt ? 1 : a.newestAt > b.newestAt ? -1 : 0,
  );
}

export function useFaqImportRecovery(baseId: string, onError: (msg: string | null) => void) {
  const client = useQueryClient();
  const existing = useKnowledgeFaqs(baseId, {});
  useDrainPages(existing);
  const publisher = usePublishKnowledgeFaqBatch(baseId);
  const retryJob = useRetryKnowledgeJob(baseId);
  const [retryingFrom, setRetryingFrom] = useState<Record<string, string>>({});

  const existingItems = existing.data?.pages.flatMap((p) => p.items) ?? [];
  const existingComplete =
    existing.isSuccess && !existing.isError && !existing.hasNextPage && !existing.isFetching;

  const { chunkIds: draftChunkIds, results: draftQueries } = useKnowledgeFaqDrafts(
    existingItems.map((item) => item.id),
    existingComplete && existingItems.length > 0,
  );
  const draftSummary = summarizeFaqDrafts(draftQueries, draftChunkIds);
  const detailErrorCount = draftSummary.errorCount + draftSummary.missing.size;
  const recoveryReadReady = existingComplete && draftSummary.complete;
  const existingById = new Map(existingItems.map((item) => [item.id, item]));
  const recovered =
    recoverBatches(
      [...draftSummary.byDocumentId].map(([documentId, draft]) => ({ documentId, draft })),
      existingById,
    )[0] ?? null;
  const members = recovered?.members ?? [];

  const retryPending = (m: RecoveredMember) =>
    m.jobId !== null && retryingFrom[m.documentId] === m.jobId;
  const recovering = members.some(retryPending);
  const jobIds = [...new Set(members.flatMap((m) => (m.jobId === null ? [] : [m.jobId])))];
  const { chunkIds: jobChunks, results: jobQueries } = useKnowledgeFaqImportJobs(baseId, jobIds);
  const jobs = summarizeFaqJobs(jobQueries, jobChunks);
  const jobsMissing = jobs.missing.size > 0;
  const jobError = jobs.error;

  const retryTargets = members.flatMap((m) => {
    const jobId = m.jobId;
    const status = jobId === null ? undefined : jobs.statuses.get(jobId);
    return jobId !== null &&
      !retryPending(m) &&
      !jobs.missing.has(jobId) &&
      (status === 'failed' || status === 'cancelled')
      ? [{ documentId: m.documentId, jobId }]
      : [];
  });
  const ready =
    recovered !== null &&
    recoveryReadReady &&
    !jobError &&
    !jobsMissing &&
    members.every((m) => m.jobId !== null && jobs.statuses.get(m.jobId) === 'succeeded');
  const statusLoading =
    recovered !== null &&
    recoveryReadReady &&
    !jobError &&
    !jobsMissing &&
    members.some((m) => m.jobId !== null && jobs.statuses.get(m.jobId) === undefined);
  const waiting =
    recovered !== null &&
    recoveryReadReady &&
    !jobError &&
    !jobsMissing &&
    members.some((m) => {
      const s = m.jobId === null ? undefined : jobs.statuses.get(m.jobId);
      return s !== undefined && !isTerminalKnowledgeJob(s);
    });
  const loading = !recoveryReadReady
    ? !existing.isError && detailErrorCount === 0
    : !jobsMissing && (recovering || waiting || statusLoading);

  const retryList = () => {
    if (existing.hasNextPage) void existing.fetchNextPage();
    else void existing.refetch();
  };
  const retryDetails = () => {
    for (const q of draftQueries) if (q.isError) void q.refetch();
    if (draftSummary.missing.size > 0) retryList();
  };
  const retryJobs = () => {
    for (const q of jobQueries) if (q.isError) void q.refetch();
  };
  const retryFailed = async () => {
    for (const target of retryTargets) {
      try {
        await retryJob.mutateAsync(target.jobId);
        setRetryingFrom((cur) => ({ ...cur, [target.documentId]: target.jobId }));
        void client.invalidateQueries({ queryKey: knowledgeKeys.faq(target.documentId) });
        void client.invalidateQueries({ queryKey: knowledgeKeys.faqDrafts });
      } catch (reason) {
        onError(errorMessage(reason));
        return;
      }
    }
  };
  const publishRecovered = () => {
    if (!recovered) return;
    onError(null);
    publisher.mutate(
      {
        action: 'publish',
        importBatchId: recovered.batchId,
        items: recovered.members.map(({ documentId, versionId, expectedVersionId }) => ({
          documentId,
          versionId,
          expectedVersionId,
        })),
      },
      {
        onSuccess: () => toastSuccess(`已发布批次 ${recovered.members.length} 条 FAQ`),
        onError: (reason) => onError(errorMessage(reason)),
      },
    );
  };

  return {
    existing,
    existingCount: existingItems.length,
    existingComplete,
    recovered,
    detailErrorCount,
    detailsRetrying: draftSummary.retrying,
    recoveryReadReady,
    jobsMissing,
    jobError,
    ready,
    recovering,
    statusLoading,
    waiting,
    loading,
    retryTargets,
    retryJobPending: retryJob.isPending,
    publisher,
    retryList,
    retryDetails,
    retryJobs,
    retryFailed,
    publishRecovered,
  };
}

export function useFaqCommittedState(baseId: string, committed: KnowledgeFaqImportResponse | null) {
  const publishable =
    committed?.results.filter(
      (r) =>
        r.documentId !== undefined && (r.status === 'success' || r.status === 'partial_failed'),
    ) ?? [];
  const jobIds = [...new Set(publishable.flatMap((r) => (r.jobId === undefined ? [] : [r.jobId])))];
  const { chunkIds: jobChunks, results: jobQueries } = useKnowledgeFaqImportJobs(baseId, jobIds);
  const jobSummary = summarizeFaqJobs(jobQueries, jobChunks);
  const jobsMissing = jobSummary.missing.size > 0;
  const jobsReadError = jobSummary.error;
  const jobsSettled =
    jobIds.length > 0 &&
    jobIds.every(
      (id) => jobSummary.missing.has(id) || isTerminalKnowledgeJob(jobSummary.statuses.get(id)),
    );
  const jobsOk =
    !jobsReadError &&
    !jobsMissing &&
    jobsSettled &&
    jobIds.every((id) => jobSummary.statuses.get(id) === 'succeeded');
  const documentIds = jobsOk
    ? publishable.flatMap((r) => (r.documentId === undefined ? [] : [r.documentId]))
    : [];
  const { chunkIds: draftChunks, results: draftQueries } = useKnowledgeFaqDrafts(
    documentIds,
    jobsOk,
  );
  const draftSummary = summarizeFaqDrafts(draftQueries, draftChunks);
  const publishItems = publishable.flatMap((r) => {
    if (r.documentId === undefined) return [];
    const draft = draftSummary.byDocumentId.get(r.documentId);
    return draft
      ? [
          {
            documentId: r.documentId,
            versionId: draft.id,
            expectedVersionId: r.expectedVersionId ?? null,
          },
        ]
      : [];
  });
  const canPublish =
    jobsOk &&
    documentIds.length > 0 &&
    draftSummary.complete &&
    publishItems.length > 0 &&
    publishItems.length === publishable.length;
  const jobsPending =
    committed !== null &&
    !jobsReadError &&
    jobIds.some(
      (id) => !jobSummary.missing.has(id) && !isTerminalKnowledgeJob(jobSummary.statuses.get(id)),
    );
  const failedJob = jobQueries
    .flatMap((q) => q.data?.items ?? [])
    .find((j) => j.status === 'failed');

  const retryCommittedJobs = () => {
    for (const q of jobQueries) if (q.isError) void q.refetch();
  };
  const retryCommittedDetails = () => {
    draftQueries.forEach((q, idx) => {
      const ids = draftChunks[idx] ?? [];
      if (q.isError || ids.some((id) => draftSummary.missing.has(id))) void q.refetch();
    });
  };

  return {
    publishable,
    jobIds,
    jobsMissing,
    jobsReadError,
    jobsRetrying: jobSummary.retrying,
    jobsSettled,
    jobsOk,
    jobsPending,
    committedDetailErrorCount: draftSummary.errorCount + draftSummary.missing.size,
    committedDetailsRetrying: draftSummary.retrying,
    publishItems,
    canPublish,
    failedJob,
    retryCommittedJobs,
    retryCommittedDetails,
  };
}
