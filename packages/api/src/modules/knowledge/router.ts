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
import * as auth from './access.js';
import * as bases from './use-cases/bases.js';
import { getVersionDetails } from './use-cases/binary.js';
import * as chunks from './use-cases/chunks.js';
import * as docs from './use-cases/documents.js';
import { evaluateBase } from './use-cases/evaluation.js';
import * as faqCrud from './use-cases/faq-crud.js';
import * as faqImport from './use-cases/faq-import.js';
import * as ft from './use-cases/folders-tags.js';
import * as jobs from './use-cases/jobs.js';
import * as manual from './use-cases/manual-documents.js';
import * as models from './use-cases/model-profiles.js';
import * as search from './use-cases/search.js';
import { type BaseRow, depsOf, type KnowledgeDeps } from './use-cases/shared.js';
import * as sources from './use-cases/sources.js';
import * as wiki from './use-cases/wiki.js';

const os = implement(knowledgeContract).$context<RequestContext>();
type Ctx = RequestContext;
type AuthFn = (c: Ctx, id: string, p: PermissionId, l: ResourceAccessLevel) => Promise<unknown>;
type JobRow = Awaited<ReturnType<typeof auth.authorizeJob>>;

const withDeps =
  <I, R>(fn: (d: KnowledgeDeps, i: I, c: Ctx) => R) =>
  ({ input, context }: { input: I; context: Ctx }) =>
    fn(depsOf(context), input, context);

const withBase =
  <I extends { params: { id: string } }, R>(
    p: PermissionId,
    l: ResourceAccessLevel,
    fn: (d: KnowledgeDeps, b: BaseRow, i: I) => R,
  ) =>
  async ({ input, context }: { input: I; context: Ctx }): Promise<Awaited<R>> =>
    await fn(depsOf(context), await auth.authorizeBase(context, input.params.id, p, l), input);

const byId = <K extends string>(key: K, check: AuthFn) => ({
  id:
    <I extends { params: Record<K, string> }, R>(
      p: PermissionId,
      l: ResourceAccessLevel,
      fn: (d: KnowledgeDeps, id: string, i: I) => R,
    ) =>
    async ({ input, context }: { input: I; context: Ctx }): Promise<Awaited<R>> => {
      const id = input.params[key];
      await check(context, id, p, l);
      return await fn(depsOf(context), id, input);
    },
  body:
    <B, I extends { params: Record<K, string>; body: B }, R>(
      p: PermissionId,
      l: ResourceAccessLevel,
      fn: (d: KnowledgeDeps, id: string, body: B) => R,
    ) =>
    async ({ input, context }: { input: I; context: Ctx }): Promise<Awaited<R>> => {
      const id = input.params[key];
      await check(context, id, p, l);
      return await fn(depsOf(context), id, input.body);
    },
  query:
    <Q, I extends { params: Record<K, string>; query: Q }, R>(
      p: PermissionId,
      l: ResourceAccessLevel,
      fn: (d: KnowledgeDeps, id: string, query: Q) => R,
    ) =>
    async ({ input, context }: { input: I; context: Ctx }): Promise<Awaited<R>> => {
      const id = input.params[key];
      await check(context, id, p, l);
      return await fn(depsOf(context), id, input.query);
    },
});

const base = byId('id', auth.authorizeBase);
const doc = byId('documentId', auth.authorizeDocument);
const wikiH = byId('pageId', auth.authorizeWikiPage);
const src = byId('sourceId', auth.authorizeSource);
const chk = byId('chunkId', auth.authorizeChunk);
const fld = byId('folderId', auth.authorizeFolder);
const withJob =
  <I extends { params: { jobId: string } }, R>(
    p: PermissionId,
    l: ResourceAccessLevel,
    fn: (d: KnowledgeDeps, j: JobRow, i: I, c: Ctx) => R,
  ) =>
  async ({ input, context }: { input: I; context: Ctx }): Promise<Awaited<R>> =>
    await fn(
      depsOf(context),
      await auth.authorizeJob(context, input.params.jobId, p, l),
      input,
      context,
    );

