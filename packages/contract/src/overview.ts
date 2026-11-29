import { overviewSchema, overviewTimeseriesSchema } from '@agentport/shared';
import { z } from 'zod';
import { scope } from './base.js';

export const overviewQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(3650).default(7),
});
const overview = scope({ prefix: '/overview' }).access('overview.read');

export const overviewContract = {
  snapshot: overview.get('', overviewSchema, { query: overviewQuerySchema }),
  timeseries: overview.get('/timeseries', overviewTimeseriesSchema, { query: overviewQuerySchema }),
};
