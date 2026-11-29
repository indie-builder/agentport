import * as s from '@agentport/shared';
import { z } from 'zod';
import { itemsOf, scope, serviceAccess } from './base.js';

const ownerParams = z.object({ id: s.outputOwnerIdSchema });
const shareParams = z.object({ id: z.string().min(1).max(200) });
const tripleQuery = z.object({ runId: s.outputOwnerIdSchema, path: s.outputPathSchema });

export const outputShareListSchema = itemsOf(s.outputShareSchema);
export const publicOutputContentSchema = z.object({
  file: s.publicOutputShareSchema.shape.file,
  content: z.string(),
});

const share = scope().access('conversations.share');
const pubShare = scope({ prefix: '/public/output-shares/{id}', params: shareParams }).access(
  serviceAccess('share-token', 'public share authenticates with the link token, not a session'),
);

export const outputSharesContract = {
  create: share.created('/conversations/{id}/output-shares', s.outputShareSchema, {
    errors: ['CONFLICT'],
    params: ownerParams,
    body: s.outputRefSchema,
  }),
  list: share.get('/conversations/{id}/output-shares', outputShareListSchema, {
    params: ownerParams,
    query: tripleQuery,
  }),
  revoke: share.delVoid('/output-shares/{id}', { params: shareParams }),
  publicMetadata: pubShare.get('', s.publicOutputShareSchema),
  publicContent: pubShare.get('/content', publicOutputContentSchema),
};
