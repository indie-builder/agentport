import * as s from '@agentport/shared';
import { z } from 'zod';
import { scope } from './base.js';

const o = z.object;
const zs = z.string();
const zi = z.number().int();
export const auditQuerySchema = s.adminPageQuerySchema.extend({
  action: zs.trim().max(100).optional(),
  status: s.auditStatusSchema.optional(),
  target: zs.trim().max(200).optional(),
  actor: zs.trim().max(200).optional(),
  actorKind: s.auditActorKindSchema.optional(),
  since: z.iso.datetime().optional(),
  before: z.iso.datetime().optional(),
});
export const auditItemSchema = o({
  id: zs,
  actor: zs,
  actorKind: s.auditActorKindSchema,
  subjectBusinessId: zs.nullable(),
  action: zs,
  target: zs.nullable(),
  status: zs.pipe(s.auditStatusSchema),
  durationMs: z.number().nullable(),
  requestId: zs.nullable(),
  inputDigest: zs.nullable(),
  detail: z.record(zs, zs.nullable()).nullable(),
  detailType: zs.nullable(),
  createdAt: z.iso.datetime(),
});
const verifyOut = o({
  ok: z.boolean(),
  checked: zi,
  brokenSeq: zs.nullable(),
  nextAfterSeq: zi.nullable(),
  complete: z.boolean(),
});
const verifyQ = o({
  afterSeq: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().positive().max(5000).optional(),
});
const audit = scope({ prefix: '/audit' }).access('audit.read');

export const auditContract = {
  list: audit.get('', s.cursorPageSchema(auditItemSchema), { query: auditQuerySchema }),
  verify: audit.get('/verify', verifyOut, { query: verifyQ }),
};
