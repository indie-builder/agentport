import { type KnowledgeContract, knowledgeContract } from '@agentport/contract/knowledge';
import { AppError } from '@agentport/core';
import type {
  KnowledgeFaqImportResult,
  PermissionId,
  ResourceAccessLevel,
} from '@agentport/shared';
import { implement, type Router } from '@orpc/server';
import { requirePermission, resourceAccessFilter } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { publicErrorMessage, toAppError } from '../../http/errors.js';
import * as bs from './bases.js';
import * as ed from './document-editing.js';
import * as dc from './documents.js';
import * as fq from './faqs.js';
import * as jm from './jobs-models.js';
import { searchKnowledge } from './retrieval.js';
import * as sr from './search.js';
import * as s from './shared.js';
import * as sc from './sources.js';
import * as wk from './wiki.js';

const os = implement(knowledgeContract).$context<RequestContext>();
type Ctx = RequestContext;
type P = PermissionId;
type L = ResourceAccessLevel;

const [R, M]: [L, L] = ['read', 'manage'];
const [KR, KM, KE, KP, KS]: [P, P, P, P, P] = [
  'knowledge.read',
  'knowledge.content.manage',
  'knowledge.execute',
  'knowledge.publish',
  'knowledge.sources.manage',
];

const pub =
  <I, O>(fn: (d: s.KnowledgeDeps, i: I, c: Ctx) => O) =>
  ({ input, context }: { input: I; context: Ctx }) =>
    fn(s.depsOf(context), input, context);

const by = <K extends string, RRow>(
  key: K,
  auth: (c: Ctx, id: string, p: P, l: L) => Promise<RRow>,
) => {
  const mk =
    <I extends { params: Record<K, string> }, O>(
      p: P,
      l: L,
      fn: (d: s.KnowledgeDeps, i: I, r: RRow, c: Ctx) => O,
    ) =>
    async ({ input: i, context: c }: { input: I; context: Ctx }): Promise<Awaited<O>> =>
      await fn(s.depsOf(c), i, await auth(c, i.params[key], p, l), c);
  return Object.assign(mk, {
    i: <I extends { params: Record<K, string> }, O>(
      p: P,
      l: L,
      fn: (d: s.KnowledgeDeps, id: string) => O,
    ) => mk<I, O>(p, l, (d, i) => fn(d, i.params[key])),
    b: <I extends { params: Record<K, string>; body: unknown }, O>(
      p: P,
      l: L,
      fn: (d: s.KnowledgeDeps, id: string, b: I['body']) => O,
    ) => mk<I, O>(p, l, (d, i) => fn(d, i.params[key], i.body)),
    q: <I extends { params: Record<K, string>; query: unknown }, O>(
      p: P,
      l: L,
      fn: (d: s.KnowledgeDeps, id: string, q: I['query']) => O,
    ) => mk<I, O>(p, l, (d, i) => fn(d, i.params[key], i.query)),
  });
};

const [b, doc, wH, src, chk, fld, tg, jb] = [
  by('id', s.authorizeBase),
  by('documentId', s.authorizeDocument),
  by('pageId', s.authorizeWikiPage),
  by('sourceId', s.authorizeSource),
  by('chunkId', s.authorizeChunk),
  by('folderId', s.authorizeFolder),
  by('tagId', s.authorizeTag),
  by('jobId', s.authorizeJob),
];
const searchBase = (d: s.KnowledgeDeps, id: string, q: Parameters<typeof searchKnowledge>[2]) =>
  searchKnowledge(d.db, id, q, { secretKey: d.config.APP_SECRET_KEY });

