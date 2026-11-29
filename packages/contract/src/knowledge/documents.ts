import * as s from '@agentport/shared';
import { z } from 'zod';
import { paged, pageQ, patchOf, reqId, scope, trimStr } from '../base.js';

export const documentParams = z.object({ documentId: reqId });
export const jobAcceptedSchema = z.object({ jobId: z.string() });
export const documentJobAcceptedSchema = z.object({ documentId: z.string(), jobId: z.string() });
export const wikiDiffQuery = z.object({ fromVersionId: reqId, toVersionId: reqId });

const folderParams = z.object({ folderId: reqId });
const chunkParams = z.object({ chunkId: reqId });
const versionParams = z.object({ versionId: reqId });
const tagParams = z.object({ tagId: reqId });

export const knowledgeFolderSchema = z.object({
  id: z.string(),
  baseId: z.string(),
  parentId: z.string().nullable(),
  name: z.string(),
  path: z.string(),
  createdAt: z.string(),
});

export const knowledgeTagSchema = z.object({
  id: z.string(),
  baseId: z.string(),
  name: z.string(),
  createdAt: z.string(),
});

const knowledgeVersionDetailsSchema = z.object({
  id: z.string(),
  documentId: z.string(),
  version: z.number().int(),
  originalFilename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int(),
  sourceRevision: z.string().nullable(),
  parseStatus: s.knowledgeParseStatusSchema,
  pageMap: z.array(z.record(z.string(), z.unknown())),
  images: z.array(
    z.object({
      name: z.string(),
      mimeType: z.string(),
      page: z.number().int().nullable(),
      warnings: z.array(z.string()).optional(),
    }),
  ),
  createdAt: z.string(),
});

export const folderCreateSchema = z.object({
  parentId: reqId.nullable().default(null),
  name: trimStr(120),
});
const folderPatchSchema = z.object({
  name: trimStr(120).optional(),
  parentId: reqId.nullable().optional(),
});

export const documentQuery = pageQ.extend({
  folderId: z.string().optional(),
  tag: z.string().optional(),
  status: s.knowledgeDocumentStatusSchema.optional(),
  q: z.string().max(200).optional(),
  sort: z.enum(['updated', 'created', 'title']).optional(),
  order: z.enum(['asc', 'desc']).optional(),
});

const documentPatchSchema = z.object({
  title: trimStr(300).optional(),
  folderId: reqId.nullable().optional(),
  status: z.enum(['ready', 'disabled']).optional(),
  tags: z.array(trimStr(64)).optional(),
});

export const uploadSchema = z.object({
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(255),
  dataBase64: reqId,
  title: trimStr(300).optional(),
  folderId: reqId.nullable().default(null),
  relativePath: z.string().min(1).max(512).optional(),
});

const nonEmptyContent = z
  .string()
  .max(200_000)
  .refine((v) => v.trim().length > 0, '正文不能为空');

export const manualCreateSchema = z.object({
  title: trimStr(300),
  content: nonEmptyContent,
  folderId: reqId.nullable().default(null),
  tags: z.array(trimStr(64)).max(50).default([]),
});

export const urlSchema = z.object({
  url: s.httpUrlSchema,
  title: trimStr(300).optional(),
  folderId: reqId.nullable().default(null),
});

const chunkCreateSchema = z.object({
  expectedVersionId: reqId,
  kind: s.knowledgeChunkKindSchema.default('text'),
  heading: z.string().max(300).nullable().default(null),
  content: z.string().min(1).max(100_000),
  enabled: z.boolean().default(true),
});
const chunkPatchSchema = patchOf(
  chunkCreateSchema.omit({ expectedVersionId: true, kind: true }),
).extend({
  expectedVersionId: reqId,
});
const chunkResult = z.object({
  document: s.knowledgeDocumentSchema,
  chunk: s.knowledgeChunkSchema.nullable(),
  jobId: z.string().nullable(),
});
const rollbackSchema = z.object({ versionId: reqId, expectedVersionId: z.string().nullable() });

export const batchSchema = z.object({
  documentIds: z.array(reqId).min(1).max(100),
  action: z.enum(['move', 'copy', 'tag', 'delete', 'reprocess']),
  folderId: reqId.nullable().optional(),
  tags: z.array(trimStr(64)).max(50).optional(),
  tagMode: z.enum(['add', 'remove', 'replace']).optional(),
  confirmOverwriteManualChunks: z.boolean().default(false),
});

