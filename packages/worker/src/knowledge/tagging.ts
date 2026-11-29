import { join } from 'node:path';
import { type Database, repo, type schema } from '@agentport/db';
import {
  DOCUMENT_NO_CONTENT_MESSAGE,
  knowledgeJobPayloadSchema,
  TAGGING_DOCUMENT_DISABLED_MESSAGE,
  TAGGING_DOCUMENT_NO_VERSION_MESSAGE,
} from '@agentport/shared';
import { checkAborted } from './ingestion/errors.js';
import {
  requireKnowledgeOneShot,
  resolveReadableKnowledgeDoc,
  type SdkQueryFn,
} from './sdk-helpers.js';

type JobRow = typeof schema.knowledgeJobs.$inferSelect;
const CONTENT_LIMIT = 12_000;
const MAX_TAGS = 8;
const MAX_TAG_LENGTH = 64;

type TaggingQueryFn = SdkQueryFn<string>;

interface TaggingDeps {
  db: Database;
  config: {
    KNOWLEDGE_DIR: string;
    KNOWLEDGE_SUMMARY_MODEL?: string | undefined;
    ANTHROPIC_BASE_URL?: string | undefined;
  };
  signal: AbortSignal;
  queryFn?: TaggingQueryFn;
}

function parseTags(raw: string): string[] {
  const text = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new Error('标签结果不是 JSON 字符串数组');
  }
  const names = [
    ...new Set(
      parsed.map((item) => item.trim().slice(0, MAX_TAG_LENGTH)).filter((item) => item !== ''),
    ),
  ];
  return names.slice(0, MAX_TAGS);
}

export async function runKnowledgeTagging(job: JobRow, deps: TaggingDeps): Promise<void> {
  const { db, signal } = deps;
  checkAborted(signal);
  const payload = knowledgeJobPayloadSchema.parse(job.payload);
  if (payload.type !== 'tag_generate') throw new Error('只有 tag_generate 任务可以生成文档标签');

  const { document, versionId } = await resolveReadableKnowledgeDoc(db, {
    baseId: payload.baseId,
    documentId: payload.documentId,
    requestedVersionId: payload.versionId,
    disabledMessage: TAGGING_DOCUMENT_DISABLED_MESSAGE,
    noVersionMessage: TAGGING_DOCUMENT_NO_VERSION_MESSAGE,
    versionMismatchMessage: '文档版本已变化，标签未更新',
  });

  const model = deps.config.KNOWLEDGE_SUMMARY_MODEL;
  if (!model) throw new Error('标签模型未配置(KNOWLEDGE_SUMMARY_MODEL)');

  const content =
    document.summary !== null && document.summaryVersionId === versionId
      ? `${document.title}\n\n${document.summary}`
      : await repo.knowledge.readVersionText(db, versionId, CONTENT_LIMIT);
  if (content.trim() === '') throw new Error(DOCUMENT_NO_CONTENT_MESSAGE);

  let names: string[] | null = null;
  const prompt = [
    `请为文档《${document.title}》生成 3-8 个简洁的中文标签。`,
    '只输出一个 JSON 字符串数组，例如 ["标签一","标签二"]；不要解释，不要 Markdown 代码块。',
    '',
    content,
  ].join('\n');
  await requireKnowledgeOneShot({
    signal,
    cwd: join(deps.config.KNOWLEDGE_DIR, 'tagging-sdk', job.id),
    prompt,
    model,
    anthropicBaseUrl: deps.config.ANTHROPIC_BASE_URL,
    maxTurns: 1,
    maxBudgetUsd: 0.1,
    queryFn: deps.queryFn,
    onSuccessFrame: (message) => {
      names = parseTags(message.result);
    },
  });
  if (names === null) throw new Error('SDK 没有返回标签');
  if ((names as string[]).length < 3) throw new Error('SDK 返回的有效标签少于 3 个');

  const latest = await repo.knowledge.getDocument(db, document.id);
  if (latest?.currentVersionId !== versionId) throw new Error('文档版本已变化，标签未更新');

  const rows = await repo.knowledge.upsertTags(db, document.baseId, names);
  await repo.knowledge.replaceAutoTags(
    db,
    document.id,
    rows.map((row) => row.id),
  );
}
