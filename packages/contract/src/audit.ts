import * as s from '@agentport/shared';
import { z } from 'zod';
import { scope } from './base.js';

export const auditQuerySchema = s.adminPageQuerySchema.extend({
  action: z.string().trim().max(100).optional(),
  status: s.auditStatusSchema.optional(),
  target: z.string().trim().max(200).optional(),
  actor: z.string().trim().max(200).optional(),
  actorKind: s.auditActorKindSchema.optional(),
  since: z.iso.datetime().optional(),
  before: z.iso.datetime().optional(),
});

export const auditItemSchema = z.object({
  id: z.string(),
  actor: z.string(),
  actorKind: s.auditActorKindSchema,
  subjectBusinessId: z.string().nullable(),
  action: z.string(),
  target: z.string().nullable(),
  status: z.string().pipe(s.auditStatusSchema),
  durationMs: z.number().nullable(),
  requestId: z.string().nullable(),
  inputDigest: z.string().nullable(),
  detail: z.record(z.string(), z.string().nullable()).nullable(),
  detailType: z.string().nullable(),
  createdAt: z.iso.datetime(),
});

const audit = scope({ prefix: '/audit' }).access('audit.read');

export const auditContract = {
  list: audit.get('', s.cursorPageSchema(auditItemSchema), { query: auditQuerySchema }),
  verify: audit.get(
    '/verify',
    z.object({
      ok: z.boolean(),
      checked: z.number().int(),
      brokenSeq: z.string().nullable(),
      nextAfterSeq: z.number().int().nullable(),
      complete: z.boolean(),
    }),
    {
      query: z.object({
        afterSeq: z.coerce.number().int().nonnegative().optional(),
        limit: z.coerce.number().int().positive().max(5000).optional(),
      }),
    },
  ),
};