export const batchResultSchema = z.array(
  z.object({
    documentId: z.string(),
    status: z.enum(['succeeded', 'failed']),
    newDocumentId: z.string().optional(),
    jobId: z.string().optional(),
    code: z.string().optional(),
    message: z.string().optional(),
  }),
);

const kb = scope({ prefix: '/knowledge' });
const manage = kb.access('knowledge.content.manage');
const doc = kb.with({ prefix: '/documents/{documentId}', params: documentParams });
const docRead = doc.access('knowledge.read');
const docManage = doc.access('knowledge.content.manage');
const docStale = doc.with({ errors: ['CONFLICT', 'CONFLICT_STALE'] });
const chunk = kb
  .with({
    prefix: '/chunks/{chunkId}',
    params: chunkParams,
    errors: ['CONFLICT', 'CONFLICT_STALE'],
  })
  .access('knowledge.content.manage');
const docOut = s.knowledgeDocumentSchema;

export const foldersContract = {
  remove: manage.delVoid('/folders/{folderId}', { params: folderParams }),
  update: manage.patch('/folders/{folderId}', knowledgeFolderSchema, {
    errors: ['CONFLICT'],
    params: folderParams,
    body: folderPatchSchema,
  }),
};

export const tagsContract = {
  update: manage.patch('/tags/{tagId}', knowledgeTagSchema, {
    errors: ['CONFLICT'],
    params: tagParams,
    body: z.object({ name: trimStr(64) }),
  }),
  remove: manage.delVoid('/tags/{tagId}', { params: tagParams }),
};

export const documentsContract = {
  get: docRead.get('', docOut),
  update: docManage.patch('', docOut, { errors: ['CONFLICT'], body: documentPatchSchema }),
  remove: docManage.del('', z.object({ wikiPagesMarkedStale: z.number().int() })),
  reprocess: doc.accepted('/reprocess', 'knowledge.execute', jobAcceptedSchema, {
    errors: ['CONFLICT'],
    body: z.object({ confirmOverwriteManualChunks: z.boolean().default(false) }),
  }),
  summary: docManage.accepted('/summary', jobAcceptedSchema, { errors: ['CONFLICT'] }),
  tagsGenerate: docManage.accepted('/tags/generate', jobAcceptedSchema, { errors: ['CONFLICT'] }),
  chunks: docRead.get('/chunks', paged(s.knowledgeChunkSchema), {
    query: pageQ.extend({ versionId: z.string().optional() }),
  }),
  createChunk: docStale.created('/chunks', 'knowledge.content.manage', chunkResult, {
    body: chunkCreateSchema,
  }),
  versions: docRead.get('/versions', paged(s.knowledgeDocumentVersionSchema), { query: pageQ }),
  diff: docRead.get(
    '/diff',
    z.object({
      fromVersionId: z.string(),
      toVersionId: z.string(),
      addedLines: z.array(z.string()),
      removedLines: z.array(z.string()),
    }),
    { query: wikiDiffQuery },
  ),
  rollback: docStale.post('/rollback', 'knowledge.publish', docOut, { body: rollbackSchema }),
  manual: docRead.get(
    '/manual',
    z.object({
      content: z.string(),
      versionId: z.string(),
      status: z.enum(['draft', 'published']),
      pendingJobId: z.string().nullable(),
    }),
    { errors: ['CONFLICT'] },
  ),
  saveManual: docManage.put('/manual', documentJobAcceptedSchema, {
    status: 202,
    errors: ['CONFLICT_STALE'],
    body: z.object({ content: nonEmptyContent, expectedVersionId: reqId }),
  }),
  publish: docStale.post('/publish', 'knowledge.publish', docOut, { body: rollbackSchema }),
};

export const chunksContract = {
  update: chunk.patch('', chunkResult, { body: chunkPatchSchema }),
  remove: chunk.del('', chunkResult, { body: z.object({ expectedVersionId: reqId }) }),
};

export const versionsContract = {
  details: kb.get(
    '/versions/{versionId}/details',
    'knowledge.read',
    knowledgeVersionDetailsSchema,
    { params: versionParams },
  ),
};
