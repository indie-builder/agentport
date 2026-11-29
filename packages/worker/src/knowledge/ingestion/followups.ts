import { repo, schema } from '@agentport/db';
import { type KnowledgeJobPayload, knowledgeJobPayloadSchema } from '@agentport/shared';
import { and, eq, inArray, type SQL } from 'drizzle-orm';
import type { KnowledgeBaseRow, KnowledgeDeps, KnowledgeDocumentRow } from './types.js';

const OVERVIEW_SLUG = 'overview';
const OVERVIEW_TITLE = '知识库概览';
const OVERVIEW_INSTRUCTION =
  '这是知识库的索引页：概括知识库主题与主要文档，给出推荐阅读顺序；只为实际检索到的当前内容建立引用。';

async function findBusyKeys(
  deps: KnowledgeDeps,
  filters: SQL[],
  extract: (payload: KnowledgeJobPayload) => string | undefined,
): Promise<Set<string>> {
  const pending = await deps.db
    .select({ payload: schema.knowledgeJobs.payload })
    .from(schema.knowledgeJobs)
    .where(and(...filters, inArray(schema.knowledgeJobs.status, ['queued', 'running'])));
  const busy = new Set<string>();
  for (const row of pending) {
    const parsed = knowledgeJobPayloadSchema.safeParse(row.payload);
    const key = parsed.success ? extract(parsed.data) : undefined;
    if (key) busy.add(key);
  }
  return busy;
}

async function dispatchFollowup(
  deps: KnowledgeDeps,
  dispatch: (input: { baseId: string; jobIds: string[] }) => Promise<void>,
  baseId: string,
  jobIds: string[],
  label: string,
): Promise<boolean> {
  try {
    await dispatch({ baseId, jobIds });
    return true;
  } catch (err) {
    deps.logger.warn({ err, baseId, jobIds }, `${label} job enqueue failed; awaiting reconcile`);
    return false;
  }
}

async function linkWikiAfterIngest(
  deps: KnowledgeDeps,
  base: KnowledgeBaseRow,
  document: KnowledgeDocumentRow,
): Promise<void> {
  const linked = await deps.db
    .select({ pageId: schema.knowledgeWikiSources.pageId })
    .from(schema.knowledgeWikiSources)
    .where(eq(schema.knowledgeWikiSources.documentId, document.id));
  if (linked.length > 0) await repo.knowledge.markWikiStaleByDocument(deps.db, document.id);
  if (!base.settings.wikiAutoUpdate) return;
  if (!deps.onWikiUpdate) {
    deps.logger.warn(
      { baseId: base.id, documentId: document.id },
      'wikiAutoUpdate 已开启但 worker 未注入 onWikiUpdate，仅标记 stale',
    );
    return;
  }

  const related = new Set(linked.map((row) => row.pageId));
  const findOverview = () =>
    deps.db
      .select()
      .from(schema.knowledgeWikiPages)
      .where(
        and(
          eq(schema.knowledgeWikiPages.baseId, base.id),
          eq(schema.knowledgeWikiPages.slug, OVERVIEW_SLUG),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
  let overview = await findOverview();
  if (!overview) {
    const anyPage = await repo.knowledge.listWikiPages(deps.db, base.id, { limit: 1 });
    if (anyPage?.items.length === 0) {
      overview = await repo.knowledge
        .createWikiPage(deps.db, { baseId: base.id, slug: OVERVIEW_SLUG, title: OVERVIEW_TITLE })
        .catch(findOverview);
    }
  }
  if (overview) {
    related.add(overview.id);
    if (overview.status !== 'draft') {
      await deps.db
        .update(schema.knowledgeWikiPages)
        .set({ status: 'stale', updatedAt: new Date() })
        .where(eq(schema.knowledgeWikiPages.id, overview.id));
    }
  }
  if (related.size === 0) return;

  const busy = await findBusyKeys(
    deps,
    [eq(schema.knowledgeJobs.baseId, base.id), eq(schema.knowledgeJobs.type, 'wiki_generate')],
    (payload) => (payload.type === 'wiki_generate' ? payload.pageId : undefined),
  );
  const jobIds: string[] = [];
  for (const pageId of related) {
    if (busy.has(pageId)) continue;
    const job = await repo.knowledge.createJob(deps.db, {
      type: 'wiki_generate',
      baseId: base.id,
      documentId: null,
      sourceId: null,
      payload: {
        type: 'wiki_generate',
        baseId: base.id,
        pageId,
        ...(pageId === overview?.id ? { instruction: OVERVIEW_INSTRUCTION } : {}),
      },
    });
    jobIds.push(job.id);
  }
  if (jobIds.length > 0) await dispatchFollowup(deps, deps.onWikiUpdate, base.id, jobIds, 'wiki');
}

async function requestDocFollowup(
  deps: KnowledgeDeps,
  base: KnowledgeBaseRow,
  document: KnowledgeDocumentRow,
  kind: 'summary' | 'tag_generate',
): Promise<void> {
  const enabled = kind === 'summary' ? base.settings.autoSummary : base.settings.autoTag;
  const versionId = document.currentVersionId;
  if (enabled !== true || !deps.summaryModel || !deps.onSummaryJobs || !versionId) return;

  const busy = await findBusyKeys(
    deps,
    [eq(schema.knowledgeJobs.documentId, document.id), eq(schema.knowledgeJobs.type, kind)],
    (payload) => (payload.type === kind ? payload.versionId : undefined),
  );
  if (busy.has(versionId)) return;

  const jobInput = {
    type: kind,
    baseId: base.id,
    documentId: document.id,
    sourceId: null,
    payload: { type: kind, baseId: base.id, documentId: document.id, versionId },
  };
  const job =
    kind === 'summary'
      ? await deps.db.transaction(async (tx) => {
          const begun = await repo.knowledge.beginDocumentSummary(
            tx,
            document.id,
            versionId,
            'pending',
            versionId,
          );
          return begun ? repo.knowledge.createJob(tx, jobInput) : null;
        })
      : await repo.knowledge.createJob(deps.db, jobInput);
  if (!job) return;

  const dispatched = await dispatchFollowup(
    deps,
    deps.onSummaryJobs,
    base.id,
    [job.id],
    kind === 'summary' ? 'summary' : 'tag',
  );
  if (!dispatched && kind === 'summary') {
    const current = await repo.knowledge.getDocument(deps.db, document.id);
    if (current?.summaryStatus === 'pending' && current.summaryVersionId === versionId) {
      await repo.knowledge
        .setDocumentSummary(
          deps.db,
          document.id,
          {
            summaryStatus: 'none',
            summaryVersionId: versionId,
            summary: null,
            summaryGeneratedAt: null,
            summaryError: null,
          },
          versionId,
        )
        .catch(() => undefined);
    }
  }
}

export async function runPostPublishFollowups(
  deps: KnowledgeDeps,
  base: KnowledgeBaseRow,
  original: KnowledgeDocumentRow,
  published: KnowledgeDocumentRow,
): Promise<void> {
  if (original.contentKind !== 'document') return;
  await linkWikiAfterIngest(deps, base, original);
  await requestDocFollowup(deps, base, published, 'summary');
  await requestDocFollowup(deps, base, published, 'tag_generate');
}
