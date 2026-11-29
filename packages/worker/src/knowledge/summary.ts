import { join } from 'node:path';
import { type Database, repo, type schema } from '@agentport/db';
import {
  DOCUMENT_NO_CONTENT_MESSAGE,
  errorText,
  knowledgeJobPayloadSchema,
  SUMMARY_CANCELLED_MESSAGE,
  SUMMARY_DOCUMENT_DISABLED_MESSAGE,
  SUMMARY_DOCUMENT_NO_VERSION_MESSAGE,
} from '@agentport/shared';
import { checkAborted, KnowledgeCancelled } from './ingestion/errors.js';
import {
  requireKnowledgeOneShot,
  resolveReadableKnowledgeDoc,
  type SdkQueryFn,
} from './sdk-helpers.js';

type JobRow = typeof schema.knowledgeJobs.$inferSelect;
const CONTENT_LIMIT = 12_000;

type SummaryQueryFn = SdkQueryFn<string>;

interface SummaryDeps {
  db: Database;
  config: {
    KNOWLEDGE_DIR: string;
    KNOWLEDGE_SUMMARY_MODEL?: string | undefined;
    ANTHROPIC_BASE_URL: string | undefined;
  };
  signal: AbortSignal;
  queryFn?: SummaryQueryFn;
}

function writeSummaryFailure(
  db: Database,
  documentId: string,
  versionId: string,
  summaryError: string,
) {
  return repo.knowledge.setDocumentSummary(
    db,
    documentId,
    {
      summaryStatus: 'failed',
      summaryVersionId: versionId,
      summary: null,
      summaryGeneratedAt: null,
      summaryError,
    },
    versionId,
  );
}

export async function runKnowledgeSummary(job: JobRow, deps: SummaryDeps): Promise<void> {
  const { db, signal } = deps;
  checkAborted(signal);
  const payload = knowledgeJobPayloadSchema.parse(job.payload);
  if (payload.type !== 'summary') throw new Error('只有 summary 任务可以生成文档摘要');

  const { document, versionId, failVersion } = await resolveReadableKnowledgeDoc(db, {
    baseId: payload.baseId,
    documentId: payload.documentId,
    requestedVersionId: payload.versionId,
    disabledMessage: SUMMARY_DOCUMENT_DISABLED_MESSAGE,
    noVersionMessage: SUMMARY_DOCUMENT_NO_VERSION_MESSAGE,
    versionMismatchMessage: '文档版本已变化，请重新生成',
    onVersionError: (verId, message) => writeSummaryFailure(db, payload.documentId, verId, message),
  });

  const model = deps.config.KNOWLEDGE_SUMMARY_MODEL;
  if (!model) return failVersion('摘要模型未配置(KNOWLEDGE_SUMMARY_MODEL)');

  let summary: string | null = null;
  try {
    const content = await repo.knowledge.readVersionText(db, versionId, CONTENT_LIMIT);
    if (content === '') throw new Error(DOCUMENT_NO_CONTENT_MESSAGE);
    await repo.knowledge.beginDocumentSummary(db, document.id, versionId, 'generating', versionId);
    const prompt = [
      `请为文档《${document.title}》撰写摘要。`,
      '输出不超过约 200 字的中文摘要，只输出摘要正文，不要标题、Markdown 标记或额外解释。',
      '',
      content,
    ].join('\n');
    await requireKnowledgeOneShot({
      signal,
      cwd: join(deps.config.KNOWLEDGE_DIR, 'summary-sdk', job.id),
      prompt,
      model,
      anthropicBaseUrl: deps.config.ANTHROPIC_BASE_URL,
      maxTurns: 1,
      maxBudgetUsd: 0.2,
      queryFn: deps.queryFn,
      onSuccessFrame: (message) => {
        const text = message.result.trim();
        if (text !== '') summary = text;
      },
    });
    if (summary === null) throw new Error('SDK 没有返回摘要内容');

    await repo.knowledge.setDocumentSummary(
      db,
      document.id,
      {
        summary,
        summaryStatus: 'ready',
        summaryVersionId: versionId,
        summaryGeneratedAt: new Date(),
        summaryError: null,
      },
      versionId,
    );
  } catch (err) {
    const cancelled = signal.aborted || err instanceof KnowledgeCancelled;
    await writeSummaryFailure(
      db,
      document.id,
      versionId,
      cancelled ? SUMMARY_CANCELLED_MESSAGE : errorText(err).slice(0, 500),
    ).catch(() => undefined);
    if (cancelled) throw new KnowledgeCancelled();
    throw err;
  }
}
