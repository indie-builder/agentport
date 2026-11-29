import { observabilitySnapshotSchema, sloSettingsSchema } from '@agentport/shared';
import { z } from 'zod';
import { scope } from './base.js';

const obs = scope({ prefix: '/observability' });
const read = obs.access('operations.read');

export const observabilityContract = {
  snapshot: read.get('', observabilitySnapshotSchema, {
    query: z.object({ windowMinutes: z.coerce.number().int().min(15).max(1440).default(60) }),
  }),
  slo: {
    get: read.get('/slo', sloSettingsSchema),
    update: obs.put('/slo', 'operations.manage', sloSettingsSchema, { body: sloSettingsSchema }),
  },
};
