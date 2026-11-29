import { z } from 'zod';
import { accountNameSchema, permissionGrantSchema, roleSummarySchema } from './access.js';
import { runTriggerSchema } from './ops.js';
import { outputShareSchema } from './outputs.js';
import { cursorPageSchema, pageQuerySchema } from './pagination.js';
import { runStatusSchema } from './run-state.js';
import { nonNegInt, reqStr } from './schema-helpers.js';
import { runListItemSchema } from './schemas.js';

export const updatePersonalProfileInputSchema = z
  .strictObject({ name: accountNameSchema })
  .refine((input) => input.name.trim().length > 0, {
    message: '姓名不能只包含空白字符',
    path: ['name'],
  });

export const personalProfileSchema = z.object({
  businessId: z.string(),
  username: z.string(),
  name: z.string(),
});
export type PersonalProfile = z.infer<typeof personalProfileSchema>;

export const authMeSchema = z.discriminatedUnion('authenticated', [
  z.object({ authenticated: z.literal(false) }),
  z.object({
    authenticated: z.literal(true),
    user: personalProfileSchema,
    roles: z.array(roleSummarySchema),
    grants: z.array(permissionGrantSchema),
  }),
]);
export type AuthMe = z.infer<typeof authMeSchema>;

export const personalSessionSchema = z.object({
  id: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  ipAddress: z.string().nullable(),
  userAgent: z.string().nullable(),
  current: z.boolean(),
});
export type PersonalSession = z.infer<typeof personalSessionSchema>;

export const personalSessionListSchema = z.object({ items: z.array(personalSessionSchema) });
export type PersonalSessionList = z.infer<typeof personalSessionListSchema>;

export const personalOutputShareSchema = outputShareSchema.extend({
  conversationId: z.string(),
  conversationTitle: z.string(),
  agentId: z.string(),
});
export type PersonalOutputShare = z.infer<typeof personalOutputShareSchema>;

export const personalOutputShareListSchema = cursorPageSchema(personalOutputShareSchema);
export type PersonalOutputShareList = z.infer<typeof personalOutputShareListSchema>;

export const personalUsageSummarySchema = z.object({
  days: z.number().int().min(1).max(90),
  since: z.iso.datetime(),
  until: z.iso.datetime(),
  runCount: nonNegInt,
  succeeded: nonNegInt,
  failed: nonNegInt,
  cancelled: nonNegInt,
  timeout: nonNegInt,
  queued: nonNegInt,
  running: nonNegInt,
  inputTokens: nonNegInt,
  outputTokens: nonNegInt,
  costUsd: z.string().nullable(),
  costRecordedRuns: nonNegInt,
  costMissingRuns: nonNegInt,
});
export type PersonalUsageSummary = z.infer<typeof personalUsageSummarySchema>;

export const personalRunSchema = runListItemSchema.extend({
  trigger: runTriggerSchema,
  createdAt: z.iso.datetime(),
  conversationId: z.string().nullable(),
});
export type PersonalRun = z.infer<typeof personalRunSchema>;

export const personalRunListSchema = cursorPageSchema(personalRunSchema);
export type PersonalRunList = z.infer<typeof personalRunListSchema>;

export const personalShareListQuerySchema = pageQuerySchema.strict();

const usageDaysField = z.coerce.number().int().min(1).max(90).default(30);

export const personalUsageQuerySchema = z.strictObject({ days: usageDaysField });

export const personalRunListQuerySchema = pageQuerySchema
  .extend({
    days: usageDaysField,
    agentId: reqStr.optional(),
    status: runStatusSchema.optional(),
    trigger: runTriggerSchema.optional(),
  })
  .strict();
export type PersonalRunListQuery = z.infer<typeof personalRunListQuerySchema>;

export const personalRunExportQuerySchema = personalRunListQuerySchema
  .omit({ cursor: true, limit: true })
  .strict();
export type PersonalRunExportQuery = z.infer<typeof personalRunExportQuerySchema>;

export const personalRunExportSchema = z.object({
  format: z.literal('agentport/personal-usage@1'),
  exportedAt: z.iso.datetime(),
  items: z.array(personalRunSchema),
  truncated: z.boolean(),
});
export type PersonalRunExport = z.infer<typeof personalRunExportSchema>;

export const personalOutputListQuerySchema = z.strictObject({
  q: z.string().trim().max(128).optional(),
  limit: pageQuerySchema.shape.limit,
});

export const personalOutputItemSchema = z.object({
  conversationId: z.string(),
  conversationTitle: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  runId: z.string(),
  path: z.string(),
  size: z.number(),
  mimeType: z.string(),
  createdAt: z.string(),
});
export type PersonalOutputItem = z.infer<typeof personalOutputItemSchema>;

export const personalOutputListSchema = z.object({
  items: z.array(personalOutputItemSchema),
  truncated: z.boolean(),
});
export type PersonalOutputList = z.infer<typeof personalOutputListSchema>;