async function faqBatchHandler({
  input,
  context,
}: {
  input: s.KIn['bases']['faqBatch'];
  context: Ctx;
}) {
  const perm = input.body.action === 'publish' ? KP : KM;
  await requirePermission(context, perm);
  await s.authorizeBase(context, input.params.id, perm, M);
  try {
    return {
      status: 200 as const,
      body: await fq.faqBatch(s.depsOf(context), input.params.id, input.body),
    };
  } catch (err) {
    if (input.body.importBatchId === undefined) throw err;
    const appErr = toAppError(err);
    const msg = publicErrorMessage(appErr);
    const results: KnowledgeFaqImportResult[] = input.body.items.map((item, idx) => ({
      row: idx + 1,
      status: 'failed',
      operation: null,
      documentId: item.documentId,
      issues: [{ field: 'batch', code: appErr.code, message: msg }],
    }));
    throw new AppError(appErr.code, msg, {
      ...appErr,
      cause: err,
      extra: { ...appErr.extra, results },
    });
  }
}

export const knowledgeRouter: Router<KnowledgeContract, Ctx> = os.router({
  bases: {
    pins: os.bases.pins.handler(pub(bs.listPinnedBaseIds)),
    setPin: os.bases.setPin.handler(b(KR, R, (d, i, r) => bs.setBasePin(d, r, i.body.pinned))),
    list: os.bases.list.handler(
      pub(async (d, i, c) =>
        bs.listBases(d, i.query, await resourceAccessFilter(c, KR, 'knowledge_base', R)),
      ),
    ),
    create: os.bases.create.handler(pub((d, i) => bs.createBase(d, i.body))),
    get: os.bases.get.handler(b(KR, R, (_d, _i, r) => s.toBase(r))),
    summary: os.bases.summary.handler(b.i(KR, R, bs.getBaseSummary)),
    activity: os.bases.activity.handler(b(KR, R, (d, i, r) => bs.listBaseActivity(d, r, i.query))),
    chunkPreview: os.bases.chunkPreview.handler(
      b(KR, R, (_d, i, r) => bs.previewChunks(r, i.body)),
    ),
    update: os.bases.update.handler(
      b('knowledge.update', M, (d, i, r) => bs.updateBase(d, r, i.body)),
    ),
    remove: os.bases.remove.handler(b('knowledge.delete', M, (d, _i, r) => bs.deleteBase(d, r))),
    duplicate: os.bases.duplicate.handler(b(KR, R, (d, i, r) => bs.duplicateBase(d, r, i.body))),
    folders: os.bases.folders.handler(b.i(KR, R, bs.listFolders)),
    createFolder: os.bases.createFolder.handler(
      b(KM, M, (d, i, r) => bs.createFolder(d, r, i.body)),
    ),
    tags: os.bases.tags.handler(b.i(KR, R, bs.listTags)),
    createTag: os.bases.createTag.handler(b(KM, M, (d, i, r) => bs.createTag(d, r, i.body.name))),
    documents: os.bases.documents.handler(b.q(KR, R, dc.listDocuments)),
    images: os.bases.images.handler(b.q(KR, R, dc.listImageAssets)),
    upload: os.bases.upload.handler(b.b(KM, M, dc.uploadDocument)),
    createManual: os.bases.createManual.handler(b.b(KM, M, ed.createManualDocument)),
    createUrl: os.bases.createUrl.handler(b.b(KM, M, ed.createUrlDocument)),
    search: os.bases.search.handler(b.q(KE, R, searchBase)),
    rebuild: os.bases.rebuild.handler(b.b(KE, R, sr.rebuildBase)),
    batch: os.bases.batch.handler(async ({ input: i, context: c }) => {
      const perm = i.body.action === 'reprocess' ? KE : KM;
      await requirePermission(c, perm);
      await s.authorizeBase(c, i.params.id, perm, i.body.action === 'reprocess' ? R : M);
      return sr.batchDocuments(s.depsOf(c), i.params.id, i.body);
    }),
    sources: os.bases.sources.handler(b.q(KR, R, sc.listSources)),
    createSource: os.bases.createSource.handler(b.b(KS, M, sc.createSource)),
    wikiPages: os.bases.wikiPages.handler(b.q(KR, R, wk.listWikiPages)),
    createWikiPage: os.bases.createWikiPage.handler(b.b(KM, M, wk.createWikiPage)),
    wikiGraph: os.bases.wikiGraph.handler(b.i(KR, R, wk.wikiGraph)),
    faqs: os.bases.faqs.handler(b.q(KR, R, fq.listFaqs)),
    createFaq: os.bases.createFaq.handler(b.b(KM, M, fq.createFaq)),
    faqBatch: os.bases.faqBatch.handler(faqBatchHandler),
    importFaqs: os.bases.importFaqs.handler(
      b.b('knowledge.import', M, async (d, id, body) => {
        const res = await fq.importFaqs(d, id, body);
        return { status: res.committed ? 202 : 200, body: res };
      }),
    ),
    testFaqs: os.bases.testFaqs.handler(
      b.b(KE, R, (d, id, body) =>
        searchBase(d, id, { ...body, kinds: ['faq'], folders: [], tags: [], diagnostics: false }),
      ),
    ),
    evaluate: os.bases.evaluate.handler(b(KE, R, (d, i, r) => sr.evaluateBase(d, r, i.body))),
  },
  folders: {
    remove: os.folders.remove.handler(fld.i(KM, M, bs.deleteFolder)),
    update: os.folders.update.handler(fld.b(KM, M, bs.updateFolder)),
  },
  tags: {
    update: os.tags.update.handler(tg.b(KM, M, (d, id, body) => bs.renameTag(d, id, body.name))),
    remove: os.tags.remove.handler(tg.i(KM, M, bs.deleteTag)),
  },
  documents: {
    get: os.documents.get.handler(doc(KR, R, (d, _i, r) => dc.documentWithTags(d, r))),
    update: os.documents.update.handler(doc.b(KM, M, dc.updateDocument)),
    remove: os.documents.remove.handler(doc.i(KM, M, dc.deleteDocument)),
    reprocess: os.documents.reprocess.handler(doc.b(KE, R, dc.reprocessDocument)),
    summary: os.documents.summary.handler(doc.i(KM, M, dc.generateDocumentSummary)),
    tagsGenerate: os.documents.tagsGenerate.handler(doc.i(KM, M, dc.generateDocumentTags)),
    chunks: os.documents.chunks.handler(doc.q(KR, R, ed.listChunks)),
    createChunk: os.documents.createChunk.handler(doc.b(KM, M, ed.createChunk)),
    versions: os.documents.versions.handler(doc.q(KR, R, dc.listVersions)),
    diff: os.documents.diff.handler(doc.q(KR, R, dc.documentDiff)),
    rollback: os.documents.rollback.handler(doc.b(KP, M, dc.rollbackDocument)),
    manual: os.documents.manual.handler(doc.i(KR, R, ed.getManualDocument)),
    saveManual: os.documents.saveManual.handler(doc.b(KM, M, ed.saveManualDraft)),
    publish: os.documents.publish.handler(doc.b(KP, M, ed.publishManualDocument)),
  },
  chunks: {
    update: os.chunks.update.handler(chk.b(KM, M, ed.updateChunk)),
    remove: os.chunks.remove.handler(chk.b(KM, M, ed.deleteChunk)),
  },
  versions: {
    details: os.versions.details.handler(async ({ input, context: c }) =>
      s.toVersionDetails((await s.authorizeVersion(c, input.params.versionId, KR, R)).version),
    ),
  },
  sources: {
    update: os.sources.update.handler(src.b(KS, M, sc.updateSource)),
    remove: os.sources.remove.handler(
      src(KS, M, (d, i) => sc.deleteSource(d, i.params.sourceId, i.query.documents)),
    ),
    test: os.sources.test.handler(src.i(KS, M, sc.testSource)),
    sync: os.sources.sync.handler(src.i(KE, R, sc.syncSource)),
    runs: os.sources.runs.handler(src.q(KR, R, sc.listSourceRuns)),
    runItems: os.sources.runItems.handler(
      src(KR, R, (d, i) =>
        sc.listSourceRunItems(d, i.params.sourceId, i.params.syncRunId, i.query),
      ),
    ),
  },
  wiki: {
    get: os.wiki.get.handler(wH.q(KR, R, wk.getWikiPage)),
    update: os.wiki.update.handler(wH.b(KP, M, wk.updateWikiPage)),
    generate: os.wiki.generate.handler(wH.b(KE, R, wk.generateWiki)),
    versions: os.wiki.versions.handler(wH.q(KR, R, wk.listWikiVersions)),
    links: os.wiki.links.handler(wH.i(KR, R, wk.wikiLinks)),
    diff: os.wiki.diff.handler(wH.q(KR, R, wk.wikiDiff)),
    publish: os.wiki.publish.handler(wH.b(KP, M, wk.publishWiki)),
    rollback: os.wiki.rollback.handler(wH.b(KP, M, wk.rollbackWiki)),
  },
  faqs: {
    drafts: os.faqs.drafts.handler(
      pub(async (d, i, c) => {
        const acc = await resourceAccessFilter(c, KR, 'knowledge_base', R);
        const drafts = await fq.faqDrafts(d, i.body.documentIds, acc);
        await Promise.all(
          [...new Set(drafts.map((x) => x.baseId))].map((id) => s.authorizeBase(c, id, KR, R)),
        );
        return drafts.map(({ documentId, draft }) => ({ documentId, draft }));
      }),
    ),
    remove: os.faqs.remove.handler(doc.i(KM, M, fq.deleteFaq)),
    get: os.faqs.get.handler(doc.i(KR, R, fq.getFaq)),
    update: os.faqs.update.handler(doc.b(KM, M, fq.updateFaq)),
    publish: os.faqs.publish.handler(doc.b(KP, M, fq.publishFaq)),
    status: os.faqs.status.handler(
      doc.b(KM, M, (d, id, body) => fq.setFaqStatus(d, id, body.enabled)),
    ),
  },
  jobs: {
    list: os.jobs.list.handler(
      pub(async (d, i, c) => {
        const baseId = i.query.baseId;
        if (baseId !== undefined) await s.authorizeBase(c, baseId, KR, R);
        const acc =
          baseId === undefined ? await resourceAccessFilter(c, KR, 'knowledge_base', R) : undefined;
        return jm.listJobs(d, i.query, acc);
      }),
    ),
    get: os.jobs.get.handler(jb(KR, R, (_d, _i, job) => jm.toJob(job))),
    retry: os.jobs.retry.handler(
      jb(KE, R, async (d, _i, job, c) => {
        if (job.type === 'summary' || job.type === 'tag_generate') {
          await requirePermission(c, KM);
          if (job.documentId === null) throw new AppError('CONFLICT', '任务缺少目标文档，无法重试');
          await s.authorizeDocument(c, job.documentId, KM, M);
        }
        return jm.retryJob(d, job);
      }),
    ),
    cancel: os.jobs.cancel.handler(jb(KE, R, (d, _i, job) => jm.cancelJob(d, job))),
  },
  modelProfiles: {
    remove: os.modelProfiles.remove.handler(
      pub((d, i) => jm.deleteModelProfile(d, i.params.profileId)),
    ),
    list: os.modelProfiles.list.handler(
      pub(async (d, i, c) => {
        await requirePermission(c, i.query.view === 'selection' ? KR : 'knowledge.models.manage');
        return jm.listModelProfiles(d, i.query.view);
      }),
    ),
    create: os.modelProfiles.create.handler(pub((d, i) => jm.createModelProfile(d, i.body))),
    update: os.modelProfiles.update.handler(
      pub((d, i) => jm.updateModelProfile(d, i.params.profileId, i.body)),
    ),
    test: os.modelProfiles.test.handler(pub((d, i) => jm.testModelProfile(d, i.params.profileId))),
  },
});
