import * as s from '@agentport/shared';
import { z } from 'zod';
import { authed, paged, pageQ, patchOf, reqId, scope, trimStr } from '../base.js';
import { jobAcceptedSchema } from './documents.js';

const jobParams = z.object({ jobId: reqId });
const profileParams = z.object({ profileId: reqId });
const sourceParams = z.object({ sourceId: reqId });

export const knowledgeModelProfileSchema = z.object({
  id: z.string(),
  kind: s.knowledgeModelProfileKindSchema,
  name: z.string(),
  endpointUrl: z.string(),
  model: z.string(),
  dimensions: z.number().int().nullable(),
  embeddingProtocol: s.knowledgeEmbeddingProtocolSchema,
  imageInputEnabled: z.boolean(),
  enabled: z.boolean(),
  hasSecret: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const knowledgeSourceSchema = z.object({
  id: z.string(),
  baseId: z.string(),
  type: s.knowledgeSourceConfigTypeSchema,
  name: z.string(),
  config: z.record(z.string(), z.unknown()),
  hasSecret: z.boolean(),
  status: s.knowledgeSourceStatusSchema,
  syncCron: z.string().nullable(),
  lastSyncAt: z.string().nullable(),
  lastSyncStatus: z.string().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  ranges: z.array(
    z.object({
      id: z.string(),
      kind: s.knowledgeSourceRangeInputSchema.shape.kind,
      externalId: z.string(),
      ref: z.string().nullable(),
      paths: z.array(z.string()),
      enabled: z.boolean(),
    }),
  ),
});

const knowledgeSyncRunSchema = z.object({
  id: z.string(),
  sourceId: z.string(),
  status: s.knowledgeJobStatusSchema,
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  cursorBefore: z.record(z.string(), z.unknown()).nullable(),
  cursorAfter: z.record(z.string(), z.unknown()).nullable(),
  stats: z.object({
    listed: z.number(),
    created: z.number(),
    updated: z.number(),
    disabled: z.number(),
    failed: z.number(),
  }),
  error: z.string().nullable(),
  createdAt: z.string(),
});

const profileBase = z.object({
  kind: s.knowledgeModelProfileKindSchema,
  name: trimStr(120),
  endpointUrl: s.httpUrlSchema,
  model: trimStr(200),
  embeddingProtocol: s.knowledgeEmbeddingProtocolSchema.default('openai'),
  imageInputEnabled: z.boolean().default(false),
  apiKey: z.string().min(1).max(500).optional(),
  enabled: z.boolean().default(true),
});

const profileCreateSchema = profileBase.superRefine((v, ctx) => {
  if (v.kind !== 'asr') return;
  if (v.embeddingProtocol !== 'openai')
    ctx.addIssue({
      code: 'custom',
      path: ['embeddingProtocol'],
      message: 'ASR profile 固定使用 openai 转录协议',
    });
  if (v.imageInputEnabled)
    ctx.addIssue({
      code: 'custom',
      path: ['imageInputEnabled'],
      message: 'ASR profile 不支持图片输入',
    });
});

const profilePatchSchema = patchOf(profileBase.omit({ kind: true, apiKey: true })).extend({
  apiKey: z.string().min(1).max(500).nullable().optional(),
});

const sourcePatchSchema = z.object({
  name: trimStr(120).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  secrets: z.record(z.string(), z.string()).optional(),
  status: s.knowledgeSourceStatusSchema.exclude(['auth_error']).optional(),
  syncCron: s.cronSchema.nullable().optional(),
  ranges: z.array(s.knowledgeSourceRangeInputSchema).min(1).optional(),
});

const jobQuery = pageQ.extend({
  baseId: z.string().optional(),
  documentId: z.string().optional(),
  status: s.knowledgeJobStatusSchema.optional(),
  ids: z.array(reqId).max(200).optional(),
});

const src = scope({ prefix: '/knowledge/sources/{sourceId}', params: sourceParams });
const srcManage = src.access('knowledge.sources.manage');
const jobs = scope({ prefix: '/knowledge/jobs' });
const jobItem = jobs.with({ prefix: '/{jobId}', params: jobParams });
const profiles = scope({ prefix: '/knowledge/model-profiles' });
const profileItem = profiles
  .with({ prefix: '/{profileId}', params: profileParams, errors: ['CONFLICT'] })
  .access('knowledge.models.manage');

export const sourcesContract = {
  update: srcManage.patch(
    '',
    knowledgeSourceSchema.extend({ disabledDocumentIds: z.array(z.string()) }),
    { errors: ['CONFLICT'], body: sourcePatchSchema },
  ),
  remove: srcManage.del(
    '',
    z.object({ documents: z.enum(['keep', 'delete']), affected: z.number().int() }),
    { query: z.object({ documents: z.enum(['keep', 'delete']).default('keep') }) },
  ),
  test: srcManage.accepted('/test', jobAcceptedSchema),
  sync: src.accepted(
    '/sync',
    'knowledge.execute',
    z.object({ jobId: z.string(), syncRunId: z.string() }),
    { errors: ['CONFLICT'] },
  ),
  runs: src.get('/runs', 'knowledge.read', paged(knowledgeSyncRunSchema), { query: pageQ }),
  runItems: src.get('/runs/{syncRunId}/items', 'knowledge.read', paged(s.knowledgeSyncItemSchema), {
    params: z.object({ sourceId: reqId, syncRunId: reqId }),
    query: pageQ.extend({ status: s.knowledgeSyncItemStatusSchema.optional() }),
  }),
};

export const jobsContract = {
  list: jobs.get('', 'knowledge.read', paged(s.knowledgeJobSchema), { query: jobQuery }),
  get: jobItem.get('', 'knowledge.read', s.knowledgeJobSchema),
  retry: jobItem.accepted('/retry', 'knowledge.execute', jobAcceptedSchema, {
    errors: ['CONFLICT'],
  }),
  cancel: jobItem.post('/cancel', 'knowledge.execute', s.knowledgeJobSchema, {
    errors: ['CONFLICT'],
  }),
};

export const modelProfilesContract = {
  remove: profileItem.delVoid(''),
  list: profiles.get(
    '',
    authed,
    z.union([
      z.array(knowledgeModelProfileSchema),
      z.array(s.knowledgeModelProfileSelectionSchema),
    ]),
    {
      query: z.object({ view: z.literal('selection').optional() }),
    },
  ),
  create: profiles.created('', 'knowledge.models.manage', knowledgeModelProfileSchema, {
    errors: ['CONFLICT'],
    body: profileCreateSchema,
  }),
  update: profileItem.patch('', knowledgeModelProfileSchema, { body: profilePatchSchema }),
  test: profileItem.post(
    '/test',
    z.union([
      z.object({ ok: z.literal(true) }),
      z.object({ ok: z.literal(false), kind: z.string() }),
    ]),
  ),
};