export const knowledgeRouter: Router<KnowledgeContract, Ctx> = os.router({
  bases: {
    pins: os.bases.pins.handler(withDeps((d) => bases.listPins(d))),
    setPin: os.bases.setPin.handler(
      withBase('knowledge.read', 'read', (d, b, i) => bases.setPin(d, b, i.body.pinned)),
    ),
    list: os.bases.list.handler(
      withDeps(async (d, i, c) =>
        bases.listBases(
          d,
          i.query,
          await resourceAccessFilter(c, 'knowledge.read', 'knowledge_base', 'read'),
        ),
      ),
    ),
    create: os.bases.create.handler(withDeps((d, i) => bases.createBase(d, i.body))),
    get: os.bases.get.handler(withBase('knowledge.read', 'read', (_d, b) => bases.getBase(b))),
    summary: os.bases.summary.handler(base.id('knowledge.read', 'read', bases.getBaseSummary)),
    activity: os.bases.activity.handler(
      withBase('knowledge.read', 'read', (d, b, i) => bases.listBaseActivity(d, b, i.query)),
    ),
    chunkPreview: os.bases.chunkPreview.handler(
      withBase('knowledge.read', 'read', (_d, b, i) => bases.previewChunks(b, i.body)),
    ),
    update: os.bases.update.handler(
      withBase('knowledge.update', 'manage', (d, b, i) => bases.updateBase(d, b, i.body)),
    ),
    remove: os.bases.remove.handler(withBase('knowledge.delete', 'manage', bases.deleteBase)),
    duplicate: os.bases.duplicate.handler(
      withBase('knowledge.read', 'read', (d, b, i) => bases.duplicateBase(d, b, i.body)),
    ),
    folders: os.bases.folders.handler(withBase('knowledge.read', 'read', ft.listFolders)),
    createFolder: os.bases.createFolder.handler(
      withBase('knowledge.content.manage', 'manage', (d, b, i) => ft.createFolder(d, b, i.body)),
    ),
    tags: os.bases.tags.handler(base.id('knowledge.read', 'read', ft.listTags)),
    createTag: os.bases.createTag.handler(
      withBase('knowledge.content.manage', 'manage', (d, b, i) => ft.createTag(d, b, i.body.name)),
    ),
    documents: os.bases.documents.handler(base.query('knowledge.read', 'read', docs.listDocuments)),
    images: os.bases.images.handler(base.query('knowledge.read', 'read', docs.listImageAssets)),
    upload: os.bases.upload.handler(
      base.body('knowledge.content.manage', 'manage', docs.uploadDocument),
    ),
    createManual: os.bases.createManual.handler(
      base.body('knowledge.content.manage', 'manage', manual.createManualDocument),
    ),
    createUrl: os.bases.createUrl.handler(
      base.body('knowledge.content.manage', 'manage', manual.createUrlDocument),
    ),
    search: os.bases.search.handler(base.query('knowledge.execute', 'read', search.searchBase)),
    rebuild: os.bases.rebuild.handler(base.body('knowledge.execute', 'read', search.rebuildBase)),
    batch: os.bases.batch.handler(async ({ input, context }) => {
      const perm =
        input.body.action === 'reprocess' ? 'knowledge.execute' : 'knowledge.content.manage';
      await requirePermission(context, perm);
      await auth.authorizeBase(
        context,
        input.params.id,
        perm,
        input.body.action === 'reprocess' ? 'read' : 'manage',
      );
      return search.batchDocuments(depsOf(context), input.params.id, input.body);
    }),
    sources: os.bases.sources.handler(base.query('knowledge.read', 'read', sources.listSources)),
    createSource: os.bases.createSource.handler(
      base.body('knowledge.sources.manage', 'manage', sources.createSource),
    ),
    wikiPages: os.bases.wikiPages.handler(base.query('knowledge.read', 'read', wiki.listWikiPages)),
    createWikiPage: os.bases.createWikiPage.handler(
      base.body('knowledge.content.manage', 'manage', wiki.createWikiPage),
    ),
    wikiGraph: os.bases.wikiGraph.handler(base.id('knowledge.read', 'read', wiki.wikiGraph)),
    faqs: os.bases.faqs.handler(base.query('knowledge.read', 'read', faqCrud.listFaqs)),
    createFaq: os.bases.createFaq.handler(
      base.body('knowledge.content.manage', 'manage', faqCrud.createFaq),
    ),
    faqBatch: os.bases.faqBatch.handler(async ({ input, context }) => {
      const perm =
        input.body.action === 'publish' ? 'knowledge.publish' : 'knowledge.content.manage';
      await requirePermission(context, perm);
      await auth.authorizeBase(context, input.params.id, perm, 'manage');
      try {
        return {
          status: 200,
          body: await faqImport.faqBatch(depsOf(context), input.params.id, input.body),
        };
      } catch (err) {
        if (input.body.importBatchId === undefined) throw err;
        const appError = toAppError(err);
        const message = publicErrorMessage(appError);
        const results: KnowledgeFaqImportResult[] = input.body.items.map((item, idx) => ({
          row: idx + 1,
          status: 'failed',
          operation: null,
          documentId: item.documentId,
          issues: [{ field: 'batch', code: appError.code, message }],
        }));
        throw new AppError(appError.code, message, {
          ...appError,
          cause: err,
          extra: { ...appError.extra, results },
        });
      }
    }),
    importFaqs: os.bases.importFaqs.handler(
      base.id('knowledge.import', 'manage', async (d, id, i) => {
        const res = await faqImport.importFaqs(d, id, i.body);
        return { status: res.committed ? 202 : 200, body: res };
      }),
    ),
    testFaqs: os.bases.testFaqs.handler(base.body('knowledge.execute', 'read', faqImport.testFaqs)),
    evaluate: os.bases.evaluate.handler(
      withBase('knowledge.execute', 'read', (d, b, i) => evaluateBase(d, b, i.body)),
    ),
  },
  folders: {
    remove: os.folders.remove.handler(
      fld.id('knowledge.content.manage', 'manage', ft.deleteFolder),
    ),
    update: os.folders.update.handler(
      fld.body('knowledge.content.manage', 'manage', ft.updateFolder),
    ),
  },
  tags: {
    update: os.tags.update.handler(
      byId('tagId', auth.authorizeTag).id('knowledge.content.manage', 'manage', (d, id, i) =>
        ft.renameTag(d, id, i.body.name),
      ),
    ),
    remove: os.tags.remove.handler(async ({ input, context }) =>
      ft.deleteTag(
        depsOf(context),
        await auth.authorizeTag(context, input.params.tagId, 'knowledge.content.manage', 'manage'),
      ),
    ),
  },
  documents: {
    get: os.documents.get.handler(doc.id('knowledge.read', 'read', docs.getDocument)),
    update: os.documents.update.handler(
      doc.body('knowledge.content.manage', 'manage', docs.updateDocument),
    ),
    remove: os.documents.remove.handler(
      doc.id('knowledge.content.manage', 'manage', docs.deleteDocument),
    ),
    reprocess: os.documents.reprocess.handler(
      doc.body('knowledge.execute', 'read', docs.reprocessDocument),
    ),
    summary: os.documents.summary.handler(
      doc.id('knowledge.content.manage', 'manage', docs.generateDocumentSummary),
    ),
    tagsGenerate: os.documents.tagsGenerate.handler(
      doc.id('knowledge.content.manage', 'manage', docs.generateDocumentTags),
    ),
    chunks: os.documents.chunks.handler(doc.query('knowledge.read', 'read', chunks.listChunks)),
    createChunk: os.documents.createChunk.handler(
      doc.body('knowledge.content.manage', 'manage', chunks.createChunk),
    ),
    versions: os.documents.versions.handler(doc.query('knowledge.read', 'read', docs.listVersions)),
    diff: os.documents.diff.handler(doc.query('knowledge.read', 'read', docs.documentDiff)),
    rollback: os.documents.rollback.handler(
      doc.body('knowledge.publish', 'manage', docs.rollbackDocument),
    ),
    manual: os.documents.manual.handler(doc.id('knowledge.read', 'read', manual.getManualDocument)),
    saveManual: os.documents.saveManual.handler(
      doc.body('knowledge.content.manage', 'manage', manual.saveManualDraft),
    ),
    publish: os.documents.publish.handler(
      doc.body('knowledge.publish', 'manage', manual.publishManualDocument),
    ),
  },
  chunks: {
    update: os.chunks.update.handler(
      chk.body('knowledge.content.manage', 'manage', chunks.updateChunk),
    ),
    remove: os.chunks.remove.handler(
      chk.body('knowledge.content.manage', 'manage', chunks.deleteChunk),
    ),
  },
  versions: {
    details: os.versions.details.handler(async ({ input, context }) =>
      getVersionDetails(
        (await auth.authorizeVersion(context, input.params.versionId, 'knowledge.read', 'read'))
          .version,
      ),
    ),
  },
  sources: {
    update: os.sources.update.handler(
      src.body('knowledge.sources.manage', 'manage', sources.updateSource),
    ),
    remove: os.sources.remove.handler(
      src.id('knowledge.sources.manage', 'manage', (d, id, i) =>
        sources.deleteSource(d, id, i.query.documents),
      ),
    ),
    test: os.sources.test.handler(src.id('knowledge.sources.manage', 'manage', sources.testSource)),
    sync: os.sources.sync.handler(src.id('knowledge.execute', 'read', sources.syncSource)),
    runs: os.sources.runs.handler(src.query('knowledge.read', 'read', sources.listSourceRuns)),
    runItems: os.sources.runItems.handler(
      src.id('knowledge.read', 'read', (d, id, i) =>
        sources.listSourceRunItems(d, id, i.params.syncRunId, i.query),
      ),
    ),
  },
  wiki: {
    get: os.wiki.get.handler(wikiH.query('knowledge.read', 'read', wiki.getWikiPage)),
    update: os.wiki.update.handler(wikiH.body('knowledge.publish', 'manage', wiki.updateWikiPage)),
    generate: os.wiki.generate.handler(wikiH.body('knowledge.execute', 'read', wiki.generateWiki)),
    versions: os.wiki.versions.handler(
      wikiH.query('knowledge.read', 'read', wiki.listWikiVersions),
    ),
    links: os.wiki.links.handler(wikiH.id('knowledge.read', 'read', wiki.wikiLinks)),
    diff: os.wiki.diff.handler(wikiH.query('knowledge.read', 'read', wiki.wikiDiff)),
    publish: os.wiki.publish.handler(
      wikiH.id('knowledge.publish', 'manage', (d, id, i) =>
        wiki.publishWiki(d, id, i.body.versionId),
      ),
    ),
    rollback: os.wiki.rollback.handler(
      wikiH.id('knowledge.publish', 'manage', (d, id, i) =>
        wiki.rollbackWiki(d, id, i.body.versionId),
      ),
    ),
  },
  faqs: {
    drafts: os.faqs.drafts.handler(
      withDeps(async (d, i, c) => {
        const drafts = await faqCrud.faqDrafts(
          d,
          i.body.documentIds,
          await resourceAccessFilter(c, 'knowledge.read', 'knowledge_base', 'read'),
        );
        await Promise.all(
          [...new Set(drafts.map((x) => x.baseId))].map((id) =>
            auth.authorizeBase(c, id, 'knowledge.read', 'read'),
          ),
        );
        return drafts.map(({ documentId, draft }) => ({ documentId, draft }));
      }),
    ),
    remove: os.faqs.remove.handler(doc.id('knowledge.content.manage', 'manage', faqCrud.deleteFaq)),
    get: os.faqs.get.handler(doc.id('knowledge.read', 'read', faqCrud.getFaq)),
    update: os.faqs.update.handler(
      doc.body('knowledge.content.manage', 'manage', faqCrud.updateFaq),
    ),
    publish: os.faqs.publish.handler(doc.body('knowledge.publish', 'manage', faqCrud.publishFaq)),
    status: os.faqs.status.handler(
      doc.id('knowledge.content.manage', 'manage', (d, id, i) =>
        faqCrud.setFaqStatus(d, id, i.body.enabled),
      ),
    ),
  },
  jobs: {
    list: os.jobs.list.handler(
      withDeps(async (d, i, c) => {
        const baseId = i.query.baseId;
        if (baseId !== undefined) await auth.authorizeBase(c, baseId, 'knowledge.read', 'read');
        return jobs.listJobs(
          d,
          i.query,
          baseId === undefined
            ? await resourceAccessFilter(c, 'knowledge.read', 'knowledge_base', 'read')
            : undefined,
        );
      }),
    ),
    get: os.jobs.get.handler(withJob('knowledge.read', 'read', (_d, job) => jobs.getJob(job))),
    retry: os.jobs.retry.handler(
      withJob('knowledge.execute', 'read', async (d, job, _i, c) => {
        if (job.type === 'summary' || job.type === 'tag_generate') {
          await requirePermission(c, 'knowledge.content.manage');
          if (job.documentId === null) throw new AppError('CONFLICT', '任务缺少目标文档，无法重试');
          await auth.authorizeDocument(c, job.documentId, 'knowledge.content.manage', 'manage');
        }
        return jobs.retryJob(d, job);
      }),
    ),
    cancel: os.jobs.cancel.handler(withJob('knowledge.execute', 'read', jobs.cancelJob)),
  },
  modelProfiles: {
    remove: os.modelProfiles.remove.handler(
      withDeps((d, i) => models.deleteModelProfile(d, i.params.profileId)),
    ),
    list: os.modelProfiles.list.handler(
      withDeps(async (d, i, c) => {
        await requirePermission(
          c,
          i.query.view === 'selection' ? 'knowledge.read' : 'knowledge.models.manage',
        );
        return models.listModelProfiles(d, i.query.view);
      }),
    ),
    create: os.modelProfiles.create.handler(
      withDeps((d, i) => models.createModelProfile(d, i.body)),
    ),
    update: os.modelProfiles.update.handler(
      withDeps((d, i) => models.updateModelProfile(d, i.params.profileId, i.body)),
    ),
    test: os.modelProfiles.test.handler(
      withDeps((d, i) => models.testModelProfile(d, i.params.profileId)),
    ),
  },
});
