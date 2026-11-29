import * as s from '@agentport/shared';
import { z } from 'zod';
import { reqId, scope, trimStr } from './base.js';

const skillFileParams = z.object({ id: reqId, path: s.skillFileInputSchema.shape.path });
const f = s.skillInputSchema.shape;
const patchSchema = z.object({
  name: f.name.optional(),
  description: f.description.optional(),
  body: f.body.removeDefault().optional(),
  license: f.license.nullable(),
  compatibility: f.compatibility.nullable(),
  metadata: f.metadata.nullable(),
  expectedUpdatedAt: s.expectedUpdatedAtSchema,
});

const skills = scope({ prefix: '/skills' });
const item = skills.with({ prefix: '/{id}', params: s.idParams });

export const skillsContract = {
  list: skills.get('', 'skills.read', s.cursorPageSchema(s.skillWithAgentCountSchema), {
    query: s.pageQuerySchema.extend({ status: s.skillStatusSchema.optional() }),
  }),
  create: skills.created('', 'skills.create', s.skillSchema, {
    errors: ['CONFLICT'],
    body: s.skillInputSchema,
  }),
  importFile: skills.created(
    '/import',
    'skills.import',
    z.object({ skill: s.skillSchema, warnings: z.array(z.string()) }),
    {
      errors: ['CONFLICT'],
      body: z.object({ skillMd: z.string().max(s.MARKDOWN_FILE_MAX_CODE_POINTS) }),
    },
  ),
  get: item.get('', 'skills.read', s.skillSchema),
  update: item.patch('', 'skills.update', s.skillSchema, {
    errors: ['CONFLICT', 'CONFLICT_STALE'],
    body: patchSchema,
  }),
  delete: item.delVoid('', 'skills.delete'),
  files: item.get('/files', 'skills.files.read', z.array(s.skillFileSchema)),
  writeFile: item.put('/files/{+path}', 'skills.files.write', s.skillFileSchema, {
    params: skillFileParams,
    body: s.skillFileInputSchema.pick({ content: true }),
  }),
  deleteFile: item.delVoid('/files/{+path}', 'skills.files.write', { params: skillFileParams }),
  submit: item.post('/submit', 'skills.update', s.skillSchema, { errors: ['CONFLICT'] }),
  approve: item.post('/approve', 'skills.review', s.skillSchema, { errors: ['CONFLICT'] }),
  reject: item.post('/reject', 'skills.review', s.skillSchema, {
    errors: ['CONFLICT'],
    body: z.object({ note: trimStr(500) }),
  }),
};
